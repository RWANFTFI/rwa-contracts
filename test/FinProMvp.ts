import {
  time,
  loadFixture,
  mine,
  impersonateAccount,
  setBalance,
  setStorageAt,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { expect } from "chai";
import { ethers, network, upgrades } from "hardhat";
import { deployFixture } from "./utils/deployFixture";
import { AddressKind, ParameterField, PaymentKind, UserFlag } from "./utils/testTypes";
import {
  getSelectors,
  signFinClaim,
  signFinCoreDeposit,
  signFinCoreJoinV2,
  signFinLedgerAutoCompound,
  signFinLedgerPassiveCompound,
  signFinLedgerPassiveReinvest,
  signFinLedgerPassiveWithdraw,
  signFinLedgerRefund,
  signFinLedgerReinvest,
  signFinLedgerWithdraw,
  switchAdminContract,
} from "./utils/testHelpers";
import { deployFinTree } from "./FinTree";

const LEVEL = 4;
const GIFT_LEVEL = 3;
const e18 = (n: number | string) => ethers.parseEther(String(n));
const USER_CAP = e18(1000);
const TOTAL_CAP = e18(5000);
const FINCORE = 2;
const DAY = 24 * 3600;

const Status = { NONE: 0, PENDING: 1, FUNDED: 2, CLAIMED: 3, EXPIRED: 4 };
const Position = { OPEN: 0, CLOSED: 1, REFUNDED: 2 };
const Kind = { MARKETING: 0, PASSIVE: 1, BODY: 2 };

// launch values in bps: Direct 5%, 20 levels = 38%, depth tiers, FinCore 250% + 50%
const LEVELS = [0, 100, ...Array(8).fill(200), ...Array(5).fill(300), 200, 200, 100, 50, 50];
const TIERS = [
  [100, 2],
  [300, 4],
  [1000, 6],
  [2000, 8],
  [4000, 10],
  [10000, 12],
  [20000, 14],
  [50000, 16],
  [75000, 18],
  [100000, 20],
].map(([minDeposit, depth]) => ({ minDeposit: e18(minDeposit), depth }));
const PRODUCTS = [{ productId: FINCORE, name: "FinCore", baseCap: 25000, marketingBonus: 5000 }];

const ENTRIES_TYPE = "tuple(uint64 userId,uint256 maximumCredit,tuple(uint32 productId,uint256 weight)[] products)[]";
const COMPOUND_ENTRIES_TYPE = "tuple(uint64 userId,uint256 positionId,uint256 amount)[]";

async function deployProxy(name: string, initArgs: unknown[]): Promise<any> {
  const factory = await ethers.getContractFactory(name);
  const proxy = await upgrades.deployProxy(factory, initArgs);
  await proxy.waitForDeployment();
  return ethers.getContractAt(name, await proxy.getAddress());
}

async function mvpFixture() {
  const base = await loadFixture(deployFixture);
  const { deployer, admin, signer, adminContract, view, parameters, testing, marketing, resolver, adminFacet, gift, users, txFee, usdt } =
    base;
  const [, , , , , , other, multisig, relayer] = await ethers.getSigners();

  await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter);
  await mine();

  const diamond = await view.getAddress();

  // the FinPro facet goes into the diamond like any other facet
  const facet = await ethers.deployContract("FinProFacet");
  const cut = await ethers.getContractAt("IDiamondCut", diamond);
  await cut.diamondCut(
    [{ facetAddress: facet.target, action: 0, functionSelectors: getSelectors(facet.interface) }],
    ethers.ZeroAddress,
    "0x"
  );
  const finPro = await ethers.getContractAt("FinProFacet", diamond);

  const params = await deployProxy("FinParams", [diamond, 500, LEVELS, TIERS, admin.address, PRODUCTS]);
  const ledger = await deployProxy("FinLedger", [diamond, USER_CAP, TOTAL_CAP]);
  await finPro.setFinProLedger(ledger);
  const claim = await deployProxy("FinClaim", [diamond, usdt.target, ledger.target]);
  const tree = await deployFinTree(diamond, deployer.address, deployer.address);
  const invest = await deployProxy("FinCoreInvestV2", [
    diamond,
    tree.target,
    usdt.target,
    params.target,
    ledger.target,
    FINCORE,
  ]);
  await tree.transferWriter(invest);

  await adminContract.grantRole(await invest.FINCORE_SIGNER_ROLE(), signer);
  await adminContract.grantRole(await ledger.FINPRO_SIGNER_ROLE(), signer);
  await adminContract.grantRole(await invest.FINCORE_ADMIN_ROLE(), multisig);
  await adminContract.grantRole(await ledger.FINPRO_ADMIN_ROLE(), multisig);
  await adminContract.grantRole(await ledger.FINPRO_RELAYER_ROLE(), relayer);
  await ledger.connect(multisig).setClaim(claim);
  await ledger.connect(multisig).setProductContract(FINCORE, invest);
  // the diamond sends money from the balances to FinCore
  await finPro.setFinProProduct(FINCORE, invest);
  await usdt.mint(multisig, e18(1000000));
  await usdt.connect(multisig).approve(claim, ethers.MaxUint256);

  // users[0], users[3] regular NFT, users[1] gift NFT, users[2] in the diamond without an NFT
  const nft = await parameters.getRegular(LEVEL);
  for (const user of [users[0], users[3]]) {
    await testing.registerUser(user, deployer);
    await testing.setBalance(user, nft.price, 0);
    await marketing.connect(user).buyNFT(LEVEL, deployer, [], { value: txFee });
  }
  const tokenId = await gift.getNextTokenId();
  await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: users[1], amount: 1 }] }]);
  await resolver.connect(users[1]).activateGift(tokenId, deployer, { value: txFee });
  await testing.registerUser(users[2], deployer);
  for (const user of users.slice(0, 4)) await usdt.connect(user).approve(invest, ethers.MaxUint256);
  // NFT holders agree that FinPro spends their limit
  for (const user of [users[0], users[1], users[3]]) await finPro.connect(user).approveFinPro();

  const id = (user: any): Promise<bigint> => view.getUserIdByAddress(user);
  return { ...base, other, multisig, relayer, finPro, tree, invest, ledger, claim, params, id };
}

type Fixture = Awaited<ReturnType<typeof mvpFixture>>;

async function deadline() {
  return BigInt((await time.latest()) + 3600);
}

async function asDAO(dao: any) {
  await impersonateAccount(await dao.getAddress());
  await setBalance(await dao.getAddress(), e18(1));
  return ethers.getSigner(await dao.getAddress());
}

function row(userId: bigint | number, maximumCredit: bigint, productId = FINCORE) {
  return { userId, maximumCredit, products: [{ productId, weight: maximumCredit }] };
}

function record(f: Fixture, rows: ReturnType<typeof row>[], name: string) {
  return f.ledger.connect(f.relayer).recordBatch(rows, ethers.id(name));
}

async function deposit(f: Fixture, user: any, positionId: bigint, amount: bigint, sponsor: string) {
  const d = await deadline();
  const signature = await signFinCoreDeposit(await f.invest.getAddress(), f.signer, user.address, positionId, amount, sponsor, d);
  return f.invest.connect(user).deposit(positionId, amount, sponsor, d, signature);
}

/// the backend signature of a deposit from the balance, in the domain of the diamond
async function signFinProDeposit(
  f: Fixture,
  signer: any,
  sender: string,
  productId: number,
  positionId: bigint,
  amount: bigint,
  sponsor: string,
  d: bigint
) {
  const domain = { name: "Marketing", version: "1", chainId: network.config.chainId, verifyingContract: await f.view.getAddress() };
  const types = {
    FinProDeposit: [
      { name: "sender", type: "address" },
      { name: "productId", type: "uint32" },
      { name: "positionId", type: "uint256" },
      { name: "amount", type: "uint256" },
      { name: "sponsor", type: "address" },
      { name: "deadline", type: "uint256" },
    ],
  };
  return signer.signTypedData(domain, types, { sender, productId, positionId, amount, sponsor, deadline: d });
}

async function depositFromBalance(
  f: Fixture,
  user: any,
  positionId: bigint,
  amount: bigint,
  sponsor: string,
  productId = FINCORE
) {
  const d = await deadline();
  const signature = await signFinProDeposit(f, f.signer, user.address, productId, positionId, amount, sponsor, d);
  return f.finPro.connect(user).depositToFinPro(productId, positionId, amount, sponsor, d, signature, { value: f.txFee });
}

async function reinvest(f: Fixture, user: any, positionId: bigint, amount: bigint, productId = FINCORE) {
  const d = await deadline();
  const signature = await signFinLedgerReinvest(
    await f.ledger.getAddress(),
    f.signer,
    user.address,
    productId,
    positionId,
    amount,
    d
  );
  return f.ledger.connect(user).reinvest(productId, positionId, amount, d, signature);
}

async function setAutoCompound(f: Fixture, user: any, enabled: boolean) {
  const d = await deadline();
  const signature = await signFinLedgerAutoCompound(await f.ledger.getAddress(), f.signer, user.address, FINCORE, enabled, d);
  return f.ledger.connect(user).setAutoCompound(FINCORE, enabled, d, signature);
}

async function requestWithdraw(f: Fixture, user: any, amount: bigint) {
  const d = await deadline();
  const signature = await signFinLedgerWithdraw(await f.ledger.getAddress(), f.signer, user.address, FINCORE, amount, d);
  return f.ledger.connect(user).requestWithdraw(FINCORE, amount, d, signature);
}

async function requestPassiveWithdraw(f: Fixture, user: any, amount: bigint, expectedUsed: bigint) {
  const d = await deadline();
  const signature = await signFinLedgerPassiveWithdraw(
    await f.ledger.getAddress(),
    f.signer,
    user.address,
    await f.id(user),
    FINCORE,
    amount,
    expectedUsed,
    d
  );
  return f.ledger.connect(user).requestPassiveWithdraw(FINCORE, amount, expectedUsed, d, signature);
}

async function reinvestPassive(f: Fixture, user: any, positionId: bigint, amount: bigint, expectedUsed: bigint) {
  const d = await deadline();
  const signature = await signFinLedgerPassiveReinvest(
    await f.ledger.getAddress(),
    f.signer,
    user.address,
    await f.id(user),
    FINCORE,
    positionId,
    amount,
    expectedUsed,
    d
  );
  return f.ledger.connect(user).reinvestPassive(FINCORE, positionId, amount, expectedUsed, d, signature);
}

async function setPassiveCompound(f: Fixture, user: any, percent: number, productId = FINCORE) {
  const d = await deadline();
  const signature = await signFinLedgerPassiveCompound(await f.ledger.getAddress(), f.signer, user.address, productId, percent, d);
  return f.ledger.connect(user).setPassiveCompound(productId, percent, d, signature);
}

async function requestRefund(f: Fixture, user: any, positionId: bigint, amount: bigint) {
  const d = await deadline();
  const signature = await signFinLedgerRefund(await f.ledger.getAddress(), f.signer, user.address, FINCORE, positionId, amount, d);
  return f.ledger.connect(user).requestRefund(FINCORE, positionId, amount, d, signature);
}

function compoundRow(userId: bigint, positionId: bigint, amount: bigint) {
  return { userId, positionId, amount };
}

function compoundMarketing(f: Fixture, rows: ReturnType<typeof compoundRow>[], name: string, productId = FINCORE) {
  return f.ledger.connect(f.relayer).compoundMarketing(productId, rows, ethers.id(name));
}

function compoundPassive(f: Fixture, rows: ReturnType<typeof compoundRow>[], name: string, productId = FINCORE) {
  return f.ledger.connect(f.relayer).recordPassiveCompound(productId, rows, ethers.id(name));
}

function closePositions(f: Fixture, positionIds: bigint[]) {
  return f.ledger.connect(f.relayer).closePositions(FINCORE, positionIds);
}

async function claimRequests(f: Fixture, user: any, requestIds: bigint[]) {
  const d = await deadline();
  const signature = await signFinClaim(await f.claim.getAddress(), f.signer, user.address, requestIds, d);
  return f.claim.connect(user).claim(requestIds, d, signature);
}

/// credit the user and turn the marketing into withdrawal requests
async function makeRequests(f: Fixture, user: any, amounts: bigint[]) {
  const total = amounts.reduce((a, b) => a + b, 0n);
  await f.testing.setLimit(user, total);
  await record(f, [row(await f.id(user), total)], `credit-${user.address}-${total}`);
  for (const amount of amounts) await requestWithdraw(f, user, amount);
}

describe("FinProFacet", function () {
  // the ledger role is played by a plain account to call the facet directly
  async function asLedger(f: Fixture) {
    await f.finPro.setFinProLedger(f.other);
    return f.finPro.connect(f.other);
  }

  it("Spends the limit of consenting users only and reports the fact", async function () {
    const f = await loadFixture(mvpFixture);
    const { finPro, testing, view, users, id } = f;
    await testing.setLimit(users[0], e18(100));
    await testing.setLimit(users[2], e18(100));
    const [u0, u2] = [await id(users[0]), await id(users[2])];
    const batch = ethers.id("spend");
    const ledger = await asLedger(f);

    // users[2] gave no consent, 999 does not exist
    const rows: [bigint[], bigint[]] = [[u0, u2, 999n], [e18(40), e18(40), e18(1)]];
    expect([...(await ledger.consumeLimitForFinPro.staticCall(...rows, batch))]).deep.eq([e18(40), 0n, 0n]);
    const tx = ledger.consumeLimitForFinPro(...rows, batch);
    await expect(tx).emit(finPro, "FinProLimitConsumed").withArgs(u0, e18(40), e18(40), e18(60), batch);
    await expect(tx).emit(finPro, "FinProLimitConsumed").withArgs(u2, e18(40), 0, e18(100), batch);
    await expect(tx).emit(finPro, "FinProLimitConsumed").withArgs(999, e18(1), 0, 0, batch);
    expect((await view.getUser(users[0])).limit).eq(e18(60));
    expect((await view.getUser(users[2])).limit).eq(e18(100));

    // rows of one user go in order, the second one takes what is left
    await expect(ledger.consumeLimitForFinPro([u0, u0], [e18(50), e18(50)], batch))
      .emit(finPro, "FinProLimitConsumed")
      .withArgs(u0, e18(50), e18(10), 0, batch);
    expect((await view.getUser(users[0])).limit).eq(0);
  });

  it("Is called by the ledger only, set by the secured role", async function () {
    const { finPro, ledger, other, users } = await loadFixture(mvpFixture);
    expect(await finPro.finProLedger()).eq(ledger.target);
    await expect(finPro.connect(other).consumeLimitForFinPro([1], [1], ethers.ZeroHash))
      .revertedWithCustomError(finPro, "NotFinProLedger")
      .withArgs(other.address);

    await expect(finPro.connect(other).setFinProLedger(other))
      .revertedWithCustomError(finPro, "MissingRole")
      .withArgs(ethers.id("SECURED_ROLE"));
    await expect(finPro.setFinProLedger(ethers.ZeroAddress)).revertedWithCustomError(finPro, "ZeroAddress");
    await expect(finPro.setFinProLedger(users[9])).emit(finPro, "AddressUpdated").withArgs(AddressKind.FINPRO_LEDGER, 0, users[9].address);
    await expect(finPro.connect(users[9]).consumeLimitForFinPro([1], [], ethers.ZeroHash)).revertedWithCustomError(
      finPro,
      "ArraySizeMismatch"
    );
  });

  it("Lets a user give and revoke the consent alone", async function () {
    const { finPro, users, id } = await loadFixture(mvpFixture);
    const u2 = await id(users[2]);
    expect(await finPro.finProConsent(await id(users[0]))).eq(true);
    expect(await finPro.finProConsent(u2)).eq(false);

    await expect(finPro.connect(users[2]).approveFinPro()).emit(finPro, "UserFlagSet").withArgs(u2, UserFlag.FINPRO_CONSENT, true);
    expect(await finPro.finProConsent(u2)).eq(true);
    await expect(finPro.connect(users[2]).revokeFinPro()).emit(finPro, "UserFlagSet").withArgs(u2, UserFlag.FINPRO_CONSENT, false);
    expect(await finPro.finProConsent(u2)).eq(false);

    // only users of the diamond
    await expect(finPro.connect(users[10]).approveFinPro()).revertedWithCustomError(finPro, "UserNotExists");
    await expect(finPro.connect(users[10]).revokeFinPro()).revertedWithCustomError(finPro, "UserNotExists");
  });

  it("Keeps the consent on the user id after a wallet change", async function () {
    const f = await loadFixture(mvpFixture);
    const { finPro, daoFacet, dao, users, id } = f;
    const u0 = await id(users[0]);
    await daoFacet.connect(await asDAO(dao)).changeWallet(users[5], users[0]);

    expect(await finPro.finProConsent(u0)).eq(true);
    await expect(finPro.connect(users[0]).revokeFinPro()).revertedWithCustomError(finPro, "UserNotExists");
    await expect(finPro.connect(users[5]).revokeFinPro()).emit(finPro, "UserFlagSet").withArgs(u0, UserFlag.FINPRO_CONSENT, false);
  });
});

// a user sends money from the balance (not the accumulative one) into FinCore by a backend signature; the diamond sends
// it and tells the product, the product takes nothing
describe("FinProFacet: deposit from the balance", function () {
  /// users[0] with 1000 USDT on the balance and 50 on the accumulative one, the diamond holding them
  async function withBalance() {
    const f = await loadFixture(mvpFixture);
    await f.testing.setBalance(f.users[0], e18(1000), e18(50));
    await f.usdt.mint(f.view, e18(1000));
    return f;
  }

  it("Moves the balance into a new position, the first one places the user in the tree", async function () {
    const f = await withBalance();
    const { finPro, invest, tree, usdt, view, deployer, users, id } = f;
    const u0 = await id(users[0]);
    const limit = (await view.getUser(users[0])).limit;

    const tx = depositFromBalance(f, users[0], 0n, e18(300), deployer.address);
    await expect(tx).emit(invest, "Joined").withArgs(users[0].address, deployer.address, u0);
    await expect(tx).emit(invest, "PositionOpened").withArgs(u0, 1, 1);
    await expect(tx).emit(invest, "Deposited").withArgs(u0, 1, e18(300));
    await expect(tx).emit(finPro, "Payment").withArgs(u0, PaymentKind.FINPRO_DEPOSIT, 1, FINCORE, e18(300), 0, 0, invest);
    await expect(tx).changeTokenBalances(usdt, [view, invest, users[0]], [-e18(300), e18(300), 0]);
    expect(await tree.getSponsor(u0)).eq(await id(deployer));
    expect(await invest.balance()).eq(e18(300));
    expect((await invest.position(1)).owner).eq(u0);

    // the accumulative balance and the NFT limit stay as they are
    let user = await view.getUser(users[0]);
    expect([user.balance, user.accumulativeBalance, user.limit]).deep.eq([e18(700), e18(50), limit]);

    // a top up of the own position: the sponsor is ignored, the user is in the tree already
    await expect(depositFromBalance(f, users[0], 1n, e18(100), ethers.ZeroAddress))
      .emit(invest, "Deposited")
      .withArgs(u0, 1, e18(100))
      .and.not.emit(invest, "Joined");
    // the whole balance into one more position; a wallet deposit goes on as before
    await expect(depositFromBalance(f, users[0], 0n, e18(600), ethers.ZeroAddress))
      .emit(finPro, "Payment")
      .withArgs(u0, PaymentKind.FINPRO_DEPOSIT, 2, FINCORE, e18(600), 0, 0, invest);
    await deposit(f, users[0], 2n, e18(5), ethers.ZeroAddress);
    user = await view.getUser(users[0]);
    expect([user.balance, user.accumulativeBalance]).deep.eq([0n, e18(50)]);
    expect(await invest.balance()).eq(e18(1005));
  });

  it("Takes its own fee into the dev balance, the withdrawal fee does not count", async function () {
    const f = await withBalance();
    const { finPro, invest, parameters, usdt, view, dao, deployer, users, id } = f;
    const u0 = await id(users[0]);
    const daoSigner = await asDAO(dao);
    const set = (field: ParameterField, value: number) =>
      parameters.connect(daoSigner).applyParameterUpdates([{ field, index: 0, value }]);
    const [reserve, dev] = [await view.getTokenReserveBalance(), await view.getDevBalance()];

    // the withdrawal fee is for a withdrawal only; the own fee is 0 by default
    await set(ParameterField.WithdrawalFee, 50);
    await expect(depositFromBalance(f, users[0], 0n, e18(100), deployer.address))
      .emit(finPro, "Payment")
      .withArgs(u0, PaymentKind.FINPRO_DEPOSIT, 1, FINCORE, e18(100), 0, 0, invest)
      .and.not.emit(finPro, "DevBalanceReplenishment");

    await set(ParameterField.FinProDepositFee, 30); // 3%
    const tx = depositFromBalance(f, users[0], 1n, e18(200), ethers.ZeroAddress);
    await expect(tx).emit(finPro, "Payment").withArgs(u0, PaymentKind.FINPRO_DEPOSIT, 1, FINCORE, e18(200), e18(6), 0, invest);
    await expect(tx).emit(finPro, "DevBalanceReplenishment").withArgs(e18(6), 5); // Source.FINPRO_DEPOSIT
    await expect(tx).emit(invest, "Deposited").withArgs(u0, 1, e18(194));
    await expect(tx).changeTokenBalances(usdt, [view, invest], [-e18(194), e18(194)]);
    expect(await view.getDevBalance()).eq(dev + e18(6));
    expect(await view.getTokenReserveBalance()).eq(reserve);
    expect((await view.getUser(users[0])).balance).eq(e18(700));
  });

  it("The fee is a DAO parameter of the new diamond: 0 by default, 0-5%, the range in DaParametersInitialized", async function () {
    const { parameters, dav2Init, dao } = await loadFixture(mvpFixture);
    expect(await parameters.getParameter(ParameterField.FinProDepositFee, 0)).eq(0);
    expect([...(await parameters.getParameterRange(ParameterField.FinProDepositFee, 0))].slice(0, 2)).deep.eq([0n, 50n]);
    const daoSigner = await asDAO(dao);
    const set = (value: number) =>
      parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.FinProDepositFee, index: 0, value }]);
    await expect(set(51)).revertedWithCustomError(parameters, "OutOfRange").withArgs(51, 0, 50);
    await set(50);
    expect(await parameters.getParameter(ParameterField.FinProDepositFee, 0)).eq(50);

    // the backend reads events only: the range comes with the DA v2 init
    const diamond = dav2Init.attach(await parameters.getAddress()) as any;
    const [init] = await diamond.queryFilter(diamond.filters.DaParametersInitialized());
    expect(init.args.ranges.map((r: any) => [Number(r.field), r.index, r.min, r.max])).deep.include([
      ParameterField.FinProDepositFee,
      0n,
      0n,
      50n,
    ]);
  });

  it("Gives the range to a diamond whose DA v2 init was before the fee, keeps the value", async function () {
    const { parameters, dao, users } = await loadFixture(mvpFixture);
    const diamond = await parameters.getAddress();
    const daoSigner = await asDAO(dao);
    // the state of such a diamond: no range of the key, so the DAO may set 0 only
    const base = BigInt(ethers.keccak256(ethers.toUtf8Bytes("diamond.standard.parameters.storage")));
    const rangeSlot = (member: bigint, field: number) => ethers.solidityPackedKeccak256(["uint256", "uint256"], [field, base + member]);
    const [MIN, MAX] = [22n, 23n]; // ParametersStorage.minParamValues, maxParamValues (storage-layout/ParametersStorage.json)
    const word = (v: bigint) => ethers.toBeHex(v, 32);
    await setStorageAt(diamond, rangeSlot(MAX, ParameterField.FinProDepositFee), word(0n));
    const set = (value: number) =>
      parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.FinProDepositFee, index: 0, value }]);
    await expect(set(1)).revertedWithCustomError(parameters, "OutOfRange").withArgs(1, 0, 0);

    const init = await ethers.deployContract("UpgradeInit_FinProDepositFee");
    const cut = await ethers.getContractAt("IDiamondCut", diamond);
    const data = init.interface.encodeFunctionData("init");
    await expect(cut.connect(users[1]).diamondCut([], init, data)).reverted;
    await cut.diamondCut([], init, data);
    expect([...(await parameters.getParameterRange(ParameterField.FinProDepositFee, 0))].slice(0, 2)).deep.eq([0n, 50n]);
    expect(await parameters.getParameter(ParameterField.FinProDepositFee, 0)).eq(0);
    await set(20);
    // a second run writes the same range and keeps the DAO value
    await cut.diamondCut([], init, data);
    expect(await parameters.getParameter(ParameterField.FinProDepositFee, 0)).eq(20);
    // a diamond without the DA v2 init: refused
    await setStorageAt(diamond, rangeSlot(MAX, ParameterField.SellFee), word(0n));
    await expect(cut.diamondCut([], init, data)).revertedWith("DA v2 not initialized");
  });

  it("Checks every signed field and spends a signature once", async function () {
    const f = await withBalance();
    const { finPro, signer, other, deployer, users, txFee } = f;
    const d = await deadline();
    const s = await signFinProDeposit(f, signer, users[0].address, FINCORE, 0n, e18(100), deployer.address, d);
    const send = (user: any, productId: number, positionId: bigint, amount: bigint, sponsor: string) =>
      finPro.connect(user).depositToFinPro(productId, positionId, amount, sponsor, d, s, { value: txFee });

    const foreign = await signFinProDeposit(f, other, users[0].address, FINCORE, 0n, e18(100), deployer.address, d);
    await expect(
      finPro.connect(users[0]).depositToFinPro(FINCORE, 0, e18(100), deployer, d, foreign, { value: txFee })
    ).revertedWithCustomError(finPro, "WrongSignature");
    await f.testing.setBalance(users[3], e18(1000), 0);
    for (const call of [
      () => send(users[3], FINCORE, 0n, e18(100), deployer.address),
      () => send(users[0], 3, 0n, e18(100), deployer.address),
      () => send(users[0], FINCORE, 1n, e18(100), deployer.address),
      () => send(users[0], FINCORE, 0n, e18(101), deployer.address),
      () => send(users[0], FINCORE, 0n, e18(100), ethers.ZeroAddress),
    ]) {
      await expect(call()).revertedWithCustomError(finPro, "WrongSignature");
    }
    await send(users[0], FINCORE, 0n, e18(100), deployer.address);
    await expect(send(users[0], FINCORE, 0n, e18(100), deployer.address)).revertedWithCustomError(finPro, "SignatureReplay");

    await time.increaseTo(d + 1n);
    const late = await signFinProDeposit(f, signer, users[0].address, FINCORE, 1n, e18(1), ethers.ZeroAddress, d);
    await expect(
      finPro.connect(users[0]).depositToFinPro(FINCORE, 1, e18(1), ethers.ZeroAddress, d, late, { value: txFee })
    ).revertedWithCustomError(finPro, "DeadlineExpired");
  });

  it("Refuses an unknown product, a zero amount, a short balance, a banned user and a wrong fee", async function () {
    const f = await withBalance();
    const { finPro, daoFacet, dao, signer, deployer, users, txFee } = f;
    await expect(depositFromBalance(f, users[0], 0n, e18(100), deployer.address, 3))
      .revertedWithCustomError(finPro, "UnknownFinProProduct")
      .withArgs(3);
    await expect(depositFromBalance(f, users[0], 0n, 0n, deployer.address)).revertedWithCustomError(finPro, "ZeroValue");
    // the accumulative balance does not count
    await expect(depositFromBalance(f, users[0], 0n, e18(1001), deployer.address)).revertedWithCustomError(
      finPro,
      "NotEnoughBalance"
    );
    await expect(depositFromBalance(f, users[10], 0n, e18(1), deployer.address)).revertedWithCustomError(finPro, "UserNotExists");

    const d = await deadline();
    const s = await signFinProDeposit(f, signer, users[0].address, FINCORE, 0n, e18(100), deployer.address, d);
    await expect(
      finPro.connect(users[0]).depositToFinPro(FINCORE, 0, e18(100), deployer, d, s, { value: txFee - 1n })
    ).revertedWithCustomError(finPro, "WrongValue");

    await daoFacet.connect(await asDAO(dao)).setBanStatus(users[0], true);
    await expect(depositFromBalance(f, users[0], 0n, e18(100), deployer.address)).revertedWithCustomError(finPro, "UserBanned");
    await daoFacet.connect(await asDAO(dao)).setBanStatus(users[0], false);

    // the secured role closes the way
    await finPro.setFinProProduct(FINCORE, ethers.ZeroAddress);
    await expect(depositFromBalance(f, users[0], 0n, e18(100), deployer.address))
      .revertedWithCustomError(finPro, "UnknownFinProProduct")
      .withArgs(FINCORE);
    expect((await f.view.getUser(users[0])).balance).eq(e18(1000));
  });

  it("Leaves the balance as it was when the product refuses", async function () {
    const f = await withBalance();
    const { invest, testing, view, deployer, users, id } = f;
    const u0 = await id(users[0]);
    await deposit(f, users[3], 0n, e18(100), deployer.address); // position 1 of users[3]
    await testing.setBalance(users[2], e18(100), 0);

    await expect(depositFromBalance(f, users[0], 1n, e18(100), deployer.address))
      .revertedWithCustomError(invest, "NotPositionOwner")
      .withArgs(1);
    await expect(depositFromBalance(f, users[2], 0n, e18(100), deployer.address))
      .revertedWithCustomError(invest, "NoNFT")
      .withArgs(users[2].address);

    await depositFromBalance(f, users[0], 0n, e18(100), deployer.address); // position 2
    await closePositions(f, [2n]);
    await expect(depositFromBalance(f, users[0], 2n, e18(100), ethers.ZeroAddress))
      .revertedWithCustomError(invest, "WrongPositionStatus")
      .withArgs(2, Position.CLOSED);

    await testing.setExpiry(users[0], await time.latest());
    await expect(depositFromBalance(f, users[0], 0n, e18(100), ethers.ZeroAddress))
      .revertedWithCustomError(invest, "MembershipExpired")
      .withArgs(u0);
    expect((await view.getUser(users[0])).balance).eq(e18(900));
    expect((await view.getUser(users[2])).balance).eq(e18(100));
  });

  it("Sets the product by the secured role only; the product takes money from the diamond only", async function () {
    const { finPro, invest, other, users } = await loadFixture(mvpFixture);
    expect(await finPro.finProProduct(FINCORE)).eq(invest.target);
    expect(await finPro.finProProduct(3)).eq(ethers.ZeroAddress);
    await expect(finPro.connect(other).setFinProProduct(3, other))
      .revertedWithCustomError(finPro, "MissingRole")
      .withArgs(ethers.id("SECURED_ROLE"));
    await expect(finPro.setFinProProduct(3, users[9])).emit(finPro, "AddressUpdated").withArgs(AddressKind.FINPRO_PRODUCT, 3, users[9].address);
    expect(await finPro.finProProduct(3)).eq(users[9].address);

    await expect(invest.connect(other).depositFromDiamond(1, 0, e18(1), ethers.ZeroAddress))
      .revertedWithCustomError(invest, "NotDiamond")
      .withArgs(other.address);
  });

  it("Keeps the product out of the diamond during the call", async function () {
    const f = await withBalance();
    const { finPro, view, deployer, users } = f;
    const product = await ethers.deployContract("ReenteringFinProduct", [view]);
    await finPro.setFinProProduct(9, product);
    await expect(depositFromBalance(f, users[0], 0n, e18(100), deployer.address, 9)).revertedWithCustomError(finPro, "Reentrancy");
    expect((await view.getUser(users[0])).balance).eq(e18(1000));
  });
});

describe("FinParams", function () {
  it("Keeps the launch values as version 1", async function () {
    const { params, admin } = await loadFixture(mvpFixture);
    expect(await params.DENOMINATOR()).eq(10000);
    expect(await params.directPercent()).eq(500);
    const levels = await params.levelPercents();
    expect(levels.length).eq(20);
    expect(levels.reduce((a: bigint, b: bigint) => a + b, 0n)).eq(3800n);
    expect((await params.depthTiers()).length).eq(10);
    expect(await params.company()).eq(admin.address);
    expect((await params.rulesVersion()).version_).eq(1);
    // not in initialize: the deploy sets it after the roles
    expect(await params.matchingPercent()).eq(0);

    expect([...(await params.productIds())]).deep.eq([BigInt(FINCORE)]);
    expect(await params.productName(FINCORE)).eq("FinCore");
    const [version, current] = await params.currentProductVersion(FINCORE);
    expect([version, current.baseCap, current.marketingBonus]).deep.eq([1n, 25000n, 5000n]);
  });

  it("Finds the depth by deposit, the lower bound belongs to the tier", async function () {
    const { params } = await loadFixture(mvpFixture);
    expect(await params.depthFor(e18("99.99"))).eq(0);
    expect(await params.depthFor(e18(100))).eq(2);
    expect(await params.depthFor(e18("299.99"))).eq(2);
    expect(await params.depthFor(e18(300))).eq(4);
    expect(await params.depthFor(e18(99999))).eq(18);
    expect(await params.depthFor(e18(1000000))).eq(20);
  });

  it("Changes only by the multisig, with validation, every change is a new rules version", async function () {
    const { params, multisig, other } = await loadFixture(mvpFixture);
    const role = await params.FINPRO_ADMIN_ROLE();
    await expect(params.connect(other).setPercents(500, LEVELS)).revertedWithCustomError(params, "MissingRole").withArgs(role);
    await expect(params.connect(other).setCompany(other)).revertedWithCustomError(params, "MissingRole");

    const ms = params.connect(multisig);
    let tx = ms.setPercents(600, [...LEVELS, 100, 100]);
    await expect(tx).emit(params, "LevelPercentsUpdated");
    await expect(tx).emit(params, "DirectPercentUpdated").withArgs(600);
    await expect(tx).emit(params, "RulesVersionUpdated").withArgs(2, await time.latest());
    expect((await params.levelPercents()).length).eq(22);
    await expect(ms.setPercents(500, [...LEVELS, 100, 100, 100])).revertedWithCustomError(params, "WrongLevelsCount").withArgs(23);
    await expect(ms.setPercents(500, [])).revertedWithCustomError(params, "WrongLevelsCount").withArgs(0);
    await expect(ms.setPercents(7000, [3001])).revertedWithCustomError(params, "PercentsOverflow").withArgs(10001);
    await ms.setPercents(7000, [3000]);

    const tiers = TIERS.slice(0, 2);
    await expect(ms.setDepthTiers([tiers[1], tiers[0]])).revertedWithCustomError(params, "WrongDepthTiers");
    await expect(ms.setDepthTiers([tiers[0], { ...tiers[1], depth: 1 }])).revertedWithCustomError(params, "WrongDepthTiers");
    await expect(ms.setDepthTiers([{ ...tiers[0], depth: 23 }])).revertedWithCustomError(params, "WrongDepthTiers");
    tx = ms.setDepthTiers(tiers);
    await expect(tx).emit(params, "DepthTiersUpdated");
    await expect(tx).emit(params, "RulesVersionUpdated").withArgs(4, await time.latest());
    expect(await params.depthFor(e18(1000000))).eq(4);

    await expect(ms.setCompany(ethers.ZeroAddress)).revertedWithCustomError(params, "ZeroAddress");
    tx = ms.setCompany(other);
    await expect(tx).emit(params, "CompanyUpdated").withArgs(other.address);
    await expect(tx).emit(params, "RulesVersionUpdated").withArgs(5, await time.latest());
    expect([...(await params.rulesVersion())]).deep.eq([5n, BigInt(await time.latest())]);
  });

  it("Keeps the Matching Bonus apart from the Direct and levels sum, 0 turns it off", async function () {
    const { params, multisig, other } = await loadFixture(mvpFixture);
    await expect(params.connect(other).setMatchingPercent(500))
      .revertedWithCustomError(params, "MissingRole")
      .withArgs(await params.FINPRO_ADMIN_ROLE());

    const ms = params.connect(multisig);
    let tx = ms.setMatchingPercent(500);
    await expect(tx).emit(params, "MatchingPercentUpdated").withArgs(500);
    await expect(tx).emit(params, "RulesVersionUpdated").withArgs(2, await time.latest());
    expect(await params.matchingPercent()).eq(500);

    await expect(ms.setMatchingPercent(10001)).revertedWithCustomError(params, "PercentsOverflow").withArgs(10001);
    await ms.setMatchingPercent(10000);
    // Direct and levels may still take the whole 100% of the passive
    await ms.setPercents(7000, [3000]);
    expect(await params.matchingPercent()).eq(10000);

    tx = ms.setMatchingPercent(0);
    await expect(tx).emit(params, "MatchingPercentUpdated").withArgs(0);
    await expect(tx).emit(params, "RulesVersionUpdated").withArgs(5, await time.latest());
    expect(await params.matchingPercent()).eq(0);
  });

  it("Appends product versions and keeps the old ones", async function () {
    const { params, multisig, other } = await loadFixture(mvpFixture);
    const ms = params.connect(multisig);
    await expect(params.connect(other).setProduct(FINCORE, "FinCore", 20000, 0)).revertedWithCustomError(params, "MissingRole");

    const openedAt = (await params.productVersion(FINCORE, 1)).effectiveAt;
    await time.increase(DAY);
    const tx = await ms.setProduct(FINCORE, "FinCore", 20000, 0);
    await expect(tx).emit(params, "ProductUpdated").withArgs(FINCORE, 2, "FinCore", 20000, 0, await time.latest());
    const [version, current] = await params.currentProductVersion(FINCORE);
    expect([version, current.baseCap, current.marketingBonus]).deep.eq([2n, 20000n, 0n]);
    const first = await params.productVersion(FINCORE, 1);
    expect([first.baseCap, first.marketingBonus, first.effectiveAt]).deep.eq([25000n, 5000n, openedAt]);
    // the rules counter is not touched by products
    expect((await params.rulesVersion()).version_).eq(1);

    await expect(params.productVersion(FINCORE, 0)).revertedWithCustomError(params, "UnknownVersion").withArgs(FINCORE, 0);
    await expect(params.productVersion(FINCORE, 3)).revertedWithCustomError(params, "UnknownVersion").withArgs(FINCORE, 3);
    await expect(params.currentProductVersion(3)).revertedWithCustomError(params, "UnknownProduct").withArgs(3);

    await ms.setProduct(3, "Next", 25000, 3000);
    expect([...(await params.productIds())]).deep.eq([BigInt(FINCORE), 3n]);
    expect((await params.currentProductVersion(3))[0]).eq(1);
    await expect(ms.setProduct(0, "Zero", 25000, 0)).revertedWithCustomError(params, "WrongProduct");
    await expect(ms.setProduct(4, "NoCap", 0, 500)).revertedWithCustomError(params, "WrongProduct");
  });
});

describe("FinCoreInvestV2", function () {
  it("Takes a place by the claim spot signature, once", async function () {
    const { invest, tree, signer, deployer, users, id } = await loadFixture(mvpFixture);
    const d = await deadline();
    const signature = await signFinCoreJoinV2(await invest.getAddress(), signer, users[0].address, deployer.address, d);

    await expect(invest.connect(users[0]).join(deployer, d, signature))
      .emit(invest, "Joined")
      .withArgs(users[0].address, deployer.address, await id(users[0]));
    expect(await tree.isUserExistsByAddress(users[0])).eq(true);
    await expect(invest.connect(users[0]).join(deployer, d, signature)).revertedWithCustomError(invest, "SignatureUsed");
  });

  it("Opens a position by the first deposit and places the user in the tree", async function () {
    const f = await loadFixture(mvpFixture);
    const { invest, tree, usdt, deployer, users, id } = f;
    const u0 = await id(users[0]);

    const tx = deposit(f, users[0], 0n, e18(500), deployer.address);
    await expect(tx).emit(invest, "Joined").withArgs(users[0].address, deployer.address, u0);
    await expect(tx).emit(invest, "PositionOpened").withArgs(u0, 1, 1);
    await expect(tx).emit(invest, "Deposited").withArgs(u0, 1, e18(500));
    await expect(tx).changeTokenBalances(usdt, [users[0], invest], [-e18(500), e18(500)]);

    // the contract keeps the owner and the status, the amounts are the backend's
    const position = await invest.position(1);
    expect([position.owner, position.openedAt, position.paramsVersion, position.status]).deep.eq([
      u0,
      BigInt(await time.latest()),
      1n,
      BigInt(Position.OPEN),
    ]);
    expect(await tree.getSponsor(u0)).eq(await id(deployer));

    // later deposits ignore the sponsor: the user is in the tree already
    await expect(deposit(f, users[0], 1n, e18(100), ethers.ZeroAddress))
      .emit(invest, "Deposited")
      .withArgs(u0, 1, e18(100))
      .and.not.emit(invest, "Joined");
    await expect(deposit(f, users[0], 0n, e18(50), ethers.ZeroAddress)).emit(invest, "PositionOpened").withArgs(u0, 2, 1);
    expect(await invest.balance()).eq(e18(650));
  });

  it("Lets top up only an own position", async function () {
    const f = await loadFixture(mvpFixture);
    const { invest, deployer, users } = f;
    await deposit(f, users[0], 0n, e18(100), deployer.address);
    await expect(deposit(f, users[3], 1n, e18(100), deployer.address))
      .revertedWithCustomError(invest, "NotPositionOwner")
      .withArgs(1);
    await expect(deposit(f, users[3], 7n, e18(100), deployer.address))
      .revertedWithCustomError(invest, "NotPositionOwner")
      .withArgs(7);
  });

  it("Checks the NFT and every signed field", async function () {
    const f = await loadFixture(mvpFixture);
    const { invest, signer, other, deployer, users } = f;
    await expect(deposit(f, users[2], 0n, e18(100), deployer.address)).revertedWithCustomError(invest, "NoNFT");
    await expect(deposit(f, users[10], 0n, e18(100), deployer.address)).revertedWithCustomError(invest, "UserNotExists");
    await expect(deposit(f, users[0], 0n, 0n, deployer.address)).revertedWithCustomError(invest, "ZeroAmount");
    await expect(deposit({ ...f, signer: other } as Fixture, users[0], 0n, e18(100), deployer.address)).revertedWithCustomError(
      invest,
      "WrongSignature"
    );

    const d = await deadline();
    const addr = await invest.getAddress();
    const s = await signFinCoreDeposit(addr, signer, users[0].address, 0n, e18(100), deployer.address, d);
    await expect(invest.connect(users[0]).deposit(0, e18(101), deployer, d, s)).revertedWithCustomError(invest, "WrongSignature");
    await expect(invest.connect(users[0]).deposit(0, e18(100), ethers.ZeroAddress, d, s)).revertedWithCustomError(
      invest,
      "WrongSignature"
    );
    await expect(invest.connect(users[3]).deposit(0, e18(100), deployer, d, s)).revertedWithCustomError(invest, "WrongSignature");
    await invest.connect(users[0]).deposit(0, e18(100), deployer, d, s);
    await expect(invest.connect(users[0]).deposit(0, e18(100), deployer, d, s)).revertedWithCustomError(invest, "SignatureUsed");

    await time.increaseTo(d + 1n);
    const late = await signFinCoreDeposit(addr, signer, users[0].address, 0n, e18(1), deployer.address, d);
    await expect(invest.connect(users[0]).deposit(0, e18(1), deployer, d, late)).revertedWithCustomError(invest, "DeadlineExpired");
  });

  it("Remembers the product version a position was opened with", async function () {
    const f = await loadFixture(mvpFixture);
    const { invest, params, multisig, deployer, users } = f;
    await deposit(f, users[0], 0n, e18(100), deployer.address);
    await params.connect(multisig).setProduct(FINCORE, "FinCore", 30000, 5000);
    await expect(deposit(f, users[0], 0n, e18(100), ethers.ZeroAddress)).emit(invest, "PositionOpened").withArgs(await f.id(users[0]), 2, 2);
    expect((await invest.position(1)).paramsVersion).eq(1);
    expect((await invest.position(2)).paramsVersion).eq(2);
  });

  it("Lists the positions of a user page by page", async function () {
    const f = await loadFixture(mvpFixture);
    const { invest, deployer, users, id } = f;
    await deposit(f, users[0], 0n, e18(100), deployer.address);
    await deposit(f, users[3], 0n, e18(100), deployer.address);
    await deposit(f, users[0], 0n, e18(100), ethers.ZeroAddress);
    await deposit(f, users[0], 0n, e18(100), ethers.ZeroAddress);
    const u0 = await id(users[0]);

    expect(await invest.positionsCount(u0)).eq(3);
    let [ids, next] = await invest.positionsOf(u0, 0, 2);
    expect([[...ids], next]).deep.eq([[1n, 3n], 2n]);
    [ids, next] = await invest.positionsOf(u0, next, 2);
    expect([[...ids], next]).deep.eq([[4n], 0n]);
    [ids, next] = await invest.positionsOf(u0, 5, 2);
    expect([[...ids], next]).deep.eq([[], 0n]);
    [ids, next] = await invest.positionsOf(u0, 0, 3);
    expect([[...ids], next]).deep.eq([[1n, 3n, 4n], 0n]);
  });

  it("Takes reinvests, closing and refunds from the ledger only", async function () {
    const { invest, other } = await loadFixture(mvpFixture);
    for (const call of [
      () => invest.connect(other).reinvestInto(1, 0),
      () => invest.connect(other).closePositions([1]),
      () => invest.connect(other).refund(1, 1),
    ]) {
      await expect(call()).revertedWithCustomError(invest, "NotLedger").withArgs(other.address);
    }
  });

  it("Keeps positions on the user id after a wallet change", async function () {
    const f = await loadFixture(mvpFixture);
    const { invest, usdt, daoFacet, dao, deployer, users, id } = f;
    const u0 = await id(users[0]);
    await deposit(f, users[0], 0n, e18(100), deployer.address);
    await daoFacet.connect(await asDAO(dao)).changeWallet(users[5], users[0]);

    await usdt.connect(users[5]).approve(invest, ethers.MaxUint256);
    await expect(deposit(f, users[5], 1n, e18(10), ethers.ZeroAddress)).emit(invest, "Deposited").withArgs(u0, 1, e18(10));
    await expect(deposit(f, users[0], 1n, e18(10), ethers.ZeroAddress)).revertedWithCustomError(invest, "UserNotExists");
  });

  it("Sends the deposits to the strategy by the admin only", async function () {
    const f = await loadFixture(mvpFixture);
    const { invest, usdt, multisig, other, deployer, users } = f;
    await deposit(f, users[0], 0n, e18(100), deployer.address);

    await expect(invest.connect(other).withdrawFunds(e18(1), other)).revertedWithCustomError(invest, "MissingRole");
    await expect(invest.connect(multisig).withdrawFunds(e18(101), other))
      .revertedWithCustomError(invest, "NotEnoughBalance")
      .withArgs(e18(100), e18(101));
    const tx = invest.connect(multisig).withdrawFunds(e18(60), other);
    await expect(tx).emit(invest, "FundsWithdrawn").withArgs(other.address, e18(60));
    await expect(tx).changeTokenBalances(usdt, [invest, other], [-e18(60), e18(60)]);
    expect(await invest.balance()).eq(e18(40));
  });
});

describe("FinLedger", function () {
  describe("recordBatch", function () {
    it("Credits what the diamond reports and keeps the totals", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, testing, users, id } = f;
      await testing.setLimit(users[0], e18(300));
      await testing.setLimit(users[3], e18(300));
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      const batch = ethers.id("day-1");
      const rows = [row(u0, e18(100)), row(u3, e18(50))];

      const tx = record(f, rows, "day-1");
      await expect(tx).emit(ledger, "RecipientRecorded").withArgs(batch, u0, e18(100), e18(100), e18(100));
      await expect(tx).emit(ledger, "MarketingRecorded").withArgs(batch, u0, FINCORE, e18(100), e18(100));
      const entriesHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode([ENTRIES_TYPE], [rows]));
      await expect(tx).emit(ledger, "BatchRecorded").withArgs(batch, 2, e18(150), entriesHash);

      expect(await ledger.balance(u0, FINCORE)).eq(e18(100));
      expect(await ledger.credited(u0, FINCORE)).eq(e18(100));
      expect(await ledger.creditedByProduct(FINCORE)).eq(e18(150));
      // the diamond spent exactly the credited amounts
      expect((await f.view.getUser(users[0])).limit).eq(e18(200));
      expect((await f.view.getUser(users[3])).limit).eq(e18(250));
      expect(await ledger.marketerSince(u0)).eq(await time.latest());
      expect(await ledger.batchBlock(batch)).eq((await ethers.provider.getBlock("latest"))!.number);
      expect(await ledger.batchBlock(ethers.id("unknown"))).eq(0);

      // the first credit date stays
      const since = await ledger.marketerSince(u0);
      await time.increase(DAY);
      await record(f, [row(u0, e18(1))], "day-2");
      expect(await ledger.marketerSince(u0)).eq(since);
      expect(await ledger.credited(u0, FINCORE)).eq(e18(101));
    });

    it("Cuts rows by the NFT limit and credits zero to unknown users", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, testing, users, id } = f;
      await testing.setLimit(users[0], e18(30));
      const u0 = await id(users[0]);
      const batch = ethers.id("limit");

      const tx = record(f, [row(u0, e18(100)), row(999, e18(100))], "limit");
      await expect(tx).emit(ledger, "RecipientRecorded").withArgs(batch, u0, e18(100), e18(100), e18(30));
      await expect(tx).emit(ledger, "RecipientRecorded").withArgs(batch, 999, e18(100), e18(100), 0);
      await expect(tx).emit(ledger, "MarketingRecorded").withArgs(batch, 999, FINCORE, e18(100), 0);
      await expect(tx).emit(ledger, "BatchRecorded").withArgs(batch, 2, e18(30), anyValue);
      expect(await ledger.marketerSince(999)).eq(0);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(30));
      // only the spent part counts against the daily caps
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([USER_CAP - e18(30), TOTAL_CAP - e18(30)]);
    });

    it("Credits zero without the consent and keeps the limit", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, finPro, testing, view, users, id } = f;
      await testing.setLimit(users[3], e18(300));
      await finPro.connect(users[3]).revokeFinPro();
      const u3 = await id(users[3]);

      await expect(record(f, [row(u3, e18(100))], "no-consent"))
        .emit(ledger, "RecipientRecorded")
        .withArgs(ethers.id("no-consent"), u3, e18(100), e18(100), 0);
      expect(await ledger.balance(u3, FINCORE)).eq(0);
      expect((await view.getUser(users[3])).limit).eq(e18(300));
      expect(await ledger.marketerSince(u3)).eq(0);
    });

    it("Applies the daily caps per user and in total, a new day resets them", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, multisig, testing, users, id } = f;
      await testing.setLimit(users[0], e18(100000));
      await testing.setLimit(users[3], e18(100000));
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      await ledger.connect(multisig).setDailyCaps(USER_CAP, e18(1500));

      await record(f, [row(u0, e18(700))], "caps-1");
      let tx = record(f, [row(u0, e18(700)), row(u3, e18(1000))], "caps-2");
      await expect(tx).emit(ledger, "RecipientRecorded").withArgs(ethers.id("caps-2"), u0, e18(700), e18(300), e18(300));
      // the total cap: 1500 - 1000 already spent
      await expect(tx).emit(ledger, "RecipientRecorded").withArgs(ethers.id("caps-2"), u3, e18(1000), e18(500), e18(500));
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([0n, 0n]);

      tx = record(f, [row(u0, e18(1))], "caps-3");
      await expect(tx).emit(ledger, "RecipientRecorded").withArgs(ethers.id("caps-3"), u0, e18(1), 0, 0);
      expect(await ledger.credited(u0, FINCORE)).eq(e18(1000));

      await time.increase(DAY);
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([USER_CAP, e18(1500)]);
      await record(f, [row(u0, e18(1))], "caps-4");
      expect(await ledger.credited(u0, FINCORE)).eq(e18(1001));
    });

    it("Rejects a malformed batch as a whole", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, users, id } = f;
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      const two = { ...row(u0, e18(1)), products: [...row(u0, e18(1)).products, ...row(u0, e18(1), 3).products] };
      const twice = { ...row(u0, e18(1)), products: [...row(u0, e18(1)).products, ...row(u0, e18(1)).products] };

      await expect(record(f, [row(u3, e18(1)), row(u0, e18(1))], "order")).revertedWithCustomError(ledger, "EntriesNotSorted").withArgs(1);
      await expect(record(f, [row(u0, e18(1)), row(u0, e18(1))], "dup")).revertedWithCustomError(ledger, "EntriesNotSorted").withArgs(1);
      await expect(record(f, [two], "two")).revertedWithCustomError(ledger, "UnknownProduct").withArgs(3);
      await expect(record(f, [twice], "twice")).revertedWithCustomError(ledger, "DuplicateProduct").withArgs(0, FINCORE);
      await expect(record(f, [{ ...row(u0, e18(1)), products: [] }], "none"))
        .revertedWithCustomError(ledger, "NoProducts")
        .withArgs(0);
      await expect(record(f, [row(u0, e18(1), 3)], "unknown")).revertedWithCustomError(ledger, "UnknownProduct").withArgs(3);
    });

    it("Splits the payed amount between the products by weight, the rest to the largest", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, multisig, testing, params, tree, usdt, view, users, id } = f;
      const second = await deployProxy("FinCoreInvestV2", [
        await view.getAddress(),
        tree.target,
        usdt.target,
        params.target,
        ledger.target,
        3,
      ]);
      await ledger.connect(multisig).setProductContract(3, second);
      const u0 = await id(users[0]);
      const split = (maximumCredit: bigint, products: [number, bigint][]) => ({
        userId: u0,
        maximumCredit,
        products: products.map(([productId, weight]) => ({ productId, weight })),
      });
      const parts = async (name: string, limit: bigint, products: [number, bigint][], expected: bigint[]) => {
        await testing.setLimit(users[0], limit);
        const tx = record(f, [split(e18(100), products)], name);
        await expect(tx).emit(ledger, "RecipientRecorded").withArgs(ethers.id(name), u0, e18(100), e18(100), limit);
        for (let i = 0; i < products.length; i++) {
          await expect(tx)
            .emit(ledger, "MarketingRecorded")
            .withArgs(ethers.id(name), u0, products[i][0], products[i][1], expected[i]);
        }
      };

      // example: 60 and 40 asked, the NFT limit pays 50
      await parts("example", e18(50), [[FINCORE, e18(60)], [3, e18(40)]], [e18(30), e18(20)]);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(30));
      expect(await ledger.balance(u0, 3)).eq(e18(20));
      expect(await ledger.creditedByProduct(3)).eq(e18(20));
      // 10 wei by 1 : 2 gives 3 and 6, the rest goes to the largest weight
      await parts("rest", 10n, [[FINCORE, 1n], [3, 2n]], [3n, 7n]);
      // on a tie the rest goes to the first of the largest
      await parts("tie", 11n, [[3, 5n], [FINCORE, 5n]], [6n, 5n]);
      // all weights zero: the first product takes it all
      await parts("zero", 7n, [[3, 0n], [FINCORE, 0n]], [7n, 0n]);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(30) + 3n + 5n);
      expect(await ledger.balance(u0, 3)).eq(e18(20) + 7n + 6n + 7n);
    });

    it("Accepts a batch once, from the relayer, while not paused", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, relayer, multisig, other, id, users } = f;
      const rows = [row(await id(users[0]), e18(1))];
      const batch = ethers.id("once");

      await expect(ledger.connect(other).recordBatch(rows, batch)).revertedWithCustomError(ledger, "MissingRole");
      await expect(ledger.connect(relayer).recordBatch([], batch)).revertedWithCustomError(ledger, "EmptyBatch");
      await ledger.connect(relayer).recordBatch(rows, batch);
      await expect(ledger.connect(relayer).recordBatch(rows, batch)).revertedWithCustomError(ledger, "BatchUsed").withArgs(batch);

      await expect(ledger.connect(relayer).setPaused(true)).revertedWithCustomError(ledger, "MissingRole");
      await expect(ledger.connect(multisig).setPaused(true)).emit(ledger, "PausedUpdated").withArgs(true);
      await expect(ledger.connect(relayer).recordBatch(rows, ethers.id("paused"))).revertedWithCustomError(ledger, "Paused");
      await ledger.connect(multisig).setPaused(false);
      await ledger.connect(relayer).recordBatch(rows, ethers.id("paused"));
    });
  });

  describe("configuration", function () {
    it("Validates the daily caps", async function () {
      const { ledger, multisig, other } = await loadFixture(mvpFixture);
      await expect(ledger.connect(other).setDailyCaps(1, 2)).revertedWithCustomError(ledger, "MissingRole");
      await expect(ledger.connect(multisig).setDailyCaps(0, 2)).revertedWithCustomError(ledger, "WrongCap");
      await expect(ledger.connect(multisig).setDailyCaps(3, 2)).revertedWithCustomError(ledger, "WrongCap");
      await expect(ledger.connect(multisig).setDailyCaps(2, 3)).emit(ledger, "DailyCapsUpdated").withArgs(2, 3);
      expect([...(await ledger.dailyCaps())]).deep.eq([2n, 3n]);
    });

    it("Registers an invest contract under its own product id", async function () {
      const { ledger, invest, params, tree, usdt, view, multisig, other } = await loadFixture(mvpFixture);
      const next = await deployProxy("FinCoreInvestV2", [
        await view.getAddress(),
        tree.target,
        usdt.target,
        params.target,
        ledger.target,
        3,
      ]);
      await expect(ledger.connect(other).setProductContract(3, next)).revertedWithCustomError(ledger, "MissingRole");
      await expect(ledger.connect(multisig).setProductContract(FINCORE, next))
        .revertedWithCustomError(ledger, "WrongProductContract")
        .withArgs(FINCORE, next.target);
      await expect(ledger.connect(multisig).setProductContract(3, ethers.ZeroAddress)).revertedWithCustomError(ledger, "ZeroAddress");
      await expect(ledger.connect(multisig).setProductContract(3, next)).emit(ledger, "ProductContractUpdated").withArgs(3, next.target);
      expect(await ledger.productContract(3)).eq(next.target);
      expect(await ledger.productContract(FINCORE)).eq(invest.target);
    });

    it("Sets the claim contract once, by the admin role", async function () {
      const { ledger, claim, other, multisig, view } = await loadFixture(mvpFixture);
      expect(await ledger.claim()).eq(claim.target);
      await expect(ledger.connect(other).setClaim(other))
        .revertedWithCustomError(ledger, "MissingRole")
        .withArgs(await ledger.FINPRO_ADMIN_ROLE());
      await expect(ledger.connect(multisig).setClaim(other))
        .revertedWithCustomError(ledger, "ClaimAlreadySet")
        .withArgs(claim.target);

      const fresh = await deployProxy("FinLedger", [await view.getAddress(), USER_CAP, TOTAL_CAP]);
      await expect(fresh.connect(multisig).setClaim(ethers.ZeroAddress)).revertedWithCustomError(fresh, "ZeroAddress");
      await expect(fresh.connect(multisig).setClaim(claim)).emit(fresh, "ClaimUpdated").withArgs(claim.target);
      expect(await fresh.claim()).eq(claim.target);
    });
  });

  describe("user operations", function () {
    async function credited(f: Fixture, user: any, amount: bigint) {
      await f.testing.setLimit(user, amount);
      await record(f, [row(await f.id(user), amount)], `credit-${user.address}-${amount}`);
    }

    it("Reinvests the balance into an own open position, no tokens move", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, usdt, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await credited(f, users[0], e18(100));

      let tx = reinvest(f, users[0], 1n, e18(40));
      await expect(tx).emit(ledger, "Reinvested").withArgs(u0, FINCORE, 1, e18(40));
      await expect(tx).changeTokenBalances(usdt, [invest, ledger], [0, 0]);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(60));
      expect(await ledger.credited(u0, FINCORE)).eq(e18(100));
      expect(await invest.balance()).eq(e18(500));

      // positionId = 0 opens a position funded by the marketing
      tx = reinvest(f, users[0], 0n, e18(20));
      await expect(tx).emit(invest, "PositionOpened").withArgs(u0, 2, 1);
      await expect(tx).emit(ledger, "Reinvested").withArgs(u0, FINCORE, 2, e18(20));
      expect(await ledger.balance(u0, FINCORE)).eq(e18(40));
    });

    it("Checks the balance, the position and every signed field of a reinvest", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, signer, other, deployer, users } = f;
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[3], 0n, e18(500), deployer.address);
      await credited(f, users[0], e18(100));

      await expect(reinvest(f, users[0], 1n, e18(101))).revertedWithCustomError(ledger, "NotEnoughBalance").withArgs(e18(100), e18(101));
      await expect(reinvest(f, users[0], 2n, e18(10))).revertedWithCustomError(invest, "NotPositionOwner").withArgs(2);
      await expect(reinvest(f, users[0], 1n, 0n)).revertedWithCustomError(ledger, "ZeroAmount");
      await expect(reinvest(f, users[0], 1n, e18(10), 3)).revertedWithCustomError(ledger, "UnknownProduct").withArgs(3);
      await expect(reinvest(f, users[10], 1n, e18(10))).revertedWithCustomError(ledger, "UserNotExists");
      await expect(reinvest({ ...f, signer: other } as Fixture, users[0], 1n, e18(10))).revertedWithCustomError(ledger, "WrongSignature");

      const d = await deadline();
      const addr = await ledger.getAddress();
      const s = await signFinLedgerReinvest(addr, signer, users[0].address, FINCORE, 1n, e18(10), d);
      await expect(ledger.connect(users[0]).reinvest(FINCORE, 1, e18(11), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[0]).reinvest(FINCORE, 0, e18(10), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[3]).reinvest(FINCORE, 1, e18(10), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await ledger.connect(users[0]).reinvest(FINCORE, 1, e18(10), d, s);
      await expect(ledger.connect(users[0]).reinvest(FINCORE, 1, e18(10), d, s)).revertedWithCustomError(ledger, "SignatureUsed");

      await time.increaseTo(d + 1n);
      const late = await signFinLedgerReinvest(addr, signer, users[0].address, FINCORE, 1n, e18(1), d);
      await expect(ledger.connect(users[0]).reinvest(FINCORE, 1, e18(1), d, late)).revertedWithCustomError(ledger, "DeadlineExpired");
    });

    // NFT term: a check of the contract besides the backend's signature
    it("An expired NFT: no claim spot, deposit or new position; reinvest and compound into an open one; a batch skips a new one", async function () {
      const f = await loadFixture(mvpFixture);
      const { invest, ledger, testing, signer, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address); // position 1
      await credited(f, users[0], e18(100));
      await testing.setExpiry(users[0], await time.latest());

      await expect(deposit(f, users[0], 1n, e18(10), deployer.address)).revertedWithCustomError(invest, "MembershipExpired").withArgs(u0);
      await expect(deposit(f, users[0], 0n, e18(10), deployer.address)).revertedWithCustomError(invest, "MembershipExpired").withArgs(u0);
      await testing.setExpiry(users[3], await time.latest());
      const d = await deadline();
      const signature = await signFinCoreJoinV2(await invest.getAddress(), signer, users[3].address, deployer.address, d);
      await expect(invest.connect(users[3]).join(deployer, d, signature)).revertedWithCustomError(invest, "MembershipExpired");

      await expect(reinvest(f, users[0], 1n, e18(10))).emit(ledger, "Reinvested").withArgs(u0, FINCORE, 1, e18(10));
      await expect(reinvest(f, users[0], 0n, e18(10))).revertedWithCustomError(invest, "MembershipExpired").withArgs(u0);
      await setAutoCompound(f, users[0], true);
      const tx = compoundMarketing(f, [compoundRow(u0, 0n, e18(10))], "expired-new");
      await expect(tx).emit(ledger, "CompoundSkipped").withArgs(ethers.id("expired-new"), u0, FINCORE, 0);
      await expect(tx).emit(ledger, "MarketingCompounded").withArgs(ethers.id("expired-new"), u0, FINCORE, 0, e18(10), 0);
      await expect(compoundMarketing(f, [compoundRow(u0, 1n, e18(10))], "expired-open"))
        .emit(ledger, "MarketingCompounded")
        .withArgs(ethers.id("expired-open"), u0, FINCORE, 1, e18(10), e18(10));
    });

    it("The auto compound is a flag: it moves nothing and stops the marketing withdrawal", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, signer, users, id } = f;
      const u0 = await id(users[0]);
      await credited(f, users[0], e18(100));

      await expect(setAutoCompound(f, users[0], true)).emit(ledger, "AutoCompoundUpdated").withArgs(u0, FINCORE, true);
      expect(await ledger.autoCompound(u0, FINCORE)).eq(true);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(100));
      await expect(requestWithdraw(f, users[0], e18(10))).revertedWithCustomError(ledger, "AutoCompoundOn").withArgs(FINCORE);
      // a manual reinvest still works
      await expect(reinvest(f, users[0], 0n, e18(10))).emit(ledger, "Reinvested");

      await expect(setAutoCompound(f, users[0], false)).emit(ledger, "AutoCompoundUpdated").withArgs(u0, FINCORE, false);
      await expect(requestWithdraw(f, users[0], e18(10))).emit(ledger, "WithdrawRequested");

      const d = await deadline();
      const s = await signFinLedgerAutoCompound(await ledger.getAddress(), signer, users[0].address, FINCORE, true, d);
      await expect(ledger.connect(users[0]).setAutoCompound(FINCORE, false, d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[3]).setAutoCompound(FINCORE, true, d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await ledger.connect(users[0]).setAutoCompound(FINCORE, true, d, s);
      await expect(ledger.connect(users[0]).setAutoCompound(FINCORE, true, d, s)).revertedWithCustomError(ledger, "SignatureUsed");
    });

    it("Compounds the marketing by the amounts of the backend for users with the auto compound on", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, usdt, relayer, deployer, users, id } = f;
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[3], 0n, e18(500), deployer.address);
      await credited(f, users[0], e18(100));
      await credited(f, users[3], e18(50));
      await setAutoCompound(f, users[0], true);
      const batch = ethers.id("mc-1");

      const rows = [compoundRow(u0, 1n, e18(60)), compoundRow(u3, 2n, e18(50))];
      expect([...(await ledger.connect(relayer).compoundMarketing.staticCall(FINCORE, rows, batch))]).deep.eq([e18(60), 0n]);
      const tx = compoundMarketing(f, rows, "mc-1");
      await expect(tx).emit(ledger, "MarketingCompounded").withArgs(batch, u0, FINCORE, 1, e18(60), e18(60));
      // the auto compound is off for users[3]: the row is skipped, the balance stays for the withdrawal
      await expect(tx).emit(ledger, "MarketingCompounded").withArgs(batch, u3, FINCORE, 2, e18(50), 0);
      const entriesHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode([COMPOUND_ENTRIES_TYPE], [rows]));
      await expect(tx).emit(ledger, "MarketingCompoundRecorded").withArgs(batch, FINCORE, 2, e18(60), entriesHash);
      await expect(tx).changeTokenBalances(usdt, [invest, ledger], [0, 0]);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(40));
      expect(await ledger.balance(u3, FINCORE)).eq(e18(50));
      expect(await ledger.credited(u0, FINCORE)).eq(e18(100));
      expect(await ledger.batchBlock(batch)).eq((await ethers.provider.getBlock("latest"))!.number);

      // an amount above the balance is cut by it
      await expect(compoundMarketing(f, [compoundRow(u0, 1n, e18(100))], "mc-2"))
        .emit(ledger, "MarketingCompounded")
        .withArgs(ethers.id("mc-2"), u0, FINCORE, 1, e18(100), e18(40));
      expect(await ledger.balance(u0, FINCORE)).eq(0);

      // target 0 opens a position
      await credited(f, users[0], e18(10));
      await expect(compoundMarketing(f, [compoundRow(u0, 0n, e18(10))], "mc-3")).emit(invest, "PositionOpened").withArgs(u0, 3, 1);
    });

    it("Skips a closed target of the marketing compound and rejects a foreign one", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[3], 0n, e18(500), deployer.address);
      await credited(f, users[0], e18(100));
      await setAutoCompound(f, users[0], true);
      await closePositions(f, [1n]);

      const tx = compoundMarketing(f, [compoundRow(u0, 1n, e18(100))], "closed");
      await expect(tx).emit(ledger, "CompoundSkipped").withArgs(ethers.id("closed"), u0, FINCORE, 1);
      await expect(tx).emit(ledger, "MarketingCompounded").withArgs(ethers.id("closed"), u0, FINCORE, 1, e18(100), 0);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(100));

      await expect(compoundMarketing(f, [compoundRow(u0, 2n, e18(10))], "foreign"))
        .revertedWithCustomError(invest, "NotPositionOwner")
        .withArgs(2);
      await expect(compoundMarketing(f, [compoundRow(u0, 9n, e18(10))], "unknown"))
        .revertedWithCustomError(invest, "NotPositionOwner")
        .withArgs(9);
    });

    it("Accepts a marketing compound batch once, from the relayer, while not paused, sorted", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, multisig, other, users, id } = f;
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      const rows = [compoundRow(u0, 0n, e18(1))];

      await expect(ledger.connect(other).compoundMarketing(FINCORE, rows, ethers.id("x"))).revertedWithCustomError(ledger, "MissingRole");
      await expect(compoundMarketing(f, [], "empty")).revertedWithCustomError(ledger, "EmptyBatch");
      await expect(compoundMarketing(f, rows, "unknown", 3)).revertedWithCustomError(ledger, "UnknownProduct").withArgs(3);
      await expect(compoundMarketing(f, [compoundRow(u3, 0n, 1n), compoundRow(u0, 0n, 1n)], "order"))
        .revertedWithCustomError(ledger, "EntriesNotSorted")
        .withArgs(1);

      await compoundMarketing(f, rows, "once");
      await expect(compoundMarketing(f, rows, "once")).revertedWithCustomError(ledger, "BatchUsed").withArgs(ethers.id("once"));
      // the batch ids are common with the marketing
      await record(f, [row(u0, e18(1))], "common");
      await expect(compoundMarketing(f, rows, "common")).revertedWithCustomError(ledger, "BatchUsed").withArgs(ethers.id("common"));

      await ledger.connect(multisig).setPaused(true);
      await expect(compoundMarketing(f, rows, "paused")).revertedWithCustomError(ledger, "Paused");
    });

    it("Turns the balance into a withdrawal request", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, claim, signer, users, id } = f;
      const u0 = await id(users[0]);
      await credited(f, users[0], e18(100));

      const tx = requestWithdraw(f, users[0], e18(30));
      await expect(tx).emit(ledger, "WithdrawRequested").withArgs(u0, FINCORE, 1, e18(30));
      await expect(tx).emit(claim, "RequestCreated").withArgs(1, u0, FINCORE, e18(30), Kind.MARKETING);
      expect(await ledger.balance(u0, FINCORE)).eq(e18(70));
      expect(await ledger.credited(u0, FINCORE)).eq(e18(100));
      const request = await claim.request(1);
      expect([request.userId, request.productId, request.status, request.amount, request.fundedAt, request.kind]).deep.eq([
        u0,
        BigInt(FINCORE),
        BigInt(Status.PENDING),
        e18(30),
        0n,
        BigInt(Kind.MARKETING),
      ]);

      await expect(requestWithdraw(f, users[0], e18(71))).revertedWithCustomError(ledger, "NotEnoughBalance").withArgs(e18(70), e18(71));
      await expect(requestWithdraw(f, users[0], 0n)).revertedWithCustomError(ledger, "ZeroAmount");

      const d = await deadline();
      const s = await signFinLedgerWithdraw(await ledger.getAddress(), signer, users[0].address, FINCORE, e18(10), d);
      await expect(ledger.connect(users[0]).requestWithdraw(FINCORE, e18(11), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[3]).requestWithdraw(FINCORE, e18(10), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await ledger.connect(users[0]).requestWithdraw(FINCORE, e18(10), d, s);
      await expect(ledger.connect(users[0]).requestWithdraw(FINCORE, e18(10), d, s)).revertedWithCustomError(ledger, "SignatureUsed");
    });

    it("Follows the user id to a new wallet", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, daoFacet, dao, users, id } = f;
      const u0 = await id(users[0]);
      await credited(f, users[0], e18(100));
      await daoFacet.connect(await asDAO(dao)).changeWallet(users[5], users[0]);

      await expect(requestWithdraw(f, users[0], e18(10))).revertedWithCustomError(ledger, "UserNotExists");
      await expect(requestWithdraw(f, users[5], e18(10))).emit(ledger, "WithdrawRequested").withArgs(u0, FINCORE, 1, e18(10));
    });
  });

  describe("positions", function () {
    it("Closes positions by the relayer, an open one once", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, relayer, multisig, other, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[0], 0n, e18(100), ethers.ZeroAddress);

      await expect(ledger.connect(other).closePositions(FINCORE, [1])).revertedWithCustomError(ledger, "MissingRole");
      await expect(closePositions(f, [1n])).emit(invest, "PositionClosed").withArgs(u0, 1);
      expect([...(await invest.positionState(1))]).deep.eq([u0, BigInt(Position.CLOSED)]);
      expect([...(await invest.positionState(2))]).deep.eq([u0, BigInt(Position.OPEN)]);
      // a repeat does nothing
      await expect(closePositions(f, [1n])).not.emit(invest, "PositionClosed");
      await expect(closePositions(f, [1n, 2n])).emit(invest, "PositionClosed").withArgs(u0, 2);

      await expect(closePositions(f, [9n])).revertedWithCustomError(invest, "UnknownPosition").withArgs(9);
      await expect(ledger.connect(relayer).closePositions(3, [1])).revertedWithCustomError(ledger, "UnknownProduct").withArgs(3);
      await ledger.connect(multisig).setPaused(true);
      await expect(closePositions(f, [1n])).revertedWithCustomError(ledger, "Paused");
    });

    it("A closed position takes no money, a signature made before the closing included", async function () {
      const f = await loadFixture(mvpFixture);
      const { invest, testing, signer, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await testing.setLimit(users[0], e18(100));
      await record(f, [row(u0, e18(100))], "credit");

      // the counterexample of the backend: a top up signed while the position was open, the position closed after
      const d = await deadline();
      const s = await signFinCoreDeposit(await invest.getAddress(), signer, users[0].address, 1n, e18(10), ethers.ZeroAddress, d);
      await closePositions(f, [1n]);
      await expect(invest.connect(users[0]).deposit(1, e18(10), ethers.ZeroAddress, d, s))
        .revertedWithCustomError(invest, "WrongPositionStatus")
        .withArgs(1, Position.CLOSED);
      await expect(reinvest(f, users[0], 1n, e18(10)))
        .revertedWithCustomError(invest, "WrongPositionStatus")
        .withArgs(1, Position.CLOSED);
      await expect(reinvestPassive(f, users[0], 1n, e18(10), 0n))
        .revertedWithCustomError(invest, "WrongPositionStatus")
        .withArgs(1, Position.CLOSED);
      // a new position is still possible
      await expect(reinvest(f, users[0], 0n, e18(10))).emit(invest, "PositionOpened").withArgs(u0, 2, 1);
    });

    it("Refunds an open or closed position once, into a body request within the daily caps", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, claim, usdt, multisig, relayer, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[0], 0n, e18(2000), ethers.ZeroAddress);
      await closePositions(f, [2n]);

      // the amount is the backend's: the contract keeps no bodies
      const tx = requestRefund(f, users[0], 1n, e18(400));
      await expect(tx).emit(invest, "PositionRefunded").withArgs(u0, 1);
      await expect(tx).emit(ledger, "RefundRequested").withArgs(u0, FINCORE, 1, 1, e18(400));
      await expect(tx).emit(claim, "RequestCreated").withArgs(1, u0, FINCORE, e18(400), Kind.BODY);
      expect([...(await invest.positionState(1))]).deep.eq([u0, BigInt(Position.REFUNDED)]);
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([USER_CAP - e18(400), TOTAL_CAP - e18(400)]);
      await expect(requestRefund(f, users[0], 1n, e18(400)))
        .revertedWithCustomError(invest, "WrongPositionStatus")
        .withArgs(1, Position.REFUNDED);
      await expect(deposit(f, users[0], 1n, e18(10), ethers.ZeroAddress))
        .revertedWithCustomError(invest, "WrongPositionStatus")
        .withArgs(1, Position.REFUNDED);

      // a closed position is refunded too, within the daily caps common with the marketing and the passive
      await expect(requestRefund(f, users[0], 2n, e18(2000)))
        .revertedWithCustomError(ledger, "DailyCapExceeded")
        .withArgs(e18(600), e18(2000));
      await ledger.connect(multisig).setDailyCaps(TOTAL_CAP, TOTAL_CAP);
      await expect(requestRefund(f, users[0], 2n, e18(2000)))
        .emit(claim, "RequestCreated")
        .withArgs(2, u0, FINCORE, e18(2000), Kind.BODY);
      expect((await claim.request(2)).kind).eq(Kind.BODY);

      // paid like any request
      await claim.connect(multisig).deposit(e18(2400));
      await claim.connect(relayer).fund([1, 2]);
      await expect(claimRequests(f, users[0], [1n, 2n])).changeTokenBalances(usdt, [claim, users[0]], [-e18(2400), e18(2400)]);
    });

    it("Checks the position and every signed field of a refund", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, signer, multisig, other, deployer, users } = f;
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[3], 0n, e18(500), deployer.address);

      await expect(requestRefund(f, users[0], 2n, e18(100))).revertedWithCustomError(invest, "NotPositionOwner").withArgs(2);
      await expect(requestRefund(f, users[0], 9n, e18(100))).revertedWithCustomError(invest, "NotPositionOwner").withArgs(9);
      await expect(requestRefund(f, users[0], 1n, 0n)).revertedWithCustomError(ledger, "ZeroAmount");
      await expect(requestRefund({ ...f, signer: other } as Fixture, users[0], 1n, e18(100))).revertedWithCustomError(
        ledger,
        "WrongSignature"
      );

      const d = await deadline();
      const s = await signFinLedgerRefund(await ledger.getAddress(), signer, users[0].address, FINCORE, 1n, e18(100), d);
      await expect(ledger.connect(users[0]).requestRefund(FINCORE, 1, e18(101), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[0]).requestRefund(FINCORE, 2, e18(100), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[3]).requestRefund(FINCORE, 1, e18(100), d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await ledger.connect(multisig).setPaused(true);
      await expect(ledger.connect(users[0]).requestRefund(FINCORE, 1, e18(100), d, s)).revertedWithCustomError(ledger, "Paused");
      await ledger.connect(multisig).setPaused(false);
      await ledger.connect(users[0]).requestRefund(FINCORE, 1, e18(100), d, s);
      await expect(ledger.connect(users[0]).requestRefund(FINCORE, 1, e18(100), d, s)).revertedWithCustomError(ledger, "SignatureUsed");
    });
  });

  describe("passive", function () {
    it("Turns the passive into a withdrawal request without the NFT limit and the consent", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, claim, finPro, testing, view, usdt, multisig, relayer, users, id } = f;
      const u3 = await id(users[3]);
      await finPro.connect(users[3]).revokeFinPro();
      await testing.setLimit(users[3], 0);

      const tx = requestPassiveWithdraw(f, users[3], e18(100), 0n);
      await expect(tx).emit(ledger, "PassiveWithdrawRequested").withArgs(u3, FINCORE, 1, e18(100), e18(100));
      await expect(tx).emit(claim, "RequestCreated").withArgs(1, u3, FINCORE, e18(100), Kind.PASSIVE);
      expect(await ledger.passiveUsed(u3, FINCORE)).eq(e18(100));
      // the marketing is untouched
      expect(await ledger.balance(u3, FINCORE)).eq(0);
      expect(await ledger.credited(u3, FINCORE)).eq(0);
      expect(await ledger.marketerSince(u3)).eq(0);
      expect((await view.getUser(users[3])).limit).eq(0);
      expect([...(await ledger.dailyLeft(u3))]).deep.eq([USER_CAP - e18(100), TOTAL_CAP - e18(100)]);

      // the same passive can not leave twice: the backend signs the counter it saw
      await expect(requestPassiveWithdraw(f, users[3], e18(50), 0n))
        .revertedWithCustomError(ledger, "PassiveUsedChanged")
        .withArgs(e18(100), 0);
      await expect(requestPassiveWithdraw(f, users[3], e18(50), e18(100)))
        .emit(ledger, "PassiveWithdrawRequested")
        .withArgs(u3, FINCORE, 2, e18(50), e18(150));

      // funded and claimed like any request
      await claim.connect(multisig).deposit(e18(150));
      await claim.connect(relayer).fund([1, 2]);
      await expect(claimRequests(f, users[3], [1n, 2n])).changeTokenBalances(usdt, [claim, users[3]], [-e18(150), e18(150)]);
    });

    it("Fits a passive withdrawal into the daily caps common with the marketing or reverts", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, testing, users, id } = f;
      const u0 = await id(users[0]);
      await testing.setLimit(users[0], e18(100000));
      await record(f, [row(u0, e18(700))], "marketing");

      await expect(requestPassiveWithdraw(f, users[0], e18(301), 0n))
        .revertedWithCustomError(ledger, "DailyCapExceeded")
        .withArgs(e18(300), e18(301));
      await requestPassiveWithdraw(f, users[0], e18(300), 0n);
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([0n, TOTAL_CAP - e18(1000)]);
      // the marketing of the same day finds the cap spent
      await expect(record(f, [row(u0, e18(10))], "after"))
        .emit(ledger, "RecipientRecorded")
        .withArgs(ethers.id("after"), u0, e18(10), 0, 0);

      await time.increase(DAY);
      await requestPassiveWithdraw(f, users[0], e18(1000), e18(300));
      expect(await ledger.passiveUsed(u0, FINCORE)).eq(e18(1300));
    });

    it("Checks every signed field of a passive withdrawal", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, signer, multisig, other, users } = f;
      await expect(requestPassiveWithdraw(f, users[0], 0n, 0n)).revertedWithCustomError(ledger, "ZeroAmount");
      await expect(requestPassiveWithdraw(f, users[10], e18(1), 0n)).revertedWithCustomError(ledger, "UserNotExists");
      await expect(requestPassiveWithdraw({ ...f, signer: other } as Fixture, users[0], e18(1), 0n)).revertedWithCustomError(
        ledger,
        "WrongSignature"
      );

      const d = await deadline();
      const addr = await ledger.getAddress();
      const u0 = await f.id(users[0]);
      const s = await signFinLedgerPassiveWithdraw(addr, signer, users[0].address, u0, FINCORE, e18(10), 0n, d);
      await expect(ledger.connect(users[0]).requestPassiveWithdraw(FINCORE, e18(11), 0, d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[0]).requestPassiveWithdraw(FINCORE, e18(10), 1, d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[3]).requestPassiveWithdraw(FINCORE, e18(10), 0, d, s)).revertedWithCustomError(ledger, "WrongSignature");
      const unknown = await signFinLedgerPassiveWithdraw(addr, signer, users[0].address, u0, 3, e18(10), 0n, d);
      await expect(ledger.connect(users[0]).requestPassiveWithdraw(3, e18(10), 0, d, unknown))
        .revertedWithCustomError(ledger, "UnknownProduct")
        .withArgs(3);
      await ledger.connect(multisig).setPaused(true);
      await expect(ledger.connect(users[0]).requestPassiveWithdraw(FINCORE, e18(10), 0, d, s)).revertedWithCustomError(ledger, "Paused");
      await ledger.connect(multisig).setPaused(false);
      await ledger.connect(users[0]).requestPassiveWithdraw(FINCORE, e18(10), 0, d, s);
      await expect(ledger.connect(users[0]).requestPassiveWithdraw(FINCORE, e18(10), 0, d, s)).revertedWithCustomError(ledger, "SignatureUsed");

      await time.increaseTo(d + 1n);
      const late = await signFinLedgerPassiveWithdraw(addr, signer, users[0].address, u0, FINCORE, e18(1), e18(10), d);
      await expect(ledger.connect(users[0]).requestPassiveWithdraw(FINCORE, e18(1), e18(10), d, late)).revertedWithCustomError(
        ledger,
        "DeadlineExpired"
      );
    });

    it("Reinvests the passive by a signature with the counter and the daily caps", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, signer, multisig, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address);

      await expect(reinvestPassive(f, users[0], 1n, e18(100), 0n))
        .emit(ledger, "PassiveReinvested")
        .withArgs(u0, FINCORE, 1, e18(100), e18(100));
      expect(await ledger.passiveUsed(u0, FINCORE)).eq(e18(100));
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([USER_CAP - e18(100), TOTAL_CAP - e18(100)]);
      // the marketing is untouched
      expect(await ledger.balance(u0, FINCORE)).eq(0);
      expect(await ledger.marketerSince(u0)).eq(0);

      await expect(reinvestPassive(f, users[0], 1n, e18(10), 0n))
        .revertedWithCustomError(ledger, "PassiveUsedChanged")
        .withArgs(e18(100), 0);
      await expect(reinvestPassive(f, users[0], 0n, e18(10), e18(100))).emit(invest, "PositionOpened").withArgs(u0, 2, 1);
      await expect(reinvestPassive(f, users[0], 1n, e18(891), e18(110)))
        .revertedWithCustomError(ledger, "DailyCapExceeded")
        .withArgs(e18(890), e18(891));
      await expect(reinvestPassive(f, users[0], 1n, 0n, e18(110))).revertedWithCustomError(ledger, "ZeroAmount");

      const d = await deadline();
      const s = await signFinLedgerPassiveReinvest(await ledger.getAddress(), signer, users[0].address, u0, FINCORE, 1n, e18(10), e18(110), d);
      await expect(ledger.connect(users[0]).reinvestPassive(FINCORE, 2, e18(10), e18(110), d, s)).revertedWithCustomError(
        ledger,
        "WrongSignature"
      );
      await ledger.connect(multisig).setPaused(true);
      await expect(ledger.connect(users[0]).reinvestPassive(FINCORE, 1, e18(10), e18(110), d, s)).revertedWithCustomError(
        ledger,
        "Paused"
      );
      await ledger.connect(multisig).setPaused(false);
      await ledger.connect(users[0]).reinvestPassive(FINCORE, 1, e18(10), e18(110), d, s);
      await expect(ledger.connect(users[0]).reinvestPassive(FINCORE, 1, e18(10), e18(110), d, s)).revertedWithCustomError(
        ledger,
        "SignatureUsed"
      );
    });

    it("Keeps the share of the passive to compound set by a signature", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, signer, users, id } = f;
      const u0 = await id(users[0]);
      expect(await ledger.passiveCompound(u0, FINCORE)).eq(0);
      await expect(setPassiveCompound(f, users[0], 3000)).emit(ledger, "PassiveCompoundUpdated").withArgs(u0, FINCORE, 3000);
      expect(await ledger.passiveCompound(u0, FINCORE)).eq(3000);
      await setPassiveCompound(f, users[0], 0);
      expect(await ledger.passiveCompound(u0, FINCORE)).eq(0);

      await expect(setPassiveCompound(f, users[0], 10001)).revertedWithCustomError(ledger, "WrongPercent").withArgs(10001);
      await expect(setPassiveCompound(f, users[0], 100, 3)).revertedWithCustomError(ledger, "UnknownProduct").withArgs(3);
      const d = await deadline();
      const s = await signFinLedgerPassiveCompound(await ledger.getAddress(), signer, users[0].address, FINCORE, 5000, d);
      await expect(ledger.connect(users[0]).setPassiveCompound(FINCORE, 5001, d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await expect(ledger.connect(users[3]).setPassiveCompound(FINCORE, 5000, d, s)).revertedWithCustomError(ledger, "WrongSignature");
      await ledger.connect(users[0]).setPassiveCompound(FINCORE, 5000, d, s);
      await expect(ledger.connect(users[0]).setPassiveCompound(FINCORE, 5000, d, s)).revertedWithCustomError(ledger, "SignatureUsed");
    });

    it("Compounds the amounts of the backend for users with the compound on, without the NFT limit", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, view, relayer, deployer, users, id } = f;
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[3], 0n, e18(500), deployer.address);
      await setPassiveCompound(f, users[0], 5000);
      const limit = (await view.getUser(users[0])).limit;
      const batch = ethers.id("p-1");

      // the percent is for the reporting: the backend sends the amount it counted, the contract takes it as is
      const rows = [compoundRow(u0, 1n, e18(37)), compoundRow(u3, 2n, e18(100))];
      expect([...(await ledger.connect(relayer).recordPassiveCompound.staticCall(FINCORE, rows, batch))]).deep.eq([e18(37), 0n]);
      const tx = compoundPassive(f, rows, "p-1");
      await expect(tx).emit(ledger, "PassiveCompounded").withArgs(batch, u0, FINCORE, 1, e18(37), 5000, e18(37));
      // the compound is off for users[3]: the row is skipped, the passive stays for the withdrawal
      await expect(tx).emit(ledger, "PassiveCompounded").withArgs(batch, u3, FINCORE, 2, e18(100), 0, 0);
      const entriesHash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode([COMPOUND_ENTRIES_TYPE], [rows]));
      await expect(tx).emit(ledger, "PassiveCompoundRecorded").withArgs(batch, FINCORE, 2, e18(37), entriesHash);

      expect(await ledger.passiveUsed(u0, FINCORE)).eq(e18(37));
      expect(await ledger.passiveUsed(u3, FINCORE)).eq(0);
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([USER_CAP - e18(37), TOTAL_CAP - e18(37)]);
      expect(await ledger.batchBlock(batch)).eq((await ethers.provider.getBlock("latest"))!.number);
      // the marketing and the NFT limit are untouched
      expect(await ledger.balance(u0, FINCORE)).eq(0);
      expect(await ledger.marketerSince(u0)).eq(0);
      expect((await view.getUser(users[0])).limit).eq(limit);

      // target 0 opens a position
      await expect(compoundPassive(f, [compoundRow(u0, 0n, e18(10))], "p-2")).emit(invest, "PositionOpened").withArgs(u0, 3, 1);
    });

    it("Skips a closed target of the passive compound and rejects a foreign one", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, invest, deployer, users, id } = f;
      const u0 = await id(users[0]);
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[3], 0n, e18(500), deployer.address);
      await setPassiveCompound(f, users[0], 10000);
      await closePositions(f, [1n]);

      const tx = compoundPassive(f, [compoundRow(u0, 1n, e18(100))], "closed");
      await expect(tx).emit(ledger, "CompoundSkipped").withArgs(ethers.id("closed"), u0, FINCORE, 1);
      await expect(tx).emit(ledger, "PassiveCompounded").withArgs(ethers.id("closed"), u0, FINCORE, 1, e18(100), 10000, 0);
      expect(await ledger.passiveUsed(u0, FINCORE)).eq(0);
      expect([...(await ledger.dailyLeft(u0))]).deep.eq([USER_CAP, TOTAL_CAP]);

      await expect(compoundPassive(f, [compoundRow(u0, 2n, e18(100))], "foreign")).revertedWithCustomError(invest, "NotPositionOwner").withArgs(2);
      await expect(compoundPassive(f, [compoundRow(u0, 9n, e18(100))], "unknown")).revertedWithCustomError(invest, "NotPositionOwner").withArgs(9);
    });

    it("Cuts the passive compound by the daily caps common with the marketing", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, multisig, testing, deployer, users, id } = f;
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      await deposit(f, users[0], 0n, e18(500), deployer.address);
      await deposit(f, users[3], 0n, e18(500), deployer.address);
      await setPassiveCompound(f, users[0], 10000);
      await setPassiveCompound(f, users[3], 10000);
      await ledger.connect(multisig).setDailyCaps(USER_CAP, e18(1500));
      await testing.setLimit(users[0], e18(100000));
      await record(f, [row(u0, e18(700))], "marketing");

      const tx = compoundPassive(f, [compoundRow(u0, 1n, e18(1000)), compoundRow(u3, 2n, e18(1000))], "caps");
      // users[0]: 1000 - 700 of the marketing; users[3]: 1500 - 1000 already spent in total
      await expect(tx).emit(ledger, "PassiveCompounded").withArgs(ethers.id("caps"), u0, FINCORE, 1, e18(1000), 10000, e18(300));
      await expect(tx).emit(ledger, "PassiveCompounded").withArgs(ethers.id("caps"), u3, FINCORE, 2, e18(1000), 10000, e18(500));
      expect([...(await ledger.dailyLeft(u3))]).deep.eq([USER_CAP - e18(500), 0n]);
      expect(await ledger.passiveUsed(u0, FINCORE)).eq(e18(300));
    });

    it("Accepts a passive batch once, from the relayer, while not paused, sorted", async function () {
      const f = await loadFixture(mvpFixture);
      const { ledger, multisig, other, users, id } = f;
      const [u0, u3] = [await id(users[0]), await id(users[3])];
      const rows = [compoundRow(u0, 0n, e18(1))];

      await expect(ledger.connect(other).recordPassiveCompound(FINCORE, rows, ethers.id("x"))).revertedWithCustomError(ledger, "MissingRole");
      await expect(compoundPassive(f, [], "empty")).revertedWithCustomError(ledger, "EmptyBatch");
      await expect(compoundPassive(f, rows, "unknown", 3)).revertedWithCustomError(ledger, "UnknownProduct").withArgs(3);
      await expect(compoundPassive(f, [compoundRow(u3, 0n, 1n), compoundRow(u0, 0n, 1n)], "order"))
        .revertedWithCustomError(ledger, "EntriesNotSorted")
        .withArgs(1);
      await expect(compoundPassive(f, [compoundRow(u0, 0n, 1n), compoundRow(u0, 0n, 1n)], "dup"))
        .revertedWithCustomError(ledger, "EntriesNotSorted")
        .withArgs(1);

      await compoundPassive(f, rows, "once");
      await expect(compoundPassive(f, rows, "once")).revertedWithCustomError(ledger, "BatchUsed").withArgs(ethers.id("once"));
      // the batch ids are common with the marketing
      await record(f, [row(u0, e18(1))], "common");
      await expect(compoundPassive(f, rows, "common")).revertedWithCustomError(ledger, "BatchUsed").withArgs(ethers.id("common"));

      await ledger.connect(multisig).setPaused(true);
      await expect(compoundPassive(f, rows, "paused")).revertedWithCustomError(ledger, "Paused");
    });
  });
});

describe("FinClaim", function () {
  it("Takes requests from the ledger only", async function () {
    const { claim, other } = await loadFixture(mvpFixture);
    await expect(claim.connect(other).createRequest(1, FINCORE, e18(1), Kind.MARKETING)).revertedWithCustomError(claim, "NotLedger").withArgs(other.address);
  });

  it("Funds whole requests from the multisig reserve by the backend and pays them by a signed claim", async function () {
    const f = await loadFixture(mvpFixture);
    const { claim, usdt, multisig, relayer, other, users, id } = f;
    const u0 = await id(users[0]);
    await makeRequests(f, users[0], [e18(10), e18(20), e18(5)]);

    await expect(claim.connect(relayer).deposit(e18(1))).revertedWithCustomError(claim, "MissingRole");
    await expect(claim.connect(multisig).deposit(0)).revertedWithCustomError(claim, "ZeroAmount");
    let tx: any = await claim.connect(multisig).deposit(e18(32));
    await expect(tx).emit(claim, "Deposited").withArgs(multisig.address, e18(32));
    await expect(tx).changeTokenBalances(usdt, [multisig, claim], [-e18(32), e18(32)]);
    expect(await claim.reserve()).eq(e18(32));

    await expect(claim.connect(other).fund([1])).revertedWithCustomError(claim, "MissingRole");
    await expect(claim.connect(multisig).fund([1])).revertedWithCustomError(claim, "MissingRole");
    await expect(claim.connect(relayer).fund([9])).revertedWithCustomError(claim, "WrongStatus").withArgs(9, Status.NONE);
    // the backend can not give the requests more than the reserve holds
    await expect(claim.connect(relayer).fund([1, 2, 3]))
      .revertedWithCustomError(claim, "InsufficientReserve")
      .withArgs(e18(32), e18(35));
    tx = await claim.connect(relayer).fund([1, 2]);
    await expect(tx).emit(claim, "RequestFunded").withArgs(1, u0, FINCORE, e18(10), (await time.latest()) + 365 * DAY);
    await expect(tx).changeTokenBalances(usdt, [relayer, claim], [0, 0]);
    await expect(claim.connect(relayer).fund([2])).revertedWithCustomError(claim, "WrongStatus").withArgs(2, Status.FUNDED);
    await expect(claim.connect(relayer).fund([3])).revertedWithCustomError(claim, "InsufficientReserve").withArgs(e18(2), e18(5));
    expect(await claim.reserve()).eq(e18(2));
    expect(await claim.outstanding()).eq(e18(30));
    expect(await usdt.balanceOf(claim)).eq(e18(32));
    expect(await claim.fundedByProduct(FINCORE)).eq(e18(30));
    expect(await claim.expiresAt(1)).eq((await claim.request(1)).fundedAt + BigInt(365 * DAY));
    expect(await claim.expiresAt(3)).eq(0);

    // a pending request can not be claimed
    await expect(claimRequests(f, users[0], [1n, 3n])).revertedWithCustomError(claim, "WrongStatus").withArgs(3, Status.PENDING);

    tx = claimRequests(f, users[0], [1n, 2n]);
    await expect(tx).emit(claim, "RequestClaimed").withArgs(1, u0, FINCORE, e18(10), users[0].address);
    await expect(tx).emit(claim, "RequestClaimed").withArgs(2, u0, FINCORE, e18(20), users[0].address);
    await expect(tx).changeTokenBalances(usdt, [claim, users[0]], [-e18(30), e18(30)]);
    expect((await claim.request(1)).status).eq(Status.CLAIMED);
    expect(await claim.outstanding()).eq(0);
    expect(await claim.reserve()).eq(e18(2));
    expect(await usdt.balanceOf(claim)).eq(e18(2));
    expect(await claim.claimedByProduct(FINCORE)).eq(e18(30));

    await expect(claimRequests(f, users[0], [1n])).revertedWithCustomError(claim, "WrongStatus").withArgs(1, Status.CLAIMED);
    await expect(claimRequests(f, users[0], [])).revertedWithCustomError(claim, "NothingToClaim");
    await expect(claimRequests(f, users[10], [3n])).revertedWithCustomError(claim, "UserNotExists");
  });

  it("Gives the multisig back only the reserve not given to requests", async function () {
    const f = await loadFixture(mvpFixture);
    const { claim, usdt, multisig, relayer, other, users } = f;
    await makeRequests(f, users[0], [e18(10)]);
    await claim.connect(multisig).deposit(e18(15));
    await claim.connect(relayer).fund([1]);

    await expect(claim.connect(relayer).withdrawReserve(e18(1), relayer)).revertedWithCustomError(claim, "MissingRole");
    await expect(claim.connect(multisig).withdrawReserve(e18(1), ethers.ZeroAddress)).revertedWithCustomError(claim, "ZeroAddress");
    await expect(claim.connect(multisig).withdrawReserve(e18(6), other))
      .revertedWithCustomError(claim, "InsufficientReserve")
      .withArgs(e18(5), e18(6));
    const tx = claim.connect(multisig).withdrawReserve(e18(5), other);
    await expect(tx).emit(claim, "ReserveWithdrawn").withArgs(other.address, e18(5));
    await expect(tx).changeTokenBalances(usdt, [claim, other], [-e18(5), e18(5)]);
    expect(await claim.reserve()).eq(0);

    // the funded request is still paid in full
    await expect(claimRequests(f, users[0], [1n])).changeTokenBalances(usdt, [claim, users[0]], [-e18(10), e18(10)]);
    expect(await usdt.balanceOf(claim)).eq(0);
  });

  it("Checks the owner and every signed field of a claim", async function () {
    const f = await loadFixture(mvpFixture);
    const { claim, multisig, relayer, signer, other, users } = f;
    await makeRequests(f, users[0], [e18(10)]);
    await makeRequests(f, users[3], [e18(10)]);
    await claim.connect(multisig).deposit(e18(20));
    await claim.connect(relayer).fund([1, 2]);

    await expect(claimRequests(f, users[3], [1n])).revertedWithCustomError(claim, "NotRequestOwner").withArgs(1);
    await expect(claimRequests({ ...f, signer: other } as Fixture, users[0], [1n])).revertedWithCustomError(claim, "WrongSignature");

    const d = await deadline();
    const addr = await claim.getAddress();
    const s = await signFinClaim(addr, signer, users[0].address, [1n], d);
    await expect(claim.connect(users[0]).claim([1, 2], d, s)).revertedWithCustomError(claim, "WrongSignature");
    await expect(claim.connect(users[3]).claim([1], d, s)).revertedWithCustomError(claim, "WrongSignature");
    await claim.connect(users[0]).claim([1], d, s);
    await expect(claim.connect(users[0]).claim([1], d, s)).revertedWithCustomError(claim, "SignatureUsed");

    await time.increaseTo(d + 1n);
    const late = await signFinClaim(addr, signer, users[3].address, [2n], d);
    await expect(claim.connect(users[3]).claim([2], d, late)).revertedWithCustomError(claim, "DeadlineExpired");
  });

  it("Lists the requests of a user page by page", async function () {
    const f = await loadFixture(mvpFixture);
    const { claim, users, id } = f;
    await makeRequests(f, users[0], [e18(1), e18(2)]);
    await makeRequests(f, users[3], [e18(3)]);
    const u0 = await id(users[0]);

    expect(await claim.requestsCount(u0)).eq(2);
    let [ids, next] = await claim.requestsOf(u0, 0, 1);
    expect([[...ids], next]).deep.eq([[1n], 1n]);
    [ids, next] = await claim.requestsOf(u0, next, 5);
    expect([[...ids], next]).deep.eq([[2n], 0n]);
    expect(await claim.nextRequestId()).eq(4);
  });

  it("Sends a request unclaimed for a year since its funding to the DA pool", async function () {
    const f = await loadFixture(mvpFixture);
    const { claim, usdt, view, multisig, relayer, other, users } = f;
    await makeRequests(f, users[0], [e18(10), e18(7), e18(1)]);
    await claim.connect(multisig).deposit(e18(17));
    await claim.connect(relayer).fund([1]);
    const expiresAt = await claim.expiresAt(1);
    await time.increase(200 * DAY);
    await claim.connect(relayer).fund([2]);

    await time.increaseTo(expiresAt);
    // still claimable at the last second: nothing to sweep
    expect(await claim.sweep.staticCall([1])).eq(0);
    await time.increaseTo(expiresAt + 1n);
    await expect(claimRequests(f, users[0], [1n])).revertedWithCustomError(claim, "ClaimExpired").withArgs(1);

    const reserve = await view.getTokenReserveBalance();
    const tx = claim.connect(other).sweep([1, 2, 3, 999]);
    await expect(tx).emit(claim, "RequestExpired").withArgs(1, await f.id(users[0]), FINCORE, e18(10));
    await expect(tx).changeTokenBalances(usdt, [claim, await view.getAddress()], [-e18(10), e18(10)]);
    expect(await view.getTokenReserveBalance()).eq(reserve + e18(10));
    expect((await claim.request(1)).status).eq(Status.EXPIRED);
    expect((await claim.request(2)).status).eq(Status.FUNDED);
    expect((await claim.request(3)).status).eq(Status.PENDING);
    expect(await claim.expiredByProduct(FINCORE)).eq(e18(10));
    expect(await claim.outstanding()).eq(e18(7));
    // a second sweep finds nothing
    await expect(claim.sweep([1])).not.emit(claim, "RequestExpired");
  });

  it("Follows the user id to a new wallet", async function () {
    const f = await loadFixture(mvpFixture);
    const { claim, daoFacet, dao, multisig, relayer, users } = f;
    await makeRequests(f, users[0], [e18(10)]);
    await claim.connect(multisig).deposit(e18(10));
    await claim.connect(relayer).fund([1]);
    await daoFacet.connect(await asDAO(dao)).changeWallet(users[5], users[0]);

    await expect(claimRequests(f, users[0], [1n])).revertedWithCustomError(claim, "UserNotExists");
    await expect(claimRequests(f, users[5], [1n])).emit(claim, "RequestClaimed");
  });
});

describe("FinPro MVP upgradeability", function () {
  it("Every contract is a valid upgradeable implementation and initializes once", async function () {
    const { adminContract, view, usdt, tree, invest, ledger, claim, params } = await loadFixture(mvpFixture);
    const diamond = await view.getAddress();
    for (const name of ["FinCoreInvestV2", "FinLedger", "FinClaim", "FinParams"]) {
      await upgrades.validateImplementation(await ethers.getContractFactory(name));
    }

    const investArgs = [diamond, tree.target, usdt.target, params.target, ledger.target, FINCORE] as const;
    const claimArgs = [diamond, usdt.target, ledger.target] as const;
    await expect(invest.initialize(...investArgs)).revertedWithCustomError(invest, "InvalidInitialization");
    await expect(ledger.initialize(diamond, 1, 1)).revertedWithCustomError(ledger, "InvalidInitialization");
    await expect(claim.initialize(...claimArgs)).revertedWithCustomError(claim, "InvalidInitialization");
    await expect(params.initialize(diamond, 500, LEVELS, TIERS, view, [])).revertedWithCustomError(params, "InvalidInitialization");

    // the configuration lives in the proxy storage, the AdminContract is asked from the diamond
    expect([
      await invest.diamond(),
      await invest.tree(),
      await invest.paymentToken(),
      await invest.params(),
      await invest.ledger(),
      await invest.productId(),
    ]).deep.eq([...investArgs.slice(0, 5), BigInt(FINCORE)]);
    expect(await ledger.diamond()).eq(diamond);
    expect([await claim.diamond(), await claim.paymentToken(), await claim.ledger()]).deep.eq(claimArgs);
    expect(await params.diamond()).eq(diamond);
    for (const contract of [invest, ledger, claim, params, tree]) {
      expect(await contract.adminContract()).eq(adminContract.target);
    }

    // EIP-712 domains
    for (const [contract, name, version] of [
      [invest, "FinCoreInvest", "2"],
      [ledger, "FinLedger", "1"],
      [claim, "FinClaim", "1"],
    ] as const) {
      const domain = await contract.eip712Domain();
      expect([domain.name, domain.version, domain.verifyingContract]).deep.eq([name, version, contract.target]);
    }
  });

  it("Rejects zero addresses on initialization", async function () {
    const { view, usdt, tree, params, ledger } = await loadFixture(mvpFixture);
    const diamond = await view.getAddress();
    const zero = ethers.ZeroAddress;
    const cases: [string, unknown[]][] = [
      ["FinCoreInvestV2", [diamond, zero, usdt.target, params.target, ledger.target, FINCORE]],
      ["FinCoreInvestV2", [diamond, tree.target, usdt.target, params.target, zero, FINCORE]],
      ["FinCoreInvestV2", [zero, tree.target, usdt.target, params.target, ledger.target, FINCORE]],
      ["FinLedger", [zero, USER_CAP, TOTAL_CAP]],
      ["FinClaim", [diamond, usdt.target, zero]],
      ["FinClaim", [diamond, zero, ledger.target]],
      ["FinClaim", [zero, usdt.target, ledger.target]],
      ["FinParams", [zero, 500, LEVELS, TIERS, diamond, []]],
    ];
    for (const [name, args] of cases) {
      const factory = await ethers.getContractFactory(name);
      await expect(upgrades.deployProxy(factory, args)).revertedWithCustomError(factory, "ZeroAddress");
    }
  });

  it("Every contract follows the AdminContract of the diamond", async function () {
    const { view, tree, invest, ledger, claim, params, multisig } = await loadFixture(mvpFixture);
    const next = await switchAdminContract(await view.getAddress());
    for (const contract of [invest, ledger, claim, params, tree]) {
      expect(await contract.adminContract()).eq(next.target);
    }

    // FINPRO_ADMIN_ROLE and FINCORE_ADMIN_ROLE of the old AdminContract stop working everywhere at once
    const calls: [any, () => Promise<unknown>][] = [
      [params, () => params.connect(multisig).setCompany(multisig)],
      [ledger, () => ledger.connect(multisig).setPaused(true)],
      [claim, () => claim.connect(multisig).withdrawReserve(0, multisig)],
      [invest, () => invest.connect(multisig).withdrawFunds(0, multisig)],
    ];
    for (const [contract, call] of calls) await expect(call()).revertedWithCustomError(contract, "MissingRole");

    await next.grantRole(await ledger.FINPRO_ADMIN_ROLE(), multisig);
    await next.grantRole(await invest.FINCORE_ADMIN_ROLE(), multisig);
    for (const [, call] of calls) await call();
  });
});
