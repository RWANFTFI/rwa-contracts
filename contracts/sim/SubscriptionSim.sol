// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ABDKMath64x64} from "abdk-libraries-solidity/ABDKMath64x64.sol";

// Prototype of the DA v2 autobuy subscription (docs/DAv2-plan.md section 3), not production code. One shared purchase
// per slot and day at the average rate; a user's DA come from the slot's running "DA per 1 USDT" and the user's own
// schedule, the slot call does no per-user work. Limit, opening and promo as in the reference model
// scripts/sim/dav2/model.ts; batches, auto-sell, loans and the income limit are not here.
// test/DAv2Prototype.ts replays random runs of the reference against it, scripts/sim/subscriptionGas.ts measures gas.
// Time comes as an argument, so replays need no block time travel.
contract SubscriptionSim {
    uint256 private constant E18 = 1e18;
    uint256 private constant DAY = 1 days;
    uint256 private constant SLOT_SECONDS = 10 minutes;
    uint256 private constant LAST = 89; // window day that opens the rest of the limit
    uint32 private constant NONE = type(uint32).max;

    error LevelTooLow();
    error ZeroAmount();
    error DayAlreadyBought();
    error WholeDayOnly();
    error SubscriptionOff();
    error AboveAvailable();
    error AboveBudget();
    error NotEnoughBalance();
    error AlreadyOn();
    error NothingToCancel();
    error NoPromo();
    error PromoClaimed();
    error NothingToClaim();
    error AboveBalance();
    error NotAnUpgrade();
    error GiftNFT();
    error SlotLagging();

    event SlotBought(uint256 indexed slot, uint256 day, uint256 total, uint256 inc, uint256 minted);

    struct Slot {
        uint96 rate; // sum of the daily amounts on the last processed day
        uint96 acc; // running DA per 1 USDT of the daily amount, 18 decimals
        uint32 next; // first unprocessed day
        uint32 pendingUntil; // no deltas after this day
    }

    /// Schedule as placed: day s buys f, days s+1 .. e-1 buy q, day e buys r (when e > s); empty when s > e.
    struct User {
        uint128 limit;
        uint128 bought; // at the last settle
        uint128 step;
        uint128 promoOpened;
        uint128 promoStep;
        uint128 budget; // at the last settle
        uint128 f;
        uint128 q;
        uint128 r;
        uint128 balance; // USDT in the diamond
        uint128 da; // claimed DA
        uint32 day0;
        uint32 promoDay;
        uint32 coveredDay; // day already bought outside the slot
        uint32 s;
        uint32 e;
        uint32 from; // first day not settled
        uint8 slot;
        uint8 level;
        bool hasSlot;
        bool subOn;
        bool gift;
        bool promoClaimed;
    }

    struct Promo {
        uint8 level;
        uint128 bonus;
        uint64 start;
        uint64 end;
    }

    uint256 public immutable maxCatchUpDays;
    uint256 public immutable manualMinLevel;
    uint256 public immutable autoMinLevel;
    uint256 public liquidity = E18;
    uint256 public supply = E18;
    uint256 public held; // DA minted for subscribers and not claimed yet
    mapping(uint256 => Slot) public slots;
    mapping(uint256 => mapping(uint256 => int256)) public delta;
    mapping(uint256 => mapping(uint256 => uint256)) private accInc; // slot => day => acc << 128 | inc
    mapping(uint256 => User) private users;
    Promo[] private promos;

    constructor(uint256 maxCatchUp, uint256 manualMin, uint256 autoMin) {
        maxCatchUpDays = maxCatchUp;
        manualMinLevel = manualMin;
        autoMinLevel = autoMin;
    }

    // ------------------------------------------------------------------ setup and views

    function addUser(uint256 id, uint8 level, bool gift, uint128 nftPrice, uint16 multiplier, uint128 balance) external {
        User storage u = users[id];
        u.level = level;
        u.gift = gift;
        u.balance = balance;
        _startCycle(u, nftPrice, multiplier, false);
    }

    function addPromo(uint8 level, uint128 bonus, uint64 start, uint64 end) external {
        promos.push(Promo(level, bonus, start, end));
    }

    function price() public view returns (uint256) {
        return (liquidity * E18) / supply;
    }

    /// state as if settled now
    function userView(uint256 id)
        external
        view
        returns (uint256 bought, uint256 budget, uint256 da, uint256 unclaimed, uint256 balance, uint256 limit, uint256 day0, uint256 slot, bool subOn)
    {
        User storage u = users[id];
        (uint256 spent, uint256 share) = _pending(u);
        bought = u.bought + spent;
        budget = u.budget - spent;
        da = u.da;
        unclaimed = share;
        balance = u.balance;
        limit = u.limit;
        day0 = u.day0;
        slot = u.hasSlot ? u.slot : NONE;
        subOn = u.subOn && budget > 0;
    }

    // ------------------------------------------------------------------ backend

    function tick(uint256 k, uint256 t) external {
        _process(k, t, maxCatchUpDays);
    }

    // ------------------------------------------------------------------ user actions

    function buy(uint256 id, uint256 t, uint256 amount, bool fromBudget) external {
        User storage u = users[id];
        if (u.gift || u.level < manualMinLevel) revert LevelTooLow();
        if (amount == 0) revert ZeroAmount();
        _prepare(u, t);
        uint256 today = t / DAY;
        if (u.subOn) {
            if ((u.coveredDay != NONE && u.coveredDay >= today) || slots[u.slot].next > today) revert DayAlreadyBought();
            uint256 day = _available(u, today);
            if (day == 0 || amount != day) revert WholeDayOnly();
            _pay(u, amount, fromBudget);
            u.coveredDay = uint32(today);
        } else {
            if (fromBudget) revert SubscriptionOff();
            _firstPurchase(u, t);
            if (amount > _available(u, today)) revert AboveAvailable();
            _pay(u, amount, false);
        }
        _buyNow(u, amount);
        _place(u);
    }

    function enable(uint256 id, uint256 t, uint256 amount) external {
        _enable(users[id], t, amount);
    }

    function topUp(uint256 id, uint256 t, uint256 amount) external {
        User storage u = users[id];
        if (amount == 0) revert ZeroAmount();
        _prepare(u, t);
        if (!u.subOn) return _enable(u, t, amount);
        _takeBalance(u, amount);
        u.budget += uint128(amount);
        _place(u);
    }

    function withdraw(uint256 id, uint256, uint256 amount) external {
        User storage u = users[id];
        _release(u);
        if (amount == 0 || amount > u.budget) revert AboveBudget();
        u.budget -= uint128(amount);
        u.balance += uint128(amount);
        if (u.budget == 0) u.subOn = false;
        _place(u);
    }

    function cancel(uint256 id, uint256) external {
        User storage u = users[id];
        _release(u);
        if (u.budget == 0) revert NothingToCancel();
        u.balance += u.budget;
        u.budget = 0;
        u.subOn = false;
    }

    function claimPromo(uint256 id, uint256 t) external {
        User storage u = users[id];
        uint256 bonus = _activePromo(u.level, t);
        if (u.gift || bonus == 0) revert NoPromo();
        if (u.promoClaimed) revert PromoClaimed();
        _prepare(u, t);
        uint256 today = t / DAY;
        u.promoClaimed = true;
        if (u.day0 != NONE) {
            uint256 k = today - u.day0;
            if (k < LAST) {
                u.promoDay = uint32(k);
                u.promoOpened = uint128(_opened(u, today));
                u.limit += uint128(bonus);
                u.promoStep = uint128((u.limit - u.promoOpened) / (LAST - k));
            } else {
                u.limit += uint128(bonus); // the bonus is available at once
                if (u.subOn) _buyFromBudget(u, today);
            }
        } else u.limit += uint128(bonus); // the step at the first purchase counts from the new limit
        _place(u);
    }

    function claim(uint256 id, uint256) external {
        User storage u = users[id];
        (, uint256 share) = _pending(u);
        if (share == 0) revert NothingToClaim();
        _settle(u);
    }

    function sell(uint256 id, uint256, uint256 amount) external {
        User storage u = users[id];
        _settle(u);
        if (amount == 0 || amount > u.da) revert AboveBalance();
        uint256 payout = (((amount * price()) / E18) * 85) / 100;
        u.da -= uint128(amount);
        u.balance += uint128(payout);
        liquidity -= payout;
        supply -= amount;
    }

    function upgrade(uint256 id, uint256 t, uint8 level, uint128 newPrice, uint16 multiplier) external {
        User storage u = users[id];
        if (level <= u.level && !u.gift) revert NotAnUpgrade();
        u.level = level;
        u.gift = false;
        _newLimit(u, t, newPrice, multiplier);
    }

    function rebuy(uint256 id, uint256 t, uint128 newPrice, uint16 multiplier) external {
        User storage u = users[id];
        if (u.gift) revert GiftNFT();
        _newLimit(u, t, newPrice, multiplier);
    }

    // ------------------------------------------------------------------ internals: limit

    function _startCycle(User storage u, uint128 newPrice, uint16 multiplier, bool keepSlot) private {
        u.limit = uint128((uint256(newPrice) * multiplier) / 100);
        u.day0 = NONE;
        if (!keepSlot) u.hasSlot = false;
        u.step = 0;
        u.bought = 0;
        u.promoClaimed = false;
        u.promoDay = NONE;
        u.promoOpened = 0;
        u.promoStep = 0;
        u.coveredDay = NONE;
    }

    function _firstPurchase(User storage u, uint256 t) private {
        if (u.day0 != NONE) return;
        u.day0 = uint32(t / DAY);
        if (!u.hasSlot) {
            u.slot = uint8((t % DAY) / SLOT_SECONDS);
            u.hasSlot = true;
        }
        u.step = u.limit / 90;
    }

    function _opened(User storage u, uint256 day) private view returns (uint256) {
        if (u.day0 == NONE || day < u.day0) return 0;
        uint256 k = day - u.day0;
        if (k >= LAST) return u.limit;
        if (u.promoDay != NONE && k > u.promoDay) return u.promoOpened + u.promoStep * (k - u.promoDay);
        return u.step * (k + 1);
    }

    function _stepOf(User storage u, uint256 day) private view returns (uint256) {
        return _opened(u, day) - (day == 0 ? 0 : _opened(u, day - 1));
    }

    /// needs a settled user
    function _available(User storage u, uint256 day) private view returns (uint256) {
        return _opened(u, day) - u.bought;
    }

    function _activePromo(uint256 level, uint256 t) private view returns (uint256) {
        for (uint256 i; i < promos.length; i++) {
            Promo storage p = promos[i];
            if (p.level == level && p.start <= t && t < p.end) return p.bonus;
        }
        return 0;
    }

    function _newLimit(User storage u, uint256 t, uint128 newPrice, uint16 multiplier) private {
        _prepare(u, t);
        _startCycle(u, newPrice, multiplier, u.subOn);
        if (u.subOn) {
            _firstPurchase(u, t);
            _buyFromBudget(u, t / DAY); // the first purchase of the new limit in the same transaction
        }
        _place(u);
    }

    // ------------------------------------------------------------------ internals: money

    function _takeBalance(User storage u, uint256 amount) private {
        if (amount > u.balance) revert NotEnoughBalance();
        u.balance -= uint128(amount);
    }

    function _pay(User storage u, uint256 amount, bool fromBudget) private {
        if (!fromBudget) return _takeBalance(u, amount);
        if (amount > u.budget) revert AboveBudget();
        u.budget -= uint128(amount);
        if (u.budget == 0) u.subOn = false;
    }

    function _buyNow(User storage u, uint256 amount) private {
        uint256 minted = (amount * 9 * supply) / (10 * liquidity);
        liquidity += amount;
        supply += minted;
        u.bought += uint128(amount);
        u.da += uint128(minted);
    }

    function _buyFromBudget(User storage u, uint256 today) private {
        uint256 amount = _available(u, today);
        if (amount > u.budget) amount = u.budget;
        u.coveredDay = uint32(today);
        if (amount > 0) {
            u.budget -= uint128(amount);
            _buyNow(u, amount);
        }
        if (u.budget == 0) u.subOn = false;
    }

    /// DA after = DA before x ((liquidity + T) / liquidity)^0.9
    function _averageMint(uint256 amount) private view returns (uint256) {
        int128 ratio = ABDKMath64x64.divu(liquidity + amount, liquidity);
        int128 power = ABDKMath64x64.exp_2(ABDKMath64x64.mul(ABDKMath64x64.log_2(ratio), ABDKMath64x64.divu(9, 10)));
        return ABDKMath64x64.mulu(power, supply) - supply;
    }

    // ------------------------------------------------------------------ internals: subscription

    function _enable(User storage u, uint256 t, uint256 amount) private {
        if (u.gift || u.level < autoMinLevel) revert LevelTooLow();
        (uint256 spent, ) = _pending(u);
        if (u.subOn && u.budget > spent) revert AlreadyOn();
        if (amount == 0) revert ZeroAmount();
        _takeBalance(u, amount);
        u.budget += uint128(amount);
        _firstPurchase(u, t);
        _catchUp(u, t); // the subscription is not on yet, the catch-up does not buy for the user
        _settle(u);
        _unschedule(u);
        u.subOn = true;
        _buyFromBudget(u, t / DAY);
        _place(u);
    }

    /// first step of a user action: catch up the slot if subscribed, claim, take the schedule off
    function _prepare(User storage u, uint256 t) private {
        (uint256 spent, ) = _pending(u);
        if (u.subOn && u.budget > spent) _catchUp(u, t);
        _settle(u);
        _unschedule(u);
    }

    /// first step of taking money out of the budget (Denis 24.11.2026): no catch-up, nothing is bought; the due days not
    /// processed yet go off the slot with the rest of the schedule
    function _release(User storage u) private {
        _settle(u);
        _unschedule(u);
    }

    function _catchUp(User storage u, uint256 t) private {
        if (u.hasSlot && !_process(u.slot, t, maxCatchUpDays)) revert SlotLagging();
    }

    /// processes due days in order, at most maxBusy days with purchases; false if such days are left
    function _process(uint256 k, uint256 t, uint256 maxBusy) private returns (bool) {
        Slot memory sl = slots[k];
        if (t < k * SLOT_SECONDS) return true;
        uint256 lastDue = (t - k * SLOT_SECONDS) / DAY;
        uint256 busy;
        uint256 d = sl.next;
        while (d <= lastDue) {
            if (sl.rate == 0 && d > sl.pendingUntil) {
                d = lastDue + 1; // nothing scheduled any more
                break;
            }
            int256 change = delta[k][d];
            uint256 rate = uint256(int256(uint256(sl.rate)) + change);
            if (rate > 0) {
                if (busy == maxBusy) {
                    sl.next = uint32(d);
                    slots[k] = sl;
                    return false;
                }
                busy++;
                uint256 inc = (_averageMint(rate) * E18) / rate;
                // rounded up: a share is floored over a whole period, the sum of shares never passes the minted
                uint256 minted = (rate * inc + E18 - 1) / E18;
                liquidity += rate;
                supply += minted;
                held += minted;
                sl.acc += uint96(inc);
                accInc[k][d] = (uint256(sl.acc) << 128) | inc;
                emit SlotBought(k, d, rate, inc, minted);
            }
            if (change != 0) delete delta[k][d];
            sl.rate = uint96(rate);
            d++;
        }
        sl.next = uint32(d);
        slots[k] = sl;
        return true;
    }

    function _incOf(uint256 k, uint256 day) private view returns (uint256) {
        return uint128(accInc[k][day]);
    }

    function _accOf(uint256 k, uint256 day) private view returns (uint256) {
        return accInc[k][day] >> 128;
    }

    /// bought and DA of the processed, not settled part of the schedule
    function _pending(User storage u) private view returns (uint256 spent, uint256 share) {
        if (!u.hasSlot || u.s > u.e) return (0, 0);
        uint256 k = u.slot;
        uint256 next = slots[k].next;
        if (next == 0) return (0, 0);
        uint256 a = u.from;
        uint256 b = next - 1 < u.e ? next - 1 : u.e;
        if (a > b) return (0, 0);
        uint256 s = u.s;
        uint256 e = u.e;
        if (a <= s && s <= b && u.f > 0) {
            spent += u.f;
            share += u.f * _incOf(k, s);
        }
        if (e > s) {
            uint256 m0 = a > s + 1 ? a : s + 1;
            uint256 m1 = b < e - 1 ? b : e - 1;
            if (m0 <= m1 && u.q > 0) {
                spent += u.q * (m1 - m0 + 1);
                share += u.q * (_accOf(k, m1) - (_accOf(k, m0) - _incOf(k, m0)));
            }
            if (a <= e && e <= b && u.r > 0) {
                spent += u.r;
                share += u.r * _incOf(k, e);
            }
        }
        share /= E18;
    }

    function _settle(User storage u) private {
        (uint256 spent, uint256 share) = _pending(u);
        if (u.hasSlot) {
            uint256 next = slots[u.slot].next;
            if (u.from < next) u.from = uint32(next);
        }
        if (spent == 0 && share == 0) return;
        u.bought += uint128(spent);
        u.budget -= uint128(spent);
        u.da += uint128(share);
        held -= share;
        if (u.budget == 0) u.subOn = false;
    }

    /// takes the unprocessed part of the schedule off the slot
    function _unschedule(User storage u) private {
        if (!u.hasSlot || u.s > u.e) return;
        _pieces(u, slots[u.slot].next, false);
        u.s = 1;
        u.e = 0;
    }

    function _pieces(User storage u, uint256 floorDay, bool add) private {
        uint256 k = u.slot;
        _apply(k, u.s, u.s, u.f, floorDay, add);
        if (u.e > u.s) {
            _apply(k, uint256(u.s) + 1, uint256(u.e) - 1, u.q, floorDay, add);
            _apply(k, u.e, u.e, u.r, floorDay, add);
        }
    }

    function _apply(uint256 k, uint256 from, uint256 to, uint256 amount, uint256 floorDay, bool add) private {
        if (amount == 0 || to < from || to < floorDay) return;
        if (from < floorDay) from = floorDay;
        int256 a = add ? int256(amount) : -int256(amount);
        delta[k][from] += a;
        delta[k][to + 1] -= a;
    }

    /// places the schedule from the first unprocessed day of the slot: the daily step until day 89 or the budget end
    function _place(User storage u) private {
        if (!u.hasSlot) return;
        Slot storage sl = slots[u.slot];
        uint256 s = sl.next;
        u.from = uint32(s);
        u.s = 1;
        u.e = 0;
        if (!u.subOn || u.budget == 0 || u.day0 == NONE || u.bought == u.limit) return;
        uint256 w = uint256(u.day0) + LAST;
        if (s > w) return;
        uint256 f = s == u.coveredDay ? 0 : _stepOf(u, s);
        uint256 b = u.budget;
        uint256 q;
        uint256 e;
        uint256 r;
        if (f >= b) {
            f = b;
            e = s;
        } else {
            b -= f;
            q = s < w ? _stepOf(u, s + 1) : 0; // the same for days s+1 .. w-1
            uint256 n = w > s + 1 ? w - s - 1 : 0;
            if (n > 0 && q * n >= b) {
                uint256 full = b / q;
                uint256 rest = b % q;
                (e, r) = rest > 0 ? (s + full + 1, rest) : (s + full, q);
            } else if (s == w) e = s;
            else {
                b -= q * n;
                e = w;
                r = _stepOf(u, w);
                if (r > b) r = b;
            }
        }
        u.s = uint32(s);
        u.e = uint32(e);
        u.f = uint128(f);
        u.q = uint128(q);
        u.r = uint128(r);
        if (e + 1 > sl.pendingUntil) sl.pendingUntil = uint32(e + 1);
        _pieces(u, s, true);
    }
}
