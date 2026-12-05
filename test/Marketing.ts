import { impersonateAccount, loadFixture, mine, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { depositSigned, signDP, signWD, signatureDeadline } from "./utils/testHelpers";
import { DENOMINATOR, FREEZE_TIME, MarketingModel, blockTime } from "./utils/marketingHelpers";

// The diamond marketing (LibMarketingLogic.sol) with the amounts: the Sponsor Bonus of the first and of a repeat
// purchase and its freeze, the tree by levels, Matching, the fee to Token Reserve, the accumulative share, the dev
// balance, AutoBuy inside an accrual, the release of the freezes and their claim after 72 hours, and the USDT of the
// diamond against everything it owes. The expected amounts come from the parameters of the diamond: explicitly for the
// key ones and from the model of test/utils/marketingHelpers.ts for the whole state after each step.

const Action = { DISTRIBUTION: 0, MATCHING: 1, SPONSOR: 2, PURCHASE: 3, UNFREEZE: 5, SPONSOR_FREEZE_CLAIMED: 12 };
const LostReason = { DEEP: 0, LIMIT: 1, FROZEN: 2, MATCHING: 4 };
const CLAIM_FROZEN_SPONSOR_PERCENT = 13; // LibTypes.ParameterField

describe("Marketing", function () {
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

  /// a first purchase under `sponsor`: the price deposited, the model follows
  async function buy(f: any, m: MarketingModel, signer: any, level: number, sponsor: any) {
    const price = m.nfts[level].price;
    await depositSigned(f.payment, f.signer, signer, price, f.txFee);
    m.deposit(signer.address, price);
    const tx = await f.marketing.connect(signer).buyNFT(level, sponsor, [], { value: f.txFee });
    m.now = await blockTime(tx);
    await m.buyNFT(f, signer.address, level);
    return tx;
  }

  async function setLimit(f: any, m: MarketingModel, signer: any, limit: bigint) {
    await f.testing.setLimit(signer, limit);
    m.user(signer.address).limit = limit;
  }

  async function setBalances(f: any, m: MarketingModel, signer: any, balance: bigint, accumulative: bigint) {
    await f.testing.setBalance(signer, balance, accumulative);
    m.user(signer.address).balance = balance;
    m.user(signer.address).accumulative = accumulative;
  }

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

  const share = (amount: bigint, permille: bigint) => (amount * permille) / DENOMINATOR;
  /// an accrual of `amount` within the limit: the fee to Token Reserve, the accumulative share of the rest
  const accrual = (m: MarketingModel, amount: bigint) => {
    const fee = share(amount, m.p.fee);
    const accumulative = share(amount - fee, m.p.accumulativePercent);
    return { fee, accumulative, regular: amount - fee - accumulative };
  };

  it("Main: the Sponsor Bonus of the first and a repeat purchase, its freeze, the tree by levels, Matching, the fee, the accumulative share, dev and Token Reserve", async function () {
    const f = await loadFixture(world);
    const m = await MarketingModel.create(f);
    const p = m.p;
    const [u0, u1, u2] = f.users;
    const root = f.deployer;
    const [nft4, nft5, nft6] = [m.nfts[4], m.nfts[5], m.nfts[6]];
    expect(p.distribution[0], "tree level 1 is 0%").eq(0n);
    expect(p.matchingThresholds[0], "Matching level 1 without a threshold").eq(0n);

    // 1. u0 under the root, whose fake NFT has no limit: the bonus of a first purchase freezes for 72 hours; the tree has
    // nobody who earns, so the rest of the price is the dev balance but Token Reserve's share
    expect((await f.view.getUser(root)).limit).eq(0);
    let dev = await f.view.getDevBalance();
    let reserve = await f.view.getTokenReserveBalance();
    let tx = await buy(f, m, u0, 4, root);
    const bonus0 = share(nft4.price, p.sponsorPercentFirst);
    await expect(tx).emit(f.marketing, "Frozen").withArgs(root.address, u0.address, bonus0, m.now + FREEZE_TIME, 1, false);
    expect((await f.view.getFreeze(root, 1)).amount).eq(bonus0);
    expect((await f.view.getTokenReserveBalance()) - reserve).eq(share(nft4.price, p.tokenReservePercentFirst));
    expect((await f.view.getDevBalance()) - dev).eq(nft4.price - bonus0 - share(nft4.price, p.tokenReservePercentFirst));
    let one = await f.view.getUser(u0);
    expect([one.balance, one.accumulativeBalance, one.limit, one.autoBuys]).deep.eq([0n, 0n, nft4.limit, nft4.autoBuys]);
    await m.check(f, "1");

    // 2. u1 (level 5) under u0: SponsorPercentFirst paid within u0's limit, less the fee, the accumulative share apart;
    // Matching of the root (level 0, below level 4) goes to dev; tree level 1 (u0) is 0%, level 2 (the root) has no limit
    dev = await f.view.getDevBalance();
    reserve = await f.view.getTokenReserveBalance();
    tx = await buy(f, m, u1, 5, u0);
    const bonus1 = share(nft5.price, p.sponsorPercentFirst);
    const a1 = accrual(m, bonus1);
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(u0.address, u1.address, a1.accumulative, a1.regular, a1.fee, 0, true, Action.SPONSOR);
    await expect(tx).emit(f.marketing, "LostProfit").withArgs(root.address, share(bonus1, p.matchingPercent), LostReason.MATCHING);
    await expect(tx).emit(f.marketing, "LostProfit").withArgs(root.address, share(nft5.price, p.distribution[1]), LostReason.LIMIT);
    await expect(tx).not.emit(f.marketing, "Frozen");
    let events = logs(f, await tx.wait());
    expect(events.filter((e: any) => e.name === "BalanceUpdated" && e.args.user === u0.address && Number(e.args.action) === Action.DISTRIBUTION)).length(0);
    one = await f.view.getUser(u0);
    expect([one.balance, one.accumulativeBalance, one.limit]).deep.eq([a1.regular, a1.accumulative, nft4.limit - bonus1]);
    expect((await f.view.getTokenReserveBalance()) - reserve).eq(a1.fee + share(nft5.price, p.tokenReservePercentFirst));
    expect((await f.view.getDevBalance()) - dev).eq(nft5.price - bonus1 - share(nft5.price, p.tokenReservePercentFirst));
    await m.check(f, "2");

    // 3. u2 (level 5) under u1: u1 gets the bonus; Matching level 1 is u0 (level 4, no threshold), level 2 the root to
    // dev; tree level 2 is u0, level 3 the root without a limit, its share to dev. u0's limit pays both
    dev = await f.view.getDevBalance();
    reserve = await f.view.getTokenReserveBalance();
    const limit0 = (await f.view.getUser(u0)).limit;
    tx = await buy(f, m, u2, 5, u1);
    const bonus2 = share(nft5.price, p.sponsorPercentFirst);
    const matching = share(bonus2, p.matchingPercent);
    const tree2 = share(nft5.price, p.distribution[1]);
    const [a2, am, at] = [accrual(m, bonus2), accrual(m, matching), accrual(m, tree2)];
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(u1.address, u2.address, a2.accumulative, a2.regular, a2.fee, 0, true, Action.SPONSOR);
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(u0.address, u2.address, am.accumulative, am.regular, am.fee, 1, true, Action.MATCHING);
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(u0.address, u2.address, at.accumulative, at.regular, at.fee, 2, true, Action.DISTRIBUTION);
    await expect(tx).emit(f.marketing, "LostProfit").withArgs(root.address, share(nft5.price, p.distribution[2]), LostReason.LIMIT);
    expect((await f.view.getUser(u0)).limit).eq(limit0 - matching - tree2);
    expect((await f.view.getTokenReserveBalance()) - reserve).eq(a2.fee + am.fee + at.fee + share(nft5.price, p.tokenReservePercentFirst));
    expect((await f.view.getDevBalance()) - dev).eq(nft5.price - bonus2 - matching - tree2 - share(nft5.price, p.tokenReservePercentFirst));
    await m.check(f, "3");

    // 4. a repeat purchase: u1 upgrades to level 6, paid from the accumulative balance first (with its use fee to Token
    // Reserve), the rest from the balance; SponsorPercent, ToDevsPercent and TokenReservePercent of a repeat purchase;
    // u1's own limit is the one of level 6
    await depositSigned(f.payment, f.signer, u1, nft6.price, f.txFee);
    m.deposit(u1.address, nft6.price);
    const accumulative1 = (await f.view.getUser(u1)).accumulativeBalance;
    expect(accumulative1).gt(0);
    dev = await f.view.getDevBalance();
    reserve = await f.view.getTokenReserveBalance();
    tx = await f.marketing.connect(u1).upgradeRegular(6, [], { value: f.txFee });
    m.now = await blockTime(tx);
    m.rebuyOrUpgrade(u1.address, 6);
    const bonus3 = share(nft6.price, p.sponsorPercent);
    const a3 = accrual(m, bonus3);
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(u0.address, u1.address, a3.accumulative, a3.regular, a3.fee, 0, true, Action.SPONSOR);
    const useFee = share(accumulative1, p.accumulativeUseFee);
    await expect(tx)
      .emit(f.marketing, "BalanceUpdated")
      .withArgs(u1.address, ethers.ZeroAddress, accumulative1, nft6.price - share(accumulative1, DENOMINATOR - p.accumulativeUseFee), useFee, 0, false, Action.PURCHASE);
    events = logs(f, await tx.wait());
    // the root is the only one up from u0: Matching to dev, the tree: u0 at level 1 (0%), the root without a limit
    expect(events.filter((e: any) => e.name === "BalanceUpdated" && e.args.isAdd && Number(e.args.action) !== Action.SPONSOR)).length(0);
    expect((await f.view.getTokenReserveBalance()) - reserve).eq(useFee + a3.fee + share(nft6.price, p.tokenReservePercent));
    expect((await f.view.getDevBalance()) - dev).eq(nft6.price - bonus3 - share(nft6.price, p.tokenReservePercent));
    one = await f.view.getUser(u1);
    expect([one.accumulativeBalance, one.limit, one.autoBuys]).deep.eq([0n, nft6.limit, m.nfts[6].autoBuys]);
    await m.check(f, "4");
  });

  it("AutoBuy: an upline without a limit rebuys its level inside the accrual and is paid from the new limit; without AutoBuy the level goes up", async function () {
    const f = await loadFixture(world);
    const m = await MarketingModel.create(f);
    const p = m.p;
    const [a, b, c, d] = [f.users[1], f.users[2], f.users[3], f.users[4]];
    const nft5 = m.nfts[5];
    // root <- a <- b <- c <- d, all level 5 (depth 9): a purchase under d sees d, c, b, a, the root at levels 1-5
    let sponsor: any = f.deployer;
    for (const u of [a, b, c, d]) {
      await buy(f, m, u, 5, sponsor);
      sponsor = u;
    }
    expect((await f.view.getTreeUser(f.users[4])).up).eq(await f.view.getUserIdByAddress(c));
    const level3 = share(nft5.price, p.distribution[2]);

    // b spent the limit, AutoBuy off: the level-3 share is lost for b and goes to a
    await setLimit(f, m, b, 0n);
    let tx = await buy(f, m, f.users[5], 5, d);
    await expect(tx).emit(f.marketing, "LostProfit").withArgs(b.address, level3, LostReason.LIMIT);
    let at = accrual(m, level3);
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(a.address, f.users[5].address, at.accumulative, at.regular, at.fee, 3, true, Action.DISTRIBUTION);
    expect(logs(f, await tx.wait()).filter((e: any) => e.name === "TokenBought" && e.args.user === b.address)).length(0);
    await m.check(f, "no AutoBuy");

    // AutoBuy on and the price on the balance: b rebuys level 5 inside the accrual, the new limit pays the level-3 share
    await f.account.connect(b).toggleAutoBuy({ value: f.txFee });
    m.user(b.address).autoBuyEnabled = true;
    await setBalances(f, m, b, nft5.price, 0n);
    const autoBuys = (await f.view.getUser(b)).autoBuys;
    tx = await buy(f, m, f.users[6], 5, d);
    const tokenId = (await f.view.getUser(b)).tokenId;
    await expect(tx).emit(f.marketing, "TokenBought").withArgs(b.address, tokenId, 5, autoBuys - 1n, true);
    at = accrual(m, level3);
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(b.address, f.users[6].address, at.accumulative, at.regular, at.fee, 3, true, Action.DISTRIBUTION);
    let user = await f.view.getUser(b);
    expect([user.balance, user.accumulativeBalance, user.limit, user.autoBuys]).deep.eq([at.regular, at.accumulative, nft5.limit - level3, autoBuys - 1n]);
    // the rebuy of b is a repeat purchase up from b: a gets SponsorPercent of it
    const ab = accrual(m, share(nft5.price, p.sponsorPercent));
    await expect(tx).emit(f.marketing, "BalanceUpdated").withArgs(a.address, b.address, ab.accumulative, ab.regular, ab.fee, 0, true, Action.SPONSOR);
    await m.check(f, "AutoBuy in the tree");

    // the Sponsor Bonus over a limit left: the rest of the old limit first, then the new one
    await setLimit(f, m, b, parseEther("10"));
    await setBalances(f, m, b, nft5.price, 0n);
    tx = await buy(f, m, f.users[7], 5, b);
    const bonus = share(nft5.price, p.sponsorPercentFirst);
    await expect(tx).emit(f.marketing, "TokenBought").withArgs(b.address, tokenId, 5, autoBuys - 2n, true);
    await expect(tx).not.emit(f.marketing, "Frozen");
    user = await f.view.getUser(b);
    expect(user.limit).eq(parseEther("10") + nft5.limit - bonus);
    await m.check(f, "AutoBuy of the Sponsor Bonus");

    // AutoBuy on, the balance short of the price: no purchase, the level goes up again
    await setLimit(f, m, b, 0n);
    await setBalances(f, m, b, nft5.price - 1n, 0n);
    tx = await buy(f, m, f.users[8], 5, d);
    await expect(tx).emit(f.marketing, "LostProfit").withArgs(b.address, level3, LostReason.LIMIT);
    const idB = await f.view.getUserIdByAddress(b);
    expect(logs(f, await tx.wait()).filter((e: any) => e.name === "MembershipRenewed" && e.args.userId === idB)).length(0);
    expect((await f.view.getUser(b)).autoBuys).eq(autoBuys - 2n);
    await m.check(f, "AutoBuy without the price");

    // the limit still short after an AutoBuy (a level-1 sponsor of a level-10 purchase): the next attempt in the same
    // accrual, up to the attempts left; what the limits do not take of a first purchase freezes
    const small = f.users[10];
    const nft1 = m.nfts[1];
    await buy(f, m, small, 1, f.deployer);
    await f.account.connect(small).toggleAutoBuy({ value: f.txFee });
    m.user(small.address).autoBuyEnabled = true;
    await setBalances(f, m, small, nft1.price * 5n, 0n);
    tx = await buy(f, m, f.users[11], 10, small);
    const events = logs(f, await tx.wait());
    expect(events.filter((e: any) => e.name === "TokenBought" && e.args.user === small.address && e.args.autoBuy)).length(Number(nft1.autoBuys));
    const paidLimit = nft1.limit * (nft1.autoBuys + 1n);
    const bonus10 = share(m.nfts[10].price, p.sponsorPercentFirst);
    await expect(tx).emit(f.marketing, "Frozen").withArgs(small.address, f.users[11].address, bonus10 - paidLimit, m.now + FREEZE_TIME, 1, false);
    const s10 = accrual(m, paidLimit);
    user = await f.view.getUser(small);
    expect([user.balance, user.accumulativeBalance, user.limit, user.autoBuys]).deep.eq([nft1.price * 5n - nft1.price * nft1.autoBuys + s10.regular, s10.accumulative, 0n, 0n]);
    await m.check(f, "AutoBuys in a row");
  });

  it("tryUnfreeze: the freezes in their order, a partial release under a short limit, the fee and the accumulative share, five a call, then none", async function () {
    const f = await loadFixture(world);
    const m = await MarketingModel.create(f);
    const p = m.p;
    const s = f.users[0];
    const nft5 = m.nfts[5];
    await buy(f, m, s, 4, f.deployer);
    await setLimit(f, m, s, 0n);
    await setBalances(f, m, s, 0n, 0n);
    await expect(f.account.connect(s).tryUnfreeze({ value: f.txFee })).revertedWithCustomError(f.account, "NoFreezes");

    // six first purchases under s without a limit: six freezes of the whole bonus, indexes 1-6
    const bonus = share(nft5.price, p.sponsorPercentFirst);
    for (let i = 1; i <= 6; i++) {
      const tx = await buy(f, m, f.users[i], 5, s);
      await expect(tx).emit(f.marketing, "Frozen").withArgs(s.address, f.users[i].address, bonus, m.now + FREEZE_TIME, i, false);
    }
    await expect(f.account.connect(s).tryUnfreeze({ value: f.txFee })).revertedWithCustomError(f.account, "EmptyLimit");

    const unfreeze = async (limit: bigint) => {
      await setLimit(f, m, s, limit);
      const before = await f.view.getUser(s);
      const reserve = await f.view.getTokenReserveBalance();
      const tx = await f.account.connect(s).tryUnfreeze({ value: f.txFee });
      const released = m.unfreeze(m.user(s.address));
      const a = accrual(m, released);
      const after = await f.view.getUser(s);
      expect(after.balance - before.balance, "the regular part").eq(a.regular);
      expect(after.accumulativeBalance - before.accumulativeBalance, "the accumulative part").eq(a.accumulative);
      expect((await f.view.getTokenReserveBalance()) - reserve, "the fee").eq(a.fee);
      expect(after.limit).eq(limit - released);
      await m.check(f, `unfreeze ${limit}`);
      return { tx, released };
    };

    // 100 USDT of limit: a part of the first freeze, the rest of it stays
    const hundred = parseEther("100");
    let r = await unfreeze(hundred);
    await expect(r.tx).emit(f.marketing, "Unfrozen").withArgs(s.address, f.users[1].address, hundred, 1, false, false);
    expect((await f.view.getFreeze(s, 1)).amount).eq(bonus - hundred);
    expect(await f.view.getLastResolverFreeze(s)).eq(0);

    // three bonuses of limit: the rest of 1, all of 2 and 3, a part of 4
    r = await unfreeze(bonus * 3n);
    await expect(r.tx).emit(f.marketing, "Unfrozen").withArgs(s.address, f.users[1].address, bonus - hundred, 1, true, false);
    await expect(r.tx).emit(f.marketing, "Unfrozen").withArgs(s.address, f.users[2].address, bonus, 2, true, false);
    await expect(r.tx).emit(f.marketing, "Unfrozen").withArgs(s.address, f.users[3].address, bonus, 3, true, false);
    await expect(r.tx).emit(f.marketing, "Unfrozen").withArgs(s.address, f.users[4].address, hundred, 4, false, false);
    expect(r.released).eq(bonus * 3n);
    expect(await f.view.getLastResolverFreeze(s)).eq(3);

    // enough for all: the rest of 4, 5 and 6; then none is left
    r = await unfreeze(parseEther("10000"));
    expect(r.released).eq(bonus * 3n - hundred);
    expect(await f.view.getLastResolverFreeze(s)).eq(6);
    await expect(f.account.connect(s).tryUnfreeze({ value: f.txFee })).revertedWithCustomError(f.account, "NoFreezes");

    // at most five freezes a call
    const t = f.users[10];
    await buy(f, m, t, 4, f.deployer);
    await setLimit(f, m, t, 0n);
    for (let i = 11; i <= 16; i++) await buy(f, m, f.users[i], 5, t);
    await setLimit(f, m, t, parseEther("10000"));
    let tx = await f.account.connect(t).tryUnfreeze({ value: f.txFee });
    m.unfreeze(m.user(t.address));
    expect(logs(f, await tx.wait()).filter((e: any) => e.name === "Unfrozen")).length(5);
    expect(await f.view.getLastResolverFreeze(t)).eq(5);
    tx = await f.account.connect(t).tryUnfreeze({ value: f.txFee });
    m.unfreeze(m.user(t.address));
    await expect(tx).emit(f.marketing, "Unfrozen").withArgs(t.address, f.users[16].address, bonus, 6, true, false);
    await m.check(f, "five a call");
  });

  it("claimFreezes after 72 hours: ClaimFrozenSponsorPercent to the owner's sponsor (the rest over his limit to the next one up), all the rest to Token Reserve; 300 and DAO's 200; once", async function () {
    const f = await loadFixture(world);
    const m = await MarketingModel.create(f);
    const p = m.p;
    const [up, a, s] = [f.users[0], f.users[1], f.users[2]];
    const nft5 = m.nfts[5];
    expect(p.claimFrozenSponsorPercent).eq(300n);
    expect([...(await f.parameters.getParameterRange(CLAIM_FROZEN_SPONSOR_PERCENT, 0))]).deep.eq([0n, 300n]);
    // root <- up <- a <- s: the freezes are s's, a is s's sponsor, up is a's sponsor
    await buy(f, m, up, 5, f.deployer);
    await buy(f, m, a, 5, up);
    await buy(f, m, s, 4, a);
    const bonus = share(nft5.price, p.sponsorPercentFirst);

    /// a first purchase under s without a limit, 72 hours, the claim; what a and up got and Token Reserve
    const frozenAndClaimed = async (buyer: any, limitA?: bigint, autoBuy = false) => {
      await setLimit(f, m, s, 0n);
      await buy(f, m, buyer, 5, s);
      const index = m.user(s.address).freezes.length - 1;
      expect((await f.view.getFreeze(s, index)).amount).eq(bonus);
      // not before the deadline
      await expect(f.serviceFacet.connect(f.service).claimFreezes([s], [5])).not.emit(f.serviceFacet, "FreezeClaimed");
      await time.increase(FREEZE_TIME);
      if (limitA !== undefined) await setLimit(f, m, a, limitA);
      const [ba, bu] = [await f.view.getUser(a), await f.view.getUser(up)];
      const reserve = await f.view.getTokenReserveBalance();
      const dev = await f.view.getDevBalance();
      const tx = await f.serviceFacet.connect(f.service).claimFreezes([s], [5]);
      m.now = await blockTime(tx);
      m.claimFreezes(s.address, 5);
      await expect(tx).emit(f.serviceFacet, "FreezeClaimed").withArgs(s.address, bonus, index);
      await expect(tx).emit(f.serviceFacet, "LostProfit").withArgs(s.address, bonus, LostReason.FROZEN);
      const [aa, au] = [await f.view.getUser(a), await f.view.getUser(up)];
      await m.check(f, `claim ${index}`);
      // without an AutoBuy inside the claim nothing goes to dev
      if (!autoBuy) expect(await f.view.getDevBalance(), "nothing to dev").eq(dev);
      return {
        tx,
        index,
        toA: aa.balance + aa.accumulativeBalance - ba.balance - ba.accumulativeBalance,
        toUp: au.balance + au.accumulativeBalance - bu.balance - bu.accumulativeBalance,
        toReserve: (await f.view.getTokenReserveBalance()) - reserve,
      };
    };

    // 300: 30% to a less the fee, 70% and the fee to Token Reserve
    let r = await frozenAndClaimed(f.users[3]);
    let toSponsor = share(bonus, 300n);
    let ac = accrual(m, toSponsor);
    await expect(r.tx).emit(f.serviceFacet, "BalanceUpdated").withArgs(a.address, s.address, ac.accumulative, ac.regular, ac.fee, 0, true, Action.SPONSOR_FREEZE_CLAIMED);
    expect(r.toA).eq(toSponsor - ac.fee);
    expect(r.toUp).eq(0);
    expect(r.toReserve).eq(bonus - toSponsor + ac.fee);
    expect(r.toA + r.toReserve).eq(bonus);

    // once: no release by tryUnfreeze, by a purchase or by a second claim
    await expect(f.account.connect(s).tryUnfreeze({ value: f.txFee })).revertedWithCustomError(f.account, "NoFreezes");
    await expect(f.serviceFacet.connect(f.service).claimFreezes([s], [5])).not.emit(f.serviceFacet, "FreezeClaimed");
    await depositSigned(f.payment, f.signer, s, m.nfts[4].price, f.txFee);
    m.deposit(s.address, m.nfts[4].price);
    const rebuy = await f.marketing.connect(s).reBuy([], { value: f.txFee });
    m.now = await blockTime(rebuy);
    m.rebuyOrUpgrade(s.address, 4);
    await expect(rebuy).not.emit(f.marketing, "Unfrozen");
    await m.check(f, "rebuy after the claim");

    // a's limit shorter than the share: a gets the limit, up the rest, both less the fee
    const limitA = parseEther("20");
    r = await frozenAndClaimed(f.users[4], limitA);
    const ra = accrual(m, limitA);
    const ru = accrual(m, toSponsor - limitA);
    await expect(r.tx).emit(f.serviceFacet, "BalanceUpdated").withArgs(a.address, s.address, ra.accumulative, ra.regular, ra.fee, 0, true, Action.SPONSOR_FREEZE_CLAIMED);
    await expect(r.tx).emit(f.serviceFacet, "BalanceUpdated").withArgs(up.address, a.address, ru.accumulative, ru.regular, ru.fee, 0, true, Action.SPONSOR_FREEZE_CLAIMED);
    expect((await f.view.getUser(a)).limit).eq(0);
    expect(r.toReserve).eq(bonus - toSponsor + ra.fee + ru.fee);

    // DAO sets 200: 20% to a, 80% to Token Reserve
    const dao = await daoSigner(f);
    await expect(f.parameters.connect(dao).applyParameterUpdates([{ field: CLAIM_FROZEN_SPONSOR_PERCENT, index: 0, value: 301 }]))
      .revertedWithCustomError(f.parameters, "OutOfRange")
      .withArgs(301, 0, 300);
    await f.parameters.connect(dao).applyParameterUpdates([{ field: CLAIM_FROZEN_SPONSOR_PERCENT, index: 0, value: 200 }]);
    m.p.claimFrozenSponsorPercent = 200n;
    r = await frozenAndClaimed(f.users[5], parseEther("1000"));
    toSponsor = share(bonus, 200n);
    ac = accrual(m, toSponsor);
    await expect(r.tx).emit(f.serviceFacet, "BalanceUpdated").withArgs(a.address, s.address, ac.accumulative, ac.regular, ac.fee, 0, true, Action.SPONSOR_FREEZE_CLAIMED);
    expect(r.toA).eq(toSponsor - ac.fee);
    expect(r.toReserve).eq(bonus - toSponsor + ac.fee);
    expect(toSponsor * 4n).eq(bonus - toSponsor); // 20/80

    // 0: all of it to Token Reserve
    await f.parameters.connect(dao).applyParameterUpdates([{ field: CLAIM_FROZEN_SPONSOR_PERCENT, index: 0, value: 0 }]);
    m.p.claimFrozenSponsorPercent = 0n;
    r = await frozenAndClaimed(f.users[6], parseEther("1000"));
    expect([r.toA, r.toUp, r.toReserve]).deep.eq([0n, 0n, bonus]);

    // the claim is an accrual like any other: a without a limit, AutoBuy on and the price on the balance rebuys inside
    // the backend's claim and takes the share from the new limit
    await f.parameters.connect(dao).applyParameterUpdates([{ field: CLAIM_FROZEN_SPONSOR_PERCENT, index: 0, value: 300 }]);
    m.p.claimFrozenSponsorPercent = 300n;
    await f.account.connect(a).toggleAutoBuy({ value: f.txFee });
    m.user(a.address).autoBuyEnabled = true;
    await setBalances(f, m, a, nft5.price, 0n);
    r = await frozenAndClaimed(f.users[7], 0n, true);
    await expect(r.tx).emit(f.serviceFacet, "TokenBought").withArgs(a.address, (await f.view.getUser(a)).tokenId, 5, (x: any) => true, true);
    toSponsor = share(bonus, 300n);
    expect((await f.view.getUser(a)).limit).eq(nft5.limit - toSponsor);
    expect(r.toUp).gt(0); // a's rebuy pays up's Sponsor Bonus
  });

  it("Full withdraw: after 16 purchases, the claims of the freezes, all the withdrawals and the holder's claims the USDT of the diamond is what it still owes", async function () {
    const f = await loadFixture(world);
    const m = await MarketingModel.create(f);
    const { usdt, diamond, users, deployer } = f;
    expect(await usdt.balanceOf(diamond)).eq(0);

    /// the chain view of everything the diamond owes in USDT: the balances, the accumulative ones, dev, Token Reserve
    /// and the freezes not resolved yet; nothing of the marketing leaves the diamond but withdrawals and claims
    const owed = async () => {
      let total = (await f.view.getDevBalance()) + (await f.view.getTokenReserveBalance());
      for (const u of [deployer, ...users]) {
        const one = await f.view.getUser(u);
        total += one.balance + one.accumulativeBalance;
        const last = Number(await f.view.getLastResolverFreeze(u));
        for (let i = last + 1; ; i++) {
          try {
            total += (await f.view.getFreeze(u, i)).amount;
          } catch {
            break;
          }
        }
      }
      return total;
    };
    const invariant = async (label: string) => {
      const held = await usdt.balanceOf(diamond);
      expect(held, `${label}: the model`).eq(m.totalHeld());
      expect(held, `${label}: the chain`).eq(await owed());
      await m.check(f, label);
    };

    const levels = [9, 3, 9, 9, 4, 9, 9, 5, 9, 9, 9, 2, 9, 8, 9, 9];
    let sponsor: any = deployer;
    for (let i = 0; i < levels.length; i++) {
      await buy(f, m, users[i], levels[i], sponsor);
      sponsor = users[i];
      await invariant(`purchase ${i}`);
    }
    expect(m.pendingFreezes()).gt(0);

    // the DA pool and the node take USDT only from what the diamond counts: a DA purchase from the balance
    // (takePayment), a sale back to the balance within the income limit (chargeSaleLimit), a tranche of Token Reserve
    // to the node; the USDT and the counted amounts move together
    const pool = f.tokenReserve;
    await pool.connect(f.admin).setSwitches(true, true);
    const da = users[2];
    const resync = async (u: any) => {
      const one = await f.view.getUser(u);
      Object.assign(m.user(u.address), { balance: one.balance, accumulative: one.accumulativeBalance, limit: one.limit });
    };
    const balanceBefore = (await f.view.getUser(da)).balance;
    const step = (m.nfts[levels[2]].price * 3n) / 90n;
    await pool.connect(da).buy(step, false, { value: f.txFee });
    expect(balanceBefore - (await f.view.getUser(da)).balance).eq(step);
    await resync(da);
    await invariant("DA purchase");
    await pool.connect(da).sell((await pool.balanceOf(da)) / 2n, 0, { value: f.txFee });
    expect((await f.view.getUser(da)).balance).gt(balanceBefore - step);
    await resync(da);
    await invariant("DA sale");
    const tranche = (await f.view.getTokenReserveBalance()) / 2n;
    await f.adminFacet.connect(f.holder).trancheToNode(tranche);
    m.tokenReserve -= tranche;
    await invariant("tranche to the node");

    // 72 hours: the backend claims the freezes
    await time.increase(FREEZE_TIME);
    const all = [deployer, ...users.slice(0, levels.length)];
    const tx = await f.serviceFacet.connect(f.service).claimFreezes(all, all.map(() => 5));
    m.now = await blockTime(tx);
    for (const u of all) m.claimFreezes(u.address, 5);
    expect(m.pendingFreezes()).eq(0);
    await invariant("claimFreezes");

    // every balance withdrawn
    const withdrawalFee = await f.parameters.getParameter(11, 0); // WithdrawalFee
    const withdrawAll = async () => {
      for (const u of all) {
        const amount = (await f.view.getUser(u)).balance;
        if (amount === 0n) continue;
        const deadline = await signatureDeadline();
        const sign = await signWD(diamond, f.signer, u.address, amount, deadline);
        const before = await usdt.balanceOf(u);
        await f.payment.connect(u).withdraw(amount, deadline, sign, { value: f.txFee });
        const fee = share(amount, withdrawalFee);
        expect((await usdt.balanceOf(u)) - before).eq(amount - fee);
        m.user(u.address).balance -= amount;
        m.tokenReserve += fee;
      }
    };
    await withdrawAll();
    await invariant("withdrawals");

    // the holder claims dev and Token Reserve
    const claimHolder = async () => {
      const reserve = await f.view.getTokenReserveBalance();
      const dev = await f.view.getDevBalance();
      const before = await usdt.balanceOf(f.holder);
      if (reserve > 0n) await f.adminFacet.connect(f.holder).claim(reserve, true);
      if (dev > 0n) await f.adminFacet.connect(f.holder).claim(dev, false);
      expect((await usdt.balanceOf(f.holder)) - before).eq(reserve + dev);
      m.tokenReserve = 0n;
      m.dev = 0n;
    };
    await claimHolder();
    await invariant("holder claims");
    // what is left is the accumulative balances only
    let accumulative = 0n;
    for (const u of all) accumulative += (await f.view.getUser(u)).accumulativeBalance;
    expect(accumulative).gt(0);
    expect(await usdt.balanceOf(diamond)).eq(accumulative);

    // the accumulative ones expire: the backend takes them to the sponsors, dev and Token Reserve; they come out too
    await time.increase((await f.parameters.getParameters()).accumulativeDecayTime);
    for (const u of all) if ((await f.view.getUser(u)).accumulativeBalance > 0n) await f.serviceFacet.connect(f.service).withdrawAccumulative(u);
    expect(await usdt.balanceOf(diamond)).eq(await owed());
    for (const u of all) {
      const one = await f.view.getUser(u);
      m.user(u.address).balance = one.balance;
      m.user(u.address).accumulative = one.accumulativeBalance;
      m.user(u.address).limit = one.limit;
    }
    m.dev = await f.view.getDevBalance();
    m.tokenReserve = await f.view.getTokenReserveBalance();
    await withdrawAll();
    await claimHolder();
    accumulative = 0n;
    for (const u of all) accumulative += (await f.view.getUser(u)).accumulativeBalance;
    expect(await usdt.balanceOf(diamond)).eq(accumulative);
    expect(await usdt.balanceOf(diamond)).eq(await owed());
  });

  // bug bounty #14, #17
  it("No reentrancy into upgradeRegular and reBuy from the safeMint callback", async function () {
    const { deployer, signer, usdt, parameters, marketing, payment, view, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const nft = await parameters.getRegular(1)
    const receiver = await ethers.deployContract("ReentrantReceiver")
    await usdt.transfer(receiver, nft.price)
    await receiver.exec(usdt, 0, usdt.interface.encodeFunctionData("approve", [await payment.getAddress(), nft.price]))
    const deadline = await signatureDeadline()
    const sign = await signDP(await payment.getAddress(), signer, await receiver.getAddress(), nft.price, deadline)
    await receiver.exec(payment, txFee, payment.interface.encodeFunctionData("deposit", [nft.price, deadline, sign]), { value: txFee })

    const buy = marketing.interface.encodeFunctionData("buyNFT", [1, deployer.address, []])
    for (const reenter of [
      marketing.interface.encodeFunctionData("upgradeRegular", [2, []]),
      marketing.interface.encodeFunctionData("reBuy", [[]]),
    ]) {
      await receiver.setReenter(marketing, txFee, reenter)
      await expect(receiver.exec(marketing, txFee, buy, { value: txFee * 2n })).revertedWithCustomError(marketing, "Reentrancy")
    }

    await receiver.setReenter(ethers.ZeroAddress, 0, "0x")
    await receiver.exec(marketing, txFee, buy, { value: txFee })
    expect((await view.getUser(receiver)).tokenId).not.eq(0)
  })
})
