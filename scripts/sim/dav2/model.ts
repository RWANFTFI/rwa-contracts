// DA v2 reference model: per user and per day, strictly by the rules of DA v2, without
// optimizations. The subscription prototype in contracts/sim/ is checked against it on the same seeds.
// Amounts are USDT and DA in wei (18 decimals). Doubles are used only for the fractional power of the average rate.
// Covers the limit, opening, promo, subscription, slots, missed ticks, upgrade, rebuy (stage one) and batches,
// auto-sell with the claim deadline, sale with the income limit, loans, the node and the auto rebuy of the NFT whose new
// limit waits for the user (stage two).

import { DaTiming, MAINNET_TIMING } from "../../helpers/daTiming";

export const E18 = 10n ** 18n;
// the mainnet durations (MAINNET_TIMING); a Model takes its own profile in Config.timing
export const DAY = 86_400;
export const SLOT_SECONDS = 600;
export const SLOTS = 144;
export const WINDOW = 90; // days of the opening window
export const LAST = WINDOW - 1; // window day that opens the remainder of the limit
export const STAGE_DAYS = [210, 300, 390, 455]; // auto-sell stages from day 0 of the batch: 90 + 120/90/90/65
export const MAX_MINTED = 21_000_000n * E18;

const PERMILLE = 1000n;
const MIN_COLLATERAL = 100n * E18; // USD at the current rate
const TOP_UP_CAP = 200n; // per mille of the pool money in one transfer from the node

export class Revert extends Error {}

/** Broken invariant or rule: a bug in the model or in the rules themselves, never expected. */
export class Violation extends Error {}

export interface Config {
  levelPrices: bigint[]; // NFT level price, index = level, 0 unused
  levelMultipliers: number[]; // purchase limit multiplier of the level, percent
  manualMinLevel: number;
  autoMinLevel: number;
  maxCatchUpDays: number; // days with purchases a single call processes
  autosell?: boolean; // false: no auto-sell, for the comparison with the subscription prototype
  zeroDaAllowed?: boolean; // true: an amount worth no DA unit is bought for zero DA, as the subscription prototype does
  timing?: DaTiming; // the durations; MAINNET_TIMING by default (the node keeps real days)
}

/** DAO and admin parameters, per mille */
export interface Params {
  incomeCut: number; // income limit cut on a sale, of the sold value: DAO 100-500
  ltv: number; // DAO 700-800
  loanFee: number; // of the loan, taken at the issue: DAO 50-250, 150 by default
  stagePercents: number[]; // stages 1-3: DAO 250-400, 400-600, 500-700; stage 4 sells the rest
  claimDays: number; // claim deadline, days after day 90 of the batch: DAO
  topUpPercent: number; // of the node per transfer: admin 30-1000
  topUpDays: number; // admin 1-30
  buyFee: number; // of a purchase, stays in the pool: DAO 100-200
  sellFee: number; // of the value of a manual sale: DAO 100-200
  autoSellFee: number; // of the value an auto sale stage sells, the unclaimed burned to the node included: DAO 200-250
}

const RANGES: Record<string, [number, number]> = {
  incomeCut: [100, 500],
  ltv: [700, 800],
  loanFee: [50, 250],
  claimDays: [1, 3650],
  topUpPercent: [30, 1000],
  topUpDays: [1, 30],
  buyFee: [100, 200],
  sellFee: [100, 200],
  autoSellFee: [200, 250],
};
const STAGE_RANGES: [number, number][] = [
  [250, 400],
  [400, 600],
  [500, 700],
];

export interface Promo {
  level: number;
  bonus: bigint;
  start: number; // seconds, claim window [start, end)
  end: number;
}

export interface Batch {
  day0: number; // first purchase from the limit
  percents: number[]; // stage percents recorded when the batch opened
  deadline: number; // claim deadline day recorded when the batch opened
  stagesDone: number; // 0..4
  free: bigint; // claimed DA not pledged
  collateral: bigint;
  debt: bigint; // USDT
}

export interface User {
  id: number;
  level: number;
  gift: boolean;
  balance: bigint; // available USDT in the diamond
  incomeLimit: bigint; // NFT income limit in the diamond
  // cycle
  price: bigint;
  multiplier: number; // percent, recorded with the price
  limit: bigint;
  day0: number | null; // calendar day of the first purchase in the cycle
  slot: number | null;
  step: bigint; // limit / 90 at the first purchase
  bought: bigint;
  promoClaimed: boolean;
  promoDay: number | null; // window day of a claim made on days 0..88
  promoOpened: bigint; // opened by the end of the claim day
  promoStep: bigint;
  // subscription, on while the budget has money
  subOn: boolean;
  budget: bigint;
  coveredDay: number; // last calendar day whose amount was bought outside the slot
  // DA
  batches: Batch[]; // one per limit, the last one is the current
  unclaimed: bigint; // subscription DA of the current batch, on the TokenReserve address
  lastLoan: number;
  pending: { price: bigint; multiplier: number } | null; // NFT auto rebought: its new limit waits for the user
  // NFT term
  expiresAt: number; // the end of the term in the diamond, seconds; Infinity: none in the run
  exitDay: number; // the last slot day of the schedule, from the term at its placement (LibDaSubscription.place)
  capped: boolean; // a schedule of this cycle was placed with an end of the term: the slot may skip days of it
}

export interface SlotDay {
  slot: number;
  day: number;
  total: bigint; // USDT bought by the slot
  inc: bigint; // DA per 1 USDT of the daily amount, 18 decimals
  minted: bigint;
}

interface State {
  liquidity: bigint; // pool money, counts the loan debt as an asset
  supply: bigint;
  minted: bigint; // ever minted, capped by MAX_MINTED
  held: bigint; // DA minted for subscribers and not claimed yet, on the TokenReserve address
  debt: bigint; // USDT lent out of the pool
  node: bigint; // USDT in DepositTR
  lastTopUp: number;
  users: Map<number, User>;
  slotLastDay: number[];
  levelPrices: bigint[];
  levelMultipliers: number[];
  counts: Record<string, number>; // events for the coverage of random runs
  logLength: number;
}

export const dayOf = (t: number) => Math.floor(t / DAY);
export const slotOf = (t: number) => Math.floor((t % DAY) / SLOT_SECONDS);
export const slotTime = (day: number, slot: number) => day * DAY + slot * SLOT_SECONDS;
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const part = (x: bigint, permille: number) => (permille >= 1000 ? x : (x * BigInt(permille)) / PERMILLE);

/** floor(x * f) for a non-negative double f */
function mulDouble(x: bigint, f: number): bigint {
  const scale = 2 ** 64;
  return (x * BigInt(Math.floor(f * scale))) / BigInt(scale);
}

/**
 * Sale payout: the value less the fee (per mille, 15% by default); the income limit loses `incomeCut` of
 * the value. If the rest of the limit covers only a part of that, the same part of the payout reaches the balance and
 * the rest goes to the node.
 */
export function splitSale(value: bigint, incomeLimit: bigint, incomeCut: number, fee = 150) {
  const payout = (value * (PERMILLE - BigInt(fee))) / PERMILLE;
  const cut = (value * BigInt(incomeCut)) / PERMILLE;
  if (incomeLimit >= cut) return { payout, toBalance: payout, toNode: 0n, cut };
  const toBalance = (payout * incomeLimit) / cut;
  return { payout, toBalance, toNode: payout - toBalance, cut: incomeLimit };
}

export class Model {
  s: State;
  tm: DaTiming;
  log: SlotDay[] = [];
  promos: Promo[] = [];
  p: Params = {
    incomeCut: 100,
    ltv: 800,
    loanFee: 150,
    stagePercents: [250, 400, 500],
    claimDays: 120,
    topUpPercent: 30,
    topUpDays: 1,
    buyFee: 100,
    sellFee: 150,
    autoSellFee: 200,
  };
  loansOpen = true; // DAO may stop the issue of new loans; the loans out go on
  now = 0;
  seedDA = E18; // the pool starts with 1 USDT and 1 DA held by TokenReserve
  totalUSDT = E18;
  private lastPrice: bigint;

  constructor(public cfg: Config) {
    this.tm = cfg.timing ?? MAINNET_TIMING;
    this.s = {
      liquidity: E18,
      supply: E18,
      minted: E18,
      held: 0n,
      debt: 0n,
      node: 0n,
      lastTopUp: -DAY * 30,
      users: new Map(),
      slotLastDay: new Array<number>(SLOTS).fill(-1),
      levelPrices: [...cfg.levelPrices],
      levelMultipliers: [...cfg.levelMultipliers],
      counts: {},
      logLength: 0,
    };
    this.lastPrice = this.price();
  }

  // ---------------------------------------------------------------- setup and views

  /** an NFT bought before the update takes the price table and 300% written by the update */
  addUser(id: number, level: number, balance: bigint, opts: { gift?: boolean; price?: bigint; incomeLimit?: bigint } = {}) {
    if (this.s.users.has(id)) throw new Error(`user ${id} exists`);
    const u: User = {
      id,
      level,
      gift: opts.gift ?? false,
      balance,
      incomeLimit: opts.incomeLimit ?? 0n,
      price: 0n,
      multiplier: 0,
      limit: 0n,
      day0: null,
      slot: null,
      step: 0n,
      bought: 0n,
      promoClaimed: false,
      promoDay: null,
      promoOpened: 0n,
      promoStep: 0n,
      subOn: false,
      budget: 0n,
      coveredDay: -1,
      batches: [],
      unclaimed: 0n,
      lastLoan: -this.tm.loanInterval,
      pending: null,
      expiresAt: Infinity,
      exitDay: Infinity,
      capped: false,
    };
    this.startCycle(u, opts.price ?? this.s.levelPrices[level], this.s.levelMultipliers[level], false);
    this.s.users.set(id, u);
    this.totalUSDT += balance;
    return u;
  }

  /** test setup: a pool of the given size, the extra DA belong to nobody in the model and miss the supply cap */
  seedPool(liquidity: bigint, supply: bigint) {
    this.totalUSDT += liquidity - this.s.liquidity;
    this.seedDA += supply - this.s.supply;
    this.s.liquidity = liquidity;
    this.s.supply = supply;
    this.lastPrice = this.price();
  }

  private count(event: string) {
    this.s.counts[event] = (this.s.counts[event] ?? 0) + 1;
  }

  user(id: number): User {
    const u = this.s.users.get(id);
    if (!u) throw new Error(`no user ${id}`);
    return u;
  }

  price(): bigint {
    return (this.s.liquidity * E18) / this.s.supply;
  }

  /** claimed DA not pledged, over all batches */
  freeDA(u: User): bigint {
    return u.batches.reduce((a, b) => a + b.free, 0n);
  }

  dayOf(t: number) {
    return Math.floor(t / this.tm.day);
  }

  slotOf(t: number) {
    return Math.floor((t % this.tm.day) / (this.tm.day / SLOTS));
  }

  slotTime(day: number, slot: number) {
    return day * this.tm.day + slot * (this.tm.day / SLOTS);
  }

  /** the window day that opens the rest of the limit */
  get last() {
    return this.tm.window - 1;
  }

  opened(u: User, day: number): bigint {
    if (u.day0 === null || day < u.day0) return 0n;
    const k = day - u.day0;
    if (k >= this.last) return u.limit;
    if (u.promoDay !== null && k > u.promoDay) return u.promoOpened + u.promoStep * BigInt(k - u.promoDay);
    return u.step * BigInt(k + 1);
  }

  available(u: User, day = this.dayOf(this.now)): bigint {
    return this.opened(u, day) - u.bought;
  }

  /** the subscription buys on this day in the slot */
  subBuysOn(u: User, day: number): boolean {
    if (!u.subOn || u.budget === 0n || u.day0 === null || day <= u.coveredDay || u.bought === u.limit) return false;
    const k = day - u.day0;
    return k >= 0 && k <= this.last && day <= u.exitDay;
  }

  // ---------------------------------------------------------------- governance, diamond, admin

  setLevelPrice(level: number, price: bigint) {
    this.s.levelPrices[level] = price;
  }

  setLevelMultiplier(level: number, percent: number) {
    if (percent < 200) throw new Error("multiplier below 200%");
    this.s.levelMultipliers[level] = percent;
  }

  setParams(update: Partial<Params>) {
    for (const [key, value] of Object.entries(update)) {
      if (key === "stagePercents") {
        (value as number[]).forEach((v, i) => {
          const [lo, hi] = STAGE_RANGES[i];
          if (v < lo || v > hi) throw new Error(`stage ${i + 1} percent ${v} out of range`);
        });
      } else {
        const [lo, hi] = RANGES[key];
        if ((value as number) < lo || (value as number) > hi) throw new Error(`${key} ${value} out of range`);
      }
    }
    Object.assign(this.p, update);
  }

  /** DAO opens and closes the issue of new loans */
  setLoans(open: boolean) {
    this.loansOpen = open;
  }

  addPromo(p: Promo) {
    const overlap = this.promos.some((q) => q.level === p.level && p.start < q.end && q.start < p.end);
    if (overlap) throw new Error("promos of one level run one after another");
    this.promos.push(p);
  }

  /** the income limit lives in the diamond: marketing earnings, rebuy and upgrade change it outside TokenReserve */
  setIncomeLimit(id: number, value: bigint) {
    this.user(id).incomeLimit = value;
  }

  /** a tranche from the DA pool accounting of the diamond to the node (multisig) */
  tranche(t: number, amount: bigint) {
    this.act(t, () => {
      this.s.node += amount;
      this.totalUSDT += amount;
    });
  }

  // ---------------------------------------------------------------- backend

  /** the backend call of a slot: processes due days, at most maxCatchUpDays days with purchases */
  tick(slot: number, t: number) {
    this.at(t);
    this.processDueDays(slot, this.cfg.maxCatchUpDays);
    this.checkInvariants();
  }

  /** a row of the auto-sell batch */
  autosell(id: number, t: number) {
    this.act(t, () => this.processAutosell(this.user(id)));
  }

  /** transfer from the node to the pool without minting: a percent of the node, at most 20% of the pool money */
  nodeTopUp(t: number) {
    this.act(t, () => {
      if (this.now < this.s.lastTopUp + this.p.topUpDays * DAY) throw new Revert("EarlyToTopUp");
      const amount = min(part(this.s.node, this.p.topUpPercent), (this.s.liquidity * TOP_UP_CAP) / PERMILLE);
      if (amount === 0n) throw new Revert("NothingToTopUp");
      this.s.lastTopUp = this.now;
      this.s.node -= amount;
      this.s.liquidity += amount;
    });
  }

  /** the multisig transfers without the cap */
  multisigTopUp(t: number, amount: bigint) {
    this.act(t, () => {
      if (amount === 0n || amount > this.s.node) throw new Revert("AboveNode");
      this.s.node -= amount;
      this.s.liquidity += amount;
    });
  }

  // ---------------------------------------------------------------- user actions

  /** manual purchase; with the subscription on only the whole amount of today, paid from the budget or the balance */
  buy(id: number, t: number, amount: bigint, fromBudget = false) {
    this.act(t, () => {
      this.requireActive(this.user(id));
      const u = this.touch(id);
      if (u.gift || u.level < this.cfg.manualMinLevel) throw new Revert("LevelTooLow");
      if (amount === 0n) throw new Revert("ZeroAmount");
      this.prepare(u);
      const today = this.dayOf(this.now);
      if (u.subOn) {
        if (u.coveredDay >= today || this.s.slotLastDay[u.slot!] >= today) throw new Revert("DayAlreadyBought");
        const day = this.available(u, today);
        if (day === 0n || amount !== day) throw new Revert("WholeDayOnly");
        this.pay(u, amount, fromBudget);
        u.coveredDay = today;
      } else {
        if (fromBudget) throw new Revert("SubscriptionOff");
        this.firstPurchase(u);
        if (amount > this.available(u, today)) throw new Revert("AboveAvailable");
        this.pay(u, amount, false);
      }
      this.buyNow(u, amount);
      this.placed(u);
    });
  }

  /** enables the subscription with the budget; buys everything available now */
  enable(id: number, t: number, amount: bigint) {
    this.act(t, () => {
      this.requireActive(this.user(id));
      this.enableNow(this.touch(id), amount);
    });
  }

  topUp(id: number, t: number, amount: bigint) {
    this.act(t, () => {
      this.requireActive(this.user(id));
      const u = this.touch(id);
      if (this.buysNothing(amount)) throw new Revert("ZeroAmount"); // a budget worth no DA unit would buy nothing
      this.prepare(u);
      if (!u.subOn) return this.enableNow(u, amount); // after the budget ran out top-up works as enabling
      this.takeBalance(u, amount);
      u.budget += amount;
      this.placed(u);
    });
  }

  /** takes money out of the budget and buys nothing (release) */
  withdraw(id: number, t: number, amount: bigint) {
    this.act(t, () => {
      const u = this.user(id);
      this.release(u);
      if (amount === 0n || amount > u.budget) throw new Revert("AboveBudget");
      u.budget -= amount;
      u.balance += amount;
      if (u.budget === 0n) u.subOn = false;
      this.placed(u);
    });
  }

  cancel(id: number, t: number) {
    this.act(t, () => {
      const u = this.user(id);
      this.release(u);
      if (u.budget === 0n) throw new Revert("NothingToCancel");
      u.balance += u.budget;
      u.budget = 0n;
      u.subOn = false;
    });
  }

  claimPromo(id: number, t: number) {
    this.act(t, () => {
      this.requireActive(this.user(id));
      const u = this.touch(id);
      const promo = this.promos.find((p) => p.level === u.level && p.start <= this.now && this.now < p.end);
      if (u.gift || !promo) throw new Revert("NoPromo");
      if (u.promoClaimed) throw new Revert("PromoClaimed");
      // the batch of the cycle past its last stage takes no promo either; a new cycle without purchases can
      if (u.day0 !== null && this.dayOf(this.now) >= u.day0 + this.tm.stages[3]) throw new Revert("BatchClosed");
      this.prepare(u);
      u.promoClaimed = true;
      this.takePromo(u, promo.bonus, this.dayOf(this.now));
      this.placed(u);
    });
  }

  private takePromo(u: User, bonus: bigint, today: number) {
    if (u.day0 === null) {
      u.limit += bonus; // the step at the first purchase counts from the new limit
      return;
    }
    const k = today - u.day0;
    if (k < this.last) {
      u.promoDay = k;
      u.promoOpened = this.opened(u, today);
      u.limit += bonus;
      u.promoStep = (u.limit - u.promoOpened) / BigInt(this.last - k);
      return;
    }
    u.limit += bonus; // claim on day 89 or later: the bonus is available at once
    if (u.subOn) this.buyFromBudget(u, today);
  }

  /** moves the unclaimed DA of the subscription to the user */
  claim(id: number, t: number) {
    this.act(t, () => {
      const u = this.user(id);
      this.processAutosell(u);
      if (u.unclaimed === 0n) throw new Revert("NothingToClaim");
      this.settle(u);
    });
  }

  /** sale of claimed DA, the oldest batch first */
  sell(id: number, t: number, amount: bigint) {
    this.act(t, () => {
      const u = this.user(id);
      this.processAutosell(u);
      this.settle(u);
      if (amount === 0n || amount > this.freeDA(u)) throw new Revert("AboveBalance");
      let rest = amount;
      for (const b of u.batches) {
        const take = min(b.free, rest);
        b.free -= take;
        rest -= take;
      }
      this.saleToUser(u, amount, this.p.sellFee);
    });
  }

  /** loan against DA of a batch: LTV of the value at the current rate, the fee to the node */
  loan(id: number, t: number, batch: number, collateral: bigint) {
    this.act(t, () => {
      if (!this.loansOpen) throw new Revert("Closed");
      const u = this.user(id);
      this.requireActive(u);
      this.processAutosell(u);
      this.settle(u);
      const b = u.batches[batch];
      if (!b || collateral === 0n || collateral > b.free) throw new Revert("AboveBalance");
      if (this.now < u.lastLoan + this.tm.loanInterval) throw new Revert("LoanTooEarly");
      const today = this.dayOf(this.now);
      if (b.stagesDone === this.tm.stages.length || b.day0 + this.tm.stages[b.stagesDone] - today < this.tm.loanCutoff)
        throw new Revert("AutoSaleSoon");
      const value = (collateral * this.price()) / E18;
      if (value < MIN_COLLATERAL) throw new Revert("CollateralTooSmall");
      const amount = part(value, this.p.ltv);
      const fee = part(amount, this.p.loanFee);
      if (this.s.liquidity - this.s.debt < amount) throw new Revert("NotEnoughLiquidity");
      b.free -= collateral;
      b.collateral += collateral;
      b.debt += amount;
      this.s.debt += amount;
      this.s.node += fee;
      u.balance += amount - fee;
      u.lastLoan = this.now;
    });
  }

  /** repays a part of the batch debt, the collateral is released in proportion */
  repay(id: number, t: number, batch: number, amount: bigint) {
    this.act(t, () => {
      const u = this.user(id);
      this.processAutosell(u);
      this.settle(u);
      const b = u.batches[batch];
      if (!b || amount === 0n || amount > b.debt) throw new Revert("LoanOverpayment");
      this.takeBalance(u, amount);
      const released = amount === b.debt ? b.collateral : (b.collateral * amount) / b.debt;
      b.collateral -= released;
      b.free += released;
      b.debt -= amount;
      this.s.debt -= amount;
    });
  }

  /**
   * Auto rebuy of the NFT in somebody else's transaction: the diamond writes the price and only marks
   * the new limit; it starts with the user's next action with the limit or the budget, or with the button. Sale, claim,
   * loan and repay do not start it: they work at any slot lag. Several auto rebuys before that give one new cycle.
   */
  autoRebuy(id: number, t: number) {
    this.act(t, () => {
      const u = this.user(id);
      if (u.gift) throw new Revert("GiftNFT");
      u.expiresAt = Infinity; // a new term; the schedule placed before keeps its last day until the next placement
      u.pending = { price: this.s.levelPrices[u.level], multiplier: this.s.levelMultipliers[u.level] };
    });
  }

  /** the button "update the DA limit" */
  refreshLimit(id: number, t: number) {
    this.act(t, () => {
      if (this.user(id).pending === null) throw new Revert("NoNewLimit");
      this.touch(id);
    });
  }

  /** NFT upgrade in the diamond: a new limit at the price and multiplier of the new level */
  upgrade(id: number, t: number, level: number) {
    this.act(t, () => {
      const u = this.user(id);
      if (level <= u.level && !u.gift) throw new Revert("NotAnUpgrade");
      u.level = level;
      u.gift = false;
      u.expiresAt = Infinity; // the diamond writes the new term before the new limit
      this.newLimit(u);
    });
  }

  /** NFT rebuy in the diamond (the income limit threshold is checked there): a new limit like an upgrade */
  rebuy(id: number, t: number) {
    this.act(t, () => {
      const u = this.user(id);
      if (u.gift) throw new Revert("GiftNFT");
      u.expiresAt = Infinity; // the diamond writes the new term before the new limit
      this.newLimit(u);
    });
  }

  /** NFT term in the diamond: its end as TestingFacet.setExpiry sets it; no placement */
  setExpiry(id: number, t: number, expiresAt: number) {
    this.act(t, () => {
      this.user(id).expiresAt = expiresAt;
    });
  }

  // ---------------------------------------------------------------- internals: limit and subscription

  /** the user of an action with the limit or the budget: the new limit of an auto rebought NFT starts first */
  private touch(id: number): User {
    const u = this.user(id);
    if (u.pending !== null) {
      this.count("new limit after an auto rebuy");
      this.newLimit(u, u.pending.price, u.pending.multiplier);
    }
    return u;
  }

  private enableNow(u: User, amount: bigint) {
    if (u.gift || u.level < this.cfg.autoMinLevel) throw new Revert("LevelTooLow");
    if (u.subOn) throw new Revert("AlreadyOn");
    if (this.buysNothing(amount)) throw new Revert("ZeroAmount");
    this.takeBalance(u, amount);
    u.budget += amount;
    this.firstPurchase(u); // enabling without purchases counts as the first purchase
    this.catchUpFor(u); // the subscription is still off, the catch-up does not buy for the user
    this.processAutosell(u);
    this.settle(u);
    u.subOn = true;
    this.buyFromBudget(u, this.dayOf(this.now));
    this.placed(u);
  }

  /**
   * Upgrade and rebuy: the unbought rest of the old limit burns with the promo, DA on hands stay in their
   * batches. A subscription with a budget keeps the budget and the slot, and the same transaction makes the
   * first purchase of the new limit.
   */
  private newLimit(u: User, price = this.s.levelPrices[u.level], multiplier = this.s.levelMultipliers[u.level]) {
    u.pending = null;
    this.prepare(u);
    this.startCycle(u, price, multiplier, u.subOn);
    // an expired NFT (the button) starts the new limit without buying: its first purchase waits for a renewal
    if (u.subOn && !this.expired(u)) {
      this.firstPurchase(u);
      this.buyFromBudget(u, this.dayOf(this.now));
    }
    this.placed(u);
  }

  private expired(u: User) {
    return this.now >= u.expiresAt;
  }

  /** the purchases, the autobuy, the top-up, the promo and a new loan need an active NFT */
  private requireActive(u: User) {
    if (this.expired(u)) throw new Revert("MembershipExpired");
  }

  /** the contract places the schedule: the slot buys for the user on the days whose slot time comes before the end of
   * the term at this moment (LibDaSubscription._place) */
  private placed(u: User) {
    if (u.slot === null) return;
    if (u.expiresAt === Infinity) {
      u.exitDay = Infinity;
      return;
    }
    const offset = u.slot * (this.tm.day / SLOTS);
    u.exitDay = u.expiresAt <= offset ? -1 : Math.floor((u.expiresAt - 1 - offset) / this.tm.day);
    u.capped = true;
  }

  /** buys everything available today from the budget; today's slot then skips the user; an amount worth no DA unit stays */
  private buyFromBudget(u: User, today: number) {
    const amount = min(this.available(u, today), u.budget);
    u.coveredDay = today;
    if (amount > 0n && (this.cfg.zeroDaAllowed || this.daFor(amount) > 0n)) {
      u.budget -= amount;
      this.buyNow(u, amount);
    }
    if (u.budget === 0n) u.subOn = false;
  }

  private startCycle(u: User, price: bigint, multiplier: number, keepSlot: boolean) {
    u.price = price;
    u.multiplier = multiplier;
    u.limit = (price * BigInt(multiplier)) / 100n;
    u.day0 = null;
    if (!keepSlot) u.slot = null;
    u.step = 0n;
    u.bought = 0n;
    u.promoClaimed = false;
    u.promoDay = null;
    u.promoOpened = 0n;
    u.promoStep = 0n;
    u.coveredDay = -1;
    u.capped = false;
  }

  /** the first purchase from a limit opens its 90 days and its batch */
  private firstPurchase(u: User) {
    if (u.day0 !== null) return;
    const today = this.dayOf(this.now);
    u.day0 = today;
    u.slot ??= this.slotOf(this.now);
    u.step = u.limit / BigInt(this.tm.window);
    u.batches.push({
      day0: today,
      percents: [...this.p.stagePercents, 1000],
      // the DAO deadline is in mainnet days, where 120 days after the window are stage 1: a shorter profile scales it
      deadline: today + this.tm.window + Math.floor((this.p.claimDays * (this.tm.stages[0] - this.tm.window)) / 120),
      stagesDone: 0,
      free: 0n,
      collateral: 0n,
      debt: 0n,
    });
  }

  private takeBalance(u: User, amount: bigint) {
    if (amount > u.balance) throw new Revert("NotEnoughBalance");
    u.balance -= amount;
  }

  private pay(u: User, amount: bigint, fromBudget: boolean) {
    if (!fromBudget) return this.takeBalance(u, amount);
    if (amount > u.budget) throw new Revert("AboveBudget");
    u.budget -= amount;
    if (u.budget === 0n) u.subOn = false;
  }

  private mint(amount: bigint) {
    if (this.s.minted + amount > MAX_MINTED) throw new Revert("NotEnoughSupply");
    this.s.minted += amount;
    this.s.supply += amount;
  }

  /**
   * purchase in a user transaction: the amount less the purchase fee at the current rate, the DA go to the current batch at once; from the day of
   * its last stage the batch takes no purchases, a new limit opens a new batch
   */
  private buyNow(u: User, amount: bigint) {
    const current = u.batches[u.batches.length - 1];
    if (this.dayOf(this.now) >= current.day0 + this.tm.stages[3]) throw new Revert("BatchClosed");
    const minted = this.daFor(amount);
    if (minted === 0n && !this.cfg.zeroDaAllowed) throw new Revert("ZeroAmount"); // no USDT for zero DA
    this.mint(minted);
    this.s.liquidity += amount;
    u.bought += amount;
    u.batches[u.batches.length - 1].free += minted;
  }

  /** DA for `amount` at the current rate less the purchase fee, rounded down */
  daFor(amount: bigint): bigint {
    return (amount * (PERMILLE - BigInt(this.p.buyFee)) * this.s.supply) / (PERMILLE * this.s.liquidity);
  }

  /** an amount of 0, or one worth no DA unit unless the prototype's rule allows it */
  private buysNothing(amount: bigint): boolean {
    return amount === 0n || (!this.cfg.zeroDaAllowed && this.daFor(amount) === 0n);
  }

  /** DA after = DA before x ((liquidity + T) / liquidity)^(1 - purchase fee): 0.9 at 10% */
  averageMint(amount: bigint): bigint {
    const share = (1000 - this.p.buyFee) / 1000;
    const f = Math.expm1(share * Math.log1p(Number(amount) / Number(this.s.liquidity)));
    return mulDouble(this.s.supply, f);
  }

  private settle(u: User) {
    if (u.unclaimed === 0n) return;
    this.s.held -= u.unclaimed;
    u.batches[u.batches.length - 1].free += u.unclaimed;
    u.unclaimed = 0n;
  }

  /** first step of a user action: catch up the slot if subscribed, due auto-sell stages, then claim */
  private prepare(u: User) {
    if (u.subOn) this.catchUpFor(u);
    this.processAutosell(u);
    this.settle(u);
  }

  /**
   * First step of taking money out of the budget (withdraw, cancel): `prepare` without the catch-up,
   * and no new limit of an auto rebought NFT (its first purchase would come from the budget). The due days not
   * processed yet go without the user: the later processing sees the budget as it is then. A lagging slot does not
   * stop it.
   */
  private release(u: User) {
    this.processAutosell(u);
    this.settle(u);
  }

  /** actions that change the schedule first catch up the slot; a slot lagging more than the limit makes them wait */
  private catchUpFor(u: User) {
    if (u.slot === null) return;
    if (!this.processDueDays(u.slot, this.cfg.maxCatchUpDays)) throw new Revert("SlotLagging");
  }

  /** processes due days of the slot in order; returns false if days with purchases are still left */
  private processDueDays(slot: number, maxBusyDays: number): boolean {
    let busy = 0;
    for (let d = this.s.slotLastDay[slot] + 1; this.slotTime(d, slot) <= this.now; d++) {
      const buyers = [...this.s.users.values()].filter((u) => u.slot === slot && this.subBuysOn(u, d));
      for (const u of this.s.users.values())
        if (u.slot === slot && !this.subBuysOn(u, d) && this.subBuysOn({ ...u, exitDay: Infinity }, d)) this.count("slot day past the term");
      if (buyers.length > 0) {
        if (busy === maxBusyDays) return false;
        busy++;
        this.processSlotDay(slot, d, buyers);
      }
      this.s.slotLastDay[slot] = d;
    }
    return true;
  }

  private processSlotDay(slot: number, day: number, buyers: User[]) {
    // the slot buys the step of the day. Under a subscription nothing else is open, except the days the slot skipped past
    // the end of an NFT term placed before: they stay for a manual purchase
    const amounts = buyers.map((u) => {
      const available = this.available(u, day);
      const step = this.opened(u, day) - this.opened(u, day - 1);
      if (available < step || (available !== step && !u.capped))
        throw new Violation(`user ${u.id} day ${day}: available ${available} != step ${step} under subscription`);
      return min(step, u.budget);
    });
    const total = amounts.reduce((a, b) => a + b, 0n);
    if (total === 0n) throw new Violation(`slot ${slot} day ${day}: buyers with zero total`);
    const inc = (this.averageMint(total) * E18) / total;
    const minted = (total * inc) / E18;
    if (this.s.minted + minted > MAX_MINTED) throw new Violation("the slot purchase passes the supply cap");
    this.mint(minted);
    this.s.liquidity += total;
    this.s.held += minted;
    buyers.forEach((u, i) => {
      u.bought += amounts[i];
      u.budget -= amounts[i];
      u.unclaimed += (amounts[i] * inc) / E18;
      if (u.budget === 0n) u.subOn = false;
    });
    this.log.push({ slot, day, total, inc, minted });
  }

  // ---------------------------------------------------------------- internals: auto-sell and sale

  /** due stages of every batch in order; DA added after the last stage would be sold at the next processing (a safety
   * net: purchases are closed from that day) */
  private processAutosell(u: User) {
    if (this.cfg.autosell === false) return;
    const today = this.dayOf(this.now);
    const current = u.batches[u.batches.length - 1];
    for (const b of u.batches) {
      const stages = this.tm.stages;
      while (b.stagesDone < stages.length && today >= b.day0 + stages[b.stagesDone]) {
        this.stage(u, b, b === current, b.percents[b.stagesDone], b.day0 + stages[b.stagesDone]);
        b.stagesDone++;
      }
      const left = b.free > 0n || b.collateral > 0n || (b === current && u.unclaimed > 0n);
      if (b.stagesDone === stages.length && left) this.stage(u, b, b === current, 1000, today);
    }
  }

  /**
   * One stage: the unclaimed share (current batch only), then the free share, then the pledged share.
   * Unclaimed DA before the deadline are claimed and sold as usual; from the deadline on their share burns
   * and the payout goes to the node. A pledged share burns with the same share of the debt.
   */
  private stage(u: User, b: Batch, current: boolean, percent: number, stageDay: number) {
    this.count("stage");
    if (current && u.unclaimed > 0n) {
      if (stageDay < b.deadline) {
        this.settle(u);
        this.count("unclaimed claimed by a stage");
      }
      else {
        const burn = part(u.unclaimed, percent);
        u.unclaimed -= burn;
        this.s.held -= burn;
        this.saleToNode(burn);
        this.count("unclaimed burned");
      }
    }
    const sold = part(b.free, percent);
    if (sold > 0n) {
      b.free -= sold;
      this.saleToUser(u, sold, this.p.autoSellFee);
    }
    const burned = part(b.collateral, percent);
    const writtenOff = part(b.debt, percent);
    if (burned > 0n) this.count("collateral burned");
    b.collateral -= burned;
    b.debt -= writtenOff;
    this.s.supply -= burned;
    this.s.debt -= writtenOff;
    this.s.liquidity -= writtenOff; // the money left the pool with the loan
  }

  private saleToUser(u: User, amount: bigint, fee: number) {
    const value = (amount * this.price()) / E18;
    const sale = splitSale(value, u.incomeLimit, this.p.incomeCut, fee);
    if (sale.toNode > 0n) this.count("sale over the income limit");
    u.incomeLimit -= sale.cut;
    u.balance += sale.toBalance;
    this.s.node += sale.toNode;
    this.s.liquidity -= sale.payout;
    this.s.supply -= amount;
  }

  private saleToNode(amount: bigint) {
    const payout = (((amount * this.price()) / E18) * (PERMILLE - BigInt(this.p.autoSellFee))) / PERMILLE;
    this.s.node += payout;
    this.s.liquidity -= payout;
    this.s.supply -= amount;
  }

  // ---------------------------------------------------------------- transactions and invariants

  private at(t: number) {
    if (t < this.now) throw new Error(`time goes back: ${t} < ${this.now}`);
    this.now = t;
  }

  /** runs a user action as a transaction: on Revert the state goes back */
  private act(t: number, fn: () => void) {
    this.at(t);
    const snapshot = structuredClone({ ...this.s, logLength: this.log.length });
    try {
      fn();
    } catch (e) {
      if (e instanceof Revert) {
        // back in place: callers keep references to the user objects
        const { users, ...rest } = snapshot;
        Object.assign(this.s, rest);
        for (const [id, saved] of users) Object.assign(this.s.users.get(id)!, saved);
        this.log.length = snapshot.logLength;
      }
      throw e;
    }
    this.checkInvariants();
  }

  checkInvariants() {
    const today = this.dayOf(this.now);
    let usdt = this.s.liquidity - this.s.debt + this.s.node;
    let da = this.seedDA + this.s.held;
    let unclaimed = 0n;
    let debt = 0n;
    for (const u of this.s.users.values()) {
      if (u.balance < 0n || u.budget < 0n || u.unclaimed < 0n || u.incomeLimit < 0n)
        throw new Violation(`user ${u.id}: negative amount`);
      if (u.bought > this.opened(u, today)) throw new Violation(`user ${u.id}: bought ${u.bought} above opened`);
      if (u.bought > u.limit) throw new Violation(`user ${u.id}: bought above the limit`);
      if (u.subOn && u.budget === 0n) throw new Violation(`user ${u.id}: subscription on with zero budget`);
      if (u.subOn && u.slot === null) throw new Violation(`user ${u.id}: subscription without a slot`);
      if (u.unclaimed > 0n && u.batches.length === 0) throw new Violation(`user ${u.id}: unclaimed without a batch`);
      for (const b of u.batches) {
        if (b.free < 0n || b.collateral < 0n || b.debt < 0n) throw new Violation(`user ${u.id}: negative batch`);
        if (b.collateral === 0n && b.debt > 0n) throw new Violation(`user ${u.id}: debt without collateral`);
        da += b.free + b.collateral;
        debt += b.debt;
      }
      usdt += u.balance + u.budget;
      unclaimed += u.unclaimed;
    }
    if (usdt !== this.totalUSDT) throw new Violation(`USDT not conserved: ${usdt} != ${this.totalUSDT}`);
    if (da !== this.s.supply) throw new Violation(`DA not conserved: ${da} != ${this.s.supply}`);
    if (debt !== this.s.debt) throw new Violation(`debt ${debt} != pool debt ${this.s.debt}`);
    if (this.s.liquidity < this.s.debt) throw new Violation("the pool lent more than it has");
    if (this.s.node < 0n) throw new Violation("negative node");
    if (unclaimed > this.s.held) throw new Violation(`unclaimed ${unclaimed} above held ${this.s.held}`);
    const price = this.price();
    if (price < this.lastPrice) throw new Violation(`price went down: ${price} < ${this.lastPrice}`);
    this.lastPrice = price;
  }
}
