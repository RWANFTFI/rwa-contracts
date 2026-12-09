import { expect } from "chai";
import { ethers } from "hardhat";
import { RecordedCall, runFuzz } from "../scripts/sim/dav2/fuzz";

// Replays random runs of the DA v2 reference model (limit, promo, subscription, sale; no auto-sell) against the
// subscription prototype contracts/sim/SubscriptionSim.sol and compares every step: the outcome of each call, the
// USDT the slots bought, the user's bought, budget, limit, slot and DA. USDT amounts must match exactly; DA and
// sale payouts within 1e-9, because the reference takes the fractional power in doubles and the contract in ABDK.

const NONE = 2n ** 32n - 1n;

function close(a: bigint, b: bigint, what: string) {
  const diff = a > b ? a - b : b - a;
  const tolerance = (a > b ? a : b) / 10n ** 9n + 10n ** 6n;
  expect(diff <= tolerance, `${what}: ${a} vs ${b}`).to.be.true;
}

async function replay(seed: number, users: number, days: number, outageRate = 0.01, maxCatchUpDays = 10) {
  const calls: RecordedCall[] = [];
  const options = { users, days, outageRate, maxCatchUpDays, stageTwo: false, busySlotsOnly: true, recorder: calls, zeroDaAllowed: true };
  const stats = runFuzz(seed, options);
  const sim = await (await ethers.getContractFactory("SubscriptionSim")).deploy(maxCatchUpDays, 3, 4);
  let slotDays = 0;
  let reverts = 0;

  for (const [i, c] of calls.entries()) {
    const a = [...c.args] as any[];
    const where = `seed ${seed}, call ${i}: ${c.method}(${a.filter((x) => typeof x !== "object").join(", ")})`;
    if (c.method === "setIncomeLimit") continue; // the prototype has no income limit, stage one never runs out of it
    if (c.method === "sell") {
      // "sell everything" of the reference: the prototype holds the same DA up to rounding dust
      const v = await sim.userView(a[0]);
      const all = v.da + v.unclaimed;
      if (a[2] > all && a[2] - all <= a[2] / 10n ** 9n + 10n ** 6n) a[2] = all;
    }
    const send = () => {
      switch (c.method) {
        case "addUser":
          return sim.addUser(a[0], a[1], a[3]?.gift ?? false, c.price!, c.multiplier!, a[2]);
        case "addPromo":
          return sim.addPromo(a[0].level, a[0].bonus, a[0].start, a[0].end);
        case "tick":
          return sim.tick(a[0], a[1]);
        case "buy":
          return sim.buy(a[0], a[1], a[2], a[3] ?? false);
        case "enable":
          return sim.enable(a[0], a[1], a[2]);
        case "topUp":
          return sim.topUp(a[0], a[1], a[2]);
        case "withdraw":
          return sim.withdraw(a[0], a[1], a[2]);
        case "cancel":
          return sim.cancel(a[0], a[1]);
        case "claimPromo":
          return sim.claimPromo(a[0], a[1]);
        case "claim":
          return sim.claim(a[0], a[1]);
        case "sell":
          return sim.sell(a[0], a[1], a[2]);
        case "upgrade":
          return sim.upgrade(a[0], a[1], a[2], c.price!, c.multiplier!);
        case "rebuy":
          return sim.rebuy(a[0], a[1], c.price!, c.multiplier!);
        default:
          throw new Error(`no replay for ${c.method}`);
      }
    };

    if (c.outcome !== "ok") {
      expect(c.outcome.startsWith("error"), `${where}: ${c.outcome}`).to.be.false;
      await expect(send(), where).to.be.revertedWithCustomError(sim, c.outcome);
      reverts++;
      continue;
    }
    let receipt;
    try {
      receipt = await (await send()).wait();
    } catch (e) {
      throw new Error(`${where}: the reference succeeded, the prototype reverted: ${(e as Error).message}`);
    }
    const bought = receipt!.logs
      .map((log) => sim.interface.parseLog(log))
      .filter((e) => e?.name === "SlotBought")
      .map((e) => ({ slot: Number(e!.args.slot), day: Number(e!.args.day), total: e!.args.total, inc: e!.args.inc }));
    expect(bought.map(({ slot, day, total }) => [slot, day, total]), `${where}: slot days`).to.deep.equal(
      c.log.map(({ slot, day, total }) => [slot, day, total]),
    );
    bought.forEach((b, j) => close(b.inc, c.log[j].inc, `${where}: inc of slot ${b.slot} day ${b.day}`));
    slotDays += bought.length;

    if (!c.user) continue;
    const v = await sim.userView(a[0]);
    const r = c.user;
    expect(v.bought, `${where}: bought`).to.equal(r.bought);
    expect(v.budget, `${where}: budget`).to.equal(r.budget);
    expect(v.limit, `${where}: limit`).to.equal(r.limit);
    expect(v.day0, `${where}: day0`).to.equal(r.day0 === null ? NONE : BigInt(r.day0));
    expect(v.slot, `${where}: slot`).to.equal(r.slot === null ? NONE : BigInt(r.slot));
    expect(v.subOn, `${where}: subscription`).to.equal(r.subOn);
    close(v.da, r.da, `${where}: claimed DA`);
    close(v.unclaimed, r.unclaimed, `${where}: unclaimed DA`);
    close(v.balance, r.balance, `${where}: balance`);
  }

  close(await sim.liquidity(), stats.model.s.liquidity, `seed ${seed}: liquidity`);
  close(await sim.supply(), stats.model.s.supply, `seed ${seed}: supply`);
  close(await sim.held(), stats.model.s.held, `seed ${seed}: held`);
  const lagging = calls.filter((c) => c.outcome === "SlotLagging").length;
  return { calls: calls.length, slotDays, reverts, lagging };
}

// more seeds: DAV2_SEEDS=20 npx hardhat test test/DAv2Prototype.ts
const SEEDS = Number(process.env.DAV2_SEEDS ?? 3);

describe("DA v2 subscription prototype against the reference model", function () {
  for (let seed = 1; seed <= SEEDS; seed++)
    it(`random run, seed ${seed}`, async function () {
      this.timeout(1_800_000);
      const r = await replay(seed, 16, 200);
      expect(r.slotDays).to.be.greaterThan(300);
      expect(r.reverts).to.be.greaterThan(50);
    });

  for (let seed = 101; seed < 101 + Math.max(1, Math.floor(SEEDS / 2)); seed++)
    // catch-up of 1 day: withdraw and cancel never wait, the actions that buy meet the lag on every seed
    it(`backend outages, catch-up of 1 day, seed ${seed}`, async function () {
      this.timeout(1_800_000);
      const r = await replay(seed, 16, 200, 0.08, 1);
      expect(r.lagging, "no action waited for a lagging slot").to.be.greaterThan(0);
    });
});
