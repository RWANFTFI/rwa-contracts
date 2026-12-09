import { expect } from "chai";
import { ethers } from "hardhat";
import { RecordedCall, runFuzz } from "../scripts/sim/dav2/fuzz";
import { DAY } from "../scripts/sim/dav2/model";
import { deployHarness } from "./utils/daLibraries";
import { DaTiming, DEMO_TIMING, contractTiming } from "../scripts/helpers/daTiming";

// Replays random runs of the DA v2 reference model against the new TokenReserve (contracts/TokenReserveV2.sol through
// contracts/test/TokenReserveV2Harness.sol, the diamond replaced by the reference's world) and compares every step like
// test/DAv2Prototype.ts does with the prototype: the outcome of each call, the USDT the slots bought, the user's bought,
// budget, limit, slot, DA, balance and income limit; at the end the pool, the held DA and the node. USDT amounts of the
// subscription must match exactly; DA and sale payouts within 1e-9, the reference takes the fractional power in
// doubles and the contract in ABDK.
// Stage one: limit, promo, subscription, sale, no auto sale; the runs stay under day 210, where the contract's first
// auto sale stage would come. Stage two adds batches, the auto sale with the claim deadline, the sale over the income
// limit, loans with their collateral burned by the stages, the node, the DAO parameters and the auto rebuy of the NFT
// whose new limit waits for the user's action or the button.

const NONE = 2n ** 32n - 1n;
const IDLE_ROWS = 10; // one of this many auto sale rows that run no stage is replayed: the others change nothing

function close(a: bigint, b: bigint, what: string) {
  const diff = a > b ? a - b : b - a;
  const tolerance = (a > b ? a : b) / 10n ** 9n + 10n ** 6n;
  expect(diff <= tolerance, `${what}: ${a} vs ${b}`).to.be.true;
}

/// what the old fullView of the harness gave: the subscription, the claimed DA, the diamond balance and income limit
async function fullView(sim: any, id: number | bigint) {
  const v = await sim.userView(id);
  return {
    bought: v.bought,
    budget: v.budget,
    unclaimed: v.unclaimed,
    limit: v.limit,
    day0: v.day0,
    slot: v.slot,
    subOn: v.subOn,
    da: await sim.balanceOf(ethers.toBeHex(0x10000n + BigInt(id), 20)), // the wallet of the user in the harness (_accountOf)
    balance: await sim.balances(id),
    incomeLimit: await sim.incomeLimits(id),
  };
}

async function replay(seed: number, users: number, days: number, outageRate = 0.01, maxCatchUpDays = 10, stageTwo = false, claimDays?: number, sleeperRate = 0.25, timing?: DaTiming, expiry = false) {
  const calls: RecordedCall[] = [];
  const options = { users, days, outageRate, maxCatchUpDays, stageTwo, loans: stageTwo, claimDays, sleeperRate, busySlotsOnly: true, recorder: calls, timing, expiry };
  const stats = runFuzz(seed, options);
  const sim = await deployHarness();
  await sim.setup(maxCatchUpDays, 3, 4);
  if (timing) await sim.setTiming(contractTiming(timing));
  let slotDays = 0;
  let reverts = 0;
  let stages = 0;
  let idleRows = 0;
  const params = { incomeCut: 100, stagePercents: [250, 400, 500], claimDays: 120, ltv: 800, loanFee: 150, buyFee: 100, sellFee: 150, autoSellFee: 200 }; // the harness takes them together
  const seen = new Map<unknown, RecordedCall["user"]>(); // the reference's user after their last call: the state before the next one

  for (const [i, c] of calls.entries()) {
    const a = [...c.args] as any[];
    const where = `seed ${seed}, call ${i}: ${c.method}(${a.filter((x) => typeof x !== "object").join(", ")})`;
    const before = c.user ? seen.get(a[0]) : undefined;
    if (c.user) seen.set(a[0], c.user);
    // the node's own rules are DepositTRv2's (test/DAv2Node.ts): only the pours of the reference come here
    if ((c.method === "nodeTopUp" || c.method === "multisigTopUp") && c.outcome !== "ok") continue;
    if (c.method === "setParams") {
      const update = Object.fromEntries(Object.entries(a[0]).filter(([key]) => key in params));
      if (Object.keys(update).length === 0) continue; // the node parameters
      Object.assign(params, update);
    }
    if (c.method === "autosell" && c.stages === 0 && idleRows++ % IDLE_ROWS !== 0) continue;
    stages += c.stages ?? 0;
    const near = (x: bigint, y: bigint) => (x > y ? x - y : y - x) <= x / 10n ** 9n + 10n ** 6n;
    if (c.method === "sell") {
      // "sell everything" of the reference: the contract holds the same DA up to rounding dust, more or less; without the
      // swap the dust left on one side turns a later tiny loan or sale into another revert
      const v = await fullView(sim, a[0]);
      const all = v.da + v.unclaimed;
      const everything = c.outcome === "ok" && c.user!.da === 0n && c.user!.unclaimed === 0n;
      if ((everything || a[2] > all) && near(a[2], all)) a[2] = all;
    }
    if ((c.method === "loan" || c.method === "repay") && a[3] > 0n) {
      // "pledge all free DA of the batch" and "repay all its debt" of the reference, by the state before the call or by
      // nothing left after it: the contract has the same up to dust
      const pick = (x?: { free: bigint; debt: bigint }) => (x === undefined ? undefined : c.method === "loan" ? x.free : x.debt);
      const all = a[3] === pick(before?.batches[a[2]]) || (c.outcome === "ok" && pick(c.user!.batches[a[2]]) === 0n);
      const got = await sim.batchOf(a[0], a[2]);
      const mine = c.method === "loan" ? got.free : got.debt;
      if (all && near(a[3], mine)) a[3] = mine;
    }
    // a user action: the harness sets the actor and the time and calls the contract itself
    const act = (method: string, args: unknown[]) => sim.act(a[0], a[1], sim.interface.encodeFunctionData(method, args));
    const send = () => {
      switch (c.method) {
        case "addUser":
          return sim.addUser(a[0], a[1], a[3]?.gift ?? false, c.price!, c.multiplier!, a[2], a[3]?.incomeLimit ?? 0n);
        case "addPromo":
          return sim.addPromo(a[0].level, a[0].bonus, a[0].start, a[0].end);
        case "tick":
          return sim.tickAt(a[0], a[1]);
        case "buy":
          return act("buy", [a[2], a[3] ?? false]);
        case "enable":
        case "topUp":
        case "withdraw":
          return act(c.method, [a[2]]);
        case "sell":
          return act("sell", [a[2], 0n]); // no minimum: the reference has none
        case "cancel":
        case "claimPromo":
        case "claim":
        case "refreshLimit":
          return act(c.method, []);
        case "loan":
        case "repay":
          return act(c.method, [a[2], a[3]]);
        case "upgrade":
          return sim.nftAt(a[0], a[1], a[2], false, c.price!, c.multiplier!);
        case "rebuy":
          return sim.nftAt(a[0], a[1], 0, false, c.price!, c.multiplier!);
        case "autoRebuy":
          return sim.nftAt(a[0], a[1], 0, true, c.price!, c.multiplier!);
        case "autosell":
          return sim.autosellAt(a[0], a[1]);
        case "setParams":
          return sim.setParams(params.incomeCut, params.stagePercents, params.claimDays * DAY, params.ltv, params.loanFee, [params.buyFee, params.sellFee, params.autoSellFee]);
        case "setLoans":
          return sim.setLoansAs(a[0]);
        case "setIncomeLimit":
          return sim.setIncomeLimit(a[0], a[1]);
        case "nodeTopUp":
          return sim.pour(c.amount!);
        case "multisigTopUp":
          return sim.pour(a[1]);
        case "tranche":
          return sim.tranche(a[1]);
        case "setExpiry":
          return sim.setExpiryOf(a[0], a[2]);
        default:
          throw new Error(`no replay for ${c.method}`);
      }
    };

    if (c.outcome !== "ok") {
      expect(c.outcome.startsWith("error"), `${where}: ${c.outcome}`).to.be.false;
      try {
        await expect(send()).to.be.revertedWithCustomError(sim, c.outcome);
      } catch (e) {
        throw new Error(`${where}: ${(e as Error).message}`);
      }
      reverts++;
      continue;
    }
    let receipt;
    try {
      receipt = await (await send()).wait();
    } catch (e) {
      throw new Error(`${where}: the reference succeeded, the contract reverted: ${(e as Error).message}`);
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
    const v = await fullView(sim, a[0]);
    const r = c.user;
    expect(v.bought, `${where}: bought`).to.equal(r.bought);
    expect(v.budget, `${where}: budget`).to.equal(r.budget);
    expect(v.limit, `${where}: limit`).to.equal(r.limit);
    expect(v.day0, `${where}: day0`).to.equal(r.day0 === null ? NONE : BigInt(r.day0));
    expect(v.slot, `${where}: slot`).to.equal(r.slot === null ? NONE : BigInt(r.slot));
    expect(v.subOn, `${where}: subscription`).to.equal(r.subOn);
    expect(await sim.limitPending(a[0]), `${where}: new limit pending`).to.equal(r.pending);
    close(v.da, r.da, `${where}: claimed DA`);
    close(v.unclaimed, r.unclaimed, `${where}: unclaimed DA`);
    close(v.balance, r.balance, `${where}: balance`);
    close(v.incomeLimit, r.incomeLimit, `${where}: income limit`);
    expect(await sim.batchCount(a[0]), `${where}: batches`).to.equal(BigInt(r.batches.length));
    for (const [j, b] of r.batches.entries()) {
      const got = await sim.batchOf(a[0], j);
      expect([got.day0, got.deadline, got.stagesDone], `${where}: batch ${j}`).to.deep.equal([BigInt(b.day0), BigInt(b.deadline), BigInt(b.stagesDone)]);
      close(got.free, b.free, `${where}: free DA of batch ${j}`);
      close(got.collateral, b.collateral, `${where}: collateral of batch ${j}`);
      close(got.debt, b.debt, `${where}: debt of batch ${j}`);
    }
  }

  const m = stats.model.s;
  close(await sim.liquidity(), m.liquidity, `seed ${seed}: liquidity`);
  close(await sim.supply(), m.supply, `seed ${seed}: supply`);
  close(await sim.held(), m.held, `seed ${seed}: held`);
  close(await sim.node(), m.node, `seed ${seed}: node`);
  close(await sim.debt(), m.debt, `seed ${seed}: debt`);
  // the pledged DA lie on the contract besides the starting DA, the free ones on the users
  close(await sim.balanceOf(await sim.getAddress()), 10n ** 18n + [...m.users.values()].reduce((x, u) => x + u.batches.reduce((y, b) => y + b.collateral, 0n), 0n), `seed ${seed}: pledged DA`);
  const lagging = calls.filter((c) => c.outcome === "SlotLagging").length;
  const loans = calls.filter((c) => c.method === "loan" && c.outcome === "ok").length;
  const repaid = calls.filter((c) => c.method === "repay" && c.outcome === "ok").length;
  const autoRebuys = calls.filter((c) => c.method === "autoRebuy" && c.outcome === "ok").length;
  const expiredReverts = calls.filter((c) => c.outcome === "MembershipExpired").length;
  return { calls: calls.length, slotDays, reverts, lagging, stages, loans, repaid, autoRebuys, expiredReverts, counts: m.counts };
}

// more seeds: DAV2_SEEDS=20 npx hardhat test test/DAv2TokenReserve.ts (stage two: DAV2_STAGE2_SEEDS, the demo profile:
// DAV2_DEMO_SEEDS)
const SEEDS = Number(process.env.DAV2_SEEDS ?? 3);
const STAGE2_SEEDS = Number(process.env.DAV2_STAGE2_SEEDS ?? 2);
const DEMO_SEEDS = Number(process.env.DAV2_DEMO_SEEDS ?? 2);

describe("DA v2 TokenReserve against the reference model", function () {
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

  // odd seeds: the claim deadline of 120 days, the unclaimed share burns from stage 1; even seeds: 300 days and more
  // sleepers (unclaimed DA are left only by users who do not come back), stages 1 and 2 claim the unclaimed DA and sell
  // them with the free ones
  for (let seed = 201; seed < 201 + STAGE2_SEEDS; seed++)
    it(`stage two: batches, auto sale, claim deadline ${seed % 2 ? 120 : 300} days, income limit, loans, node, auto rebuy, seed ${seed}`, async function () {
      this.timeout(3_600_000);
      const r = seed % 2 ? await replay(seed, 16, 520, 0.01, 10, true) : await replay(seed, 16, 520, 0.01, 10, true, 300, 0.6);
      const renewed = r.counts["new limit after an auto rebuy"] ?? 0;
      console.log(`      stages ${r.stages}, loans ${r.loans}, repaid ${r.repaid}, collateral burned ${r.counts["collateral burned"] ?? 0}, auto rebuys ${r.autoRebuys}, new limits after them ${renewed}`);
      expect(r.stages, "auto sale stages").to.be.greaterThan(20);
      expect(r.loans, "loans").to.be.greaterThan(0);
      expect(r.repaid, "repayments").to.be.greaterThan(0);
      expect(r.autoRebuys, "auto rebuys").to.be.greaterThan(0);
      expect(renewed, "new limits after an auto rebuy").to.be.greaterThan(0);
      const events = ["sale over the income limit", "collateral burned", seed % 2 ? "unclaimed burned" : "unclaimed claimed by a stage"];
      for (const event of events) expect(r.counts[event] ?? 0, `no ${event}`).to.be.greaterThan(0);
    });

  // NFT term: terms run out within days or at once, rebuys, upgrades and auto rebuys renew
  // them; an expired user's purchases, autobuy, top-up, promo and new loans revert, the slot buys up to the last day
  // before the end of the term the schedule was placed with
  // from 402: on 401 no schedule reaches the term since a purchase worth no DA unit is refused
  for (let seed = 402; seed < 402 + STAGE2_SEEDS; seed++)
    it(`NFT term: expired users, the slot stops at the term, renewals, seed ${seed}`, async function () {
      this.timeout(3_600_000);
      const r = await replay(seed, 16, 300, 0.01, 10, true, undefined, 0.25, undefined, true);
      const skipped = r.counts["slot day past the term"] ?? 0;
      console.log(`      reverts ${r.reverts}, MembershipExpired ${r.expiredReverts}, slot days ${r.slotDays}, user days the slot skipped past the term ${skipped}`);
      expect(r.expiredReverts, "actions of expired users").to.be.greaterThan(0);
      expect(skipped, "slot days past the term").to.be.greaterThan(0);
    });

  // the testnet demo profile (scripts/helpers/daTiming.ts): a DA day of 144 seconds, the window of 10 days, stages on
  // days 21, 46, 71, 89, a loan every 2 days, no loan 8 days before a stage; odd seeds — the deadline on stage 1 (120
  // mainnet days), even — 300 mainnet days: 27 demo days after the window (day 37), stage 1 claims the
  // unclaimed, stage 2 burns
  for (let seed = 301; seed < 301 + DEMO_SEEDS; seed++)
    it(`demo profile: the whole flow in short days, claim deadline ${seed % 2 ? 120 : 300} mainnet days, seed ${seed}`, async function () {
      this.timeout(3_600_000);
      const r = seed % 2
        ? await replay(seed, 16, 300, 0.01, 10, true, undefined, 0.25, DEMO_TIMING)
        : await replay(seed, 16, 300, 0.01, 10, true, 300, 0.6, DEMO_TIMING);
      const renewed = r.counts["new limit after an auto rebuy"] ?? 0;
      console.log(`      stages ${r.stages}, loans ${r.loans}, repaid ${r.repaid}, collateral burned ${r.counts["collateral burned"] ?? 0}, auto rebuys ${r.autoRebuys}, new limits after them ${renewed}, over the income limit ${r.counts["sale over the income limit"] ?? 0}, unclaimed burned ${r.counts["unclaimed burned"] ?? 0}, claimed by a stage ${r.counts["unclaimed claimed by a stage"] ?? 0}`);
      expect(r.stages, "auto sale stages").to.be.greaterThan(20);
      expect(r.loans, "loans").to.be.greaterThan(0);
      expect(r.counts["collateral burned"] ?? 0, "collateral burned").to.be.greaterThan(0);
    });
});
