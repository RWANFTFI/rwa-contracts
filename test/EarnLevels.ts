import { impersonateAccount, loadFixture, mine, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { depositSigned, signatureDeadline, signSell } from "./utils/testHelpers";

// Personal depth of the tree distribution: the DAO sets an
// account its own depth, 1-22 levels over the depth of its NFT either way, 0 back to the depth of the NFT; kept by user
// id through a wallet change, a business sale and an upgrade. The levels above the depth go to tree.undistributed as
// the levels above the depth of the NFT always did; a level of 0% gives nothing at any depth.

const Action = { DISTRIBUTION: 0 };
const LostReason = { DEEP: 0, LIMIT: 1 };
const Source = { DISTRIBUTION: 0 };
const BUSINESS_SALE = 19; // LibTypes.ParameterField
const CHAIN = 16; // users[1..16], each under the previous one: a purchase under users[16] sees users[17 - k] at level k
const NFT_LEVELS = 12; // the depth of the chain's NFT
const BUYER = 17;

describe("Personal depth of the tree distribution", function () {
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

  async function world() {
    const f = await deployFixture();
    let unlock = 0n;
    for (let level = 1; level <= 10; level++) {
      const u = (await f.parameters.getRegular(level)).unlocksAfter;
      if (u > unlock) unlock = u;
    }
    await time.setNextBlockTimestamp(unlock);
    await mine();
    let level = 0;
    for (let l = 1; l <= 10 && level === 0; l++) if ((await f.parameters.getRegular(l)).earnLevels === BigInt(NFT_LEVELS)) level = l;
    expect(level, `a regular level of ${NFT_LEVELS} earn levels`).gt(0);
    let sponsor: any = f.deployer;
    for (let i = 1; i <= CHAIN; i++) {
      await first(f, f.users[i], level, sponsor);
      sponsor = f.users[i];
    }
    const params = await f.parameters.getParameters();
    return {
      ...f,
      LEVEL: level,
      price: (await f.parameters.getRegular(level)).price as bigint,
      percents: [...params.distribution].map((p: any) => BigInt(p)),
      total: BigInt(params.totalDistributePercent),
      daoS: await daoSigner(f),
    };
  }

  const at = (f: any, k: number) => f.users[CHAIN + 1 - k]; // the upline of level k of a purchase under users[16]
  const shareOf = (f: any, k: number): bigint => ((f.price as bigint) * (f.percents[k - 1] as bigint)) / 1000n; // of level k

  async function setDepth(f: any, users: any[], levels: number) {
    for (const u of users) await f.daoFacet.connect(f.daoS).setUserEarnLevels(u, levels);
  }
  const chainUsers = (f: any) => f.users.slice(1, CHAIN + 1);

  /// a first purchase under users[16]: per level, who got what of the tree distribution
  async function purchase(f: any, buyer: any) {
    const receipt = await (await first(f, buyer, f.LEVEL, f.users[CHAIN])).wait();
    const events = receipt.logs
      .map((log: any) => {
        try {
          return f.marketing.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .filter((e: any) => e);
    const paid = (user: string, k: number) =>
      events.some(
        (e: any) =>
          e.name === "BalanceUpdated" && e.args.user === user && e.args.isAdd && Number(e.args.action) === Action.DISTRIBUTION && Number(e.args.level) === k
      );
    const paidAnyLevel = (user: string) =>
      events.some((e: any) => e.name === "BalanceUpdated" && e.args.user === user && e.args.isAdd && Number(e.args.action) === Action.DISTRIBUTION);
    const deep = (user: string) =>
      events.filter((e: any) => e.name === "LostProfit" && e.args.user === user && Number(e.args.reason) === LostReason.DEEP).map((e: any) => e.args.amount);
    const undistributed = events
      .filter((e: any) => e.name === "DevBalanceReplenishment" && Number(e.args.source) === Source.DISTRIBUTION)
      .reduce((s: bigint, e: any) => s + e.args.amount, 0n);
    return { paid, paidAnyLevel, deep, undistributed, events };
  }

  /// levels 1-16 of a purchase under users[16] with `depth(k)` the depth of the upline of level k: a level of 0% gives
  /// nothing, a level within the depth is paid, a level beyond it goes to the undistributed
  async function expectLevels(f: any, r: any, depth: (k: number) => number) {
    let toDevs = 0n;
    const price: bigint = f.price;
    const percents: bigint[] = f.percents;
    for (let k = 1; k <= CHAIN; k++) {
      const user = await at(f, k).getAddress();
      const share = (price * percents[k - 1]) / 1000n;
      if (share === 0n) {
        expect(r.paidAnyLevel(user), `level ${k}: 0%, nothing paid`).eq(false);
        expect(r.deep(user), `level ${k}: 0%, nothing lost`).deep.eq([]);
      } else if (k <= depth(k)) {
        expect(r.paid(user, k), `level ${k} paid`).eq(true);
        expect(r.deep(user), `level ${k} not cut`).deep.eq([]);
      } else {
        expect(r.paidAnyLevel(user), `level ${k} not paid`).eq(false);
        expect(r.deep(user), `level ${k} cut by the depth`).deep.eq([share]);
        toDevs += share;
      }
    }
    // the shares of the cut levels, the rest of TotalDistributePercent over the table goes there as well
    const table = percents.reduce((s, p) => s + (price * p) / 1000n, 0n);
    const total: bigint = f.total;
    expect(r.undistributed, "tree.undistributed").eq(toDevs + (price * total) / 1000n - table);
  }

  it("Without a personal depth: an NFT on 12 levels is paid from levels 1-12, 13-15 go to the undistributed", async function () {
    const f = await loadFixture(world);
    expect([...(await f.view.getUserEarnLevels(at(f, 5)))]).deep.eq([BigInt(NFT_LEVELS), false]);
    // the table of the fixture: 0% at level 1 and from level 16 on, so the depth 12 cuts 13-15
    expect(f.percents[0]).eq(0n);
    expect(f.percents.slice(1, 15).every((p: bigint) => p > 0n)).eq(true);
    expect(f.percents.slice(15).every((p: bigint) => p === 0n)).eq(true);
    await expectLevels(f, await purchase(f, f.users[BUYER]), () => NFT_LEVELS);
  });

  it("Personal depth 3 under an NFT on 12 levels: paid from levels 1-3 only, 4-12 go to the undistributed", async function () {
    const f = await loadFixture(world);
    await setDepth(f, chainUsers(f), 3);
    expect([...(await f.view.getUserEarnLevels(at(f, 5)))]).deep.eq([3n, true]);
    await expectLevels(f, await purchase(f, f.users[BUYER]), () => 3);
  });

  it("Personal depth 15 over an NFT on 12 levels: paid from levels 1-15; 22 pays no more, the levels of 0% give nothing", async function () {
    const f = await loadFixture(world);
    await setDepth(f, chainUsers(f), 15);
    expect([...(await f.view.getUserEarnLevels(at(f, 15)))]).deep.eq([15n, true]);
    await expectLevels(f, await purchase(f, f.users[BUYER]), () => 15);
    // the second buyer takes the other place under users[16]: the same levels
    await setDepth(f, chainUsers(f), 22);
    await expectLevels(f, await purchase(f, f.users[BUYER + 1]), () => 22);
  });

  it("0 brings back the depth of the NFT; the event carries the old and the new value", async function () {
    const f = await loadFixture(world);
    const user = at(f, 5);
    await expect(f.daoFacet.connect(f.daoS).setUserEarnLevels(user, 3)).emit(f.daoFacet, "UserEarnLevelsChanged").withArgs(user, 0, 3);
    await expect(f.daoFacet.connect(f.daoS).setUserEarnLevels(user, 0)).emit(f.daoFacet, "UserEarnLevelsChanged").withArgs(user, 3, 0);
    expect([...(await f.view.getUserEarnLevels(user))]).deep.eq([BigInt(NFT_LEVELS), false]);
    expect((await f.view.getUser(user)).earnLevelsOverride).eq(0n);
    await setDepth(f, chainUsers(f), 3);
    await setDepth(f, chainUsers(f), 0);
    await expectLevels(f, await purchase(f, f.users[BUYER]), () => NFT_LEVELS);
  });

  it("One account: only its own levels change", async function () {
    const f = await loadFixture(world);
    await setDepth(f, [at(f, 5)], 3);
    expect((await f.view.getUser(at(f, 5))).earnLevelsOverride).eq(3n);
    await expectLevels(f, await purchase(f, f.users[BUYER]), (k) => (k === 5 ? 3 : NFT_LEVELS));
  });

  it("Kept by user id: after changeWallet and an upgrade of the NFT, until the DAO resets it", async function () {
    const f = await loadFixture(world);
    const old = at(f, 5);
    const fresh = f.users[25];
    await setDepth(f, [old], 3);
    await f.daoFacet.connect(f.daoS).changeWallet(fresh, old);
    expect([...(await f.view.getUserEarnLevels(fresh))]).deep.eq([3n, true]);
    expect([...(await f.view.getUserEarnLevels(old))]).deep.eq([0n, false]); // no account any more
    // level 5 of the next purchase is the new wallet of the same id
    const r = await purchase(f, f.users[BUYER]);
    expect(r.paidAnyLevel(await fresh.getAddress())).eq(false);
    expect(r.deep(await fresh.getAddress())).deep.eq([shareOf(f, 5)]);
    expect(r.paid(await at(f, 4).getAddress(), 4)).eq(true);
    expect(r.paid(await at(f, 6).getAddress(), 6)).eq(true);

    // an upgrade to a deeper NFT does not lift the personal depth
    const upgrade = f.LEVEL + 2;
    const upgradeDepth = (await f.parameters.getRegular(upgrade)).earnLevels;
    expect(upgradeDepth).gt(BigInt(NFT_LEVELS));
    await depositSigned(f.payment, f.signer, fresh, (await f.parameters.getRegular(upgrade)).price, f.txFee);
    await f.marketing.connect(fresh).upgradeRegular(upgrade, [], { value: f.txFee });
    expect([...(await f.view.getUserEarnLevels(fresh))]).deep.eq([3n, true]);
    const again = await purchase(f, f.users[BUYER + 1]);
    expect(again.paidAnyLevel(await fresh.getAddress())).eq(false);
    expect(again.deep(await fresh.getAddress())).deep.eq([shareOf(f, 5)]);
    // reset: the depth of the new NFT
    await setDepth(f, [fresh], 0);
    expect([...(await f.view.getUserEarnLevels(fresh))]).deep.eq([upgradeDepth, false]);
  });

  it("Kept by user id on a business sale", async function () {
    const f = await loadFixture(world);
    const seller = at(f, 5);
    const buyer = f.users[26];
    await setDepth(f, [seller], 3);
    await f.parameters.connect(f.daoS).applyParameterUpdates([{ field: BUSINESS_SALE, index: 0, value: 1 }]);
    await depositSigned(f.payment, f.signer, seller, parseEther("500"), f.txFee); // BusinessSaleFee
    const deadline = await signatureDeadline();
    const signature = await signSell(await f.account.getAddress(), f.signer, await seller.getAddress(), await buyer.getAddress(), deadline);
    await f.account.connect(seller).sellBusiness(buyer, deadline, signature, { value: f.txFee });
    expect([...(await f.view.getUserEarnLevels(buyer))]).deep.eq([3n, true]);
  });

  it("A Gift NFT: its own depth unless a personal one", async function () {
    const f = await loadFixture(world);
    const GIFT_LEVEL = 6;
    const holder = f.users[27];
    await f.adminFacet.connect(f.admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: holder, amount: 1 }] }]);
    await f.resolver.connect(holder).activateGift(2n, f.users[CHAIN], { value: f.txFee }); // GiftNFT mints 2, 4, 6...
    const giftDepth = (await f.parameters.getGift(GIFT_LEVEL)).earnLevels;
    expect([...(await f.view.getUserEarnLevels(holder))]).deep.eq([giftDepth, false]);
    await setDepth(f, [holder], 20);
    expect([...(await f.view.getUserEarnLevels(holder))]).deep.eq([20n, true]);
  });

  it("A banned account and one without a limit are passed over as before, whatever their depth", async function () {
    const f = await loadFixture(world);
    await setDepth(f, chainUsers(f), 15);
    await f.daoFacet.connect(f.daoS).setBanStatus(at(f, 2), true);
    await f.testing.setLimit(at(f, 3), 0);
    const r = await purchase(f, f.users[BUYER]);
    expect(r.paidAnyLevel(await at(f, 2).getAddress())).eq(false);
    expect(r.paidAnyLevel(await at(f, 3).getAddress())).eq(false);
    // the next account up takes level 2, the one above it level 3
    expect(r.paid(await at(f, 4).getAddress(), 2)).eq(true);
    expect(r.paid(await at(f, 5).getAddress(), 3)).eq(true);
  });

  /// AutoBuy and the renewal by term on, the balance for two rebuys of the level
  async function readyToRebuy(f: any, user: any) {
    await f.account.connect(user).toggleAutoBuy({ value: f.txFee });
    await f.account.connect(user).setAutoRenew(true, ethers.MaxUint256, { value: f.txFee });
    await f.testing.addBalance(user, (f.price as bigint) * 2n, 0);
  }
  const rebought = (r: any, user: string) =>
    r.events.some((e: any) => e.name === "TokenBought" && e.args.user === user && e.args.autoBuy === true);
  const lostLimit = (r: any, user: string) =>
    r.events.filter((e: any) => e.name === "LostProfit" && e.args.user === user && Number(e.args.reason) === LostReason.LIMIT).map((e: any) => e.args.amount);
  const funds = async (f: any, user: any) => {
    const u = await f.view.getUser(user);
    return [u.balance, u.accumulativeBalance, u.autoBuys, u.limit];
  };

  it("No AutoBuy for a level beyond the depth: an account without a limit keeps its balance and attempts, the level goes up", async function () {
    const f = await loadFixture(world);
    const user = at(f, 13); // an NFT on 12 levels
    const address = await user.getAddress();
    await readyToRebuy(f, user);
    await f.testing.setLimit(user, 0);
    await setDepth(f, [at(f, 14)], 15); // the next one up earns level 13
    const before = await funds(f, user);
    const r = await purchase(f, f.users[BUYER]);
    expect(rebought(r, address), "no AutoBuy").eq(false);
    expect(await funds(f, user), "balance, attempts and limit as they were").deep.eq(before);
    // passed over as without an AutoBuy: the level is not cut by the depth, it goes up
    expect(lostLimit(r, address)).deep.eq([shareOf(f, 13)]);
    expect(r.deep(address)).deep.eq([]);
    expect(r.paid(await at(f, 14).getAddress(), 13), "level 13 to the next one up").eq(true);
  });

  it("Within the depth the AutoBuy comes as before, the personal depth counts", async function () {
    const f = await loadFixture(world);
    const user = at(f, 13);
    const address = await user.getAddress();
    await readyToRebuy(f, user);
    await f.testing.setLimit(user, 0);
    await setDepth(f, [user], 15);
    const attempts = (await f.view.getUser(user)).autoBuys;
    const r = await purchase(f, f.users[BUYER]);
    expect(rebought(r, address), "AutoBuy").eq(true);
    expect(r.paid(address, 13), "level 13 paid from the new limit").eq(true);
    expect((await f.view.getUser(user)).autoBuys).eq(attempts - 1n);
  });

  it("No renewal by term for a level beyond the depth: the NFT stays expired, the level goes up", async function () {
    const f = await loadFixture(world);
    const user = at(f, 13);
    const address = await user.getAddress();
    const id = await f.view.getUserIdByAddress(user);
    await readyToRebuy(f, user);
    await f.testing.setExpiry(user, await time.latest());
    await setDepth(f, [at(f, 14)], 15);
    const before = await funds(f, user);
    const expiry = await f.account.getExpiry(id);
    const r = await purchase(f, f.users[BUYER]);
    expect(rebought(r, address), "no renewal").eq(false);
    expect(await f.account.getExpiry(id)).eq(expiry);
    expect(await f.account.isMembershipActive(id)).eq(false);
    expect(await funds(f, user)).deep.eq(before);
    expect(lostLimit(r, address)).deep.eq([shareOf(f, 13)]);
    expect(r.paid(await at(f, 14).getAddress(), 13)).eq(true);
  });

  it("Only the DAO; above 22 and an address without an account are refused", async function () {
    const f = await loadFixture(world);
    const user = at(f, 5);
    await expect(f.daoFacet.connect(f.users[1]).setUserEarnLevels(user, 3)).revertedWithCustomError(f.daoFacet, "OnlyDAO");
    await expect(f.daoFacet.connect(f.admin).setUserEarnLevels(user, 3)).revertedWithCustomError(f.daoFacet, "OnlyDAO");
    await expect(f.daoFacet.connect(f.daoS).setUserEarnLevels(user, 23))
      .revertedWithCustomError(f.daoFacet, "OutOfRange")
      .withArgs(23, 0, 22);
    await expect(f.daoFacet.connect(f.daoS).setUserEarnLevels(user, 255)).revertedWithCustomError(f.daoFacet, "OutOfRange");
    await expect(f.daoFacet.connect(f.daoS).setUserEarnLevels(f.users[28], 3)).revertedWithCustomError(f.daoFacet, "UserNotExists");
    await expect(f.daoFacet.connect(f.daoS).setUserEarnLevels(user, 22)).emit(f.daoFacet, "UserEarnLevelsChanged").withArgs(user, 0, 22);
    await expect(f.daoFacet.connect(f.daoS).setUserEarnLevels(user, 1)).emit(f.daoFacet, "UserEarnLevelsChanged").withArgs(user, 22, 1);
    expect([...(await f.view.getUserEarnLevels(user))]).deep.eq([1n, true]);
  });
});
