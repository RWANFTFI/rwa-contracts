import { impersonateAccount, loadFixture, mine, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { depositSigned, getSelectors, signatureDeadline, signSell } from "./utils/testHelpers";

// NFT term: the term of a regular NFT from every purchase and of a gift from its activation, the legacy dates, the
// marketing that sees an expired NFT as one with the limit 0, the purchases after the expiry, the renewal by term (the
// backend batch and inside an accrual), the freezes released by any AutoBuy, DAO terms, the DA and FinPro of an
// expired user.

const DAY = 24 * 60 * 60;
const YEAR = 365 * DAY;
const REGULAR_TERM = 1095 * DAY;
const SLOT = 10 * 60;
const [REGULAR, GIFT] = [1, 2]; // LibTypes.TypeNFT
const Reason = { PURCHASE: 0, REBUY: 1, UPGRADE: 2, AUTO_BUY: 3, AUTO_RENEW: 4, AFTER_EXPIRY: 5, GIFT_ACTIVATION: 6, TEST: 7 };
const Skip = { NO_NFT: 0, BANNED: 1, ACTIVE: 2, DISABLED: 3, GIFT: 4, LEVEL_CLOSED: 5, NO_ATTEMPTS: 6, LOW_BALANCE: 7, PRICE_NOT_CONFIRMED: 8, PRICE_ABOVE_CONFIRMED: 9 };
const NFT_PRICE = 0; // LibTypes.NftField.Price
const BUSINESS_SALE = 19; // LibTypes.ParameterField
const UserFlag = { AUTO_BUY: 0, AUTO_RENEW: 1, FINPRO_CONSENT: 2 };
const Action = { DISTRIBUTION: 0, MATCHING: 1, SPONSOR: 2, UNFREEZE: 5 };
const [REGULAR_TERM_FIELD, GIFT_TERM_FIELD] = [42, 43]; // LibTypes.ParameterField
const LEVEL = 5; // 550 USDT, Matching from level 4
const GIFT_LEVEL = 6; // upgrades to regular level 4 and up while active

describe("NFT term", function () {
  async function world() {
    const f = await deployFixture();
    let unlock = 0n;
    for (let level = 1; level <= 10; level++) {
      const u = (await f.parameters.getRegular(level)).unlocksAfter;
      if (u > unlock) unlock = u;
    }
    await time.setNextBlockTimestamp(unlock);
    await mine();
    return { ...f, diamond: await f.marketing.getAddress() };
  }

  async function daoSigner(f: any) {
    const dao = await f.dao.getAddress();
    await impersonateAccount(dao);
    await setBalance(dao, parseEther("1"));
    return ethers.getSigner(dao);
  }

  /// a first purchase of a regular NFT under `sponsor`: the price deposited, the user placed by the purchase itself
  async function first(f: any, signer: any, level: number, sponsor: any) {
    const price = (await f.parameters.getRegular(level)).price;
    await depositSigned(f.payment, f.signer, signer, price, f.txFee);
    return f.marketing.connect(signer).buyNFT(level, sponsor, [], { value: f.txFee });
  }

  const idOf = (f: any, signer: any) => f.view.getUserIdByAddress(signer);
  const expiryOf = async (f: any, signer: any) => f.account.getExpiry(await idOf(f, signer));
  /// the term ends at the current block: the next transaction sees the NFT expired
  const expire = async (f: any, signer: any) => f.testing.setExpiry(signer, await time.latest());

  function logs(f: any, receipt: any) {
    return receipt.logs
      .map((log: any) => {
        try {
          return { index: log.index, ...f.serviceFacet.interface.parseLog(log) };
        } catch {
          return null;
        }
      })
      .filter((e: any) => e !== null && e.name !== undefined);
  }
  const paid = (events: any[], user: string, action?: number) =>
    events.filter((e) => e.name === "BalanceUpdated" && e.args.user === user && e.args.isAdd && (action === undefined || Number(e.args.action) === action));

  /// a chain of first purchases: users[1] under the root, each next one under the previous one, all at LEVEL
  async function chain(f: any, n: number) {
    let sponsor = f.deployer;
    for (let i = 1; i <= n; i++) {
      await first(f, f.users[i], LEVEL, sponsor);
      sponsor = f.users[i];
    }
  }

  it("Init: the mainnet terms and ranges, the legacy dates once, the root on the legacy date", async function () {
    const f = await loadFixture(world);
    const [regular, gift] = await f.account.legacyDeadlines();
    expect(regular - gift).eq(BigInt(REGULAR_TERM - YEAR));
    expect(await f.parameters.getParameter(REGULAR_TERM_FIELD, 0)).eq(REGULAR_TERM);
    expect(await f.parameters.getParameter(GIFT_TERM_FIELD, 0)).eq(YEAR);
    expect([...(await f.parameters.getParameterRange(REGULAR_TERM_FIELD, 0))]).deep.eq([BigInt(YEAR), BigInt(5 * YEAR)]);
    expect([...(await f.parameters.getParameterRange(GIFT_TERM_FIELD, 0))]).deep.eq([BigInt(YEAR), BigInt(5 * YEAR)]);
    // the root's fake NFT was there before: the legacy date of a regular NFT
    expect(await expiryOf(f, f.deployer)).eq(regular);
    // a second run is refused
    const cut = await ethers.getContractAt("IDiamondCut", f.diamond);
    await expect(cut.diamondCut([], f.membershipInit, f.membershipInit.interface.encodeFunctionData("init", [REGULAR_TERM, YEAR, YEAR, 5 * YEAR, YEAR, 5 * YEAR])))
      .revertedWithCustomError(f.membershipInit, "MembershipAlreadyInitialized");
    // no NFT — no term
    await depositSigned(f.payment, f.signer, f.users[20], parseEther("1"), f.txFee);
    expect(await expiryOf(f, f.users[20])).eq(0);
    expect(await f.account.isMembershipActive(await idOf(f, f.users[20]))).eq(false);
  });

  it("A purchase writes now + 3 years by user id, active up to the second before the end, expired from it on", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const sponsor = f.users[1];
    const id = await idOf(f, sponsor);
    const end = await expiryOf(f, sponsor);
    expect(end).eq(BigInt(await time.latest()) + BigInt(REGULAR_TERM));

    // the sponsor's bonus of a first purchase a second before the end is paid, at the end it is frozen
    const price = (await f.parameters.getRegular(LEVEL)).price;
    await depositSigned(f.payment, f.signer, f.users[2], price, f.txFee);
    await depositSigned(f.payment, f.signer, f.users[3], price, f.txFee);
    const before = (await f.view.getUser(sponsor)).balance;
    await time.setNextBlockTimestamp(end - 1n);
    await expect(f.marketing.connect(f.users[2]).buyNFT(LEVEL, sponsor, [], { value: f.txFee })).not.emit(f.marketing, "Frozen");
    expect((await f.view.getUser(sponsor)).balance).gt(before);
    await time.setNextBlockTimestamp(end);
    await expect(f.marketing.connect(f.users[3]).buyNFT(LEVEL, sponsor, [], { value: f.txFee })).emit(f.marketing, "Frozen");
    expect(await f.account.isMembershipActive(id)).eq(false);
  });

  it("Legacy: an NFT without its own term takes the date of the update; the first purchase after it writes its own", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const user = f.users[1];
    const [regular] = await f.account.legacyDeadlines();
    // back to the legacy date, as an NFT bought before the update
    await f.testing.setExpiry(user, 0);
    expect(await expiryOf(f, user)).eq(regular);
    await f.testing.setLimit(user, 0);
    await f.testing.setBalance(user, parseEther("10000"), 0);
    await f.marketing.connect(user).reBuy([], { value: f.txFee });
    expect(await expiryOf(f, user)).eq(BigInt(await time.latest()) + BigInt(REGULAR_TERM));
  });

  it("DAO changes a term within 1-5 years: new purchases only, the written dates stay", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const written = await expiryOf(f, f.users[1]);
    const dao = await daoSigner(f);
    await expect(f.parameters.connect(dao).applyParameterUpdates([{ field: REGULAR_TERM_FIELD, index: 0, value: YEAR - 1 }]))
      .revertedWithCustomError(f.parameters, "OutOfRange")
      .withArgs(YEAR - 1, YEAR, 5 * YEAR);
    await expect(f.parameters.connect(dao).applyParameterUpdates([{ field: REGULAR_TERM_FIELD, index: 0, value: 5 * YEAR + 1 }]))
      .revertedWithCustomError(f.parameters, "OutOfRange");
    await expect(f.parameters.connect(dao).applyParameterUpdates([{ field: REGULAR_TERM_FIELD, index: 0, value: YEAR }]))
      .emit(f.parameters, "ParametersUpdated");
    expect(await expiryOf(f, f.users[1])).eq(written);
    await first(f, f.users[2], LEVEL, f.users[1]);
    expect(await expiryOf(f, f.users[2])).eq(BigInt(await time.latest()) + BigInt(YEAR));
  });

  it("Marketing: the expired is skipped in the tree, his Sponsor Bonus of a repeat purchase and his Matching go to the company, his limit stays", async function () {
    const f = await loadFixture(world);
    await chain(f, 4); // root <- 1 <- 2 <- 3 <- 4, the tree is the same chain
    const [u1, u2, u3, u4] = [f.users[1], f.users[2], f.users[3], f.users[4]];
    await expire(f, u2);
    const limit2 = (await f.view.getUser(u2)).limit;
    const balance2 = (await f.view.getUser(u2)).balance;

    // a first purchase under 4: tree level 1 (4) is 0%, level 2 is 3, level 3 falls on the expired 2 and goes up to 1
    const tx = await first(f, f.users[5], LEVEL, u4);
    const events = logs(f, await tx.wait());
    expect(paid(events, u2.address)).length(0);
    expect(events.some((e: any) => e.name === "LostProfit" && e.args.user === u2.address)).eq(true);
    const tree1 = paid(events, u1.address, Action.DISTRIBUTION);
    expect(tree1.map((e: any) => Number(e.args.level))).include(3);
    expect((await f.view.getUser(u2)).limit).eq(limit2);
    expect((await f.view.getUser(u2)).balance).eq(balance2);

    // Matching of a purchase under 3: the sponsor's sponsor 2 is expired, its share goes to the company
    const tx2 = await first(f, f.users[6], LEVEL, u3);
    const events2 = logs(f, await tx2.wait());
    expect(paid(events2, u2.address)).length(0);
    expect(paid(events2, u3.address, Action.SPONSOR)).length(1);

    // a repeat purchase under the expired 2: no Sponsor Bonus, no freeze
    await f.testing.setLimit(u3, 0);
    await f.testing.setBalance(u3, parseEther("10000"), 0);
    const tx3 = await f.marketing.connect(u3).reBuy([], { value: f.txFee });
    const events3 = logs(f, await tx3.wait());
    expect(paid(events3, u2.address)).length(0);
    expect(events3.some((e: any) => e.name === "Frozen")).eq(false);
    expect((await f.view.getUser(u2)).limit).eq(limit2);
  });

  it("Frozen: the bonus of a first purchase under an expired sponsor freezes for 72 hours; a renewal releases it once, without one it goes by the rules", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const sponsor = f.users[1];
    await expire(f, sponsor);
    await expect(first(f, f.users[2], LEVEL, sponsor)).emit(f.marketing, "Frozen");
    await expect(f.account.connect(sponsor).tryUnfreeze({ value: f.txFee })).revertedWithCustomError(f.account, "EmptyLimit");

    // a renewal by rebuy (the threshold of an expired NFT is not checked) releases the bonus from the new limit
    await f.testing.setBalance(sponsor, parseEther("10000"), 0);
    const renewal = f.marketing.connect(sponsor).reBuy([], { value: f.txFee });
    await expect(renewal).emit(f.marketing, "Unfrozen");
    await expect(renewal).emit(f.marketing, "MembershipRenewed").withArgs(await idOf(f, sponsor), anyId(), LEVEL, REGULAR, anyId(), Reason.AFTER_EXPIRY);
    const again = await (await f.marketing.connect(sponsor).upgradeRegular(LEVEL + 1, [], { value: f.txFee })).wait();
    expect(logs(f, again).some((e: any) => e.name === "Unfrozen")).eq(false);

    // without a renewal: 72 hours, then the backend takes it by the rules of Frozen
    await expire(f, sponsor);
    await first(f, f.users[3], LEVEL, sponsor);
    await time.increase(72 * 60 * 60 - 5);
    await expect(f.serviceFacet.connect(f.service).claimFreezes([sponsor], [5])).not.emit(f.serviceFacet, "FreezeClaimed");
    await time.increase(10);
    await expect(f.serviceFacet.connect(f.service).claimFreezes([sponsor], [5])).emit(f.serviceFacet, "FreezeClaimed");
  });

  function anyId() {
    return (x: any) => x !== undefined;
  }

  it("After the expiry any level: lower with its own rights, the same one is a rebuy at any limit left; an active NFT as before", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const user = f.users[1];
    const id = await idOf(f, user);
    await f.testing.setBalance(user, parseEther("100000"), 0);
    // active: a rebuy with the limit above 90% and a lower level are refused
    await expect(f.marketing.connect(user).reBuy([], { value: f.txFee })).revertedWithCustomError(f.marketing, "TooHighLimitToRebought");
    await expect(f.marketing.connect(user).upgradeRegular(2, [], { value: f.txFee })).revertedWithCustomError(f.resolver, "LowLevel");

    await expire(f, user);
    // the same level through the upgrade is still refused: it is a rebuy
    await expect(f.marketing.connect(user).upgradeRegular(LEVEL, [], { value: f.txFee })).revertedWithCustomError(f.resolver, "LowLevel");
    // a rebuy with the whole limit left
    expect((await f.view.getUser(user)).limit).eq((await f.parameters.getRegular(LEVEL)).limit);
    await expect(f.marketing.connect(user).reBuy([], { value: f.txFee }))
      .emit(f.marketing, "MembershipRenewed")
      .withArgs(id, anyId(), LEVEL, REGULAR, anyId(), Reason.AFTER_EXPIRY);

    // a lower level: the limit, the depth, the AutoBuys and the term of the new one
    await expire(f, user);
    await f.testing.setLimit(user, parseEther("1"));
    await f.marketing.connect(user).upgradeRegular(2, [], { value: f.txFee });
    const info = await f.resolver.getUserTokenInfo(id);
    const nft2 = await f.parameters.getRegular(2);
    expect([info.level, info.allowedDeep]).deep.eq([2n, nft2.earnLevels]);
    expect((await f.view.getUser(user)).limit).eq(nft2.limit);
    expect((await f.view.getUser(user)).autoBuys).eq(nft2.autoBuys);
    expect(await expiryOf(f, user)).eq(BigInt(await time.latest()) + BigInt(REGULAR_TERM));
  });

  it("Gift: a year from the activation, no rebuy, no second activation on an account; an expired gift upgrades to any regular level", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const holder = f.users[7];
    await f.adminFacet.connect(f.admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: holder, amount: 1 }, { recipient: f.users[1], amount: 1 }] }]);
    const giftId = 2n; // GiftNFT mints 2, 4, 6...: the holder's, then users[1]'s
    await expect(f.resolver.connect(holder).activateGift(giftId, f.deployer, { value: f.txFee }))
      .emit(f.resolver, "MembershipRenewed")
      .withArgs(anyId(), giftId, GIFT_LEVEL, GIFT, anyId(), Reason.GIFT_ACTIVATION);
    expect(await expiryOf(f, holder)).eq(BigInt(await time.latest()) + BigInt(YEAR));
    // a gift is not rebought
    await f.testing.setBalance(holder, parseEther("100000"), 0);
    await f.testing.setLimit(holder, 0);
    await expect(f.marketing.connect(holder).reBuy([], { value: f.txFee })).revertedWithCustomError(f.marketing, "WrongType");
    // an account in the tree does not activate a gift: the gift does not renew it
    await expect(f.resolver.connect(f.users[1]).activateGift(giftId + 2n, f.deployer, { value: f.txFee })).revertedWithCustomError(f.resolver, "UserExists");
    // active: below the allowed level is refused; expired: any regular level, 3 years
    await expect(f.marketing.connect(holder).upgradeGift(1, [], { value: f.txFee })).revertedWithCustomError(f.resolver, "LowLevel");
    await expire(f, holder);
    await expect(f.marketing.connect(holder).upgradeGift(1, [], { value: f.txFee }))
      .emit(f.marketing, "MembershipRenewed")
      .withArgs(anyId(), anyId(), 1, REGULAR, anyId(), Reason.AFTER_EXPIRY);
    expect(await expiryOf(f, holder)).eq(BigInt(await time.latest()) + BigInt(REGULAR_TERM));
  });

  it("A gift of before the update expires on the gift's legacy date, its upgrade is a purchase after the expiry", async function () {
    const f = await loadFixture(world);
    const holder = f.users[7];
    await f.adminFacet.connect(f.admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: holder, amount: 1 }] }]);
    await f.resolver.connect(holder).activateGift(2n, f.deployer, { value: f.txFee });
    await f.testing.setExpiry(holder, 0); // no own term: as a gift activated before the update
    const [regular, gift] = await f.account.legacyDeadlines();
    expect(await expiryOf(f, holder)).eq(gift);
    await time.increaseTo(gift);
    expect(BigInt(await time.latest())).lt(regular);
    await f.testing.setBalance(holder, parseEther("100000"), 0);
    // below the allowed level of the gift: the term of the gift ran out, not the one of a regular NFT
    await expect(f.marketing.connect(holder).upgradeGift(1, [], { value: f.txFee }))
      .emit(f.marketing, "MembershipRenewed")
      .withArgs(await idOf(f, holder), anyId(), 1, REGULAR, anyId(), Reason.AFTER_EXPIRY);
  });

  it("AutoBuy in an accrual: an expired NFT renews only with the renewal on, the term and the limit before the payment", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const sponsor = f.users[1];
    const id = await idOf(f, sponsor);
    const nft = await f.parameters.getRegular(LEVEL);
    await f.testing.setBalance(sponsor, nft.price * 5n, 0);
    await expire(f, sponsor);
    await f.testing.setLimit(sponsor, parseEther("2")); // the rest of the old limit: not carried over

    // the renewal off (AutoBuy on does not matter for an expired NFT): frozen
    await f.account.connect(sponsor).toggleAutoBuy({ value: f.txFee });
    await expect(first(f, f.users[2], LEVEL, sponsor)).emit(f.marketing, "Frozen");

    // the renewal on: renewed inside the accrual, the term written before the payment
    await expect(f.account.connect(sponsor).setAutoRenew(true, ethers.MaxUint256, { value: f.txFee }))
      .emit(f.account, "AutoRenewSet")
      .withArgs(id, true, LEVEL, REGULAR, ethers.MaxUint256);
    const autoBuys = (await f.view.getUser(sponsor)).autoBuys;
    const tx = await first(f, f.users[3], LEVEL, sponsor);
    const events = logs(f, await tx.wait());
    const renewed = events.find((e: any) => e.name === "MembershipRenewed" && e.args.userId === id);
    expect(Number(renewed.args.reason)).eq(Reason.AUTO_RENEW);
    const bonus = paid(events, sponsor.address, Action.SPONSOR);
    expect(bonus).length(1);
    expect(renewed.index).lt(bonus[0].index);
    expect((await f.view.getUser(sponsor)).autoBuys).eq(autoBuys - 1n);
    // the freeze of the first purchase is released by the AutoBuy from the new limit, then the bonus is paid
    expect(events.some((e: any) => e.name === "Unfrozen" && e.args.user === sponsor.address)).eq(true);
    expect((await f.view.getUser(sponsor)).limit).lt(nft.limit);
    expect(await f.account.isMembershipActive(id)).eq(true);
  });

  it("AutoBuy by the limit renews the term and releases the freezes of an active NFT", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const sponsor = f.users[1];
    const id = await idOf(f, sponsor);
    await f.testing.setBalance(sponsor, parseEther("100000"), 0);
    await f.testing.setLimit(sponsor, 0);
    await expect(first(f, f.users[2], LEVEL, sponsor)).emit(f.marketing, "Frozen"); // AutoBuy off
    await f.account.connect(sponsor).toggleAutoBuy({ value: f.txFee });
    await time.increase(DAY);
    const tx = await first(f, f.users[3], LEVEL, sponsor);
    const events = logs(f, await tx.wait());
    const renewed = events.find((e: any) => e.name === "MembershipRenewed" && e.args.userId === id);
    expect(Number(renewed.args.reason)).eq(Reason.AUTO_BUY);
    expect(renewed.args.expiresAt).eq(BigInt(await time.latest()) + BigInt(REGULAR_TERM));
    expect(events.filter((e: any) => e.name === "Unfrozen" && e.args.user === sponsor.address)).length(1);
    expect(paid(events, sponsor.address, Action.UNFREEZE)).length(1);
    expect(paid(events, sponsor.address, Action.SPONSOR)).length(1);
  });

  it("The backend batch renews the expired with the renewal on, an attempt and the balance; skips the rest with the reason", async function () {
    const f = await loadFixture(world);
    const { serviceFacet, service, account, testing, txFee } = f;
    await chain(f, 7);
    const u = f.users;
    const ids = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((i) => idOf(f, u[i])));
    for (const i of [1, 2, 3, 4, 5, 6, 7]) await account.connect(u[i]).setAutoRenew(true, ethers.MaxUint256, { value: txFee });
    const price = (await f.parameters.getRegular(LEVEL)).price;
    for (const i of [1, 3, 5, 6, 7]) await testing.setBalance(u[i], price * 10n, 0);
    for (const i of [1, 3, 4, 5, 6, 7]) await expire(f, u[i]);
    await account.connect(u[3]).setAutoRenew(false, 0, { value: txFee }); // 3: off
    await testing.setBalance(u[4], price - 1n, 0); // 4: short of the price
    await f.daoFacet.connect(await daoSigner(f)).setBanStatus(u[6], true); // 6: banned
    await depositSigned(f.payment, f.signer, u[20], parseEther("1"), txFee); // no NFT
    const noNft = await idOf(f, u[20]);

    await expect(serviceFacet.connect(u[1]).autoRenewExpired([ids[0]])).revertedWithCustomError(serviceFacet, "MissingRole");
    const tx = serviceFacet.connect(service).autoRenewExpired([ids[0], ids[1], ids[2], ids[3], ids[5], noNft]);
    await expect(tx).emit(serviceFacet, "MembershipRenewed").withArgs(ids[0], anyId(), LEVEL, REGULAR, anyId(), Reason.AUTO_RENEW);
    await expect(tx).emit(serviceFacet, "AutoRenewSkipped").withArgs(ids[1], Skip.ACTIVE);
    await expect(tx).emit(serviceFacet, "AutoRenewSkipped").withArgs(ids[2], Skip.DISABLED);
    await expect(tx).emit(serviceFacet, "AutoRenewSkipped").withArgs(ids[3], Skip.LOW_BALANCE);
    await expect(tx).emit(serviceFacet, "AutoRenewSkipped").withArgs(ids[5], Skip.BANNED);
    await expect(tx).emit(serviceFacet, "AutoRenewSkipped").withArgs(noNft, Skip.NO_NFT);
    const one = await f.view.getUser(u[1]);
    expect(one.limit).eq((await f.parameters.getRegular(LEVEL)).limit);
    expect(one.balance).eq(price * 9n);
    expect(one.autoBuys).eq(2n);

    // 1 renews twice more, then no attempt is left
    for (let i = 0; i < 2; i++) {
      await expire(f, u[1]);
      await serviceFacet.connect(service).autoRenewExpired([ids[0]]);
    }
    await expire(f, u[1]);
    await expect(serviceFacet.connect(service).autoRenewExpired([ids[0]])).emit(serviceFacet, "AutoRenewSkipped").withArgs(ids[0], Skip.NO_ATTEMPTS);
    // a level DAO closed for purchases
    await f.parameters.connect(await daoSigner(f)).setDisabledStatus(LEVEL, true);
    await expect(serviceFacet.connect(service).autoRenewExpired([ids[6]])).emit(serviceFacet, "AutoRenewSkipped").withArgs(ids[6], Skip.LEVEL_CLOSED);
    await f.parameters.connect(await daoSigner(f)).setDisabledStatus(LEVEL, false);
    // a gift never renews this way
    await f.adminFacet.connect(f.admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: u[21], amount: 1 }] }]);
    await f.resolver.connect(u[21]).activateGift(2n, f.deployer, { value: txFee });
    await account.connect(u[21]).setAutoRenew(true, ethers.MaxUint256, { value: txFee });
    await expire(f, u[21]);
    const giftId = await idOf(f, u[21]);
    await expect(serviceFacet.connect(service).autoRenewExpired([giftId])).emit(serviceFacet, "AutoRenewSkipped").withArgs(giftId, Skip.GIFT);
  });

  it("Renewal price: the batch renews at the current price up to the confirmed one at any level; above it skips and keeps everything", async function () {
    const f = await loadFixture(world);
    const { serviceFacet, service, account, txFee } = f;
    await chain(f, 1);
    await first(f, f.users[2], LEVEL, f.deployer); // not under the user: its renewal freezes no bonus of the user
    const [user, other] = [f.users[1], f.users[2]];
    const [id, otherId] = [await idOf(f, user), await idOf(f, other)];
    const price = (await f.parameters.getRegular(LEVEL)).price;
    const dao = await daoSigner(f);
    const setPrice = (level: number, value: bigint) => f.parameters.connect(dao).changeNFT(level, [{ field: NFT_PRICE, value }]);
    await f.testing.setBalance(user, price * 10n, 0);
    await f.testing.setBalance(other, price * 10n, 0);

    // on: the price confirmed for the current level and type, any value accepted
    await expect(account.connect(user).setAutoRenew(true, price, { value: txFee })).emit(account, "AutoRenewSet").withArgs(id, true, LEVEL, REGULAR, price);
    expect([...(await account.autoRenewPriceOf(id))]).deep.eq([BigInt(LEVEL), BigInt(REGULAR), price]);
    await account.connect(other).setAutoRenew(true, ethers.MaxUint256, { value: txFee });

    // the price went up: skipped, nothing taken or changed; the other user of the batch renews
    await setPrice(LEVEL, price + parseEther("1"));
    await expire(f, user);
    await expire(f, other);
    await f.testing.setLimit(user, parseEther("2"));
    const before = await f.view.getUser(user);
    const end = await expiryOf(f, user);
    const tx = serviceFacet.connect(service).autoRenewExpired([id, otherId]);
    await expect(tx).emit(serviceFacet, "AutoRenewSkipped").withArgs(id, Skip.PRICE_ABOVE_CONFIRMED);
    await expect(tx).emit(serviceFacet, "MembershipRenewed").withArgs(otherId, anyId(), LEVEL, REGULAR, anyId(), Reason.AUTO_RENEW);
    const after = await f.view.getUser(user);
    expect([after.balance, after.limit, after.autoBuys]).deep.eq([before.balance, before.limit, before.autoBuys]);
    expect(await expiryOf(f, user)).eq(end);
    expect(await account.isMembershipActive(id)).eq(false);

    // the price back to the confirmed one: renews at it
    await setPrice(LEVEL, price);
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "MembershipRenewed").withArgs(id, anyId(), LEVEL, REGULAR, anyId(), Reason.AUTO_RENEW);
    expect((await f.view.getUser(user)).balance).eq(before.balance - price);

    // up again, then the user confirms the new price: renews at it
    const higher = price + parseEther("50");
    await setPrice(LEVEL, higher);
    await expire(f, user);
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "AutoRenewSkipped").withArgs(id, Skip.PRICE_ABOVE_CONFIRMED);
    await account.connect(user).setAutoRenew(true, higher, { value: txFee });
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "MembershipRenewed").withArgs(id, anyId(), LEVEL, REGULAR, anyId(), Reason.AUTO_RENEW);
    expect((await f.view.getUser(user)).balance).eq(before.balance - price - higher);

    // the price went down below the confirmed one: renews at the lower current price
    await setPrice(LEVEL, price);
    await expire(f, user);
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "MembershipRenewed").withArgs(id, anyId(), LEVEL, REGULAR, anyId(), Reason.AUTO_RENEW);
    expect((await f.view.getUser(user)).balance).eq(before.balance - price - higher - price);

    // an upgrade: the confirmed price stays; the higher price of the new level skips and keeps everything
    await f.testing.setBalance(user, parseEther("100000"), 0);
    await f.marketing.connect(user).upgradeRegular(LEVEL + 1, [], { value: txFee });
    expect([...(await account.autoRenewPriceOf(id))]).deep.eq([BigInt(LEVEL), BigInt(REGULAR), higher]);
    await expire(f, user);
    const upBefore = await f.view.getUser(user);
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "AutoRenewSkipped").withArgs(id, Skip.PRICE_ABOVE_CONFIRMED);
    const upAfter = await f.view.getUser(user);
    expect([upAfter.balance, upAfter.limit, upAfter.autoBuys]).deep.eq([upBefore.balance, upBefore.limit, upBefore.autoBuys]);
    const upPrice = (await f.parameters.getRegular(LEVEL + 1)).price;
    await expect(account.connect(user).setAutoRenew(true, upPrice, { value: txFee })).emit(account, "AutoRenewSet").withArgs(id, true, LEVEL + 1, REGULAR, upPrice);
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "MembershipRenewed").withArgs(id, anyId(), LEVEL + 1, REGULAR, anyId(), Reason.AUTO_RENEW);

    // an upgrade with the price within the consent renews without a new confirmation
    await account.connect(user).setAutoRenew(true, ethers.MaxUint256, { value: txFee });
    await f.marketing.connect(user).upgradeRegular(LEVEL + 2, [], { value: txFee });
    await expire(f, user);
    const top = await f.view.getUser(user);
    const topPrice = (await f.parameters.getRegular(LEVEL + 2)).price;
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "MembershipRenewed").withArgs(id, anyId(), LEVEL + 2, REGULAR, anyId(), Reason.AUTO_RENEW);
    expect((await f.view.getUser(user)).balance).eq(top.balance - topPrice);

    // a lower level bought after the expiry: the old consent counts, renews at the lower price
    await account.connect(user).setAutoRenew(true, upPrice, { value: txFee });
    await expire(f, user);
    await f.marketing.connect(user).upgradeRegular(2, [], { value: txFee });
    await expire(f, user);
    const low = await f.view.getUser(user);
    const lowPrice = (await f.parameters.getRegular(2)).price;
    await expect(serviceFacet.connect(service).autoRenewExpired([id])).emit(serviceFacet, "MembershipRenewed").withArgs(id, anyId(), 2, REGULAR, anyId(), Reason.AUTO_RENEW);
    expect((await f.view.getUser(user)).balance).eq(low.balance - lowPrice);

    // on needs a price above 0
    await expect(account.connect(user).setAutoRenew(true, 0, { value: txFee })).revertedWithCustomError(account, "ZeroValue");

    // off: the consent is deleted, the price ignored
    await expect(account.connect(user).setAutoRenew(false, 123, { value: txFee })).emit(account, "AutoRenewSet").withArgs(id, false, 0, 0, 0);
    expect([...(await account.autoRenewPriceOf(id))]).deep.eq([0n, 0n, 0n]);
  });

  it("Renewal price inside an accrual: above the confirmed price the expired is not renewed and nothing is taken; after a new confirmation it is", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const sponsor = f.users[1];
    const id = await idOf(f, sponsor);
    const price = (await f.parameters.getRegular(LEVEL)).price;
    await f.testing.setBalance(sponsor, price * 5n, 0);
    await f.account.connect(sponsor).setAutoRenew(true, price - 1n, { value: f.txFee });
    await expire(f, sponsor);
    const before = await f.view.getUser(sponsor);
    const tx = await first(f, f.users[2], LEVEL, sponsor);
    const events = logs(f, await tx.wait());
    expect(events.some((e: any) => e.name === "MembershipRenewed" && e.args.userId === id)).eq(false);
    expect(events.some((e: any) => e.name === "Frozen" && e.args.user === sponsor.address)).eq(true);
    const after = await f.view.getUser(sponsor);
    expect([after.balance, after.limit, after.autoBuys]).deep.eq([before.balance, before.limit, before.autoBuys]);

    await f.account.connect(sponsor).setAutoRenew(true, price, { value: f.txFee });
    await expect(first(f, f.users[3], LEVEL, sponsor))
      .emit(f.marketing, "MembershipRenewed")
      .withArgs(id, anyId(), LEVEL, REGULAR, anyId(), Reason.AUTO_RENEW);
    expect((await f.view.getUser(sponsor)).autoBuys).eq(before.autoBuys - 1n);
  });

  it("A business sale turns the renewal with its price and AutoBuy off for the buyer, keeps the term and the FinPro consent", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const [seller, buyer] = [f.users[1], f.users[26]];
    const id = await idOf(f, seller);
    await f.account.connect(seller).setAutoRenew(true, ethers.MaxUint256, { value: f.txFee });
    await f.account.connect(seller).toggleAutoBuy({ value: f.txFee });
    const facet = await ethers.deployContract("FinProFacet");
    const cut = await ethers.getContractAt("IDiamondCut", f.diamond);
    await cut.diamondCut([{ facetAddress: facet, action: 0, functionSelectors: getSelectors(facet.interface) }], ethers.ZeroAddress, "0x");
    const finPro = await ethers.getContractAt("FinProFacet", f.diamond);
    await finPro.connect(seller).approveFinPro();
    expect((await f.view.getUser(seller)).autoBuyEnabled).eq(true);
    const end = await expiryOf(f, seller);
    await f.parameters.connect(await daoSigner(f)).applyParameterUpdates([{ field: BUSINESS_SALE, index: 0, value: 1 }]);
    await depositSigned(f.payment, f.signer, seller, parseEther("500"), f.txFee); // BusinessSaleFee
    const deadline = await signatureDeadline();
    const signature = await signSell(await f.account.getAddress(), f.signer, await seller.getAddress(), await buyer.getAddress(), deadline);
    const tx = f.account.connect(seller).sellBusiness(buyer, deadline, signature, { value: f.txFee });
    await expect(tx).emit(f.account, "AutoRenewSet").withArgs(id, false, 0, 0, 0);
    await expect(tx).emit(f.account, "UserFlagSet").withArgs(id, UserFlag.AUTO_BUY, false);
    expect(await idOf(f, buyer)).eq(id);
    expect(await f.account.autoRenewOf(id)).eq(false);
    expect([...(await f.account.autoRenewPriceOf(id))]).deep.eq([0n, 0n, 0n]);
    expect((await f.view.getUser(buyer)).autoBuyEnabled).eq(false);
    expect(await f.account.getExpiry(id)).eq(end);
    expect(await finPro.finProConsent(id)).eq(true);

    // switches already off: no events
    const resale = f.users[27];
    await depositSigned(f.payment, f.signer, buyer, parseEther("500"), f.txFee);
    const d2 = await signatureDeadline();
    const s2 = await signSell(await f.account.getAddress(), f.signer, await buyer.getAddress(), await resale.getAddress(), d2);
    const tx2 = f.account.connect(buyer).sellBusiness(resale, d2, s2, { value: f.txFee });
    await expect(tx2).not.emit(f.account, "AutoRenewSet");
    await expect(tx2).not.emit(f.account, "UserFlagSet");
  });

  it("A wallet change keeps the term and the renewal; the test method only for the user or the diamond owner", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const user = f.users[1];
    const id = await idOf(f, user);
    await f.account.connect(user).setAutoRenew(true, ethers.MaxUint256, { value: f.txFee });
    const end = await expiryOf(f, user);
    await f.daoFacet.connect(await daoSigner(f)).changeWallet(f.users[25], user);
    expect(await f.account.getExpiry(id)).eq(end);
    expect(await f.account.autoRenewOf(id)).eq(true);
    expect((await f.account.autoRenewPriceOf(id)).maxPrice).eq(ethers.MaxUint256);

    await expect(f.testing.connect(f.users[2]).setExpiry(f.users[25], 1)).revertedWithCustomError(f.testing, "NotOwnerOrUser");
    await expect(f.testing.connect(f.users[25]).setExpiry(f.users[25], 12345))
      .emit(f.testing, "MembershipRenewed")
      .withArgs(id, anyId(), LEVEL, REGULAR, 12345, Reason.TEST);
    const [regular] = await f.account.legacyDeadlines();
    await expect(f.testing.setExpiry(f.users[25], 0)).emit(f.testing, "MembershipRenewed").withArgs(id, anyId(), LEVEL, REGULAR, regular, Reason.TEST);
  });

  it("FinPro: an expired NFT spends no limit, the consent stays, a renewal spends again", async function () {
    const f = await loadFixture(world);
    const facet = await ethers.deployContract("FinProFacet");
    const cut = await ethers.getContractAt("IDiamondCut", f.diamond);
    await cut.diamondCut([{ facetAddress: facet, action: 0, functionSelectors: getSelectors(facet.interface) }], ethers.ZeroAddress, "0x");
    const finPro = await ethers.getContractAt("FinProFacet", f.diamond);
    const ledger = f.users[29];
    await finPro.setFinProLedger(ledger);
    await chain(f, 1);
    const user = f.users[1];
    const id = await idOf(f, user);
    await finPro.connect(user).approveFinPro();
    const limit = (await f.view.getUser(user)).limit;

    await expire(f, user);
    await expect(finPro.connect(ledger).consumeLimitForFinPro([id], [parseEther("10")], ethers.ZeroHash))
      .emit(finPro, "FinProLimitConsumed")
      .withArgs(id, parseEther("10"), 0, limit, ethers.ZeroHash);
    expect((await f.view.getUser(user)).limit).eq(limit);

    await f.testing.setBalance(user, parseEther("10000"), 0);
    await f.marketing.connect(user).reBuy([], { value: f.txFee });
    expect(await finPro.finProConsent(id)).eq(true);
    await expect(finPro.connect(ledger).consumeLimitForFinPro([id], [parseEther("10")], ethers.ZeroHash))
      .emit(finPro, "FinProLimitConsumed")
      .withArgs(id, parseEther("10"), parseEther("10"), anyId(), ethers.ZeroHash);
  });

  it("DA: an expired user does not buy, autobuy, top up, take a promo or a loan; sells, claims, withdraws; the slot stops at the term", async function () {
    const f = await loadFixture(world);
    const pool = f.tokenReserve;
    await pool.connect(f.admin).setSwitches(true, true);
    await chain(f, 2);
    const [a, b] = [f.users[1], f.users[2]];
    for (const user of [a, b]) {
      await f.testing.setBalance(user, parseEther("10000"), 0);
      await f.usdt.mint(f.diamond, parseEther("10000"));
    }
    const ida = await idOf(f, a);
    const step = ((await f.parameters.getRegular(LEVEL)).price * 3n) / 90n;
    await pool.connect(a).buy(step, false, { value: f.txFee });
    const da = await pool.balanceOf(a);
    expect(da).gt(0);

    await expire(f, a);
    for (const call of [
      () => pool.connect(a).buy(1, false, { value: f.txFee }),
      () => pool.connect(a).enable(step, { value: f.txFee }),
      () => pool.connect(a).topUp(step, { value: f.txFee }),
      () => pool.connect(a).claimPromo({ value: f.txFee }),
      () => pool.connect(a).loan(0, da, { value: f.txFee }),
    ])
      await expect(call()).revertedWithCustomError(pool, "MembershipExpired");
    // the sale works and pays within the income limit left
    const balance = (await f.view.getUser(a)).balance;
    await pool.connect(a).sell(da / 2n, 0, { value: f.txFee });
    expect((await f.view.getUser(a)).balance).gt(balance);

    // b: the autobuy, the term 3 days ahead placed with the top-up; the slot buys the days before it and stops
    const idb = await idOf(f, b);
    await pool.connect(b).enable(step * 10n, { value: f.txFee });
    const slot = (await pool.userView(idb)).slot;
    const today = BigInt(await time.latest()) / BigInt(DAY);
    const end = (today + 3n) * BigInt(DAY) + slot * BigInt(SLOT) + 1n; // a second after the slot time of day +3
    await f.testing.setExpiry(b, end);
    await pool.connect(b).topUp(step, { value: f.txFee });
    for (let d = 1n; d <= 6n; d++) {
      await time.increaseTo((today + d) * BigInt(DAY) + slot * BigInt(SLOT));
      await pool.connect(f.service).tick(slot);
    }
    const v = await pool.userView(idb);
    expect(v.bought).eq(step * 4n); // day 0 by enabling, days 1-3 by the slot, nothing after the term
    expect(v.budget).eq(step * 11n - step * 4n);
    // the budget comes out, the button works without a purchase
    await pool.connect(b).withdraw(step, { value: f.txFee });
    expect((await pool.userView(idb)).bought).eq(step * 4n);

    // a renewal (rebuy) starts the new limit with its first purchase from the budget
    await f.testing.setLimit(b, 0);
    await f.marketing.connect(b).reBuy([], { value: f.txFee });
    const after = await pool.userView(idb);
    expect(after.bought).eq(step);
    expect(after.subOn).eq(true);
  });

  // the gaps of the term checks
  it("The backend batch with a user twice: renewed once, the second time skipped as ACTIVE, the price taken once", async function () {
    const f = await loadFixture(world);
    await chain(f, 1);
    const user = f.users[1];
    const id = await idOf(f, user);
    const price = (await f.parameters.getRegular(LEVEL)).price;
    await f.account.connect(user).setAutoRenew(true, ethers.MaxUint256, { value: f.txFee });
    await f.testing.setBalance(user, price * 3n, 0);
    await expire(f, user);
    const autoBuys = (await f.view.getUser(user)).autoBuys;

    const tx = await f.serviceFacet.connect(f.service).autoRenewExpired([id, id]);
    const events = logs(f, await tx.wait());
    const renewed = events.filter((e: any) => e.name === "MembershipRenewed" && e.args.userId === id);
    const skipped = events.filter((e: any) => e.name === "AutoRenewSkipped" && e.args.userId === id);
    expect(renewed).length(1);
    expect(Number(renewed[0].args.reason)).eq(Reason.AUTO_RENEW);
    expect(skipped).length(1);
    expect(Number(skipped[0].args.reason)).eq(Skip.ACTIVE);
    expect(skipped[0].index).gt(renewed[0].index);
    const payments = events.filter((e: any) => e.name === "BalanceUpdated" && e.args.user === user.address && !e.args.isAdd);
    expect(payments).length(1);
    expect(payments[0].args.balance).eq(price);
    expect(events.filter((e: any) => e.name === "TokenBought" && e.args.user === user.address)).length(1);
    const after = await f.view.getUser(user);
    expect(after.balance).eq(price * 2n);
    expect(after.autoBuys).eq(autoBuys - 1n);
    expect(after.limit).eq((await f.parameters.getRegular(LEVEL)).limit);
    expect(await expiryOf(f, user)).eq(BigInt(await time.latest()) + BigInt(REGULAR_TERM));
  });

  it("A nested AutoBuy: the AutoBuy or the renewal inside an accrual starts no AutoBuy of the uplines of its own purchase; their bonus of it freezes", async function () {
    const f = await loadFixture(world);
    const price = (await f.parameters.getRegular(LEVEL)).price;
    const bonus = (price * (await f.parameters.getParameters()).sponsorPercent) / 1000n; // of a repeat purchase

    for (const [y, x, buyer, renewal] of [
      [f.users[1], f.users[2], f.users[3], false],
      [f.users[4], f.users[5], f.users[6], true],
    ] as const) {
      // root <- y <- x, both without a limit, AutoBuy on and the price on the balance; x expired with the renewal on
      await first(f, y, LEVEL, f.deployer);
      await first(f, x, LEVEL, y);
      for (const u of [x, y]) {
        await f.testing.setLimit(u, 0);
        await f.testing.setBalance(u, price, 0);
        await f.account.connect(u).toggleAutoBuy({ value: f.txFee });
      }
      if (renewal) {
        await f.account.connect(x).setAutoRenew(true, ethers.MaxUint256, { value: f.txFee });
        await expire(f, x);
      }
      const [idx, idy] = [await idOf(f, x), await idOf(f, y)];
      const [autoBuysX, autoBuysY] = [(await f.view.getUser(x)).autoBuys, (await f.view.getUser(y)).autoBuys];

      // a first purchase under x: x buys inside its Sponsor Bonus; inside that purchase y is not bought for, its bonus
      // of x's purchase freezes as one of an AutoBuy
      const events = logs(f, await (await first(f, buyer, LEVEL, x)).wait());
      const boughtX = events.find((e: any) => e.name === "TokenBought" && e.args.user === x.address);
      expect(boughtX.args.autoBuy).eq(true);
      const renewedX = events.find((e: any) => e.name === "MembershipRenewed" && e.args.userId === idx);
      expect(Number(renewedX.args.reason)).eq(renewal ? Reason.AUTO_RENEW : Reason.AUTO_BUY);
      const frozenY = events.find((e: any) => e.name === "Frozen" && e.args.user === y.address);
      expect([frozenY.args.buyer, frozenY.args.amount, frozenY.args.autoBuy]).deep.eq([x.address, bonus, true]);
      expect(frozenY.index).gt(boughtX.index);
      // y buys only after x's purchase is over, in the outer accrual (Matching of the first purchase), once; that
      // purchase releases the freeze
      const boughtY = events.filter((e: any) => e.name === "TokenBought" && e.args.user === y.address);
      expect(boughtY).length(1);
      expect(boughtY[0].index).gt(frozenY.index);
      const renewedY = events.find((e: any) => e.name === "MembershipRenewed" && e.args.userId === idy);
      expect(Number(renewedY.args.reason)).eq(Reason.AUTO_BUY);
      const unfrozenY = events.find((e: any) => e.name === "Unfrozen" && e.args.user === y.address);
      expect([unfrozenY.args.buyer, unfrozenY.args.amount, unfrozenY.args.resolved, unfrozenY.args.autoBuy]).deep.eq([x.address, bonus, true, true]);
      expect(unfrozenY.index).gt(boughtY[0].index);
      expect((await f.view.getUser(x)).autoBuys).eq(autoBuysX - 1n);
      expect((await f.view.getUser(y)).autoBuys).eq(autoBuysY - 1n);
    }
  });

  it("An expired user buys a lower level: the DA limit, the DA rights and Matching of the new level", async function () {
    const f = await loadFixture(world);
    const pool = f.tokenReserve;
    await pool.connect(f.admin).setSwitches(true, true);
    await chain(f, 2); // root <- 1 (level 5) <- 2
    const [u, v] = [f.users[1], f.users[2]];
    const id = await idOf(f, u);
    const nft5 = await f.parameters.getRegular(LEVEL);
    const params = await f.parameters.getParameters();
    // u buys DA once: the DA limit is three prices of level 5
    await f.testing.setBalance(u, parseEther("10000"), 0);
    await f.usdt.mint(f.diamond, parseEther("10000"));
    await pool.connect(u).buy((nft5.price * 3n) / 90n, false, { value: f.txFee });
    expect((await pool.userView(id)).limit).eq(nft5.price * 3n);

    // Matching while u has level 5: a first purchase under v pays u
    let events = logs(f, await (await first(f, f.users[3], LEVEL, v)).wait());
    expect(paid(events, u.address, Action.MATCHING)).length(1);

    // expired, u buys level 3: the DA limit of level 3 from the purchase on, below level 4 no Matching
    await expire(f, u);
    const lower = 3;
    const nft3 = await f.parameters.getRegular(lower);
    await f.marketing.connect(u).upgradeRegular(lower, [], { value: f.txFee });
    const [daPrice, daLevel, daType] = await f.resolver.getDaNftInfo(id);
    expect([daPrice, daLevel, daType]).deep.eq([nft3.price, BigInt(lower), BigInt(REGULAR)]);
    expect((await pool.userView(id)).limit).eq(nft3.price * 3n);
    events = logs(f, await (await first(f, f.users[4], LEVEL, v)).wait());
    expect(paid(events, u.address, Action.MATCHING)).length(0);
    const matching = (((nft5.price * params.sponsorPercentFirst) / 1000n) * params.matchingPercent) / 1000n;
    expect(events.some((e: any) => e.name === "LostProfit" && e.args.user === u.address && e.args.amount === matching && Number(e.args.reason) === 4)).eq(true);

    // level 2, below the manual DA level: no manual DA purchase
    await expire(f, u);
    await f.marketing.connect(u).upgradeRegular(2, [], { value: f.txFee });
    expect((await pool.userView(id)).limit).eq((await f.parameters.getRegular(2)).price * 3n);
    await expect(pool.connect(u).buy(1, false, { value: f.txFee })).revertedWithCustomError(pool, "LevelTooLow");
  });

  it("A gift never AutoBuys: neither an active one without a limit and AutoBuy on, nor an expired one with the renewal on", async function () {
    const f = await loadFixture(world);
    const holder = f.users[7];
    await f.adminFacet.connect(f.admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: holder, amount: 1 }] }]);
    await f.resolver.connect(holder).activateGift(2n, f.deployer, { value: f.txFee });
    const id = await idOf(f, holder);
    expect((await f.view.getUser(holder)).autoBuys).eq(0);
    await f.testing.setBalance(holder, parseEther("100000"), 0);
    await f.account.connect(holder).toggleAutoBuy({ value: f.txFee });
    await f.account.connect(holder).setAutoRenew(true, ethers.MaxUint256, { value: f.txFee });

    const noPurchase = async (buyer: any, sponsor: any) => {
      const events = logs(f, await (await first(f, buyer, LEVEL, sponsor)).wait());
      expect(events.filter((e: any) => e.name === "TokenBought" && e.args.user === holder.address)).length(0);
      expect(events.filter((e: any) => e.name === "MembershipRenewed" && e.args.userId === id)).length(0);
      expect(paid(events, holder.address)).length(0);
      expect((await f.view.getUser(holder)).balance).eq(parseEther("100000"));
      return events;
    };
    // active, the limit spent: the Sponsor Bonus of a first purchase freezes, the tree level goes up
    await f.testing.setLimit(holder, 0);
    let events = await noPurchase(f.users[8], holder);
    expect(events.some((e: any) => e.name === "Frozen" && e.args.user === holder.address)).eq(true);
    events = await noPurchase(f.users[9], f.users[8]); // the holder at tree level 2
    expect(events.some((e: any) => e.name === "LostProfit" && e.args.user === holder.address)).eq(true);

    // expired with the limit of the gift left: the same, and the batch skips it as a gift
    await f.testing.setLimit(holder, (await f.parameters.getGift(GIFT_LEVEL)).limit);
    await expire(f, holder);
    events = await noPurchase(f.users[10], holder);
    expect(events.some((e: any) => e.name === "Frozen" && e.args.user === holder.address)).eq(true);
    await expect(f.serviceFacet.connect(f.service).autoRenewExpired([id])).emit(f.serviceFacet, "AutoRenewSkipped").withArgs(id, Skip.GIFT);
    expect((await f.view.getUser(holder)).autoBuys).eq(0);
  });
});
