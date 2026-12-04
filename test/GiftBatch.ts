import { impersonateAccount, loadFixture, setBalance } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers, network } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { signatureDeadline } from "./utils/testHelpers";
import { ParameterField } from "./utils/testTypes";

// sendGiftBatch: several gifts of the caller to several recipients, {to: [tokenIds]}, by one backend signature over
// the whole list; every gift checked and paid as in giftNFT, txFee once, any failed check reverts the whole batch

const GIFT_LEVEL = 2;
const GIFT_ACTION = 6; // LibTypes.Action.GIFT

type Gift = { to: string; tokenIds: bigint[] };

describe("sendGiftBatch", function () {
  async function fixture() {
    const f = await deployFixture();
    const { adminFacet, admin, testing, deployer, gift, users, parameters } = f;
    const daoAddress = await f.dao.getAddress();
    await impersonateAccount(daoAddress);
    await setBalance(daoAddress, parseEther("1"));
    const dao = await ethers.getSigner(daoAddress);
    // the transfer price is 0 in the fixture; a hold limit of 3 gifts
    await parameters.connect(dao).applyParameterUpdates([
      { field: ParameterField.GiftPrice, index: 0, value: parseEther("5") },
      { field: ParameterField.GiftHoldLimit, index: 0, value: 3 },
    ]);
    const owner = users[0];
    await testing.registerUser(owner, deployer);
    const before = await gift.getNextTokenId();
    await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: owner, amount: 6 }] }]);
    const ids = Array.from({ length: 6 }, (_, i) => before + 2n * BigInt(i)); // GiftNFT ids go by 2
    const price = await parameters.getParameter(ParameterField.GiftPrice, 0);
    await testing.setBalance(owner, price * 100n, 0);
    return { ...f, owner, ids, price, daoSigner: dao };
  }

  /// the backend signature of a batch: the caller, every recipient with its token ids in order, the deadline
  async function sign(f: any, sender: string, gifts: Gift[], deadline: bigint) {
    const domain = { name: "Marketing", version: "1", chainId: network.config.chainId, verifyingContract: await f.resolver.getAddress() };
    const types = {
      GiftBatch: [
        { name: "sender", type: "address" },
        { name: "gifts", type: "GiftTransfer[]" },
        { name: "deadline", type: "uint256" },
      ],
      GiftTransfer: [
        { name: "to", type: "address" },
        { name: "tokenIds", type: "uint256[]" },
      ],
    };
    return f.signer.signTypedData(domain, types, { sender, gifts, deadline });
  }

  async function send(f: any, from: any, gifts: Gift[]) {
    const deadline = await signatureDeadline();
    const signature = await sign(f, await from.getAddress(), gifts, deadline);
    return f.resolver.connect(from).sendGiftBatch(gifts, deadline, signature, { value: f.txFee });
  }

  it("Sends every gift to its recipient, GiftPrice for each gift in one balance change, txFee once", async function () {
    const f = await loadFixture(fixture);
    const { gift, owner, ids, price, users, view, marketing, holder, txFee } = f;
    const gifts = [
      { to: users[1].address, tokenIds: [ids[0], ids[1]] },
      { to: users[2].address, tokenIds: [ids[2]] },
      { to: users[3].address, tokenIds: [ids[3], ids[4]] },
    ];
    const balance = (await view.getUser(owner)).balance;
    const reserve = await view.getTokenReserveBalance();
    const tx = send(f, owner, gifts);
    await expect(tx).changeEtherBalances([owner, holder], [-txFee, txFee]);
    await expect(tx).emit(marketing, "BalanceUpdated");
    const owners = await Promise.all(ids.slice(0, 5).map((id: bigint) => gift.ownerOf(id)));
    expect(owners).deep.eq([users[1].address, users[1].address, users[2].address, users[3].address, users[3].address]);
    expect(await gift.ownerOf(ids[5])).eq(owner.address);
    expect((await view.getUser(owner)).balance).eq(balance - price * 5n);
    expect(await view.getTokenReserveBalance()).eq(reserve + price * 5n);
    const logs = (await (await tx).wait()).logs.map((l: any) => marketing.interface.parseLog(l)).filter((l: any) => l?.name === "BalanceUpdated");
    expect(logs.length).eq(1);
    expect(logs[0].args.action).eq(GIFT_ACTION);
  });

  it("The signature covers the caller, the list and the deadline: another caller, recipient, id or order is WrongSignature", async function () {
    const f = await loadFixture(fixture);
    const { resolver, owner, ids, users, txFee } = f;
    const gifts = [
      { to: users[1].address, tokenIds: [ids[0], ids[1]] },
      { to: users[2].address, tokenIds: [ids[2]] },
    ];
    const deadline = await signatureDeadline();
    const signature = await sign(f, owner.address, gifts, deadline);
    const variants: Gift[][] = [
      [{ to: users[4].address, tokenIds: [ids[0], ids[1]] }, gifts[1]], // another recipient
      [{ to: users[1].address, tokenIds: [ids[1], ids[0]] }, gifts[1]], // ids in another order
      [{ to: users[1].address, tokenIds: [ids[0]] }, gifts[1]], // one id less
      [gifts[1], gifts[0]], // recipients in another order
      [gifts[0]], // one recipient less
    ];
    for (const v of variants) {
      await expect(resolver.connect(owner).sendGiftBatch(v, deadline, signature, { value: txFee })).revertedWithCustomError(resolver, "WrongSignature");
    }
    await expect(resolver.connect(owner).sendGiftBatch(gifts, deadline + 1n, signature, { value: txFee })).revertedWithCustomError(resolver, "WrongSignature");
    await expect(resolver.connect(users[1]).sendGiftBatch(gifts, deadline, signature, { value: txFee })).revertedWithCustomError(resolver, "WrongSignature");
    await resolver.connect(owner).sendGiftBatch(gifts, deadline, signature, { value: txFee });
    await expect(resolver.connect(owner).sendGiftBatch(gifts, deadline, signature, { value: txFee })).revertedWithCustomError(resolver, "SignatureReplay");
  });

  it("Any gift that cannot go reverts the whole batch: not the caller's, the same id twice, activated, over the hold limit, no money, empty", async function () {
    const f = await loadFixture(fixture);
    const { resolver, gift, adminFacet, admin, testing, deployer, parameters, owner, ids, price, users } = f;
    // a gift of somebody else
    await testing.registerUser(users[5], deployer);
    const foreign = await gift.getNextTokenId();
    await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: users[5], amount: 1 }] }]);
    await expect(send(f, owner, [{ to: users[1].address, tokenIds: [ids[0], foreign] }])).revertedWithCustomError(resolver, "NotAnOwner");
    await expect(send(f, owner, [{ to: users[1].address, tokenIds: [ids[0]] }, { to: users[2].address, tokenIds: [ids[0]] }])).revertedWithCustomError(resolver, "NotAnOwner");
    expect(await gift.ownerOf(ids[0])).eq(owner.address);

    // over the hold limit: the gifts of this batch count
    expect(await parameters.getParameter(ParameterField.GiftHoldLimit, 0)).eq(3n);
    await expect(send(f, owner, [{ to: users[1].address, tokenIds: ids.slice(0, 2) }, { to: users[1].address, tokenIds: ids.slice(2, 4) }])).revertedWithCustomError(resolver, "TooManyGifts");
    await send(f, owner, [{ to: users[1].address, tokenIds: ids.slice(0, 2) }, { to: users[1].address, tokenIds: [ids[2]] }]);
    expect(await gift.balanceOf(users[1])).eq(3n);

    // no money for every gift
    await testing.setBalance(owner, price * 2n - 1n, 0);
    await expect(send(f, owner, [{ to: users[1].address, tokenIds: [ids[3]] }, { to: users[2].address, tokenIds: [ids[4]] }])).revertedWithCustomError(resolver, "NotEnoughBalance");
    await testing.setBalance(owner, price * 100n, 0);

    // empty
    await expect(send(f, owner, [])).revertedWithCustomError(resolver, "ZeroValue");
    await expect(send(f, owner, [{ to: users[1].address, tokenIds: [] }])).revertedWithCustomError(resolver, "ZeroValue");

    // an activated gift: its owner registers by the activation, so a fresh wallet with two gifts
    const activator = users[6];
    const first = await gift.getNextTokenId();
    await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: activator, amount: 2 }] }]);
    await resolver.connect(activator).activateGift(first + 2n, deployer, { value: f.txFee });
    await testing.setBalance(activator, price * 10n, 0);
    await expect(send(f, activator, [{ to: users[2].address, tokenIds: [first, first + 2n] }])).revertedWithCustomError(resolver, "GiftActive");
    await send(f, activator, [{ to: users[2].address, tokenIds: [first] }]);
    expect(await gift.ownerOf(first)).eq(users[2].address);
  });

  // NFTs of different types are gifts of different levels: a batch takes any mix of them
  it("Gifts of different levels in one batch, each to its recipient", async function () {
    const f = await loadFixture(fixture);
    const { gift, adminFacet, admin, view, owner, ids, users } = f;
    const first = await gift.getNextTokenId();
    await adminFacet.connect(admin).mintGiftNFT([
      { level: 1, recipients: [{ recipient: owner, amount: 1 }] },
      { level: 3, recipients: [{ recipient: owner, amount: 1 }] },
    ]);
    const [level1, level3] = [first, first + 2n];
    const levels = async (tokenIds: bigint[]) => Promise.all(tokenIds.map(async (id) => (await view.getRegisteredToken(id)).level));
    expect(await levels([ids[0], level1, level3, ids[1]])).deep.eq([BigInt(GIFT_LEVEL), 1n, 3n, BigInt(GIFT_LEVEL)]);

    await send(f, owner, [
      { to: users[1].address, tokenIds: [ids[0], level1] },
      { to: users[2].address, tokenIds: [level3, ids[1]] },
    ]);
    expect(await Promise.all([ids[0], level1, level3, ids[1]].map((id: bigint) => gift.ownerOf(id)))).deep.eq([
      users[1].address,
      users[1].address,
      users[2].address,
      users[2].address,
    ]);
    // the level goes with the gift
    expect(await levels([ids[0], level1, level3, ids[1]])).deep.eq([BigInt(GIFT_LEVEL), 1n, 3n, BigInt(GIFT_LEVEL)]);
  });

  // The batch size by gas. One BSC transaction takes at most 16 777 216 gas (2^24, since the Mendel hard
  // fork); the worst case is every gift to a new address: a cold account and its gift balance from 0 to 1
  it("Gas: the batch size that fits a BSC transaction", async function () {
    const f = await loadFixture(fixture);
    const { gift, adminFacet, admin, parameters, testing, owner, price, daoSigner } = f;
    const CAP = 16_777_216n;
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.GiftHoldLimit, index: 0, value: 400 }]);
    const mint = async (amount: number) => {
      const first = await gift.getNextTokenId();
      await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: owner, amount }] }]);
      return Array.from({ length: amount }, (_, i) => first + 2n * BigInt(i));
    };
    await testing.setBalance(owner, price * 1000n, 0);
    const fresh = () => ethers.Wallet.createRandom().address;
    const gasOf = async (gifts: Gift[]) => (await (await send(f, owner, gifts)).wait())!.gasUsed;

    // the gas of a gift from two batch sizes (the node of the test runs out of memory on batches of hundreds)
    const spread: Record<number, bigint> = {}; // every gift to its own new address
    const same: Record<number, bigint> = {}; // all to one new address
    for (const n of [20, 40]) {
      spread[n] = await gasOf((await mint(n)).map((id) => ({ to: fresh(), tokenIds: [id] })));
      same[n] = await gasOf([{ to: fresh(), tokenIds: await mint(n) }]);
    }
    const fits = (gas: Record<number, bigint>) => {
      const perGift = (gas[40] - gas[20]) / 20n;
      return [perGift, (CAP - (gas[20] - perGift * 20n)) / perGift];
    };
    const [perNew, fitNew] = fits(spread);
    const [perSame, fitSame] = fits(same);
    console.log(
      `      gas: a gift to a new address ~${perNew}, ~${fitNew} such gifts fit 2^24; ` +
        `to the same address ~${perSame}, ~${fitSame} fit`,
    );
    expect(fitNew).gte(250n);
    expect(fitSame).gte(400n); // to one address the hold limit (400 at most) binds before the gas
  });

  it("A banned caller cannot send, a wrong txFee is WrongValue", async function () {
    const f = await loadFixture(fixture);
    const { resolver, daoFacet, owner, ids, users } = f;
    const gifts = [{ to: users[1].address, tokenIds: [ids[0]] }];
    const deadline = await signatureDeadline();
    const signature = await sign(f, owner.address, gifts, deadline);
    await expect(resolver.connect(owner).sendGiftBatch(gifts, deadline, signature, { value: 0 })).revertedWithCustomError(resolver, "WrongValue");
    await daoFacet.connect(f.daoSigner).setBanStatus(owner, true);
    await expect(resolver.connect(owner).sendGiftBatch(gifts, deadline, signature, { value: f.txFee })).revertedWithCustomError(resolver, "UserBanned");
  });
});
