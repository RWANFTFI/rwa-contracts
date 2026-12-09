import { expect } from "chai";
import { ethers } from "hardhat";
import { DAY, E18, LAST, Model, Revert, SLOT_SECONDS, slotTime, User } from "../scripts/sim/dav2/model";
import { ASCEND, ECLIPSE, LEVEL_PRICES, mulberry32 } from "../scripts/sim/dav2/fuzz";

// Adversarial checks of the subscription prototype contracts/sim/SubscriptionSim.sol against the reference model
// scripts/sim/dav2/model.ts (stage one, autosell off). Every call goes to both; after every call the outcome, the slot
// days it processed, every user's state, the pool and the schedule of every used slot (contract: rate + deltas;
// reference: what its rules would buy on each coming day) are compared, and the contract's held DA must cover the
// users' unclaimed DA. Findings: DAV2_FINDINGS=1 npx hardhat test test/DAv2Breaker.ts runs the skipped tests.
// Focused random runs: DAV2_BREAKER_SEEDS (count, 6) from DAV2_BREAKER_FROM (first seed, 1).

const NONE = 2n ** 32n - 1n;
const HORIZON = 100; // days of the schedule projection
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const abs = (a: bigint) => (a < 0n ? -a : a);
const finding = process.env.DAV2_FINDINGS ? it : it.skip;

function isClose(a: bigint, b: bigint) {
  return abs(a - b) <= (a > b ? a : b) / 10n ** 9n + 10n ** 6n;
}

type Amount = bigint | ((m: Model) => bigint);
export interface Call {
  method: string;
  args: (bigint | number | boolean | object)[];
}

export class Dual {
  m: Model;
  sim: any;
  calls: Call[] = [];
  ids: number[] = [];
  outcomes: string[] = [];
  project = true;
  compareInc = true; // the slot's DA per 1 USDT within 1e-9, as test/DAv2Prototype.ts does

  constructor(public maxCatchUpDays: number, multipliers?: number[]) {
    this.m = new Model({
      levelPrices: LEVEL_PRICES,
      levelMultipliers: multipliers ?? LEVEL_PRICES.map(() => 300),
      manualMinLevel: ASCEND,
      autoMinLevel: ECLIPSE,
      maxCatchUpDays,
      autosell: false,
      zeroDaAllowed: true,
    });
  }

  static async create(maxCatchUpDays = 10, multipliers?: number[]) {
    const d = new Dual(maxCatchUpDays, multipliers);
    d.sim = await (await ethers.getContractFactory("SubscriptionSim")).deploy(maxCatchUpDays, ASCEND, ECLIPSE);
    return d;
  }

  private where() {
    const c = this.calls[this.calls.length - 1];
    const fmt = (x: unknown) => (typeof x === "object" ? JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : String(x));
    return `call ${this.calls.length - 1}: ${c.method}(${c.args.map(fmt).join(", ")})`;
  }

  private amount(a: Amount) {
    return typeof a === "function" ? a(this.m) : a;
  }

  private async send(fn: () => Promise<any>): Promise<{ ok: true; receipt: any } | { ok: false; reason: string }> {
    try {
      const receipt = await (await fn()).wait();
      return { ok: true, receipt };
    } catch (e: any) {
      if (e.revert?.name === "Panic") return { ok: false, reason: `Panic(${e.revert.args?.[0]})` };
      if (e.revert?.name) return { ok: false, reason: e.revert.name };
      const data = e.data ?? e.error?.data ?? e.info?.error?.data;
      if (data) {
        try {
          const parsed = this.sim.interface.parseError(data);
          if (parsed) return { ok: false, reason: parsed.name };
        } catch {
          /* fall through */
        }
      }
      return { ok: false, reason: `raw: ${e.shortMessage ?? e.message}` };
    }
  }

  /** runs one call on both sides and compares everything; returns the outcome */
  async exec(method: string, args: Call["args"], model: () => void, contract: () => Promise<any>): Promise<string> {
    this.calls.push({ method, args });
    const where = this.where();
    const before = this.m.log.length;
    let outcome = "ok";
    try {
      model();
    } catch (e) {
      if (!(e instanceof Revert)) throw new Error(`${where}: the reference broke: ${(e as Error).constructor.name}: ${(e as Error).message}`);
      outcome = e.message;
    }
    this.outcomes.push(outcome);
    const log = this.m.log.slice(before);
    const res = await this.send(contract);
    const got = res.ok ? "ok" : res.reason;
    expect(got, `${where}: outcome (reference ${outcome}, contract ${got})`).to.equal(outcome);
    if (res.ok) {
      const bought = res.receipt.logs
        .map((l: any) => this.sim.interface.parseLog(l))
        .filter((e: any) => e?.name === "SlotBought")
        .map((e: any) => ({ slot: Number(e.args.slot), day: Number(e.args.day), total: e.args.total as bigint, inc: e.args.inc as bigint }));
      expect(bought.map((b: any) => [b.slot, b.day, b.total]), `${where}: slot days`).to.deep.equal(log.map((l) => [l.slot, l.day, l.total]));
      if (this.compareInc)
        bought.forEach((b: any, j: number) => expect(isClose(b.inc, log[j].inc), `${where}: inc of slot ${b.slot} day ${b.day}: contract ${b.inc}, reference ${log[j].inc}`).to.be.true);
    }
    await this.compare(where);
    return outcome;
  }

  async compare(where: string) {
    let unclaimed = 0n;
    for (const id of this.ids) {
      const u = this.m.user(id);
      const v = await this.sim.userView(id);
      const w = `${where}: user ${id}`;
      expect(v.bought, `${w} bought`).to.equal(u.bought);
      expect(v.budget, `${w} budget`).to.equal(u.budget);
      expect(v.limit, `${w} limit`).to.equal(u.limit);
      expect(v.day0, `${w} day0`).to.equal(u.day0 === null ? NONE : BigInt(u.day0));
      expect(v.slot, `${w} slot`).to.equal(u.slot === null ? NONE : BigInt(u.slot));
      expect(v.subOn, `${w} subscription`).to.equal(u.subOn);
      expect(isClose(v.da, this.m.freeDA(u)), `${w} claimed DA: contract ${v.da}, reference ${this.m.freeDA(u)}`).to.be.true;
      expect(isClose(v.unclaimed, u.unclaimed), `${w} unclaimed DA: contract ${v.unclaimed}, reference ${u.unclaimed}`).to.be.true;
      expect(isClose(v.balance, u.balance), `${w} balance: contract ${v.balance}, reference ${u.balance}`).to.be.true;
      unclaimed += v.unclaimed;
    }
    const [liquidity, supply, held] = await Promise.all([this.sim.liquidity(), this.sim.supply(), this.sim.held()]);
    expect(isClose(liquidity, this.m.s.liquidity), `${where}: liquidity ${liquidity} vs ${this.m.s.liquidity}`).to.be.true;
    expect(isClose(supply, this.m.s.supply), `${where}: supply ${supply} vs ${this.m.s.supply}`).to.be.true;
    expect(isClose(held, this.m.s.held), `${where}: held ${held} vs ${this.m.s.held}`).to.be.true;
    expect(unclaimed <= held, `${where}: unclaimed ${unclaimed} above held ${held}`).to.be.true;
    if (this.project) await this.compareSchedules(where);
  }

  /** what the reference rules buy on the coming days of a slot if nobody acts: dynamic min(available, budget) */
  projection(slot: number, from: number, days: number): bigint[] {
    const out = new Array<bigint>(days).fill(0n);
    for (const u0 of this.m.s.users.values()) {
      if (u0.slot !== slot) continue;
      const u: User = { ...u0 };
      for (let i = 0; i < days; i++) {
        const d = from + i;
        if (!this.m.subBuysOn(u, d)) continue;
        const a = min(this.m.available(u, d), u.budget);
        u.bought += a;
        u.budget -= a;
        if (u.budget === 0n) u.subOn = false;
        out[i] += a;
      }
    }
    return out;
  }

  async compareSchedules(where: string) {
    const used = new Set([...this.m.s.users.values()].map((u) => u.slot).filter((s) => s !== null) as number[]);
    for (const k of used) {
      const sl = await this.sim.slots(k);
      const next = Number(sl.next);
      expect(next, `${where}: slot ${k} next day`).to.equal(this.m.s.slotLastDay[k] + 1);
      const want = this.projection(k, next, HORIZON);
      if (want.every((x) => x === 0n) && sl.rate === 0n && next > Number(sl.pendingUntil)) continue;
      const deltas: bigint[] = await Promise.all(want.map((_, i) => this.sim.delta(k, next + i)));
      let rate = sl.rate as bigint;
      for (let i = 0; i < HORIZON; i++) {
        rate += deltas[i];
        expect(rate, `${where}: slot ${k} schedule of day ${next + i}`).to.equal(want[i]);
      }
    }
  }

  // ---------------------------------------------------------------- calls

  async addUser(id: number, level: number, balance: bigint, opts: { gift?: boolean; price?: bigint } = {}) {
    const price = opts.price ?? this.m.s.levelPrices[level];
    const multiplier = this.m.s.levelMultipliers[level];
    this.ids.push(id);
    return this.exec(
      "addUser",
      [id, level, balance, opts],
      () => this.m.addUser(id, level, balance, { ...opts, incomeLimit: 10n ** 30n }),
      () => this.sim.addUser(id, level, opts.gift ?? false, price, multiplier, balance),
    );
  }

  async addPromo(level: number, bonus: bigint, start: number, end: number) {
    return this.exec(
      "addPromo",
      [{ level, bonus, start, end }],
      () => this.m.addPromo({ level, bonus, start, end }),
      () => this.sim.addPromo(level, bonus, start, end),
    );
  }

  /** DAO: price and multiplier of a level, recorded on the NFT at the next upgrade or rebuy */
  setLevel(level: number, price?: bigint, multiplier?: number) {
    if (price !== undefined) this.m.setLevelPrice(level, price);
    if (multiplier !== undefined) this.m.setLevelMultiplier(level, multiplier);
    this.calls.push({ method: "setLevel", args: [level, price ?? 0n, multiplier ?? 0] });
  }

  async tick(slot: number, t: number) {
    return this.exec("tick", [slot, t], () => this.m.tick(slot, t), () => this.sim.tick(slot, t));
  }

  async buy(id: number, t: number, amount: Amount, fromBudget = false) {
    const a = this.amount(amount);
    return this.exec("buy", [id, t, a, fromBudget], () => this.m.buy(id, t, a, fromBudget), () => this.sim.buy(id, t, a, fromBudget));
  }

  async enable(id: number, t: number, amount: Amount) {
    const a = this.amount(amount);
    return this.exec("enable", [id, t, a], () => this.m.enable(id, t, a), () => this.sim.enable(id, t, a));
  }

  async topUp(id: number, t: number, amount: Amount) {
    const a = this.amount(amount);
    return this.exec("topUp", [id, t, a], () => this.m.topUp(id, t, a), () => this.sim.topUp(id, t, a));
  }

  async withdraw(id: number, t: number, amount: Amount) {
    const a = this.amount(amount);
    return this.exec("withdraw", [id, t, a], () => this.m.withdraw(id, t, a), () => this.sim.withdraw(id, t, a));
  }

  async cancel(id: number, t: number) {
    return this.exec("cancel", [id, t], () => this.m.cancel(id, t), () => this.sim.cancel(id, t));
  }

  async claimPromo(id: number, t: number) {
    return this.exec("claimPromo", [id, t], () => this.m.claimPromo(id, t), () => this.sim.claimPromo(id, t));
  }

  async claim(id: number, t: number) {
    return this.exec("claim", [id, t], () => this.m.claim(id, t), () => this.sim.claim(id, t));
  }

  /** "all": everything the reference holds; the contract gets everything it holds (rounding dust differs, known) */
  async sell(id: number, t: number, amount: Amount | "all") {
    let a: bigint;
    let c: bigint;
    if (amount === "all") {
      const u = this.m.user(id);
      a = this.m.freeDA(u) + u.unclaimed;
      const v = await this.sim.userView(id);
      c = v.da + v.unclaimed;
      if (abs(a - c) > a / 10n ** 9n + 10n ** 6n) c = a;
    } else c = a = this.amount(amount);
    return this.exec("sell", [id, t, a], () => this.m.sell(id, t, a), () => this.sim.sell(id, t, c));
  }

  async upgrade(id: number, t: number, level: number) {
    const price = this.m.s.levelPrices[level];
    const multiplier = this.m.s.levelMultipliers[level];
    return this.exec("upgrade", [id, t, level], () => this.m.upgrade(id, t, level), () => this.sim.upgrade(id, t, level, price, multiplier));
  }

  async rebuy(id: number, t: number) {
    const level = this.m.user(id).level;
    const price = this.m.s.levelPrices[level];
    const multiplier = this.m.s.levelMultipliers[level];
    return this.exec("rebuy", [id, t], () => this.m.rebuy(id, t), () => this.sim.rebuy(id, t, price, multiplier));
  }

  /** daily ticks of a slot, at slot start + offset, days from..to */
  async ticks(slot: number, from: number, to: number, offset = 0) {
    for (let d = from; d <= to; d++) await this.tick(slot, slotTime(d, slot) + offset);
  }

  /** replays concrete calls recorded by another Dual */
  async replay(calls: Call[]) {
    for (const c of calls) {
      const a = c.args as any[];
      switch (c.method) {
        case "addUser":
          await this.addUser(a[0], a[1], a[2], a[3]);
          break;
        case "addPromo":
          await this.addPromo(a[0].level, a[0].bonus, a[0].start, a[0].end);
          break;
        case "setLevel":
          this.setLevel(a[0], a[1] === 0n ? undefined : a[1], a[2] === 0 ? undefined : a[2]);
          break;
        case "sell":
          await this.sell(a[0], a[1], a[2]);
          break;
        default:
          await (this as any)[c.method](...a);
      }
    }
  }
}

// ---------------------------------------------------------------- helpers for scenarios

const usd = (x: number | string) => ethers.parseEther(String(x));
const LV = { ASCEND: 3, ECLIPSE: 4, HYDRO: 5, QUANTUM: 6, PULSE: 7, TOP: 10 };
/** time inside slot `k` of day `d` */
const at = (d: number, k: number, offset = 0) => slotTime(d, k) + offset;
const endOfDay = (d: number) => d * DAY + DAY - 1;

describe("DA v2 subscription prototype: adversarial checks against the reference", function () {
  this.timeout(3_600_000);

  describe("slot start, midnight, last second", function () {
    it("enable exactly at the slot start, ticks exactly at the slot start and one second before", async function () {
      const d = await Dual.create();
      await d.addUser(1, LV.QUANTUM, usd(20_000));
      await d.addUser(2, LV.QUANTUM, usd(20_000));
      const k = 30;
      await d.tick(k, at(0, k) - 1); // a second early: nothing due
      await d.enable(1, at(0, k), usd(1000)); // at the slot start: today's slot time has come, day 0 bought at once
      await d.enable(2, at(0, k, 599), usd(1000)); // last second of the slot
      await d.tick(k, at(1, k) - 1);
      await d.tick(k, at(1, k));
      await d.tick(k, at(1, k));
      await d.buy(1, at(2, k) - 1, (m) => m.available(m.user(1), 2), true); // the day right before the slot call
      await d.tick(k, at(2, k));
      await d.buy(2, at(2, k), (m) => m.available(m.user(2), 2)); // right after the slot call: already bought
      await d.ticks(k, 3, 12);
    });

    it("slot 0 at 00:00:00 and slot 143 at 23:59:59", async function () {
      const d = await Dual.create();
      await d.addUser(1, LV.HYDRO, usd(5_000));
      await d.addUser(2, LV.HYDRO, usd(5_000));
      await d.enable(1, 0, usd(100)); // t = 0: slot 0, day 0
      await d.enable(2, endOfDay(0), usd(100)); // slot 143 of day 0
      await d.tick(0, DAY); // 00:00:00 of day 1
      await d.tick(143, endOfDay(1));
      await d.buy(1, 2 * DAY - 1 + 1, (m) => m.available(m.user(1), 2)); // 00:00:00 of day 2 equals slot 0 time: due, already bought
      await d.withdraw(2, endOfDay(2) - 600, usd(1)); // before slot 143 of day 2
      await d.tick(143, endOfDay(2));
      for (let day = 3; day <= 20; day++) {
        await d.tick(0, at(day, 0));
        await d.tick(143, at(day, 143, 599));
      }
    });
  });

  describe("end of the window: days 88, 89, 90", function () {
    for (const when of ["before", "after"] as const)
      for (const day of [87, 88, 89, 90])
        it(`promo claim on window day ${day}, ${when} the slot, with a subscription`, async function () {
          const d = await Dual.create();
          await d.addUser(1, LV.QUANTUM, usd(20_000));
          await d.addUser(2, LV.QUANTUM, usd(20_000));
          await d.addPromo(LV.QUANTUM, usd(777.777777777777777777), 80 * DAY, 100 * DAY);
          const k = 50;
          await d.enable(1, at(0, k, 5), usd(20_000) - 1n);
          await d.buy(2, at(0, k, 6), (m) => m.available(m.user(2), 0)); // the same slot, no subscription
          await d.ticks(k, 1, day - 1, 3);
          if (when === "after") await d.tick(k, at(day, k, 3));
          await d.claimPromo(1, when === "before" ? at(day, k, 2) : at(day, k, 4));
          await d.claimPromo(2, when === "before" ? at(day, k, 2) : at(day, k, 4));
          await d.ticks(k, when === "after" ? day + 1 : day, 95, 3);
          await d.buy(2, at(96, k), (m) => m.available(m.user(2)));
          await d.claim(1, at(96, k, 1));
        });

    it("promo claims on days 88, 89 and 90 without a subscription, then enabling", async function () {
      const d = await Dual.create();
      await d.addPromo(LV.PULSE, usd(1234.5), 0, 200 * DAY);
      for (const [id, day] of [[1, 88], [2, 89], [3, 90]] as const) {
        await d.addUser(id, LV.PULSE, usd(40_000));
      }
      for (const id of [1, 2, 3]) await d.buy(id, at(0, 70, id), usd(1));
      for (let day = 88; day <= 95; day++) {
        const id = day - 87;
        if (id <= 3) {
          await d.claimPromo(id, at(day, 70, 10 + id));
          await d.enable(id, at(day, 70, 20 + id), (m) => m.available(m.user(id), day) + 5n);
        }
        await d.tick(70, at(day, 70, 30));
      }
    });

    it("budget ending exactly on day 88, exactly on day 89, one wei short and one wei over", async function () {
      const d = await Dual.create();
      const k = 12;
      for (let id = 1; id <= 4; id++) await d.addUser(id, LV.QUANTUM, usd(20_000));
      const L = d.m.user(1).limit;
      const step = L / 90n;
      // enable on day 0 before the slot: day 0 is bought at once, the slot then buys days 1 .. 89
      await d.enable(1, at(0, k, 1), step * 89n); // ends on day 88, day 89 not covered
      await d.enable(2, at(0, k, 1), L); // ends exactly with day 89
      await d.enable(3, at(0, k, 1), L - 1n);
      await d.enable(4, at(0, k, 1), L + 1n);
      await d.ticks(k, 0, 92, 2);
      await d.topUp(1, at(93, k), usd(1)); // after the budget ran out after day 89: enables, buys the rest at once
      await d.topUp(3, at(93, k), 1n);
      await d.withdraw(4, at(93, k), 1n);
    });

    it("enable with a remainder after day 89, top-up with a remainder bought partially", async function () {
      const d = await Dual.create();
      const k = 99;
      await d.addUser(1, LV.PULSE, usd(40_000));
      await d.addUser(2, LV.PULSE, usd(40_000));
      await d.buy(1, at(0, k), usd(10));
      await d.buy(2, at(0, k), usd(10));
      await d.enable(1, at(120, k, 100), usd(50)); // the budget ends inside the remainder
      await d.enable(2, at(120, k, 100), usd(10_000));
      await d.ticks(k, 120, 125, 200);
      await d.topUp(1, at(126, k), usd(1));
      await d.topUp(2, at(126, k), usd(1)); // bought out, budget stays
      await d.ticks(k, 126, 130);
    });
  });

  describe("upgrade and rebuy", function () {
    for (const slotRan of [false, true])
      it(`rebuy and upgrade on the day ${slotRan ? "after" : "before"} the slot ran, with a subscription`, async function () {
        const d = await Dual.create();
        const k = 77;
        await d.addUser(1, LV.HYDRO, usd(100_000));
        await d.addUser(2, LV.HYDRO, usd(100_000));
        await d.enable(1, at(0, k), usd(5_000));
        await d.enable(2, at(0, k), usd(5_000));
        await d.ticks(k, 1, 9);
        if (slotRan) await d.tick(k, at(10, k));
        d.setLevel(LV.HYDRO, usd(613), 247);
        d.setLevel(LV.QUANTUM, usd(1111.111111111111111111), 333);
        await d.rebuy(1, at(10, k, slotRan ? 300 : -300));
        await d.upgrade(2, at(10, k, slotRan ? 300 : -300), LV.QUANTUM);
        await d.rebuy(2, at(10, k, slotRan ? 301 : -299)); // the same day again
        await d.buy(1, at(10, k, slotRan ? 302 : -298), (m) => m.available(m.user(1), 10), true);
        await d.ticks(k, slotRan ? 11 : 10, 30);
      });

    it("upgrades from a gift NFT, to a lower level and to the same level", async function () {
      const d = await Dual.create();
      await d.addUser(1, LV.PULSE, usd(10_000), { gift: true });
      await d.addUser(2, LV.PULSE, usd(10_000), { gift: true });
      await d.addUser(3, LV.PULSE, usd(10_000), { gift: true });
      await d.enable(1, at(0, 5), usd(100));
      await d.rebuy(1, at(0, 5));
      await d.upgrade(1, at(0, 6), LV.ASCEND); // a gift can go down
      await d.upgrade(2, at(0, 6), LV.PULSE);
      await d.upgrade(3, at(0, 6), LV.TOP);
      await d.enable(1, at(0, 7), usd(100)); // Ascend: no autobuy
      await d.buy(1, at(0, 7), (m) => m.available(m.user(1), 0));
      await d.enable(2, at(0, 8), usd(1000));
      await d.enable(3, at(0, 9), usd(1000));
      await d.upgrade(1, at(1, 0), LV.ASCEND); // no longer a gift: not an upgrade
      for (let day = 1; day <= 5; day++) {
        await d.tick(8, at(day, 8));
        await d.tick(9, at(day, 9));
      }
    });

    it("upgrade after a full buyout keeps the budget for the new limit; rebuy with a promo claimed before the first purchase", async function () {
      const d = await Dual.create();
      const k = 40;
      await d.addPromo(LV.HYDRO, usd(300), 0, 300 * DAY);
      await d.addUser(1, LV.HYDRO, usd(100_000));
      await d.claimPromo(1, at(0, k - 1));
      await d.enable(1, at(0, k), usd(20_000));
      await d.ticks(k, 1, 95);
      await d.upgrade(1, at(96, k, 1), LV.QUANTUM);
      await d.claimPromo(1, at(96, k, 2)); // Quantum has no promo
      await d.ticks(k, 97, 100);
      await d.rebuy(1, at(100, k, 5));
      await d.ticks(k, 101, 103);
    });

    it("upgrade without a subscription drops the slot, the next first purchase takes a new one", async function () {
      const d = await Dual.create();
      await d.addUser(1, LV.HYDRO, usd(100_000));
      await d.addUser(2, LV.HYDRO, usd(100_000));
      await d.enable(1, at(0, 10), usd(50)); // budget runs out on day 0
      await d.enable(2, at(0, 10), usd(200));
      await d.ticks(10, 1, 5);
      await d.upgrade(1, at(5, 20), LV.QUANTUM);
      await d.tick(10, at(6, 10));
      await d.buy(1, at(6, 130), usd(1));
      await d.enable(1, at(6, 131), usd(2000));
      for (let day = 7; day <= 12; day++) {
        if (day <= 10) await d.tick(10, at(day, 10));
        await d.tick(130, at(day, 130));
      }
    });
  });

  describe("subscription edits", function () {
    it("withdraw down to zero and top up again; cancel then enable on the same day", async function () {
      const d = await Dual.create();
      const k = 60;
      for (let id = 1; id <= 3; id++) await d.addUser(id, LV.QUANTUM, usd(30_000));
      for (let id = 1; id <= 3; id++) await d.enable(id, at(0, k, id), usd(1000));
      await d.ticks(k, 1, 4);
      await d.withdraw(1, at(5, k, -5), (m) => m.user(1).budget);
      await d.topUp(1, at(5, k, -4), usd(10));
      await d.cancel(2, at(5, k, -3));
      await d.enable(2, at(5, k, -2), usd(500));
      await d.tick(k, at(5, k));
      await d.withdraw(3, at(5, k, 5), (m) => m.user(3).budget);
      await d.topUp(3, at(5, k, 6), usd(100)); // after the slot: today bought at once
      await d.cancel(1, at(5, k, 7));
      await d.enable(1, at(5, k, 8), usd(100));
      await d.ticks(k, 6, 20);
    });

    it("budgets of 1 wei and a step plus 1 wei", async function () {
      const d = await Dual.create();
      const k = 3;
      for (let id = 1; id <= 3; id++) await d.addUser(id, LV.QUANTUM, usd(30_000));
      await d.enable(1, at(0, k, -10), 1n);
      await d.buy(1, at(0, k, -9), (m) => m.available(m.user(1), 0));
      await d.enable(1, at(0, k, -8), 1n); // today bought: 1 wei left for day 1
      await d.enable(2, at(0, k, -8), (m) => m.user(2).limit / 90n + 1n);
      await d.enable(3, at(0, k, -8), usd(100));
      await d.topUp(3, at(0, k, -7), 1n);
      await d.withdraw(3, at(0, k, -6), (m) => m.user(3).budget - 1n);
      await d.ticks(k, 0, 4);
    });

    it("many users of one slot change their schedules on the same day, before and after the slot", async function () {
      const d = await Dual.create();
      const k = 88;
      const n = 8;
      for (let id = 1; id <= n; id++) await d.addUser(id, id % 2 ? LV.PULSE : LV.HYDRO, usd(100_000));
      await d.addPromo(LV.PULSE, usd(999), 3 * DAY, 4 * DAY);
      for (let id = 1; id <= n; id++) await d.enable(id, at(0, k, id), usd(150) * BigInt(id));
      await d.ticks(k, 1, 2);
      const t = at(3, k, -100);
      await d.withdraw(1, t, usd(1));
      await d.topUp(2, t, usd(1));
      await d.cancel(3, t);
      await d.claimPromo(5, t);
      await d.buy(4, t, (m) => m.available(m.user(4), 3), true);
      await d.rebuy(6, t);
      await d.upgrade(7, t, LV.TOP);
      await d.enable(3, t + 1, usd(77));
      await d.tick(k, at(3, k));
      await d.withdraw(8, at(3, k, 10), usd(1));
      await d.claimPromo(7, at(3, k, 10)); // level 10 has no promo
      await d.claimPromo(1, at(3, k, 11));
      await d.upgrade(5, at(3, k, 12), LV.TOP);
      await d.ticks(k, 4, 15);
    });
  });

  describe("missed slot calls and the catch-up limit", function () {
    for (const lag of [3, 4])
      it(`catch-up limit 3: a slot lagging ${lag} busy days, user actions and the backend`, async function () {
        const d = await Dual.create(3);
        const k = 17;
        await d.addUser(1, LV.QUANTUM, usd(30_000));
        await d.addUser(2, LV.QUANTUM, usd(30_000));
        await d.enable(1, at(0, k), usd(5000));
        await d.ticks(k, 1, 2);
        const day = 2 + lag;
        await d.topUp(1, at(day, k, 1), usd(1)); // lag 4 waits for the backend
        await d.withdraw(1, at(day, k, 1), usd(1)); // taking money out never waits: it buys nothing
        await d.enable(2, at(day, k, 2), usd(1000)); // its first purchase lands in the lagging slot
        await d.buy(1, at(day, k, 3), (m) => m.available(m.user(1), day));
        await d.claim(1, at(day, k, 4));
        await d.tick(k, at(day, k, 5));
        await d.withdraw(1, at(day, k, 6), usd(1));
        await d.enable(2, at(day, k, 7), usd(1000));
        await d.ticks(k, day + 1, day + 4);
      });

    it("a slot no one called for months, then several users enable in it", async function () {
      const d = await Dual.create(2);
      const k = 121;
      for (let id = 1; id <= 4; id++) await d.addUser(id, LV.QUANTUM, usd(30_000));
      await d.enable(1, at(0, k), usd(40)); // budget for day 1 and a bit of day 2
      await d.enable(2, at(150, k, 3), usd(400));
      await d.enable(3, at(150, k, 4), usd(400));
      await d.tick(k, at(151, k));
      await d.enable(4, at(240, k, -1), usd(400));
      await d.tick(k, at(240, k));
      await d.tick(k, at(300, k));
    });

    it("catch-up of exactly the limit of busy days across the end of the window, then one more", async function () {
      const d = await Dual.create(3);
      const k = 64;
      await d.addUser(1, LV.QUANTUM, usd(30_000));
      await d.addUser(2, LV.QUANTUM, usd(30_000));
      await d.enable(1, at(0, k), usd(10_000));
      await d.ticks(k, 1, 85);
      await d.topUp(1, at(89, k, 1), usd(1)); // days 86, 87, 88, 89 due: 4 > 3
      await d.tick(k, at(89, k, 2)); // 86 .. 88
      await d.topUp(1, at(95, k, 1), usd(1)); // day 89 busy, 90 .. 95 empty
      // the second part starts on day 0 again: its own pair, the reference does not go back in time
      const e = await Dual.create(3);
      await e.addUser(2, LV.QUANTUM, usd(30_000));
      await e.enable(2, at(0, k + 1), usd(1000));
      await e.ticks(k + 1, 1, 6);
      await e.tick(k + 1, at(9, k + 1)); // 7, 8, 9
      await e.tick(k + 1, at(13, k + 1)); // 10, 11, 12 of 4
      await e.tick(k + 1, at(13, k + 1));
    });
  });

  describe("pool price between slots", function () {
    it("two users in different slots, one catching up late, sales between", async function () {
      const d = await Dual.create(5);
      await d.addUser(1, LV.TOP, usd(300_000));
      await d.addUser(2, LV.TOP, usd(300_000));
      await d.addUser(3, LV.TOP, usd(300_000));
      await d.enable(1, at(0, 10), usd(50_000));
      await d.enable(2, at(0, 20), usd(50_000));
      await d.buy(3, at(0, 30), usd(800));
      for (let day = 1; day <= 12; day++) {
        if (day % 4 === 0) await d.tick(10, at(day, 10, 599));
        if (day % 3 !== 0) await d.tick(20, at(day, 20));
        if (day === 6) await d.sell(3, at(day, 30), "all");
        if (day === 7) await d.claim(1, at(day, 30));
        if (day === 8) await d.sell(1, at(day, 30), (m) => m.freeDA(m.user(1)) / 3n);
      }
      await d.tick(10, at(13, 10));
      await d.tick(20, at(13, 20));
    });
  });

  // ---------------------------------------------------------------- focused random runs

  describe("focused random runs", function () {
    const RUNS = Number(process.env.DAV2_BREAKER_SEEDS ?? 6);
    const FROM = Number(process.env.DAV2_BREAKER_FROM ?? 1);
    for (let seed = FROM; seed < FROM + RUNS; seed++)
      it(`edge times and amounts, seed ${seed}`, async function () {
        await focused(seed);
      });
  });

  // ---------------------------------------------------------------- findings

  describe("findings", function () {
    finding("F1: the 21 million DA cap: the reference refuses the purchase, the prototype mints past it", async function () {
      const d = await Dual.create();
      // a limit of 3 billion USDT; with real prices the same needs about 1 400 users of the top level
      await d.addUser(1, LV.TOP, usd(1e9), { price: usd(1e9) });
      await d.buy(1, at(0, 0), usd(30_000_000)); // 27 million DA at the rate of 1
    });

    finding("F2: a dust slot purchase: the reference mints DA, ABDK 64.64 gives 0 and the claim reverts", async function () {
      const d = await Dual.create();
      d.compareInc = false;
      const k = 33;
      await d.addUser(1, LV.TOP, usd(10_000));
      await d.addUser(2, LV.QUANTUM, usd(10_000));
      await d.buy(1, at(0, 0), usd(800)); // pool of 801 USDT and 721 DA
      const step = d.m.user(2).limit / 90n;
      const pool = d.m.s.liquidity + step; // after the purchase of day 0 in the enabling
      const dust = (pool * 3n) / 2n / 2n ** 64n; // the slot buys 1.5 units of 2^-64 of the pool
      await d.enable(2, at(0, k, 1), step + dust);
      d.compareInc = true;
      await d.tick(k, at(1, k)); // inc: contract 0, reference > 0
    });

    finding("F2b: the same dust purchase, the claim outcome alone", async function () {
      const d = await Dual.create();
      d.compareInc = false;
      const k = 33;
      await d.addUser(1, LV.TOP, usd(10_000));
      await d.addUser(2, LV.QUANTUM, usd(10_000));
      await d.buy(1, at(0, 0), usd(800));
      const step = d.m.user(2).limit / 90n;
      const dust = ((d.m.s.liquidity + step) * 3n) / 2n / 2n ** 64n;
      await d.enable(2, at(0, k, 1), step + dust);
      await d.tick(k, at(1, k));
      await d.claim(2, at(1, k, 1)); // reference: claims 39 wei; contract: NothingToClaim
    });

  });

  describe("breaker run 2", function () {
    // off by default, 15-75 s a seed: DAV2_CROWD_SEEDS, DAV2_LAGGY_SEEDS, DAV2_PACKED_SEEDS (counts) from DAV2_CROWD_FROM
    const RUNS = Number(process.env.DAV2_CROWD_SEEDS ?? 0);
    const FROM = Number(process.env.DAV2_CROWD_FROM ?? 1);
    for (let seed = FROM; seed < FROM + RUNS; seed++)
      it(`crowd in one slot, seed ${seed}`, async function () {
        await crowd(seed);
      });
    const LAGGY = Number(process.env.DAV2_LAGGY_SEEDS ?? 0);
    for (let seed = FROM; seed < FROM + LAGGY; seed++)
      it(`crowd laggy, seed ${seed}`, async function () {
        await crowd(seed, false, true);
      });
    const PACKED = Number(process.env.DAV2_PACKED_SEEDS ?? 0);
    for (let seed = FROM; seed < FROM + PACKED; seed++)
      it(`crowd packed in one slot, seed ${seed}`, async function () {
        await crowd(seed, true);
      });

    it("lagging slot: promo claims, rebuy and upgrade with a new price and multiplier inside the catch-up", async function () {
      const d = await Dual.create(2, LEVEL_PRICES.map((_, i) => 200 + 17 * i));
      const k = 77;
      await d.addPromo(LV.QUANTUM, usd(333.333333333333333331), 20 * DAY, 60 * DAY);
      await d.addPromo(LV.QUANTUM, usd(1111.1), 60 * DAY, 140 * DAY + 5);
      await d.addPromo(LV.PULSE, usd(7.000000000000000001), 0, 200 * DAY);
      for (let id = 1; id <= 4; id++) await d.addUser(id, LV.QUANTUM, usd(60_000), { price: LEVEL_PRICES[LV.QUANTUM] + BigInt(id * 13) });
      await d.enable(1, at(0, k, 3), usd(20_000));
      await d.buy(2, at(0, k, 4), usd(1));
      await d.ticks(k, 1, 29, 1);
      await d.enable(2, at(30, k, -1), usd(3000)); // different day 0 and different first days
      await d.enable(3, at(30, k, 5), usd(1500));
      await d.ticks(k, 31, 56, 1);
      // outage on days 57, 58: claims inside the catch-up, before and after the slot time
      await d.claimPromo(1, at(59, k, -2)); // catches up 57, 58
      await d.claimPromo(2, at(59, k, 2)); // catches up 59
      await d.ticks(k, 60, 63, 1);
      d.setLevel(LV.PULSE, LEVEL_PRICES[LV.PULSE] + 89n, 457);
      await d.upgrade(3, at(64, k, 10), LV.PULSE);
      await d.claimPromo(3, at(64, k, 11));
      await d.claimPromo(1, at(64, k, 12)); // claimed already
      await d.ticks(k, 65, 85, 1);
      // outage 86, 87: day 88 action before the slot catches up both
      await d.claimPromo(2, at(88, k, -5));
      d.setLevel(LV.QUANTUM, LEVEL_PRICES[LV.QUANTUM] * 2n + 1n, 333);
      await d.rebuy(1, at(88, k, -4)); // 2 busy days already caught up: no lag
      await d.claimPromo(1, at(88, k, -3)); // second promo of the level for the new cycle
      await d.enable(4, at(88, k, -2), usd(5000));
      await d.ticks(k, 88, 95, 0);
      await d.topUp(2, at(96, k, 3), usd(10_000));
      await d.ticks(k, 97, 125, 0);
      await d.tick(k, at(130, k));
      await d.tick(k, at(150, k));
      await d.tick(k, at(200, k));
      for (let id = 1; id <= 4; id++) if (d.m.user(id).unclaimed > 0n) await d.claim(id, at(200, k, 10 + id));
    });

  });
});

// ---------------------------------------------------------------- crowd: many users of one or two slots, outages, promos

async function crowd(seed: number, packed = false, laggy = false) {
  const rng = mulberry32(seed * 104729 + 7 + (packed ? 1 : 0) + (laggy ? 2 : 0));
  const int = (n: number) => Math.floor(rng() * n);
  const pick = <T,>(xs: readonly T[]) => xs[int(xs.length)];
  const frac = (x: bigint, lo: number, hi: number) => (x * BigInt(Math.floor((lo + rng() * (hi - lo)) * 1e6))) / 1_000_000n;
  const uint = (x: bigint) => (x < 0n ? 0n : x);
  // mainnet inputs only: catch-up limit 3..10 days, the multiplier 300 % (never changes), prices x1..x3 of the table with a
  // wei tail, one promo of a level at a time, +5..300 % of the price, 1..60 days
  const maxCatchUp = laggy ? 3 + int(3) : 3 + int(8);
  const d = await Dual.create(maxCatchUp);
  d.project = false; // the schedules are compared at the end of sampled days, see below
  const realPrice = (level: number) => frac(LEVEL_PRICES[level], 1, 3) + BigInt(int(1e9)) * 10n ** 9n + BigInt(int(90));
  const slots = packed ? [int(144)] : rng() < 0.5 ? [int(144)] : [int(144), int(144)];
  const n = packed ? 10 + int(5) : 5 + int(4); // packed: many users of one slot with different day 0
  for (let id = 1; id <= n; id++) {
    const gift = rng() < 0.15;
    const level = gift ? 1 + int(10) : 3 + int(8);
    const price = realPrice(level);
    await d.addUser(id, level, (price * BigInt(200 + int(400))) / 100n + 1n, { gift, price });
  }
  for (let level = 3; level <= 10; level++) {
    let start = int(30) * DAY + int(DAY);
    for (let j = 0; j < 3 && rng() < 0.7; j++) {
      const end = start + (1 + int(60)) * DAY + int(DAY);
      await d.addPromo(level, frac(LEVEL_PRICES[level], 0.05, 3) + BigInt(int(1e9)) + 1n, start, end);
      start = end + int(3) * DAY; // back to back or with a gap
    }
  }
  const firstDay = new Map<number, number>();
  const userSlot = new Map<number, number>();
  for (let id = 1; id <= n; id++) {
    firstDay.set(id, packed ? int(100) : int(60));
    userSlot.set(id, pick(slots));
  }
  const days = 120 + int(40);
  let outageEnd = -1;
  for (let day = 0; day < days; day++) {
    type Ev = { t: number; tick?: number; user?: number };
    const evs: Ev[] = [];
    if (day > outageEnd) {
      const r = rng();
      if (r < 0.05) outageEnd = day; // one day missed
      else if (r < (laggy ? 0.1 : 0.065))
        outageEnd = day + (laggy ? maxCatchUp - 1 + int(3) : int(maxCatchUp + 2)); // several days, up to the limit and a bit more
    }
    const used = new Set([...d.m.s.users.values()].map((u) => u.slot).filter((s) => s !== null) as number[]);
    if (day > outageEnd) for (const k of used) evs.push({ t: at(day, k, pick([0, 1, 300, 599])), tick: k });
    let hotDay = day % 6 === 0;
    for (let id = 1; id <= n; id++) {
      if (day < firstDay.get(id)!) continue;
      const u = d.m.user(id);
      const k = u.day0 === null ? -1 : day - u.day0;
      const hot = u.day0 === null || k <= 1 || (k >= 85 && k <= 91);
      if (u.day0 !== null && (k <= 1 || (k >= 86 && k <= 91))) hotDay = true;
      const p = hot ? 0.4 : day <= outageEnd ? 0.25 : 0.08;
      for (let r = 0; r < 2; r++)
        if (rng() < p) {
          const s = u.slot ?? userSlot.get(id)!;
          const t = pick([at(day, s, -1), at(day, s), at(day, s, 2), at(day, s, 599), at(day, s, 600), day * DAY, day * DAY + int(DAY)]);
          if (t >= day * DAY && t < (day + 1) * DAY) evs.push({ t, user: id });
        }
    }
    evs.sort((a, b) => a.t - b.t);
    for (const e of evs) {
      if (e.tick !== undefined) {
        await d.tick(e.tick, e.t);
        continue;
      }
      const id = e.user!;
      const t = e.t;
      const u = d.m.user(id);
      const today = Math.floor(t / DAY);
      const step = u.limit / 90n;
      const avail = d.m.available(u, today);
      const rest = u.limit - u.bought;
      const budgets = [1n, step, step + 1n, step * 3n - 1n, rest, rest - 1n, rest + 1n, avail + step, frac(u.balance, 0.01, 0.6), frac(step, 0, 20) + 1n].map(uint);
      const actions: (() => Promise<string>)[] = [];
      if (!u.subOn) {
        actions.push(() => d.enable(id, t, pick(budgets)));
        actions.push(() => d.enable(id, t, pick(budgets)));
        actions.push(() => d.buy(id, t, pick([avail, frac(avail, 0, 1) + 1n, 1n])));
        actions.push(() => d.topUp(id, t, pick(budgets)));
      } else {
        actions.push(() => d.buy(id, t, avail, rng() < 0.5));
        actions.push(() => d.topUp(id, t, pick(budgets)));
        actions.push(() => d.topUp(id, t, pick(budgets)));
        actions.push(() => d.withdraw(id, t, uint(pick([u.budget, u.budget - 1n, 1n, frac(u.budget, 0, 1) + 1n, u.budget - step]))));
        if (rng() < 0.3) actions.push(() => d.cancel(id, t));
      }
      actions.push(() => d.claimPromo(id, t));
      actions.push(() => d.claimPromo(id, t));
      actions.push(() => d.claim(id, t));
      actions.push(() => d.sell(id, t, rng() < 0.3 ? "all" : frac(d.m.freeDA(u), 0, 0.7) + 1n));
      if (rng() < (laggy ? 0.5 : 0.25)) actions.push(() => d.rebuy(id, t));
      if (rng() < (laggy ? 0.3 : 0.15)) actions.push(() => d.upgrade(id, t, Math.min(10, u.gift ? 1 + int(10) : u.level + 1 + int(2))));
      if (rng() < (laggy ? 0.25 : 0.08)) {
        const level = laggy ? u.level : 3 + int(8);
        d.setLevel(level, realPrice(level));
      }
      await pick(actions)();
    }
    if (hotDay) await d.compareSchedules(`end of day ${day}`);
  }
  if (process.env.DAV2_CROWD_TALLY) {
    const tally: Record<string, number> = {};
    d.calls.forEach((c, i) => {
      const key = `${c.method}:${c.method === "setLevel" ? "-" : d.outcomes[d.calls.slice(0, i + 1).filter((x) => x.method !== "setLevel").length - 1]}`;
      tally[key] = (tally[key] ?? 0) + 1;
    });
    console.log(`seed ${seed}: catch-up ${maxCatchUp}, ${d.calls.length} calls`, JSON.stringify(tally));
  }
  const okCalls = d.outcomes.filter((o) => o === "ok").length;
  expect(okCalls).to.be.greaterThan(20);
}

// ---------------------------------------------------------------- the focused fuzzer

async function focused(seed: number) {
  const rng = mulberry32(seed * 7919 + 13);
  const int = (n: number) => Math.floor(rng() * n);
  const pick = <T,>(xs: readonly T[]) => xs[int(xs.length)];
  const frac = (x: bigint, lo: number, hi: number) => (x * BigInt(Math.floor((lo + rng() * (hi - lo)) * 1e6))) / 1_000_000n;
  const uint = (x: bigint) => (x < 0n ? 0n : x); // "one wei less" of an empty amount: 0, not a uint the ABI cannot encode
  const maxCatchUp = pick([1, 2, 3, 10]);
  const multipliers = LEVEL_PRICES.map(() => 200 + int(201));
  const d = await Dual.create(maxCatchUp, multipliers);
  d.project = rng() < 0.6;
  const slots = [pick([0, 1, 71, 142, 143]), int(144), int(144)];
  const n = 3 + int(5);
  for (let id = 1; id <= n; id++) {
    const gift = rng() < 0.12;
    const level = gift ? 1 + int(10) : 3 + int(8);
    // a price that is not a multiple of 90 wei, sometimes
    const price = rng() < 0.4 ? LEVEL_PRICES[level] + BigInt(1 + int(89)) + BigInt(int(1e9)) * 10n ** 9n : undefined;
    await d.addUser(id, level, frac(LEVEL_PRICES[level] * 4n, 0.5, 3) + 1n, { gift, price });
  }
  for (let level = 3; level <= 10; level++) {
    if (rng() < 0.5) continue;
    const start = int(120) * DAY + pick([0, 1, int(DAY)]);
    await d.addPromo(level, frac(LEVEL_PRICES[level], 0.1, 2) + BigInt(int(1000)), start, start + (1 + int(40)) * DAY);
  }

  const days = 110 + int(80);
  const userSlot = new Map<number, number>();
  for (let id = 1; id <= n; id++) userSlot.set(id, pick(slots));
  let outage = -1;
  for (let day = 0; day < days; day++) {
    type Ev = { t: number; tick?: number; user?: number };
    const evs: Ev[] = [];
    if (rng() < 0.04) outage = day + 1 + int(maxCatchUp + 3);
    const used = new Set([...d.m.s.users.values()].map((u) => u.slot).filter((s) => s !== null) as number[]);
    if (day >= outage)
      for (const k of used) if (rng() > 0.05) evs.push({ t: at(day, k, pick([0, 0, 1, 599, int(600)])), tick: k });
    for (let id = 1; id <= n; id++) {
      const u = d.m.user(id);
      const k = u.day0 === null ? -1 : day - u.day0;
      const hot = k === 0 || k === 1 || (k >= 86 && k <= 91) || u.day0 === null;
      if (rng() < (hot ? 0.5 : 0.08)) {
        const s = u.slot ?? userSlot.get(id)!;
        const t = pick([at(day, s, -1), at(day, s), at(day, s, 1), at(day, s, 599), day * DAY, endOfDay(day), day * DAY + int(DAY)]);
        if (t >= day * DAY && t <= endOfDay(day)) evs.push({ t, user: id });
      }
    }
    evs.sort((a, b) => a.t - b.t);
    for (const e of evs) {
      if (e.tick !== undefined) {
        await d.tick(e.tick, e.t);
        continue;
      }
      const id = e.user!;
      const t = e.t;
      const u = d.m.user(id);
      const today = Math.floor(t / DAY);
      const step = u.limit / 90n;
      const avail = d.m.available(u, today);
      const rest = u.limit - u.bought;
      const budgets = [1n, 2n, step, step + 1n, step - 1n, rest, rest - 1n, rest + 1n, avail, avail + 1n, frac(u.balance, 0.01, 1), frac(step, 0, 5) + 1n].map(uint);
      const actions: (() => Promise<string>)[] = [];
      if (!u.subOn) {
        actions.push(() => d.buy(id, t, pick([avail, avail + 1n, 1n, frac(avail, 0, 1) + 1n])));
        actions.push(() => d.enable(id, t, pick(budgets)));
        actions.push(() => d.enable(id, t, pick(budgets)));
      } else {
        actions.push(() => d.buy(id, t, avail, rng() < 0.5));
        actions.push(() => d.buy(id, t, uint(avail - 1n)));
        actions.push(() => d.topUp(id, t, pick(budgets)));
        actions.push(() => d.withdraw(id, t, uint(pick([u.budget, u.budget - 1n, 1n, frac(u.budget, 0, 1) + 1n]))));
        actions.push(() => d.cancel(id, t));
      }
      actions.push(() => d.claimPromo(id, t));
      actions.push(() => d.claim(id, t));
      actions.push(() => d.sell(id, t, rng() < 0.3 ? "all" : frac(d.m.freeDA(u), 0, 0.5) + 1n));
      if (rng() < 0.2) actions.push(() => d.rebuy(id, t));
      if (rng() < 0.2) actions.push(() => d.upgrade(id, t, Math.min(10, u.gift ? 1 + int(10) : u.level + 1 + int(3))));
      if (rng() < 0.05) {
        const level = 3 + int(8);
        d.setLevel(level, rng() < 0.5 ? frac(LEVEL_PRICES[level], 1, 1.5) + BigInt(int(90)) : undefined, 200 + int(201));
      }
      await pick(actions)();
    }
  }
  const okCalls = d.outcomes.filter((o) => o === "ok").length;
  expect(okCalls).to.be.greaterThan(20);
}

export { focused };
