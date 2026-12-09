// Random runs of the DA v2 reference model: users at random levels, promos, slot ticks with skips and backend
// outages, auto-sell rows and node top-ups, DAO parameter changes, random user actions (many of them revert on
// purpose). The model checks its invariants after every event and throws Violation if one breaks.
// npx ts-node scripts/sim/dav2/fuzz.ts --seeds 20 --users 80 --days 600 [--outage 0.01] [--catchup 10]
import { E18, Model, Revert, SLOTS } from "./model";
import { DaTiming, MAINNET_TIMING } from "../../helpers/daTiming";

export const LEVEL_PRICES = [0, 28, 55, 140, 275, 550, 1100, 2200, 5500, 11000, 24000].map((p) => BigInt(p) * E18);
export const INCOME_LIMITS = [0, 75, 160, 375, 650, 1400, 2700, 5800, 12800, 28000, 70000].map((p) => BigInt(p) * E18);
export const ASCEND = 3;
export const ECLIPSE = 4;

export interface FuzzOptions {
  users: number;
  days: number;
  actionRate: number; // chance of a user action per user per day
  tickSkip: number; // chance the backend skips a slot call
  outageRate: number; // chance per day that the backend goes down for 1-5 days
  maxCatchUpDays: number;
  stageTwo: boolean; // false: only limit, promo, subscription and sale, as the subscription prototype has
  loans: boolean; // stage two with loans
  claimDays?: number; // claim deadline from the start; above 120 the first stages claim the unclaimed DA instead of burning them
  sleeperRate: number; // share of users from Eclipse up who enable the subscription and almost never come back
  busySlotsOnly: boolean; // the backend calls only slots that have users (empty slots are not called)
  timing?: DaTiming; // the durations (MAINNET_TIMING by default); `days` and all event times are in its days
  expiry?: boolean; // NFT term: terms of the users run out; off, the seeds stay as recorded
  recorder?: RecordedCall[]; // every call to the model with its outcome, for replays
  zeroDaAllowed?: boolean; // the subscription prototype buys zero DA for an amount worth no DA unit
}

export interface RecordedCall {
  method: string;
  args: unknown[];
  outcome: string; // "ok" or the revert reason
  price?: bigint; // upgrade, rebuy and auto rebuy: price and multiplier of the level at the call
  multiplier?: number;
  log: { slot: number; day: number; total: bigint; inc: bigint }[]; // slot days the call processed
  amount?: bigint; // nodeTopUp: USDT the node poured
  stages?: number; // autosell: stages the row ran
  user?: {
    bought: bigint;
    budget: bigint;
    da: bigint;
    unclaimed: bigint;
    balance: bigint;
    incomeLimit: bigint;
    limit: bigint;
    day0: number | null;
    slot: number | null;
    subOn: boolean;
    pending: boolean; // the new limit of an auto rebought NFT waits
    batches: { day0: number; deadline: number; stagesDone: number; free: bigint; collateral: bigint; debt: bigint }[];
  };
}

const RECORDED = new Set([
  "addUser",
  "addPromo",
  "tick",
  "buy",
  "enable",
  "topUp",
  "withdraw",
  "cancel",
  "claimPromo",
  "claim",
  "sell",
  "loan",
  "repay",
  "upgrade",
  "rebuy",
  "autoRebuy",
  "refreshLimit",
  "autosell",
  "setParams",
  "setLoans",
  "setIncomeLimit",
  "nodeTopUp",
  "multisigTopUp",
  "tranche",
  "setExpiry",
]);
const NO_USER = new Set(["tick", "addPromo", "setParams", "setLoans", "nodeTopUp", "multisigTopUp", "tranche"]);

/** wraps the model so that every recorded method lands in `calls` with its outcome and the user state after it */
function recording(model: Model, calls: RecordedCall[]): Model {
  return new Proxy(model, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !RECORDED.has(prop) || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const call: RecordedCall = { method: prop, args, outcome: "ok", log: [] };
        if (prop === "addUser") {
          const level = args[1] as number;
          call.price = (args[3] as { price?: bigint } | undefined)?.price ?? target.s.levelPrices[level];
          call.multiplier = target.s.levelMultipliers[level];
        }
        if (prop === "upgrade" || prop === "rebuy" || prop === "autoRebuy") {
          const level = prop === "upgrade" ? (args[2] as number) : target.user(args[0] as number).level;
          call.price = target.s.levelPrices[level];
          call.multiplier = target.s.levelMultipliers[level];
        }
        const logBefore = target.log.length;
        const nodeBefore = target.s.node;
        const stagesBefore = target.s.counts["stage"] ?? 0;
        try {
          return value.apply(target, args);
        } catch (e) {
          call.outcome = e instanceof Revert ? e.message : `error: ${(e as Error).message}`;
          throw e;
        } finally {
          call.log = target.log.slice(logBefore).map(({ slot, day, total, inc }) => ({ slot, day, total, inc }));
          if (prop === "nodeTopUp") call.amount = nodeBefore - target.s.node;
          if (prop === "autosell") call.stages = (target.s.counts["stage"] ?? 0) - stagesBefore;
          if (!NO_USER.has(prop)) {
            const u = target.user(args[0] as number);
            call.user = {
              bought: u.bought,
              budget: u.budget,
              da: target.freeDA(u),
              unclaimed: u.unclaimed,
              balance: u.balance,
              incomeLimit: u.incomeLimit,
              limit: u.limit,
              day0: u.day0,
              slot: u.slot,
              subOn: u.subOn,
              pending: u.pending !== null,
              batches: u.batches.map(({ day0, deadline, stagesDone, free, collateral, debt }) => ({ day0, deadline, stagesDone, free, collateral, debt })),
            };
          }
          calls.push(call);
        }
      };
    },
  });
}

export interface FuzzStats {
  ok: Record<string, number>;
  reverts: Record<string, number>;
  slotDays: number;
  catchUpDays: number; // slot days processed later than their own day
  model: Model;
}

const DEFAULTS: FuzzOptions = {
  users: 60,
  days: 600,
  actionRate: 0.15,
  tickSkip: 0.02,
  outageRate: 0.01,
  maxCatchUpDays: 10,
  stageTwo: true,
  loans: true,
  sleeperRate: 0.25,
  busySlotsOnly: false,
};

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function runFuzz(seed: number, options: Partial<FuzzOptions> = {}): FuzzStats {
  const o = { ...DEFAULTS, ...options };
  const rng = mulberry32(seed);
  const int = (n: number) => Math.floor(rng() * n);
  const between = (lo: number, hi: number) => lo + int(hi - lo + 1);
  const part = (x: bigint, from: number, to: number) => (x * BigInt(Math.floor((from + rng() * (to - from)) * 1000))) / 1000n;

  const plain = new Model({
    levelPrices: LEVEL_PRICES,
    levelMultipliers: LEVEL_PRICES.map(() => 300),
    manualMinLevel: ASCEND,
    autoMinLevel: ECLIPSE,
    maxCatchUpDays: o.maxCatchUpDays,
    autosell: o.stageTwo,
    timing: o.timing,
    zeroDaAllowed: o.zeroDaAllowed,
  });
  const DAY = (o.timing ?? MAINNET_TIMING).day;
  const SLOT_SECONDS = DAY / SLOTS;
  const model = o.recorder ? recording(plain, o.recorder) : plain;
  if (o.claimDays !== undefined) model.setParams({ claimDays: o.claimDays });
  const stats: FuzzStats = { ok: {}, reverts: {}, slotDays: 0, catchUpDays: 0, model };
  const count = (map: Record<string, number>, key: string) => (map[key] = (map[key] ?? 0) + 1);
  const run = (name: string, fn: () => unknown) => {
    try {
      fn();
      count(stats.ok, name);
    } catch (err) {
      if (!(err instanceof Revert)) throw err;
      count(stats.reverts, `${name}: ${err.message}`);
    }
  };

  const levelWeights = [0, 1, 1, 3, 4, 4, 4, 3, 2, 1, 1];
  const pickLevel = () => {
    let r = rng() * levelWeights.reduce((a, b) => a + b, 0);
    for (let level = 1; level < levelWeights.length; level++) if ((r -= levelWeights[level]) < 0) return level;
    return 10;
  };
  const sleepers = new Set<number>(); // enable the subscription and almost never come back
  for (let id = 1; id <= o.users; id++) {
    const level = pickLevel();
    model.addUser(id, level, part(LEVEL_PRICES[level] * 3n, 1.2, 4), {
      gift: rng() < 0.1,
      incomeLimit: o.stageTwo ? part(INCOME_LIMITS[level], 0, 1) : 10n ** 30n,
    });
    if (level >= ECLIPSE && rng() < o.sleeperRate) sleepers.add(id);
  }

  for (let level = 1; level <= 10; level++) {
    let start = int(o.days) * DAY;
    for (let n = 1 + int(3); n > 0 && start < o.days * DAY; n--) {
      const end = start + (10 + int(30)) * DAY;
      model.addPromo({ level, bonus: part(LEVEL_PRICES[level], 0.5, 3), start, end });
      start = end + int(40) * DAY;
    }
  }

  type Event = { t: number; tick?: number; user?: number; autosell?: number; backend?: "topUp"; dao?: true; autoRebuy?: number; expire?: number };
  let outageUntil = -1;
  let loansReopenDay = -1; // DAO closed new loans until this day
  for (let day = 0; day < o.days; day++) {
    const events: Event[] = [];
    if (loansReopenDay >= 0 && day >= loansReopenDay) {
      model.setLoans(true);
      loansReopenDay = -1;
    }
    if (rng() < o.outageRate) outageUntil = day + 1 + int(5);
    const up = day >= outageUntil;
    if (up) {
      const used = new Set([...model.s.users.values()].map((u) => u.slot));
      for (let slot = 0; slot < SLOTS; slot++)
        if ((!o.busySlotsOnly || used.has(slot)) && rng() >= o.tickSkip)
          events.push({ t: plain.slotTime(day, slot) + int(SLOT_SECONDS), tick: slot });
      if (o.stageTwo) {
        for (let id = 1; id <= o.users; id++) if (rng() < 0.7) events.push({ t: day * DAY + int(DAY), autosell: id });
        events.push({ t: day * DAY + int(DAY), backend: "topUp" });
      }
    }
    // auto rebuys of the NFT in somebody else's distribution: the diamond rebuys when the income limit is out, here when
    // less than 10% of the level's is left; the auto rebuy is on for even users only, the odd ones keep selling over the
    // income limit (stage two only: the seeds of the prototype stay as recorded)
    if (o.stageTwo) {
      for (let id = 2; id <= o.users; id += 2) {
        const u = model.user(id);
        if (rng() < 0.05 && !u.gift && u.incomeLimit * 10n < INCOME_LIMITS[u.level]) events.push({ t: day * DAY + int(DAY), autoRebuy: id });
      }
    }
    // NFT terms: a term runs out within days, now and then at once; rebuys, upgrades and auto rebuys renew them
    if (o.expiry) {
      for (let id = 1; id <= o.users; id++) if (rng() < 0.01) events.push({ t: day * DAY + int(DAY), expire: id });
    }
    for (let id = 1; id <= o.users; id++) {
      const rate = sleepers.has(id) && model.user(id).day0 !== null ? o.actionRate / 50 : o.actionRate;
      if (rng() < rate) events.push({ t: day * DAY + int(DAY), user: id });
    }
    if (rng() < 0.01) events.push({ t: day * DAY + int(DAY), dao: true });
    events.sort((a, b) => a.t - b.t);

    for (const e of events) {
      const t = e.t;
      if (e.tick !== undefined) {
        const before = model.log.length;
        model.tick(e.tick, t);
        for (const sd of model.log.slice(before)) {
          stats.slotDays++;
          if (sd.day < day) stats.catchUpDays++;
        }
        continue;
      }
      if (e.autosell !== undefined) {
        run("autosell", () => model.autosell(e.autosell!, t));
        continue;
      }
      if (e.backend) {
        run("node top-up", () => model.nodeTopUp(t));
        continue;
      }
      if (e.expire !== undefined) {
        const expiresAt = rng() < 0.2 ? t : t + int(30 * DAY);
        run("expire", () => model.setExpiry(e.expire!, t, expiresAt));
        continue;
      }
      if (e.autoRebuy !== undefined) {
        const u = model.user(e.autoRebuy);
        run("auto rebuy", () => {
          model.autoRebuy(e.autoRebuy!, t);
          model.setIncomeLimit(e.autoRebuy!, INCOME_LIMITS[u.level]);
        });
        continue;
      }
      if (e.dao) {
        const level = 1 + int(10);
        const r = rng();
        // the limit multiplier is 300% for good; stage one keeps changing it so that the seeds
        // of the prototype replay stay as recorded
        if (r < 0.2 || (o.stageTwo && r < 0.4)) model.setLevelPrice(level, part(model.s.levelPrices[level], 1.1, 1.5));
        else if (!o.stageTwo) model.setLevelMultiplier(level, between(200, 400));
        else if (r < 0.7)
          model.setParams({
            incomeCut: between(100, 500),
            ltv: between(700, 800),
            loanFee: between(50, 250),
            stagePercents: [between(250, 400), between(400, 600), between(500, 700)],
            claimDays: between(120, 365), // the bounds of UpgradeInit_DAv2
            buyFee: between(100, 200),
            sellFee: between(100, 200),
            autoSellFee: between(200, 250),
          });
        else if (r < 0.85) model.setParams({ topUpPercent: between(30, 1000), topUpDays: between(1, 30) });
        else run("tranche", () => model.tranche(t, part(10_000n * E18, 0.5, 2)));
        // With about a third of its actions DAO also closes new loans for 5 to 29 days. Taken from the digits of the
        // same random number: the DAO events are rare, and a draw of its own would move every seed after it.
        if (o.stageTwo && loansReopenDay < 0 && Math.floor(r * 10_000) % 3 === 0) {
          model.setLoans(false);
          loansReopenDay = day + 5 + (Math.floor(r * 1_000_000) % 25);
        }
        continue;
      }

      const id = e.user!;
      const u = model.user(id);
      const available = model.available(u);
      const free = model.freeDA(u);
      const actions: [string, () => unknown][] = [];
      // the front offers no purchase of a rest worth no DA unit; the prototype bought zero DA for it
      const buyable = o.zeroDaAllowed || model.daFor(available) > 0n;
      if (!u.subOn) {
        if (buyable) actions.push(["buy", () => model.buy(id, t, rng() < 0.3 ? available : part(available, 0, 1) + 1n)]);
        actions.push(["enable", () => model.enable(id, t, part(u.balance, 0.05, 1))]);
      } else {
        if (buyable) {
          actions.push(["buy day", () => model.buy(id, t, available, rng() < 0.5)]);
          actions.push(["buy partial", () => model.buy(id, t, available / 2n + 1n)]);
        }
        actions.push(["top-up", () => model.topUp(id, t, part(u.balance, 0.05, 0.5))]);
        actions.push(["withdraw", () => model.withdraw(id, t, part(u.budget, 0.1, 1) + 1n)]);
        actions.push(["cancel", () => model.cancel(id, t)]);
      }
      actions.push(["promo", () => model.claimPromo(id, t)]);
      actions.push(["claim", () => model.claim(id, t)]);
      actions.push(["sell", () => model.sell(id, t, rng() < 0.3 ? free + u.unclaimed : part(free, 0, 0.5) + 1n)]);
      if (o.stageTwo && o.loans && u.batches.length > 0) {
        const i = int(u.batches.length);
        const b = u.batches[i];
        actions.push(["loan", () => model.loan(id, t, i, rng() < 0.3 ? b.free : part(b.free, 0, 0.7) + 1n)]);
        actions.push(["repay", () => model.repay(id, t, i, rng() < 0.4 ? b.debt : part(b.debt, 0, 0.7) + 1n)]);
      }
      if (o.stageTwo && rng() < 0.3) actions.push(["income", () => model.setIncomeLimit(id, part(u.incomeLimit, 0, 1))]);
      if (o.stageTwo && rng() < 0.3) actions.push(["refresh limit", () => model.refreshLimit(id, t)]);
      if (rng() < 0.15)
        actions.push([
          "rebuy",
          () => {
            model.rebuy(id, t);
            model.setIncomeLimit(id, INCOME_LIMITS[u.level]);
          },
        ]);
      if (u.level < 10 && rng() < 0.15) {
        const level = u.level + 1 + int(10 - u.level);
        actions.push([
          "upgrade",
          () => {
            model.upgrade(id, t, level);
            model.setIncomeLimit(id, INCOME_LIMITS[level]);
          },
        ]);
      }
      if (sleepers.has(id) && u.day0 === null) run("enable", () => model.enable(id, t, part(u.balance, 0.5, 1)));
      else {
        const [name, fn] = actions[int(actions.length)];
        run(name, fn);
      }
    }
  }
  return stats;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const arg = (name: string, fallback: number) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? Number(args[i + 1]) : fallback;
  };
  const seeds = arg("seeds", 10);
  const from = arg("from", 1);
  for (let seed = from; seed < from + seeds; seed++) {
    const s = runFuzz(seed, {
      users: arg("users", DEFAULTS.users),
      days: arg("days", DEFAULTS.days),
      outageRate: arg("outage", DEFAULTS.outageRate),
      maxCatchUpDays: arg("catchup", DEFAULTS.maxCatchUpDays),
    });
    const ok = Object.entries(s.ok).map(([k, v]) => `${k} ${v}`).join(", ");
    const events = Object.entries(s.model.s.counts).map(([k, v]) => `${k} ${v}`).join(", ");
    console.log(`seed ${seed}: slot days ${s.slotDays} (late ${s.catchUpDays}); ${ok}\n  ${events}`);
  }
}
