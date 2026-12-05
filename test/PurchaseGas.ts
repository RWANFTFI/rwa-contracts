import { impersonateAccount, loadFixture, mine, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { ParameterField } from "./utils/testTypes";

// Gas of an NFT purchase against the BSC transaction gas cap of 16,777,216 (Mendel, BEP-652 = EIP-7825).
// The worst case: every one of the 22 nearest uplines has no limit, AutoBuy on, the balance for it and the depth for
// its level, the levels 16-22 paid. Each AutoBuy is a whole nested purchase, so the transaction grows with each one.
// 8.57 million when measured (16.6 million before the purchase gas was optimized). The budget keeps room under the
// cap for the Frozen released by each AutoBuy (up to 5, about 15 thousand each) and for several AutoBuys of one upline.
// The same scenarios with the numbers: npx hardhat run scripts/sim/purchaseGasDeep.ts

const LEVEL = 6; // Quantum
const CHAIN = 25; // users[0..25], each the sponsor of the next; the tree pays 22 levels up
const WORST_CASE_BUDGET = 12_000_000n;
const PURCHASE_BUDGET = 1_500_000n;

describe("Gas of an NFT purchase", function () {
  async function world() {
    const f = await deployFixture();
    let unlock = 0n;
    for (let level = 1; level <= 10; level++) {
      const u = (await f.parameters.getRegular(level)).unlocksAfter;
      if (u > unlock) unlock = u;
    }
    await time.setNextBlockTimestamp(unlock);
    await mine();
    const price = (await f.parameters.getRegular(LEVEL)).price;
    for (let i = 0; i <= CHAIN; i++) {
      const sponsor = i === 0 ? f.deployer : f.users[i - 1];
      await f.testing.registerUser(f.users[i], sponsor);
      await f.testing.addBalance(f.users[i], price * 10n, 0);
      await f.marketing.connect(f.users[i]).buyNFT(LEVEL, sponsor, [], { value: f.txFee });
    }
    const buyer = f.users[CHAIN + 1];
    await f.testing.registerUser(buyer, f.users[CHAIN]);
    await f.testing.addBalance(buyer, price * 10n, 0);
    const dao = await f.dao.getAddress();
    await impersonateAccount(dao);
    await setBalance(dao, parseEther("1"));
    return { ...f, buyer, daoS: await ethers.getSigner(dao) };
  }

  async function buy(f: any) {
    const tx = await f.marketing.connect(f.buyer).buyNFT(LEVEL, f.users[CHAIN], [], { value: f.txFee, gasLimit: 30_000_000 });
    const receipt = await tx.wait();
    const autoBuys = receipt.logs
      .map((log: any) => {
        try {
          return f.marketing.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .filter((e: any) => e?.name === "TokenBought" && e.args.autoBuy === true).length;
    return { gas: receipt.gasUsed as bigint, autoBuys };
  }

  it("A purchase without AutoBuys", async function () {
    const f = await loadFixture(world);
    const r = await buy(f);
    expect(r.autoBuys).eq(0);
    expect(r.gas, `gas ${r.gas}`).lt(PURCHASE_BUDGET);
  });

  it("The worst case: 22 AutoBuys of the uplines, the levels 16-22 paid, a personal depth of 22", async function () {
    const f = await loadFixture(world);
    // the levels 16-22 at 0.1% each, level 15 less by as much: TotalDistributePercent stays
    const updates = [{ field: ParameterField.Distribution, index: 14n, value: 43n }];
    for (let i = 15; i < 22; i++) updates.push({ field: ParameterField.Distribution, index: BigInt(i), value: 1n });
    await f.parameters.connect(f.daoS).applyParameterUpdates(updates);
    for (let i = 0; i <= CHAIN; i++) await f.daoFacet.connect(f.daoS).setUserEarnLevels(f.users[i], 22);
    for (let i = CHAIN; i > CHAIN - 22; i--) {
      await f.account.connect(f.users[i]).toggleAutoBuy({ value: f.txFee });
      await f.testing.setLimit(f.users[i], 0);
    }
    const r = await buy(f);
    expect(r.autoBuys, "an AutoBuy at each of the 22 levels").eq(22);
    expect(r.gas, `gas ${r.gas}`).lt(WORST_CASE_BUDGET);
  });

  it("The worst case for a DA subscriber: an upgrade with 22 AutoBuys, the slot 10 days behind and a due auto sale stage", async function () {
    const f: any = await loadFixture(world);
    const DAY = 86400n;
    const SLOT = 600n; // a day of 144 slots
    const pool = f.tokenReserve;
    await pool.connect(f.admin).setSwitches(true, true);
    const price = (await f.parameters.getRegular(LEVEL)).price;
    await f.usdt.mint(await f.marketing.getAddress(), price * 100n); // the USDT behind the balances the pool takes

    // the buyer: an NFT and the DA autobuy with a budget over the limit, so it stays on after the limit is bought
    await f.marketing.connect(f.buyer).buyNFT(LEVEL, f.users[CHAIN], [], { value: f.txFee });
    await f.testing.addBalance(f.buyer, price * 10n, 0);
    const id = await f.view.getUserIdByAddress(f.buyer);
    await pool.connect(f.buyer).enable(price * 6n, { value: f.txFee });
    const slot = (await pool.userView(id)).slot;
    const day0 = (await pool.batchOf(id, 0)).day0;
    const at = (d: bigint) => (day0 + d) * DAY + slot * SLOT;
    for (let d = 1n; d <= 200n; d++) {
      await time.increaseTo(at(d));
      await pool.connect(f.service).tick(slot);
    }
    // a second subscriber of the slot from day 200: a purchase in the slot every day; then the backend is silent
    const other = f.users[CHAIN + 2];
    await f.testing.registerUser(other, f.users[CHAIN]);
    await f.testing.addBalance(other, price * 10n, 0);
    await f.marketing.connect(other).buyNFT(LEVEL, f.users[CHAIN], [], { value: f.txFee });
    await time.setNextBlockTimestamp(at(200n) + 60n);
    await pool.connect(other).enable(price * 3n, { value: f.txFee });
    await time.increaseTo(at(210n) + 60n); // days 201-210 not bought, stage 1 of the buyer's batch due

    // the tree of the worst case
    const updates = [{ field: ParameterField.Distribution, index: 14n, value: 43n }];
    for (let i = 15; i < 22; i++) updates.push({ field: ParameterField.Distribution, index: BigInt(i), value: 1n });
    await f.parameters.connect(f.daoS).applyParameterUpdates(updates);
    for (let i = 0; i <= CHAIN; i++) await f.daoFacet.connect(f.daoS).setUserEarnLevels(f.users[i], 22);
    for (let i = CHAIN; i > CHAIN - 22; i--) {
      await f.account.connect(f.users[i]).toggleAutoBuy({ value: f.txFee });
      await f.testing.setLimit(f.users[i], 0);
    }

    const tx = await f.marketing.connect(f.buyer).upgradeRegular(LEVEL + 1, [], { value: f.txFee, gasLimit: 30_000_000 });
    const receipt = await tx.wait();
    const names = receipt.logs.map((log: any) => {
      for (const c of [f.marketing, pool]) {
        try {
          const e = c.interface.parseLog(log);
          if (e) return e;
        } catch {}
      }
      return null;
    });
    const autoBuys = names.filter((e: any) => e?.name === "TokenBought" && e.args.autoBuy === true).length;
    expect(autoBuys, "an AutoBuy at each of the 22 levels").eq(22);
    expect(names.some((e: any) => e?.name === "SlotBought"), "the slot caught up").eq(true);
    expect(names.some((e: any) => e?.name === "AutoSale"), "the stage ran").eq(true);
    expect(names.some((e: any) => e?.name === "Bought" && e.args.fromBudget), "day 0 of the new limit from the budget").eq(true);
    console.log(`      gas: ${receipt.gasUsed}`);
    expect(receipt.gasUsed, `gas ${receipt.gasUsed}`).lt(WORST_CASE_BUDGET);
  });

  // Several AutoBuys of one upline in one accrual (the loop in distributeToUser, at most 3 for levels 1-8): when the
  // share of a level is more than the whole limit of the upline's NFT. Only low NFTs have such small limits, and an
  // AutoBuy comes only within the depth, which is small for them; so the worst real tree is a ladder: at
  // tree level k the cheapest NFT whose depth still reaches k, no limit, AutoBuy on, money for 3 rebuys; under it a
  // first purchase of level 10 (the biggest shares). Depth of the NFT only: a personal depth of 22 for low NFTs is
  // not a real tree. Measured: 24 AutoBuys (3 3 3 2 2 2 and 1 further up), 8.08 million; with the levels 16-22 paid,
  // 28 AutoBuys, 9.20 million — about 55% of the cap
  describe("A ladder of low NFTs: several AutoBuys of an upline", function () {
    const BUY_LEVEL = 10;
    const UPLINES = 22;
    const LADDER_BUDGET = 12_000_000n;

    /// the cheapest level whose EarnLevels reaches tree level k
    async function cheapestFor(f: any, k: number) {
      for (let level = 1; level <= 10; level++) {
        if (Number((await f.parameters.getRegular(level)).earnLevels) >= k) return level;
      }
      return 10;
    }

    async function ladder() {
      const f = await deployFixture();
      let unlock = 0n;
      for (let level = 1; level <= 10; level++) {
        const u = (await f.parameters.getRegular(level)).unlocksAfter;
        if (u > unlock) unlock = u;
      }
      await time.setNextBlockTimestamp(unlock);
      await mine();
      // users[0] is tree level 22 above the buyer, users[21] its sponsor (tree level 1)
      const levels: number[] = [];
      for (let i = 0; i < UPLINES; i++) {
        const level = await cheapestFor(f, UPLINES - i);
        levels.push(level);
        const sponsor = i === 0 ? f.deployer : f.users[i - 1];
        const price = (await f.parameters.getRegular(level)).price;
        await f.testing.registerUser(f.users[i], sponsor);
        await f.testing.addBalance(f.users[i], price * 4n, 0);
        await f.marketing.connect(f.users[i]).buyNFT(level, sponsor, [], { value: f.txFee });
      }
      const buyer = f.users[UPLINES];
      await f.testing.registerUser(buyer, f.users[UPLINES - 1]);
      await f.testing.addBalance(buyer, (await f.parameters.getRegular(BUY_LEVEL)).price * 2n, 0);
      for (let i = 0; i < UPLINES; i++) {
        await f.account.connect(f.users[i]).toggleAutoBuy({ value: f.txFee });
        await f.testing.setLimit(f.users[i], 0);
      }
      const dao = await f.dao.getAddress();
      await impersonateAccount(dao);
      await setBalance(dao, parseEther("1"));
      return { ...f, buyer, levels, daoS: await ethers.getSigner(dao) };
    }

    async function buyTop(f: any) {
      const tx = await f.marketing.connect(f.buyer).buyNFT(BUY_LEVEL, f.users[UPLINES - 1], [], { value: f.txFee, gasLimit: 30_000_000 });
      const receipt = await tx.wait();
      const bought = new Map<string, number>();
      for (const log of receipt.logs) {
        let e: any;
        try {
          e = f.marketing.interface.parseLog(log);
        } catch {
          continue;
        }
        if (e?.name === "TokenBought" && e.args.autoBuy === true) bought.set(e.args.user, (bought.get(e.args.user) ?? 0) + 1);
      }
      const perUpline = f.users.slice(0, UPLINES).map((u: any) => bought.get(u.address) ?? 0).reverse(); // by tree level 1..22
      const autoBuys = perUpline.reduce((a: number, b: number) => a + b, 0);
      return { gas: receipt.gasUsed as bigint, autoBuys, perUpline };
    }

    it("The distribution table as it is", async function () {
      const f = await loadFixture(ladder);
      const r = await buyTop(f);
      console.log(
        `      gas ${r.gas}, ${r.autoBuys} AutoBuys; by tree level 1..22: ${r.perUpline.join(" ")}; ` +
          `NFT levels: ${[...f.levels].reverse().join(" ")}`,
      );
      expect(Math.max(...r.perUpline), "an upline buys several times in one accrual").gt(1);
      expect(r.gas, `gas ${r.gas}`).lt(LADDER_BUDGET);
    });

    it("The levels 16-22 paid by DAO as much as the table allows", async function () {
      const f = await loadFixture(ladder);
      // TotalDistributePercent stays: what the levels 10-15 can give above the bottom of their range (30) goes to
      // the levels 16-22 evenly, each up to the top of its range (25); the near levels keep their shares
      const value = async (i: number) => f.parameters.getParameter(ParameterField.Distribution, i) as Promise<bigint>;
      let pool = 0n;
      for (let i = 9; i < 15; i++) pool += (await value(i)) - 30n;
      const updates: { field: ParameterField; index: bigint; value: bigint }[] = [];
      let moved = 0n;
      for (let i = 15; i < 22; i++) {
        const current = await value(i);
        const add = 25n - current < pool / 7n ? 25n - current : pool / 7n;
        updates.push({ field: ParameterField.Distribution, index: BigInt(i), value: current + add });
        moved += add;
      }
      for (let i = 9; i < 15 && moved > 0n; i++) {
        const current = await value(i);
        const take = current - 30n < moved ? current - 30n : moved;
        if (take <= 0n) continue;
        updates.push({ field: ParameterField.Distribution, index: BigInt(i), value: current - take });
        moved -= take;
      }
      await f.parameters.connect(f.daoS).applyParameterUpdates(updates);
      const r = await buyTop(f);
      console.log(`      gas ${r.gas}, ${r.autoBuys} AutoBuys; by tree level 1..22: ${r.perUpline.join(" ")}`);
      expect(r.gas, `gas ${r.gas}`).lt(LADDER_BUDGET);
    });
  });
});
