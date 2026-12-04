import { expect } from "chai";
import { parseEther } from "ethers";
import { DAY, E18, LAST, Model, Revert, slotTime, splitSale } from "../scripts/sim/dav2/model";
import { ASCEND, ECLIPSE, LEVEL_PRICES, runFuzz } from "../scripts/sim/dav2/fuzz";

// Reference model of DA v2: worked examples and random runs.

const HYDRO = 5;
const QUANTUM = 6;
const PULSE = 7;
const SLOT_2200 = 132; // 22:00-22:10
const usd = (x: number | string) => parseEther(String(x));
const near = (a: bigint, b: bigint, tol = usd("0.01")) =>
  expect((a > b ? a - b : b - a) <= tol, `${a} is not near ${b}`).to.be.true;
/** what a stage of `permille` leaves of x */
const left = (x: bigint, permille: bigint) => x - (x * permille) / 1000n;

function newModel(maxCatchUpDays = 10) {
  return new Model({
    levelPrices: LEVEL_PRICES,
    levelMultipliers: LEVEL_PRICES.map(() => 300),
    manualMinLevel: ASCEND,
    autoMinLevel: ECLIPSE,
    maxCatchUpDays,
  });
}

function reverts(fn: () => unknown, reason: string) {
  try {
    fn();
  } catch (e) {
    expect(e).to.be.instanceOf(Revert);
    expect((e as Revert).message).to.equal(reason);
    return;
  }
  expect.fail(`expected revert ${reason}`);
}

/** daily ticks of one slot from day `from` to day `to` inclusive */
function ticks(m: Model, slot: number, from: number, to: number) {
  for (let d = from; d <= to; d++) m.tick(slot, slotTime(d, slot));
}

const at2207 = (day: number) => day * DAY + 22 * 3600 + 7 * 60;

describe("DA v2 reference model", function () {
  describe("Limit", function () {
    it("unbought days add up, day 89 opens the whole limit", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      const step = usd(3300) / 90n;
      m.buy(1, 10 * DAY + 3600, step);
      expect(m.available(u, 13)).to.equal(3n * step); // 3 300 x 4 / 90 - 36.67 = 110
      expect(m.available(u, 10 + LAST)).to.equal(usd(3300) - step);
      expect(m.available(u, 10 + 180)).to.equal(usd(3300) - step); // nothing expires
    });

    it("selling does not restore the limit", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      m.buy(1, 0, usd(30));
      m.buy(1, 9 * DAY, usd(270));
      m.sell(1, 11 * DAY, m.freeDA(u));
      expect(u.limit - u.bought).to.equal(usd(3000));
    });

    it("price and multiplier of the level are recorded on the NFT", function () {
      const m = newModel();
      const a = m.addUser(1, QUANTUM, usd(10_000));
      const b = m.addUser(2, QUANTUM, usd(10_000));
      m.setLevelPrice(QUANTUM, usd(1400));
      m.setLevelMultiplier(QUANTUM, 350);
      expect(a.limit).to.equal(usd(3300)); // bought before the change
      m.rebuy(1, DAY);
      expect(a.limit).to.equal(usd(4900)); // 1 400 x 350%
      expect(b.limit).to.equal(usd(3300));
      expect(() => m.setLevelMultiplier(QUANTUM, 199)).to.throw("multiplier below 200%");
    });

    it("gift NFT and levels below the thresholds do not buy", function () {
      const m = newModel();
      m.addUser(1, 2, usd(1000));
      m.addUser(2, ECLIPSE, usd(1000), { gift: true });
      m.addUser(3, ASCEND, usd(1000));
      reverts(() => m.buy(1, 0, usd(1)), "LevelTooLow");
      reverts(() => m.buy(2, 0, usd(1)), "LevelTooLow");
      m.buy(3, 0, usd(1));
      reverts(() => m.enable(3, 0, usd(100)), "LevelTooLow");
    });
  });

  describe("Promo", function () {
    const promo = (m: Model, level: number, bonus: number, startDay: number, days = 30) =>
      m.addPromo({ level, bonus: usd(bonus), start: startDay * DAY, end: (startDay + days) * DAY });

    it("Oleg: claim on day 30 spreads the rest until day 89", function () {
      const m = newModel();
      const u = m.addUser(1, HYDRO, usd(10_000));
      promo(m, HYDRO, 1000, 20);
      m.buy(1, 0, usd(10));
      m.claimPromo(1, 30 * DAY + 100);
      near(m.opened(u, 30), usd("568.33"));
      near(u.promoStep, usd("35.28"));
      expect(m.opened(u, LAST)).to.equal(usd(2650));
    });

    it("Quantum: claim on day 45", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      promo(m, QUANTUM, 1000, 40);
      m.buy(1, 0, usd(10));
      m.claimPromo(1, 45 * DAY);
      near(m.opened(u, 45), usd("1686.67"));
      near(u.promoStep, usd("59.39"));
    });

    it("Katya: claim before the first purchase opens the bigger limit over 90 days", function () {
      const m = newModel();
      const u = m.addUser(1, HYDRO, usd(10_000));
      promo(m, HYDRO, 1000, 0);
      m.claimPromo(1, DAY);
      m.buy(1, 2 * DAY, usd(1));
      near(u.step, usd("29.44"));
    });

    it("Vasya: claim after day 89 makes the bonus available at once", function () {
      const m = newModel();
      const u = m.addUser(1, HYDRO, usd(10_000));
      promo(m, HYDRO, 1000, 110);
      reverts(() => m.buy(1, 0, usd(1650)), "AboveAvailable");
      m.buy(1, 0, usd(10));
      m.buy(1, LAST * DAY, usd(1640));
      m.claimPromo(1, 120 * DAY);
      expect(m.available(u, 120)).to.equal(usd(1000));
    });

    it("claim on day 89 or later with a budget left buys the bonus from the budget", function () {
      const m = newModel();
      const u = m.addUser(1, HYDRO, usd(10_000));
      const v = m.addUser(2, HYDRO, usd(10_000));
      promo(m, HYDRO, 1000, 80, 60);
      m.enable(1, at2207(0), usd(5000));
      m.enable(2, at2207(0) + 60, usd(5000));
      ticks(m, SLOT_2200, 1, LAST - 1);
      m.claimPromo(1, LAST * DAY + 15 * 3600); // before the slot of day 89
      expect(u.bought).to.equal(usd(2650));
      expect(u.budget).to.equal(usd(5000) - usd(2650));

      ticks(m, SLOT_2200, LAST, LAST); // Vasya: the whole limit bought, the budget is left
      expect(v.bought).to.equal(usd(1650));
      expect(v.subOn).to.be.true;
      m.claimPromo(2, 120 * DAY);
      expect(v.bought).to.equal(usd(2650));
    });

    it("one promo per cycle, none after the window", function () {
      const m = newModel();
      m.addUser(1, HYDRO, usd(10_000));
      m.addUser(2, HYDRO, usd(10_000));
      promo(m, HYDRO, 1000, 0);
      promo(m, HYDRO, 2000, 60);
      m.claimPromo(1, DAY);
      reverts(() => m.claimPromo(2, 40 * DAY), "NoPromo");
      reverts(() => m.claimPromo(1, 61 * DAY), "PromoClaimed");
      m.claimPromo(2, 61 * DAY);
    });
  });

  describe("Subscription", function () {
    it("slot of the first purchase, next day bought at the slot time", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      const step = usd(3300) / 90n;
      m.enable(1, at2207(1), usd(3300)); // Nov 1 22:07 -> slot 22:00-22:10
      expect(u.slot).to.equal(SLOT_2200);
      expect(u.bought).to.equal(step);
      m.tick(SLOT_2200, slotTime(2, SLOT_2200) - 1);
      expect(m.log.length).to.equal(0);
      m.tick(SLOT_2200, slotTime(2, SLOT_2200));
      expect(u.bought).to.equal(2n * step);
    });

    it("manual purchase of the day: whole amount only, the slot skips the user", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      const step = usd(3300) / 90n;
      m.enable(1, at2207(0), usd(3300));
      ticks(m, SLOT_2200, 1, 1);
      reverts(() => m.buy(1, 2 * DAY + 15 * 3600, usd(20)), "WholeDayOnly");
      m.buy(1, 2 * DAY + 15 * 3600, step); // from the balance
      reverts(() => m.buy(1, 2 * DAY + 16 * 3600, step), "DayAlreadyBought");
      const logBefore = m.log.length;
      ticks(m, SLOT_2200, 2, 2);
      expect(m.log.length).to.equal(logBefore); // the only subscriber was skipped
      ticks(m, SLOT_2200, 3, LAST);
      expect(u.bought).to.equal(usd(3300));
      expect(u.budget).to.equal(step); // 36.67 left: the user takes it or it works on the next limit
      expect(u.subOn).to.be.true;
      ticks(m, SLOT_2200, LAST + 1, LAST + 3);
      expect(u.budget).to.equal(step);
      m.withdraw(1, 100 * DAY, step);
      expect(u.subOn).to.be.false;
    });

    it("turning the subscription off allows any manual amount", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      m.enable(1, at2207(0), usd(3300));
      m.cancel(1, 2 * DAY + 15 * 3600);
      m.buy(1, 2 * DAY + 15 * 3600, usd(20));
      expect(u.budget).to.equal(0n);
    });

    it("budget not a multiple of the step runs out, top-up works as enabling", function () {
      const m = newModel();
      const u = m.addUser(1, ECLIPSE, usd(10_000));
      const step = usd(825) / 90n;
      m.enable(1, 0, (step * 5n) / 2n);
      ticks(m, 0, 1, 2);
      expect(u.bought).to.equal((step * 5n) / 2n);
      expect(u.subOn).to.be.false;
      ticks(m, 0, 3, 4);
      m.topUp(1, 5 * DAY + 100, step * 10n);
      expect(u.bought).to.equal(6n * step); // the backlog of days 2-5 bought at once
      ticks(m, 0, 6, 6);
      expect(u.bought).to.equal(7n * step);
    });

    it("missed ticks: the next call buys every missed day in order", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      const step = usd(3300) / 90n;
      m.enable(1, 0, usd(3300));
      m.tick(0, slotTime(4, 0) + 500);
      expect(m.log.map((d) => d.day)).to.deep.equal([1, 2, 3, 4]);
      expect(u.bought).to.equal(5n * step);
    });

    it("an action waits while the slot lags more than the limit", function () {
      const m = newModel(10);
      const u = m.addUser(1, QUANTUM, usd(10_000));
      m.enable(1, 0, usd(3300));
      reverts(() => m.topUp(1, 15 * DAY + 100, usd(10)), "SlotLagging");
      m.tick(0, 15 * DAY + 200);
      expect(m.log.length).to.equal(10);
      m.topUp(1, 15 * DAY + 300, usd(10));
      expect(m.log.length).to.equal(15);
      expect(u.bought).to.equal((usd(3300) / 90n) * 16n);
    });

    it("a slot nobody called for months does not block a new user", function () {
      const m = newModel(10);
      const u = m.addUser(1, QUANTUM, usd(10_000));
      m.enable(1, 200 * DAY + 100, usd(3300)); // slot 0 never called before
      expect(u.bought).to.equal(usd(3300) / 90n);
    });
  });

  describe("Upgrade and rebuy", function () {
    it("upgrade: the rest of the old limit burns, the subscription buys day 0 at once and keeps its slot", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(20_000));
      m.enable(1, at2207(0), usd(10_000));
      ticks(m, SLOT_2200, 1, 59);
      m.upgrade(1, 60 * DAY + 10 * 3600, PULSE);
      expect(u.limit).to.equal(usd(6600));
      expect(u.day0).to.equal(60);
      expect(u.slot).to.equal(SLOT_2200);
      expect(u.bought).to.equal(usd(6600) / 90n); // bought in the upgrade transaction
      near(u.step, usd("73.33"));
      const logBefore = m.log.length;
      ticks(m, SLOT_2200, 60, 60);
      expect(m.log.length).to.equal(logBefore); // today is bought, the slot skips the user
      ticks(m, SLOT_2200, 61, 61);
      expect(u.bought).to.equal((usd(6600) / 90n) * 2n);
    });

    it("upgrade without a subscription: day 0 and the slot come with the first purchase", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(20_000));
      m.buy(1, at2207(0), usd(10));
      m.upgrade(1, 60 * DAY, PULSE);
      expect(u.day0).to.equal(null);
      expect(u.slot).to.equal(null);
      m.buy(1, 70 * DAY + 3600, usd(10));
      expect(u.day0).to.equal(70);
      expect(u.slot).to.equal(6);
    });

    it("rebuy with DA on hands: a new limit, the DA stay", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(20_000));
      m.buy(1, 0, usd(10));
      m.buy(1, LAST * DAY, usd(3290));
      const da = m.freeDA(u);
      m.rebuy(1, 120 * DAY);
      expect(u.limit).to.equal(usd(3300));
      expect(u.bought).to.equal(0n);
      expect(m.freeDA(u)).to.equal(da);
      m.buy(1, 120 * DAY + 100, usd(1));
      expect(u.day0).to.equal(120);
    });

    it("rebuy: the promo bonus does not carry over, the current promo can be claimed again", function () {
      const m = newModel();
      const u = m.addUser(1, HYDRO, usd(20_000));
      m.addPromo({ level: HYDRO, bonus: usd(1000), start: 0, end: 200 * DAY });
      m.claimPromo(1, 0);
      m.buy(1, 0, usd(10));
      m.buy(1, LAST * DAY, usd(2640));
      m.rebuy(1, 101 * DAY);
      expect(u.limit).to.equal(usd(1650));
      m.claimPromo(1, 102 * DAY);
      expect(u.limit).to.equal(usd(2650));
    });

    it("rebuy after a full buyout: the left budget works on the new limit at once", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(20_000));
      m.enable(1, at2207(0), usd(10_000));
      ticks(m, SLOT_2200, 1, LAST);
      expect(u.bought).to.equal(usd(3300));
      m.rebuy(1, 120 * DAY);
      expect(u.day0).to.equal(120);
      expect(u.slot).to.equal(SLOT_2200);
      expect(u.bought).to.equal(usd(3300) / 90n);
      expect(u.budget).to.equal(usd(10_000) - usd(3300) - usd(3300) / 90n);
    });
  });

  describe("Pool", function () {
    it("average rate of the slot equals buying in many small parts", function () {
      const m = newModel();
      m.s.liquidity = usd(100_000);
      m.s.supply = usd(80_000);
      const total = usd(20_000);
      const formula = m.averageMint(total);
      let liquidity = m.s.liquidity;
      let supply = m.s.supply;
      let sequential = 0n;
      for (let i = 0; i < 1000; i++) {
        const part = total / 1000n;
        const minted = (part * 9n * supply) / (10n * liquidity);
        liquidity += part;
        supply += minted;
        sequential += minted;
      }
      const diff = formula > sequential ? formula - sequential : sequential - formula;
      expect(diff * 1000n < formula, `formula ${formula}, sequential ${sequential}`).to.be.true;
    });

    it("a manual purchase gets 90% at the current rate", function () {
      const m = newModel();
      const u = m.addUser(1, QUANTUM, usd(10_000));
      m.buy(1, 0, usd(1));
      expect(m.freeDA(u)).to.equal(usd("0.9"));
      expect(m.price() > E18).to.be.true;
    });
  });

  describe("Sale", function () {
    it("worked examples", function () {
      const rich = splitSale(usd(1500), usd(100_000), 100);
      expect(rich).to.deep.equal({ payout: usd(1275), toBalance: usd(1275), toNode: 0n, cut: usd(150) });
      expect(splitSale(usd(1500), usd(100_000), 500).cut).to.equal(usd(750));
      const short = splitSale(usd(1500), usd(50), 100); // 50 covers a third of the cut
      expect(short).to.deep.equal({ payout: usd(1275), toBalance: usd(425), toNode: usd(850), cut: usd(50) });
      expect(splitSale(usd(1500), 0n, 100).toNode).to.equal(usd(1275));
      const growth = splitSale(usd(9900), usd(8000), 100);
      expect(growth.payout).to.equal(usd(8415));
      expect(usd(8000) - growth.cut).to.equal(usd(7010));
    });

    it("a sale above the income limit: DA burn in full, the uncovered payout goes to the node", function () {
      const m = newModel();
      m.seedPool(usd(1_500_000_000), usd(1_000_000_000)); // rate 1.5
      const u = m.addUser(1, QUANTUM, usd(10_000), { incomeLimit: usd(50) });
      m.buy(1, 0, usd(36));
      m.buy(1, 50 * DAY, usd(1700));
      const balance = u.balance;
      m.sell(1, 51 * DAY, usd(1000));
      near(u.balance - balance, usd(425));
      near(m.s.node, usd(850));
      expect(u.incomeLimit).to.equal(0n);
    });

    it("manual sale takes the oldest batch first", function () {
      const m = newModel();
      m.seedPool(usd(1_000_000_000), usd(1_000_000_000));
      const u = m.addUser(1, QUANTUM, usd(20_000), { incomeLimit: usd(100_000) });
      m.buy(1, 0, usd(36));
      m.rebuy(1, DAY);
      m.buy(1, DAY, usd(36));
      const [older, newer] = u.batches.map((b) => b.free);
      m.sell(1, 2 * DAY, older + newer / 2n);
      expect(u.batches[0].free).to.equal(0n);
      expect(u.batches[1].free).to.equal(newer - newer / 2n);
    });
  });

  describe("Batches and auto-sell", function () {
    function batchOf1000() {
      const m = newModel();
      m.seedPool(usd(1_000_000_000), usd(1_000_000_000)); // rate 1, barely moved by the user
      const u = m.addUser(1, QUANTUM, usd(20_000), { incomeLimit: usd(1_000_000) });
      m.buy(1, 0, usd(30));
      m.buy(1, 50 * DAY, usd(1000));
      return { m, u };
    }

    it("stages on days 210, 300, 390 and 455 sell 25%, 40%, 50% of the rest and then everything", function () {
      const { m, u } = batchOf1000();
      const x = m.freeDA(u);
      m.autosell(1, 209 * DAY);
      expect(m.freeDA(u)).to.equal(x);
      const balance = u.balance;
      m.autosell(1, 210 * DAY);
      const r1 = left(x, 250n);
      expect(m.freeDA(u)).to.equal(r1);
      near(u.balance - balance, ((x - r1) * 80n) / 100n); // the auto sale fee 20%
      m.autosell(1, 300 * DAY);
      const r2 = left(r1, 400n);
      expect(m.freeDA(u)).to.equal(r2);
      m.autosell(1, 390 * DAY);
      expect(m.freeDA(u)).to.equal(left(r2, 500n));
      m.autosell(1, 455 * DAY);
      expect(m.freeDA(u)).to.equal(0n);
    });

    it("a manual sale and a later purchase from the same limit change the rest the stage takes", function () {
      const { m, u } = batchOf1000();
      m.sell(1, 100 * DAY, usd(200));
      m.buy(1, 120 * DAY, usd(500)); // after day 89: the same batch
      expect(u.batches.length).to.equal(1);
      const x = m.freeDA(u);
      m.autosell(1, 210 * DAY);
      expect(m.freeDA(u)).to.equal(left(x, 250n));
    });

    it("from the day of its last stage the batch takes no purchases and no promo; a new limit opens a new batch", function () {
      const { m, u } = batchOf1000();
      m.addPromo({ level: QUANTUM, bonus: usd(500), start: 400 * DAY, end: 500 * DAY });
      m.buy(1, 454 * DAY, usd(100)); // the rest of the limit is still open
      reverts(() => m.buy(1, 455 * DAY, usd(100)), "BatchClosed");
      reverts(() => m.enable(1, 455 * DAY, usd(100)), "BatchClosed"); // enabling buys what is open
      reverts(() => m.claimPromo(1, 455 * DAY), "BatchClosed");
      expect(u.batches[0].stagesDone).to.equal(3); // the reverted actions took their stage back
      m.rebuy(1, 456 * DAY);
      expect(u.batches[0].free).to.equal(0n); // the last stage sold everything
      m.claimPromo(1, 456 * DAY); // the new cycle has no purchases yet: the promo goes to the new limit
      m.buy(1, 456 * DAY, usd(30)); // day 0 of the new limit opens one step
      expect(u.batches.length).to.equal(2);
      expect(u.batches[1].free > 0n).to.be.true;
    });

    it("stage percents are recorded when the batch opens", function () {
      const { m, u } = batchOf1000();
      m.setParams({ stagePercents: [400, 600, 700] });
      const x = m.freeDA(u);
      m.autosell(1, 210 * DAY);
      expect(m.freeDA(u)).to.equal(left(x, 250n));
      m.rebuy(1, 211 * DAY);
      m.buy(1, 211 * DAY, usd(30));
      expect(u.batches[1].percents).to.deep.equal([400, 600, 700, 1000]);
    });

    it("a late backend: the user's own action runs the due stage first", function () {
      const { m, u } = batchOf1000();
      const x = m.freeDA(u);
      m.sell(1, 215 * DAY, usd(1));
      expect(m.freeDA(u)).to.equal(left(x, 250n) - usd(1));
    });
  });

  describe("Claim deadline", function () {
    function subscribedBatch(claimDays?: number) {
      const m = newModel();
      m.seedPool(usd(1_000_000_000), usd(1_000_000_000));
      if (claimDays) m.setParams({ claimDays });
      const u = m.addUser(1, QUANTUM, usd(20_000), { incomeLimit: usd(1_000_000) });
      m.enable(1, at2207(0), usd(3300));
      ticks(m, SLOT_2200, 1, LAST);
      return { m, u };
    }

    it("never claimed: the stage share burns for the node, the rest can be claimed later", function () {
      const { m, u } = subscribedBatch();
      const unclaimed = u.unclaimed;
      const free = m.freeDA(u); // day 0 was bought by enabling
      const income = u.incomeLimit;
      const price = m.price();
      m.autosell(1, 210 * DAY);
      const burned = unclaimed - left(unclaimed, 250n);
      expect(u.unclaimed).to.equal(unclaimed - burned);
      expect(m.s.node).to.equal((((burned * price) / E18) * 80n) / 100n); // the auto sale fee 20%
      const soldFree = free - left(free, 250n);
      near(income - u.incomeLimit, soldFree / 10n); // only the claimed part cuts the income limit
      m.claim(1, 250 * DAY);
      expect(u.unclaimed).to.equal(0n);
      const rest = m.freeDA(u);
      m.autosell(1, 300 * DAY);
      expect(m.freeDA(u)).to.equal(left(rest, 400n));
    });

    it("before the deadline the stage takes unclaimed DA like claimed ones", function () {
      const { m, u } = subscribedBatch(200); // deadline on day 290
      const all = m.freeDA(u) + u.unclaimed;
      m.autosell(1, 210 * DAY);
      expect(u.unclaimed).to.equal(0n);
      expect(m.s.node).to.equal(0n);
      expect(m.freeDA(u)).to.equal(left(all, 250n));
    });
  });

  describe("Loans", function () {
    function holder(balance = usd(20_000)) {
      const m = newModel();
      m.seedPool(usd(1_000_000_000), usd(1_000_000_000));
      const u = m.addUser(1, QUANTUM, balance, { incomeLimit: usd(5000) });
      m.buy(1, 0, usd(36));
      m.buy(1, 40 * DAY, usd(1200));
      return { m, u };
    }

    it("1 000 DA at rate 1: loan 800, fee 15% = 120 to the node, 680 to the balance; repaying 200 frees 250 DA", function () {
      const { m, u } = holder();
      const balance = u.balance;
      m.loan(1, 41 * DAY, 0, usd(1000));
      const b = u.batches[0];
      near(b.debt, usd(800));
      near(m.s.node, usd(120));
      near(u.balance - balance, usd(680));
      expect(u.incomeLimit).to.equal(usd(5000)); // the loan does not touch the income limit
      m.repay(1, 42 * DAY, 0, usd(200));
      near(b.collateral, usd(750));
      near(b.debt, usd(600));
    });

    it("LTV 70% and fee 25%: loan 700, fee 175, 525 to the balance", function () {
      const { m, u } = holder();
      m.setParams({ ltv: 700, loanFee: 250 });
      const balance = u.balance;
      m.loan(1, 41 * DAY, 0, usd(1000));
      near(u.batches[0].debt, usd(700));
      near(m.s.node, usd(175));
      near(u.balance - balance, usd(525));
    });

    it("minimum collateral, once in 7 days, not right before a stage", function () {
      const { m } = holder();
      reverts(() => m.loan(1, 41 * DAY, 0, usd(99)), "CollateralTooSmall");
      m.loan(1, 41 * DAY, 0, usd(100));
      reverts(() => m.loan(1, 47 * DAY, 0, usd(100)), "LoanTooEarly");
      m.loan(1, 48 * DAY, 0, usd(100));
      reverts(() => m.loan(1, 185 * DAY, 0, usd(100)), "AutoSaleSoon");
    });

    it("an unpaid loan loses the stage share of the collateral, the rate does not fall", function () {
      const { m, u } = holder();
      m.loan(1, 41 * DAY, 0, usd(1000));
      const b = u.batches[0];
      const [collateral, debt, price] = [b.collateral, b.debt, m.price()];
      m.autosell(1, 210 * DAY);
      expect(b.collateral).to.equal(left(collateral, 250n));
      expect(b.debt).to.equal(left(debt, 250n));
      expect(m.price() >= price).to.be.true;
    });
  });

  describe("Node", function () {
    it("5% every 3 days, at most 20% of the pool money per transfer", function () {
      const m = newModel();
      m.seedPool(usd(3000), usd(3000));
      m.tranche(0, usd(20_000));
      m.setParams({ topUpPercent: 50, topUpDays: 3 });
      m.nodeTopUp(DAY); // 1 000 wanted, 600 fit
      expect(m.s.node).to.equal(usd(19_400));
      expect(m.s.liquidity).to.equal(usd(3600));
      reverts(() => m.nodeTopUp(3 * DAY), "EarlyToTopUp");
      m.nodeTopUp(4 * DAY);
      expect(m.s.liquidity).to.equal(usd(4320)); // min(970, 720)
      m.multisigTopUp(4 * DAY, usd(10_000)); // no cap
      expect(m.s.liquidity).to.equal(usd(14_320));
      expect(m.s.supply).to.equal(usd(3000));
    });
  });

  describe("Random runs", function () {
    it("invariants hold", function () {
      this.timeout(300_000);
      for (let seed = 1; seed <= 3; seed++) {
        const s = runFuzz(seed, { users: 40, days: 520 });
        expect(s.slotDays).to.be.greaterThan(500);
        expect(s.catchUpDays).to.be.greaterThan(0);
        const actions = ["buy", "enable", "buy day", "top-up", "withdraw", "cancel", "upgrade", "rebuy", "sell"];
        for (const action of [...actions, "loan", "repay", "autosell", "node top-up"])
          expect(s.ok[action] ?? 0, `${action} never succeeded, seed ${seed}`).to.be.greaterThan(0);
        for (const event of ["stage", "unclaimed burned", "collateral burned", "sale over the income limit"])
          expect(s.model.s.counts[event] ?? 0, `no ${event}, seed ${seed}`).to.be.greaterThan(0);
        expect(s.reverts["buy partial: WholeDayOnly"] ?? 0).to.be.greaterThan(0);
      }
    });
  });
});
