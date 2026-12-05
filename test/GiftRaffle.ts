import { impersonateAccount, loadFixture, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers, network } from "hardhat";
import { keccak256, parseEther, toUtf8Bytes, ZeroAddress, ZeroHash } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { depositSigned, getSelectors, signatureDeadline, signGift, signVoucher } from "./utils/testHelpers";
import { ParameterField, RaffleEndReason, RafflePrizeAction, RaffleWinnerAction } from "./utils/testTypes";
import { participantTree, picks } from "../scripts/raffle/raffleMath";
import vector from "./fixtures/giftRaffleVector.json";

// Raffles of Gift NFTs and vouchers: prizes locked on the creator's address, the list as a
// Merkle root, one VRF number, winners and backups by the formula, claims by proof and backend signature, the rest back
// to the creator. VRF is VRFWrapperMock: it answers when the test calls fulfill

const GIFT = 0;
const VOUCHER = 1;
const [PENDING, CLAIMED, RETURNABLE, RETURNED, BURNED] = [0, 1, 2, 3, 4];
const [OPEN, COMMITTED, DRAWN, CANCELLED] = [1, 2, 3, 4];
const EXPIRED = 0;
const CONDITIONS = 1;
const DAY = 86400;
const GIFT_LEVEL = 2;
const NO_INDEX = ethers.MaxUint256;
const usdt = (x: number | string) => parseEther(x.toString());

type Prize = { tokenId: bigint; voucherValue: bigint };

describe("GiftRaffle", function () {
  async function fixture() {
    const f = await deployFixture();
    const { deployer, admin, service, adminContract, testing, users, adminFacet, parameters } = f;
    const diamond = await f.resolver.getAddress();

    const facet = await ethers.deployContract("RaffleFacet");
    const cut = await ethers.getContractAt("IDiamondCut", diamond);
    await cut.diamondCut(
      [{ facetAddress: facet.target, action: 0, functionSelectors: getSelectors(facet.interface) }],
      ZeroAddress,
      "0x"
    );
    const raffle = await ethers.getContractAt("RaffleFacet", diamond);
    const wrapper = await ethers.deployContract("VRFWrapperMock");
    await adminContract.grantRole(keccak256(toUtf8Bytes("RAFFLE_SERVICE_ROLE")), service);
    await adminContract.grantRole(keccak256(toUtf8Bytes("RAFFLE_ADMIN_ROLE")), admin);
    const config = {
      vrfWrapper: wrapper.target as string,
      callbackGasLimit: 200_000,
      requestConfirmations: 10,
      claimPeriod: 7 * DAY,
      commitGrace: 2 * DAY,
      vrfTimeout: DAY,
      maxPrizes: 100,
      maxActive: 20,
    };
    await raffle.connect(deployer).setRaffleConfig(config); // the deployer holds SECURED_ROLE in the fixture

    const daoAddress = await f.dao.getAddress();
    await impersonateAccount(daoAddress);
    await setBalance(daoAddress, parseEther("1"));
    const daoSigner = await ethers.getSigner(daoAddress);
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.GiftHoldLimit, index: 0, value: 100 }]);

    const creator = users[0];
    await testing.registerUser(creator, deployer);
    const first = await f.gift.getNextTokenId();
    await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: creator, amount: 6 }] }]);
    const gifts = Array.from({ length: 6 }, (_, i) => first + 2n * BigInt(i)); // GiftNFT ids go by 2
    await testing.setBalance(creator, usdt(1000), 0);
    const price = await wrapper.price();
    return { ...f, raffle, wrapper, config, creator, gifts, diamond, daoSigner, price };
  }

  // ---- helpers ----

  function domain(f: any) {
    return { name: "Marketing", version: "1", chainId: network.config.chainId, verifyingContract: f.diamond };
  }

  async function signCreate(f: any, sender: string, prizeType: number, prizes: Prize[], entryDeadline: number, rulesHash: string, deadline: bigint, by = f.signer) {
    const types = {
      RaffleCreate: [
        { name: "sender", type: "address" },
        { name: "prizeType", type: "uint8" },
        { name: "prizes", type: "PrizeInput[]" },
        { name: "entryDeadline", type: "uint64" },
        { name: "rulesHash", type: "bytes32" },
        { name: "deadline", type: "uint256" },
      ],
      PrizeInput: [
        { name: "tokenId", type: "uint256" },
        { name: "voucherValue", type: "uint256" },
      ],
    };
    return by.signTypedData(domain(f), types, { sender, prizeType, prizes, entryDeadline, rulesHash, deadline });
  }

  async function signClaim(f: any, sender: string, raffleId: bigint, place: number, deadline: bigint) {
    const types = {
      RaffleClaim: [
        { name: "sender", type: "address" },
        { name: "raffleId", type: "uint256" },
        { name: "place", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    };
    return f.signer.signTypedData(domain(f), types, { sender, raffleId, place, deadline });
  }

  const giftPrizes = (ids: bigint[]): Prize[] => ids.map((tokenId) => ({ tokenId, voucherValue: 0n }));
  const newVouchers = (values: bigint[]): Prize[] => values.map((voucherValue) => ({ tokenId: 0n, voucherValue }));

  /// the creator opens a raffle with the entry deadline a day ahead; returns its id and the deadline
  async function create(f: any, prizeType: number, prizes: Prize[], from = f.creator, rulesHash = keccak256(toUtf8Bytes("rules"))) {
    const entryDeadline = (await time.latest()) + DAY;
    const deadline = await signatureDeadline();
    const signature = await signCreate(f, from.address, prizeType, prizes, entryDeadline, rulesHash, deadline);
    const tx = await f.raffle.connect(from).createRaffle({ prizeType, prizes, entryDeadline, rulesHash }, deadline, signature);
    const raffleId = (await f.raffle.getRafflesState()).lastId;
    return { raffleId, entryDeadline, tx };
  }

  /// past the entry deadline the backend writes the list and pays the request with a surplus
  async function commit(f: any, raffleId: bigint, entryDeadline: number, accounts: string[]) {
    if ((await time.latest()) < entryDeadline) await time.increaseTo(entryDeadline);
    const tree = participantTree(raffleId, accounts);
    const tx = await f.raffle.connect(f.service).commitRaffle(raffleId, tree.root, accounts.length, "ipfs://list", { value: f.price * 3n });
    return { ...tree, tx };
  }

  async function fulfill(f: any, seed: bigint) {
    return f.wrapper.fulfill(await f.wrapper.lastRequestId(), seed);
  }

  async function claim(f: any, from: any, raffleId: bigint, place: number, index: number, proof: string[]) {
    const deadline = await signatureDeadline();
    const signature = await signClaim(f, from.address, raffleId, place, deadline);
    return f.raffle.connect(from).claimRafflePrize(raffleId, place, index, proof, deadline, signature);
  }

  /// a raffle of 3 gifts with `n` participants among users[1..], drawn with `seed`
  async function drawnGiftRaffle(f: any, n: number, seed = 777n) {
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(f.gifts.slice(0, 3)));
    const players = f.users.slice(1, 1 + n);
    const tree = await commit(f, raffleId, entryDeadline, players.map((u: any) => u.address));
    await fulfill(f, seed);
    return { raffleId, players, tree, order: picks(seed, n, n) };
  }

  // ---- the control example ----

  it("Control example: root, winners, replacements and claims as in test/fixtures/giftRaffleVector.json", async function () {
    const f = await loadFixture(fixture);
    const { raffle, voucher, view, creator } = f;
    const signers = await ethers.getSigners();
    const accounts = vector.participants.map((p) => p.account);
    expect(signers.slice(1, 8).map((s) => s.address)).deep.eq(accounts);

    const balance = (await view.getUser(creator)).balance;
    const prizes = newVouchers(vector.prizes.map((p) => BigInt(p.voucherValue)));
    const { raffleId, entryDeadline } = await create(f, VOUCHER, prizes, creator, vector.rules.hash);
    expect(raffleId).eq(BigInt(vector.campaignId));
    expect((await raffle.getRaffle(raffleId)).rulesHash).eq(vector.rules.hash);
    expect((await view.getUser(creator)).balance).eq(balance - usdt(90));

    const { root } = await commit(f, raffleId, entryDeadline, accounts);
    expect(root).eq(vector.root);
    await fulfill(f, BigInt(vector.seed.decimal));
    await expect(raffle.drawRaffle(raffleId, 10))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.SELECTED, 1, NO_INDEX, vector.winners[0].index)
      .and.emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.SELECTED, 2, NO_INDEX, vector.winners[1].index)
      .and.emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.SELECTED, 3, NO_INDEX, vector.winners[2].index);

    const byIndex = (i: number) => signers[1 + i];
    const proof = (i: number) => vector.participants[i].proof;
    const third = vector.winners[2];
    await expect(claim(f, byIndex(third.index), raffleId, 3, third.index, proof(third.index)))
      .emit(raffle, "RafflePrizeClaimed");
    const [r1, r2] = vector.replacements;
    await expect(raffle.connect(f.service).replaceRaffleWinner(raffleId, r1.place, CONDITIONS))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.CONDITIONS, r1.place, r1.oldIndex, r1.newIndex);
    await claim(f, byIndex(r1.newIndex), raffleId, r1.place, r1.newIndex, proof(r1.newIndex));
    await time.increase(7 * DAY);
    await expect(raffle.connect(f.users[9]).replaceRaffleWinner(raffleId, r2.place, EXPIRED))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.EXPIRED, r2.place, r2.oldIndex, r2.newIndex);
    await claim(f, byIndex(r2.newIndex), raffleId, r2.place, r2.newIndex, proof(r2.newIndex));

    // each winner got the prize of the place: 55 to place 1, 25 to place 2, 10 to place 3
    for (const [place, index] of [[1, r2.newIndex], [2, r1.newIndex], [3, third.index]]) {
      const p = await raffle.getRafflePlace(raffleId, place);
      expect(p.status).eq(CLAIMED);
      expect(await voucher.ownerOf(p.tokenId)).eq(accounts[index]);
      expect(p.voucherValue).eq(BigInt(vector.prizes[place - 1].voucherValue));
    }
  });

  // ---- Gift NFTs ----

  it("Locks the gifts: no gift, batch gift, activation or second raffle while they are prizes", async function () {
    const f = await loadFixture(fixture);
    const { raffle, resolver, creator, gifts, signer, users, txFee } = f;
    const { raffleId } = await create(f, GIFT, giftPrizes(gifts.slice(0, 2)));
    expect(await raffle.getPrizeLock(GIFT, gifts[1])).deep.eq([raffleId, 2n]);
    expect(await raffle.getPrizeLock(GIFT, gifts[2])).deep.eq([0n, 0n]);

    let deadline = await signatureDeadline();
    let sig = await signGift(f.diamond, signer, creator.address, users[5].address, gifts[0], deadline);
    await expect(resolver.connect(creator).giftNFT(users[5], gifts[0], deadline, sig, { value: txFee }))
      .revertedWithCustomError(resolver, "PrizeReserved");
    await expect(resolver.connect(creator).activateGift(gifts[0], f.deployer, { value: txFee }))
      .revertedWithCustomError(resolver, "PrizeReserved");
    await expect(create(f, GIFT, giftPrizes([gifts[2], gifts[1]]))).revertedWithCustomError(raffle, "PrizeReserved");
    // a free gift still goes
    deadline = await signatureDeadline();
    sig = await signGift(f.diamond, signer, creator.address, users[5].address, gifts[2], deadline);
    await resolver.connect(creator).giftNFT(users[5], gifts[2], deadline, sig, { value: txFee });
    expect(await f.gift.ownerOf(gifts[2])).eq(users[5].address);
  });

  it("Free: no txFee, no GiftPrice; the same gift twice or someone else's gift is refused", async function () {
    const f = await loadFixture(fixture);
    const { raffle, parameters, daoSigner, gifts, users, view, creator } = f;
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.GiftPrice, index: 0, value: usdt(5) }]);
    const balance = (await view.getUser(creator)).balance;
    const { tx } = await create(f, GIFT, giftPrizes(gifts.slice(0, 3)));
    await expect(tx).changeEtherBalance(creator, 0);
    expect((await view.getUser(creator)).balance).eq(balance);
    await expect(create(f, GIFT, giftPrizes([gifts[3], gifts[3]]))).revertedWithCustomError(raffle, "PrizeReserved");
    await f.testing.registerUser(users[6], f.deployer);
    await expect(create(f, GIFT, giftPrizes([gifts[4]]), users[6])).revertedWithCustomError(raffle, "NotAnOwner");
  });

  it("Full flow: VRF paid exactly, winners by the formula, claim moves the gift from the creator", async function () {
    const f = await loadFixture(fixture);
    const { raffle, wrapper, service, gift, creator, gifts, price } = f;
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 3)));
    const players = f.users.slice(1, 6);
    if ((await time.latest()) < entryDeadline) await time.increaseTo(entryDeadline);
    const tree = participantTree(raffleId, players.map((u: any) => u.address));
    const tx = raffle.connect(service).commitRaffle(raffleId, tree.root, 5, "ipfs://list", { value: price * 3n });
    await expect(tx).changeEtherBalances([service, wrapper], [-price, price]);
    await expect(tx).emit(raffle, "RaffleCommitted").withArgs(raffleId, tree.root, 5, "ipfs://list");
    const request = await wrapper.requests(await wrapper.lastRequestId());
    expect(request.consumer).eq(f.diamond);
    expect(request.callbackGasLimit).eq(200_000);
    expect(request.confirmations).eq(10);
    expect(request.numWords).eq(1);

    const seed = 123456789n;
    const order = picks(seed, 5, 5);
    const fulfilled = await (await fulfill(f, seed)).wait();
    const done = wrapper.interface.parseLog(fulfilled.logs.find((l: any) => l.address === wrapper.target));
    expect(done!.args.success).eq(true);
    expect(done!.args.gasUsed).lt(100_000n); // the callback only stores the number
    expect((await raffle.getRaffle(raffleId)).status).eq(DRAWN);

    // place 2 is claimed before anyone draws: the claim draws places 1 and 2 itself
    const winner2 = players[order[1]];
    await expect(claim(f, winner2, raffleId, 2, order[1], tree.proofs[order[1]]))
      .emit(raffle, "RafflePrizeClaimed").withArgs(raffleId, 2, order[1], winner2.address, gifts[1], 0, false);
    expect(await gift.ownerOf(gifts[1])).eq(winner2.address);
    expect(await raffle.getPrizeLock(GIFT, gifts[1])).deep.eq([0n, 0n]);
    expect(await gift.ownerOf(gifts[0])).eq(creator.address);
    await expect(claim(f, winner2, raffleId, 2, order[1], tree.proofs[order[1]]))
      .revertedWithCustomError(raffle, "RafflePlaceClosed");

    // not the holder of the place; the holder's index from another wallet; a stranger's signature
    const winner1 = players[order[0]];
    await expect(claim(f, winner2, raffleId, 1, order[1], tree.proofs[order[1]])).revertedWithCustomError(raffle, "RaffleNotWinner");
    await expect(claim(f, winner2, raffleId, 1, order[0], tree.proofs[order[0]])).revertedWithCustomError(raffle, "RaffleBadProof");
    const deadline = await signatureDeadline();
    const badSig = await signCreate(f, winner1.address, 0, [], 0, ZeroHash, deadline, f.users[9]);
    await expect(raffle.connect(winner1).claimRafflePrize(raffleId, 1, order[0], tree.proofs[order[0]], deadline, badSig))
      .revertedWithCustomError(raffle, "WrongSignature");
    await claim(f, winner1, raffleId, 1, order[0], tree.proofs[order[0]]);
    expect(await gift.ownerOf(gifts[0])).eq(winner1.address);
  });

  it("drawRaffle writes the first winners in batches, anyone may call it", async function () {
    const f = await loadFixture(fixture);
    const { raffle, users } = f;
    const { raffleId, order } = await drawnGiftRaffle(f, 5);
    await expect(raffle.connect(users[9]).drawRaffle(raffleId, 1))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.SELECTED, 1, NO_INDEX, order[0]);
    await expect(raffle.drawRaffle(raffleId, ethers.MaxUint256))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.SELECTED, 3, NO_INDEX, order[2]);
    await expect(raffle.drawRaffle(raffleId, 5)).not.emit(raffle, "RaffleWinner");
    expect((await raffle.getRafflePlace(raffleId, 2)).holder).eq(order[1]);
  });

  it("A full Gift NFT limit does not pass the place on: the winner frees it and claims within the period", async function () {
    const f = await loadFixture(fixture);
    const { raffle, parameters, daoSigner, adminFacet, admin } = f;
    const { raffleId, players, tree, order } = await drawnGiftRaffle(f, 4);
    const winner = players[order[0]];
    await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: winner, amount: 1 }] }]);
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.GiftHoldLimit, index: 0, value: 1 }]);
    await expect(claim(f, winner, raffleId, 1, order[0], tree.proofs[order[0]])).revertedWithCustomError(raffle, "TooManyGifts");
    expect((await raffle.getRafflePlace(raffleId, 1)).status).eq(PENDING);
    await expect(raffle.replaceRaffleWinner(raffleId, 1, EXPIRED)).revertedWithCustomError(raffle, "RaffleNotExpired");
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.GiftHoldLimit, index: 0, value: 2 }]);
    await claim(f, winner, raffleId, 1, order[0], tree.proofs[order[0]]);
  });

  it("Replacements: EXPIRED by anyone after the period, CONDITIONS by the backend only; backups by the formula", async function () {
    const f = await loadFixture(fixture);
    const { raffle, service, users } = f;
    const { raffleId, players, tree, order } = await drawnGiftRaffle(f, 5);
    await expect(raffle.connect(users[9]).replaceRaffleWinner(raffleId, 1, CONDITIONS)).revertedWithCustomError(raffle, "MissingRole");
    await expect(raffle.connect(service).replaceRaffleWinner(raffleId, 1, CONDITIONS))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.CONDITIONS, 1, order[0], order[3]);
    const backup = players[order[3]];
    await claim(f, backup, raffleId, 1, order[3], tree.proofs[order[3]]);
    // the first winners' period runs from the VRF answer
    await time.increase(4 * DAY);
    await expect(raffle.replaceRaffleWinner(raffleId, 3, EXPIRED)).revertedWithCustomError(raffle, "RaffleNotExpired");
    await time.increase(3 * DAY);
    const winner3 = players[order[2]];
    await expect(claim(f, winner3, raffleId, 3, order[2], tree.proofs[order[2]])).revertedWithCustomError(raffle, "RaffleClaimExpired");
    // places 2 and 3 ran out at the same time: place 2 goes first, whoever calls
    await expect(raffle.connect(users[9]).replaceRaffleWinner(raffleId, 3, EXPIRED))
      .revertedWithCustomError(raffle, "RaffleReplaceOrder").withArgs(2);
    await expect(raffle.connect(users[9]).replaceRaffleWinner(raffleId, 2, EXPIRED))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.EXPIRED, 2, order[1], order[4]);
    // no backup left for place 3: it becomes the creator's
    await expect(raffle.replaceRaffleWinner(raffleId, 3, EXPIRED))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.EXPIRED, 3, order[2], NO_INDEX);
    expect((await raffle.getRafflePlace(raffleId, 3)).status).eq(RETURNABLE);
  });

  // a backup knows its turn from the public seed; if it could choose which expired place to replace, it would take
  // the most valuable prize. The order is fixed: the place freed first, the same time by the place number
  it("Replacement order: the place freed first, the same time by the number; a refusal goes after the expired places", async function () {
    const f = await loadFixture(fixture);
    const { raffle, service, users } = f;
    const n = 7;
    const seed = 4242n;
    const { raffleId, entryDeadline } = await create(f, VOUCHER, newVouchers([usdt(55), usdt(25), usdt(10)]));
    const players = users.slice(1, 1 + n);
    await commit(f, raffleId, entryDeadline, players.map((u: any) => u.address));
    await fulfill(f, seed);
    const order = picks(seed, n, n); // first winners order[0..2], backups order[3..6]
    const replace = (place: number, reason: number, by: any = users[9]) => raffle.connect(by).replaceRaffleWinner(raffleId, place, reason);

    // a day in: the winner of place 2 refused; place 1 is waiting but its period runs, so it does not hold place 2
    await time.increase(DAY);
    await expect(replace(2, CONDITIONS, service))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.CONDITIONS, 2, order[1], order[3]);

    // the first winners' periods are over: places 1 and 3 together, place 1 first
    await time.increase(6 * DAY);
    await expect(replace(3, EXPIRED)).revertedWithCustomError(raffle, "RaffleReplaceOrder").withArgs(1);
    await expect(replace(1, EXPIRED))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.EXPIRED, 1, order[0], order[4]);
    // the new holder of place 1 refused at once: place 3 ran out earlier and goes first; place 2 (its period runs) does not hold it
    await expect(replace(1, CONDITIONS, service)).revertedWithCustomError(raffle, "RaffleReplaceOrder").withArgs(3);
    await expect(replace(3, EXPIRED))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.EXPIRED, 3, order[2], order[5]);
    await expect(replace(1, CONDITIONS, service))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.CONDITIONS, 1, order[4], order[6]);

    // the backup of place 2 had its own full period from the refusal; no backups left now
    await expect(replace(2, EXPIRED)).revertedWithCustomError(raffle, "RaffleNotExpired");
    await time.increase(DAY);
    await expect(replace(2, EXPIRED))
      .emit(raffle, "RaffleWinner").withArgs(raffleId, RaffleWinnerAction.EXPIRED, 2, order[3], NO_INDEX);
    // every prize stayed with its place
    for (const [place, value] of [[1, usdt(55)], [2, usdt(25)], [3, usdt(10)]] as [number, bigint][]) {
      expect((await raffle.getRafflePlace(raffleId, place)).voucherValue).eq(value);
    }
  });

  it("Fewer participants than places: everyone wins, the rest goes back to the creator; the campaign closes", async function () {
    const f = await loadFixture(fixture);
    const { raffle, gift, creator, gifts, users } = f;
    const { raffleId, players, tree, order } = await drawnGiftRaffle(f, 2);
    const id = (await raffle.getRaffle(raffleId)).creator;
    expect(await raffle.getActiveRaffles(id)).eq(1);
    expect((await raffle.getRafflePlace(raffleId, 3)).status).eq(RETURNABLE);
    await expect(raffle.connect(users[9]).reclaimRafflePrizes(raffleId, [3])).revertedWithCustomError(raffle, "RaffleNotCreator");
    await expect(raffle.connect(creator).reclaimRafflePrizes(raffleId, [1])).revertedWithCustomError(raffle, "RaffleNotReturnable");
    await expect(raffle.connect(creator).reclaimRafflePrizes(raffleId, [3]))
      .emit(raffle, "RafflePrize").withArgs(raffleId, RafflePrizeAction.RETURNED, 3, gifts[2], 0, 0, false);
    expect(await gift.ownerOf(gifts[2])).eq(creator.address);
    expect(await raffle.getPrizeLock(GIFT, gifts[2])).deep.eq([0n, 0n]);
    await expect(raffle.connect(creator).reclaimRafflePrizes(raffleId, [3])).revertedWithCustomError(raffle, "RaffleNotReturnable");

    await claim(f, players[order[0]], raffleId, 1, order[0], tree.proofs[order[0]]);
    await time.increase(7 * DAY);
    await expect(raffle.replaceRaffleWinner(raffleId, 2, EXPIRED)).emit(raffle, "RaffleEnded").withArgs(raffleId, RaffleEndReason.CLOSED);
    expect(await raffle.getActiveRaffles(id)).eq(0);
    await raffle.connect(creator).reclaimRafflePrizes(raffleId, [2]);
    expect((await raffle.getRafflePlace(raffleId, 2)).status).eq(RETURNED);
  });

  // ---- vouchers ----

  it("Gas: a raffle of 100 new vouchers, the most a campaign takes, fits the BSC transaction cap with room", async function () {
    const f = await loadFixture(fixture);
    const { raffle, testing, creator, config } = f;
    expect(config.maxPrizes).eq(100);
    await testing.setBalance(creator, usdt(1000), 0);
    const { tx } = await create(f, VOUCHER, newVouchers(Array(100).fill(usdt(5))));
    const gas = (await tx.wait())!.gasUsed;
    console.log(`      gas: createRaffle of 100 new vouchers ${gas}`);
    expect(gas).lt(13_500_000n); // 12.6 million when measured; the cap is 16 777 216
    await expect(create(f, VOUCHER, newVouchers(Array(101).fill(usdt(5))))).revertedWithCustomError(raffle, "RaffleWrongPrizes");
    // the setting cannot go over 100: a bigger campaign would not fit the cap
    await expect(raffle.setRaffleConfig({ ...config, maxPrizes: 101 })).revertedWithCustomError(raffle, "RaffleWrongConfig");
  });

  it("Voucher minimum 5 USDT for any new voucher", async function () {
    const f = await loadFixture(fixture);
    const { payment, raffle, creator, txFee } = f;
    await expect(payment.connect(creator).buyVoucher(usdt("4.99"), { value: txFee })).revertedWithCustomError(payment, "VoucherTooSmall");
    await payment.connect(creator).buyVoucher(usdt(5), { value: txFee });
    await expect(create(f, VOUCHER, newVouchers([usdt(10), usdt(4)]))).revertedWithCustomError(raffle, "VoucherTooSmall");
  });

  it("Mixed vouchers: existing ones and new ones from the main balance, values by place; locked from use", async function () {
    const f = await loadFixture(fixture);
    const { payment, raffle, resolver, marketing, voucher, view, creator, signer, users, txFee } = f;
    await payment.connect(creator).buyVoucher(usdt(20), { value: txFee }); // voucher 1
    const balance = (await view.getUser(creator)).balance;
    const prizes = [{ tokenId: 1n, voucherValue: 0n }, ...newVouchers([usdt(30), usdt(5)])];
    const { raffleId, tx } = await create(f, VOUCHER, prizes);
    await expect(tx).emit(raffle, "RafflePrize").withArgs(raffleId, RafflePrizeAction.LOCKED, 1, 1, usdt(20), 0, false)
      .and.emit(raffle, "RafflePrize").withArgs(raffleId, RafflePrizeAction.LOCKED, 2, 2, usdt(30), 0, true)
      .and.emit(raffle, "RafflePrize").withArgs(raffleId, RafflePrizeAction.LOCKED, 3, 3, usdt(5), 0, true);
    expect((await view.getUser(creator)).balance).eq(balance - usdt(35));
    expect(await voucher.ownerOf(3)).eq(creator.address);
    await expect(create(f, VOUCHER, [{ tokenId: 2n, voucherValue: usdt(5) }])).revertedWithCustomError(raffle, "RaffleWrongPrizes");

    const deadline = await signatureDeadline();
    const sig = await signVoucher(f.diamond, signer, creator.address, users[5].address, 2n, deadline);
    await expect(resolver.connect(creator).transferVoucher(users[5], 2, deadline, sig, { value: txFee }))
      .revertedWithCustomError(resolver, "PrizeReserved");
    const level1 = await f.parameters.getRegular(1);
    if ((await time.latest()) < level1.unlocksAfter) await time.increaseTo(level1.unlocksAfter);
    await f.testing.setBalance(creator, usdt(1000), 0);
    await expect(marketing.connect(creator).buyNFT(1, f.deployer, [2], { value: txFee }))
      .revertedWithCustomError(marketing, "PrizeReserved");
  });

  it("A voucher must last the raffle plus 30 days", async function () {
    const f = await loadFixture(fixture);
    const { payment, raffle, creator, txFee } = f;
    await payment.connect(creator).buyVoucher(usdt(20), { value: txFee }); // voucher 1
    // the raffle needs it until entry deadline (1 day) + 2 + 1 + 7 days, and 30 days more: 41 days left at least
    await time.increase(365 * DAY - 40 * DAY);
    await expect(create(f, VOUCHER, [{ tokenId: 1n, voucherValue: 0n }]))
      .revertedWithCustomError(raffle, "VoucherTooShort").withArgs(1);
  });

  it("A won voucher: claim without an account, first purchase under the creator, the remainder keeps its date", async function () {
    const f = await loadFixture(fixture);
    const { raffle, marketing, view, voucher, creator, users, txFee } = f;
    const { raffleId, entryDeadline } = await create(f, VOUCHER, newVouchers([usdt(100), usdt(10)]));
    const players = users.slice(10, 13);
    const tree = await commit(f, raffleId, entryDeadline, players.map((u: any) => u.address));
    const seed = 42n;
    const order = picks(seed, 3, 3);
    await fulfill(f, seed);
    const winner = players[order[0]];
    const tokenId = (await raffle.getRafflePlace(raffleId, 1)).tokenId;
    const created = (await view.getVoucher(tokenId)).timestamp;
    await expect(claim(f, winner, raffleId, 1, order[0], tree.proofs[order[0]]))
      .emit(raffle, "RafflePrizeClaimed").withArgs(raffleId, 1, order[0], winner.address, tokenId, usdt(100), false);
    expect(await voucher.ownerOf(tokenId)).eq(winner.address);

    const level1 = await f.parameters.getRegular(1);
    if ((await time.latest()) < level1.unlocksAfter) await time.increaseTo(level1.unlocksAfter);
    await marketing.connect(winner).buyNFT(1, creator, [tokenId], { value: txFee });
    expect(await view.getSponsor(winner)).eq(creator.address);
    const left = await view.getVoucher(tokenId);
    expect(left.value).eq(usdt(100) - level1.price);
    expect(left.timestamp).eq(created);
  });

  it("An expired voucher left in a raffle: burned only when nobody can win it, the place closes", async function () {
    const f = await loadFixture(fixture);
    const { raffle, serviceFacet, service, creator } = f;
    const { raffleId, entryDeadline } = await create(f, VOUCHER, newVouchers([usdt(10)]));
    const players = f.users.slice(1, 3).map((u: any) => u.address);
    await commit(f, raffleId, entryDeadline, players);
    await fulfill(f, 5n);
    await time.increase(366 * DAY);
    await expect(serviceFacet.connect(service).burnVoucher(1)).revertedWithCustomError(serviceFacet, "PrizeReserved");
    await raffle.replaceRaffleWinner(raffleId, 1, EXPIRED); // past the voucher margin, no backup fits
    expect((await raffle.getRafflePlace(raffleId, 1)).status).eq(RETURNABLE);
    await expect(serviceFacet.connect(service).burnVoucher(1)).emit(serviceFacet, "RafflePrize").withArgs(raffleId, RafflePrizeAction.BURNED, 1, 1, 0, 0, false);
    expect((await raffle.getRafflePlace(raffleId, 1)).status).eq(BURNED);
    await expect(raffle.connect(creator).reclaimRafflePrizes(raffleId, [1])).revertedWithCustomError(raffle, "RaffleNotReturnable");
  });

  // ---- periods, cancellation, VRF ----

  it("Commit window: not before the entry deadline, not after commitGrace; then anyone cancels", async function () {
    const f = await loadFixture(fixture);
    const { raffle, service, creator, gifts, price } = f;
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 2)));
    const tree = participantTree(raffleId, [f.users[1].address]);
    await expect(raffle.connect(service).commitRaffle(raffleId, tree.root, 1, "", { value: price }))
      .revertedWithCustomError(raffle, "RaffleTooEarly");
    await expect(raffle.cancelRaffle(raffleId)).revertedWithCustomError(raffle, "RaffleTooEarly");
    await time.increaseTo(entryDeadline + 2 * DAY + 1);
    await expect(raffle.connect(service).commitRaffle(raffleId, tree.root, 1, "", { value: price }))
      .revertedWithCustomError(raffle, "RaffleTooLate");
    await expect(raffle.connect(f.users[9]).cancelRaffle(raffleId)).emit(raffle, "RaffleEnded").withArgs(raffleId, RaffleEndReason.COMMIT_TIMEOUT);
    expect((await raffle.getRafflePlace(raffleId, 2)).status).eq(RETURNABLE);
    await raffle.connect(creator).reclaimRafflePrizes(raffleId, [1, 2]);
    expect(await raffle.getPrizeLock(GIFT, gifts[0])).deep.eq([0n, 0n]);
  });

  it("No participants: commit cancels at once and returns the whole payment", async function () {
    const f = await loadFixture(fixture);
    const { raffle, service, gifts, price } = f;
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 1)));
    await time.increaseTo(entryDeadline);
    const tx = raffle.connect(service).commitRaffle(raffleId, ZeroHash, 0, "", { value: price });
    await expect(tx).changeEtherBalance(service, 0);
    await expect(tx).emit(raffle, "RaffleEnded").withArgs(raffleId, RaffleEndReason.NO_PARTICIPANTS);
  });

  it("VRF: exact price or more, the answer only from the wrapper, no answer in time — cancel, a late answer ignored", async function () {
    const f = await loadFixture(fixture);
    const { raffle, wrapper, service, gifts, price, users } = f;
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 1)));
    await time.increaseTo(entryDeadline);
    const tree = participantTree(raffleId, [users[1].address, users[2].address]);
    await expect(raffle.connect(service).commitRaffle(raffleId, tree.root, 2, "", { value: price - 1n }))
      .revertedWithCustomError(raffle, "RaffleFeeTooLow").withArgs(price);
    await raffle.connect(service).commitRaffle(raffleId, tree.root, 2, "", { value: price });
    await expect(raffle.connect(users[9]).rawFulfillRandomWords(1, [5]))
      .revertedWithCustomError(raffle, "OnlyVRFWrapper").withArgs(users[9].address);
    // the wrapper cannot change while the request waits
    await expect(raffle.setRaffleConfig({ ...f.config, vrfWrapper: users[9].address })).revertedWithCustomError(raffle, "RaffleWrongConfig");
    await expect(raffle.cancelRaffle(raffleId)).revertedWithCustomError(raffle, "RaffleTooEarly");
    await time.increase(DAY + 1);
    await expect(raffle.cancelRaffle(raffleId)).emit(raffle, "RaffleEnded").withArgs(raffleId, RaffleEndReason.VRF_TIMEOUT);
    expect((await raffle.getRafflesState()).pendingRequests).eq(0);
    await expect(wrapper.fulfill(1, 5)).emit(wrapper, "Fulfilled");
    expect((await raffle.getRaffle(raffleId)).status).eq(CANCELLED);
    await raffle.setRaffleConfig({ ...f.config, vrfWrapper: users[9].address });
  });

  it("VRF: an answer in the last second of vrfTimeout is taken, a later one cancels the campaign", async function () {
    const f = await loadFixture(fixture);
    const { raffle, wrapper, creator, gifts, users, config } = f;
    // the last second: the number is used
    const first = await create(f, GIFT, giftPrizes(gifts.slice(0, 1)));
    await commit(f, first.raffleId, first.entryDeadline, [users[1].address, users[2].address]);
    const committed = (await raffle.getRaffle(first.raffleId)).committedEff;
    await time.setNextBlockTimestamp(committed + BigInt(DAY));
    await expect(fulfill(f, 5n)).emit(raffle, "RaffleRandomness");
    expect((await raffle.getRaffle(first.raffleId)).status).eq(DRAWN);

    // a second later: the campaign is cancelled in the answer itself, the number is not used, the prizes go back
    const late = await create(f, GIFT, giftPrizes(gifts.slice(1, 2)));
    await commit(f, late.raffleId, late.entryDeadline, [users[1].address, users[2].address]);
    const lateCommitted = (await raffle.getRaffle(late.raffleId)).committedEff;
    await time.setNextBlockTimestamp(lateCommitted + BigInt(DAY) + 1n);
    const tx = fulfill(f, 5n);
    await expect(tx).emit(raffle, "RaffleEnded").withArgs(late.raffleId, RaffleEndReason.VRF_TIMEOUT);
    await expect(tx).not.emit(raffle, "RaffleRandomness");
    const answered = await (await tx).wait();
    const done = wrapper.interface.parseLog(answered!.logs.find((l: any) => l.address === wrapper.target)!)!;
    expect(done.args.success).eq(true);
    expect(done.args.gasUsed).lt(BigInt(config.callbackGasLimit));
    expect((await raffle.getRaffle(late.raffleId)).status).eq(CANCELLED);
    expect((await raffle.getRafflesState()).pendingRequests).eq(0);
    await expect(raffle.cancelRaffle(late.raffleId)).revertedWithCustomError(raffle, "RaffleWrongStatus");
    expect((await raffle.getRafflePlace(late.raffleId, 1)).status).eq(RETURNABLE);
    await raffle.connect(creator).reclaimRafflePrizes(late.raffleId, [1]);
    expect(await raffle.getPrizeLock(GIFT, gifts[1])).deep.eq([0n, 0n]);
  });

  it("A VRF answer without a number: the campaign waits for vrfTimeout and is cancelled, the prizes go back", async function () {
    const f = await loadFixture(fixture);
    const { raffle, wrapper, creator, gifts, users } = f;
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 1)));
    await commit(f, raffleId, entryDeadline, [users[1].address, users[2].address]);
    await expect(wrapper.fulfillWords(await wrapper.lastRequestId(), [])).not.emit(raffle, "RaffleRandomness");
    expect((await raffle.getRaffle(raffleId)).status).eq(COMMITTED);
    expect((await raffle.getRafflesState()).pendingRequests).eq(0);
    await time.increase(DAY + 1);
    await expect(raffle.cancelRaffle(raffleId)).emit(raffle, "RaffleEnded").withArgs(raffleId, RaffleEndReason.VRF_TIMEOUT);
    expect((await raffle.getRafflesState()).pendingRequests).eq(0);
    await raffle.connect(creator).reclaimRafflePrizes(raffleId, [1]);
    expect(await raffle.getPrizeLock(GIFT, gifts[0])).deep.eq([0n, 0n]);
  });

  it("A failed VRF callback is not repeated: the campaign waits for vrfTimeout and is cancelled", async function () {
    const f = await loadFixture(fixture);
    const { raffle, wrapper, gifts, users } = f;
    await raffle.setRaffleConfig({ ...f.config, callbackGasLimit: 10_000 });
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 1)));
    await commit(f, raffleId, entryDeadline, [users[1].address, users[2].address]);
    await expect(fulfill(f, 9n)).emit(wrapper, "Fulfilled").withArgs(1, false, (g: bigint) => g > 0n);
    expect((await raffle.getRaffle(raffleId)).status).eq(COMMITTED);
    await time.increase(DAY + 1);
    await raffle.cancelRaffle(raffleId);
    expect((await raffle.getRaffle(raffleId)).status).eq(CANCELLED);
  });

  it("Pause: every action stops but the VRF answer; the pause does not count in the claim period", async function () {
    const f = await loadFixture(fixture);
    const { raffle, admin, users, gifts } = f;
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 1)));
    const players = users.slice(1, 3);
    const tree = await commit(f, raffleId, entryDeadline, players.map((u: any) => u.address));
    await expect(raffle.connect(users[9]).pauseRaffles()).revertedWithCustomError(raffle, "MissingRole");
    await raffle.connect(admin).pauseRaffles();
    await fulfill(f, 3n); // still answered
    expect((await raffle.getRaffle(raffleId)).status).eq(DRAWN);
    await expect(create(f, GIFT, giftPrizes(gifts.slice(1, 2)))).revertedWithCustomError(raffle, "RafflesPaused");
    const order = picks(3n, 2, 2);
    const winner = players[order[0]];
    await expect(claim(f, winner, raffleId, 1, order[0], tree.proofs[order[0]])).revertedWithCustomError(raffle, "RafflesPaused");
    await time.increase(3 * DAY);
    await raffle.connect(admin).unpauseRaffles();
    // 8 days after the answer: past 7 days, but 3 of them were a pause
    await time.increase(5 * DAY);
    const until = (await raffle.getRafflePlace(raffleId, 1)).claimUntil;
    expect(until).gt(BigInt(await time.latest()));
    await claim(f, winner, raffleId, 1, order[0], tree.proofs[order[0]]);
  });

  // ---- limits and settings ----

  it("Limits: prizes per campaign, campaigns in progress per creator; an account is needed to create", async function () {
    const f = await loadFixture(fixture);
    const { raffle, gifts, service, users } = f;
    await raffle.setRaffleConfig({ ...f.config, maxPrizes: 2, maxActive: 1 });
    await expect(create(f, GIFT, giftPrizes(gifts.slice(0, 3)))).revertedWithCustomError(raffle, "RaffleWrongPrizes");
    const { raffleId, entryDeadline } = await create(f, GIFT, giftPrizes(gifts.slice(0, 2)));
    await expect(create(f, GIFT, giftPrizes(gifts.slice(2, 3)))).revertedWithCustomError(raffle, "RaffleTooManyActive");
    await time.increaseTo(entryDeadline);
    await raffle.connect(service).commitRaffle(raffleId, ZeroHash, 0, "");
    await create(f, GIFT, giftPrizes(gifts.slice(2, 3))); // the cancelled one no longer counts
    await expect(create(f, GIFT, giftPrizes(gifts.slice(3, 4)), users[7])).revertedWithCustomError(raffle, "UserNotExists");
  });

  it("Settings: the secured role only, the claim period within 7–14 days", async function () {
    const f = await loadFixture(fixture);
    const { raffle, users } = f;
    await expect(raffle.connect(users[9]).setRaffleConfig(f.config)).revertedWithCustomError(raffle, "MissingRole");
    await expect(raffle.setRaffleConfig({ ...f.config, claimPeriod: 6 * DAY })).revertedWithCustomError(raffle, "RaffleWrongConfig");
    await expect(raffle.setRaffleConfig({ ...f.config, claimPeriod: 15 * DAY })).revertedWithCustomError(raffle, "RaffleWrongConfig");
    await raffle.setRaffleConfig({ ...f.config, claimPeriod: 14 * DAY });
    expect((await raffle.getRaffleConfig()).claimPeriod).eq(14 * DAY);
  });

  it("The creator signature: the backend signs the exact prizes, deadline and rules", async function () {
    const f = await loadFixture(fixture);
    const { raffle, creator, gifts } = f;
    const entryDeadline = (await time.latest()) + DAY;
    const deadline = await signatureDeadline();
    const rulesHash = keccak256(toUtf8Bytes("rules"));
    const signature = await signCreate(f, creator.address, GIFT, giftPrizes([gifts[0]]), entryDeadline, rulesHash, deadline);
    await expect(raffle.connect(creator).createRaffle({ prizeType: GIFT, prizes: giftPrizes([gifts[1]]), entryDeadline, rulesHash }, deadline, signature))
      .revertedWithCustomError(raffle, "WrongSignature");
    await expect(raffle.connect(creator).createRaffle({ prizeType: GIFT, prizes: giftPrizes([gifts[0]]), entryDeadline, rulesHash: ZeroHash }, deadline, signature))
      .revertedWithCustomError(raffle, "WrongSignature");
    await raffle.connect(creator).createRaffle({ prizeType: GIFT, prizes: giftPrizes([gifts[0]]), entryDeadline, rulesHash }, deadline, signature);
    expect((await raffle.getRaffle(1)).status).eq(OPEN);
  });
});
