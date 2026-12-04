// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ABDKMath64x64} from "abdk-libraries-solidity/ABDKMath64x64.sol";
import {ITokenReserveV2} from "../interfaces/ITokenReserveV2.sol";
import {LibDaStorage} from "./LibDaStorage.sol";
import {LibDaLimit} from "./LibDaLimit.sol";
import {LibDaSettlement} from "./LibDaSettlement.sol";
import {LibDaBatch} from "./LibDaBatch.sol";

/// @title LibDaSubscription
/// @notice Autobuy by slots: one shared purchase per slot and day at the average price. A user's DA come from the
/// slot's running "DA per 1 USDT" and the user's schedule; processing a slot does no per-user work.
/// @dev External library over TokenReserveV2 storage: no calls out, no block time; the caller passes the time and
/// the purchase fee (per mille).
library LibDaSubscription {
    using LibDaLimit for LibDaStorage.User;

    /// @notice Processes the due days of slot `k` in order, at most `maxBusy` days with purchases.
    /// @return False if due days with purchases are left
    function process(LibDaStorage.TokenReserveV2Storage storage d, uint256 k, uint256 timestamp, uint256 maxBusy, uint256 fee) external returns (bool) {
        return _process(d, k, timestamp, maxBusy, fee);
    }

    /// @notice First step of a user action: catches up the user's slot (subscribed or `force`), settles, unschedules.
    /// @dev Reverts with SlotLagging when the slot has more due days with purchases than `maxCatchUpDays`.
    function prepare(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, uint256 timestamp, bool force, uint256 fee) external {
        LibDaStorage.User storage u = d.users[id];
        (uint256 spent, ) = LibDaSettlement.pending(d, u);
        if ((force || (u.subOn && u.budget > spent)) && u.hasSlot && !_process(d, u.slot, timestamp, d.maxCatchUpDays, fee))
            revert ITokenReserveV2.SlotLagging();
        LibDaSettlement.settle(d, id, u);
        _unschedule(d, u);
    }

    /// @notice First step of withdraw and cancel: settles the processed part and unschedules, without a slot catch-up.
    /// @dev Buys nothing and ignores slot lag; due but unprocessed days leave the slot with the rest of the schedule.
    function release(LibDaStorage.TokenReserveV2Storage storage d, uint64 id) external {
        LibDaStorage.User storage u = d.users[id];
        LibDaSettlement.settle(d, id, u);
        _unschedule(d, u);
    }

    /// @notice Places the schedule from the slot's first unprocessed day up to the last day before the NFT term ends.
    function place(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, uint256 expiry) external {
        _place(d, d.users[id], expiry);
    }

    /// @notice Adds a claimed promo bonus to the limit after the caller's checks and `prepare`; places the schedule.
    /// @dev Before the last window day the unopened rest opens evenly up to it; from that day the bonus opens at once.
    /// Before the first purchase the bonus only raises the limit.
    /// @return buyNow The bonus is to be bought from the budget now; the caller buys it, then places the schedule
    function takePromo(
        LibDaStorage.TokenReserveV2Storage storage d,
        uint64 id,
        uint256 bonus,
        uint256 today,
        uint256 expiry
    ) external returns (bool buyNow) {
        LibDaStorage.User storage u = d.users[id];
        u.promoClaimed = true;
        if (u.day0 != LibDaStorage.NONE) {
            uint256 k = today - u.day0;
            uint256 last = LibDaStorage.last();
            if (k < last) {
                u.promoDay = uint32(k);
                u.promoOpened = uint128(u.opened(today));
                u.limit += uint128(bonus);
                u.promoStep = uint128((u.limit - u.promoOpened) / (last - k));
            } else {
                u.limit += uint128(bonus);
                buyNow = u.subOn;
            }
        } else u.limit += uint128(bonus);
        if (!buyNow) _place(d, u, expiry);
    }

    /// @notice Returns what the user can buy today as the next action sees it, unsettled slot purchases counted.
    /// @dev `fresh`: the NFT limit if the next action starts a new cycle. `dayBought`: a manual purchase today reverts.
    function availability(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, uint256 today, uint256 fresh, bool active)
        external
        view
        returns (uint256 available, uint256 opened, bool dayBought)
    {
        LibDaStorage.User storage u = d.users[id];
        uint256 window = LibDaStorage.window();
        if (!u.started || u.limitPending) {
            uint256 step = fresh / window;
            // pending new limit with the subscription on: the next action buys day 0 from the budget (_startNewLimit),
            // a manual purchase gets only what the budget leaves of it
            if (u.limitPending && u.subOn && active) {
                (uint256 slotSpent, ) = LibDaSettlement.pending(d, u);
                uint256 budget = u.budget > slotSpent ? u.budget - slotSpent : 0;
                if (budget >= step) return (0, step, true);
                return (step - budget, step, false);
            }
            return (step, step, false);
        }
        if (u.day0 == LibDaStorage.NONE) return (u.limit / window, u.limit / window, false);
        opened = u.opened(today);
        if (LibDaBatch.closed(u, today)) return (0, opened, false);
        (uint256 spent, ) = LibDaSettlement.pending(d, u);
        uint256 bought = u.bought + spent;
        available = opened > bought ? opened - bought : 0;
        dayBought =
            u.subOn &&
            u.budget > spent &&
            ((u.coveredDay != LibDaStorage.NONE && u.coveredDay >= today) || d.slots[u.slot].next > today);
    }

    /// @notice Returns the USDT spent and the DA bought by the processed, not settled part of the user's schedule.
    function pending(LibDaStorage.TokenReserveV2Storage storage d, uint64 id) external view returns (uint256 spent, uint256 share) {
        return LibDaSettlement.pending(d, d.users[id]);
    }

    // ------------------------------------------------------------------ internals

    /// @dev DA minted for `amount`: supply x ((liquidity + amount) / liquidity)^((1000 - fee) / 1000) - supply.
    function _averageMint(LibDaStorage.TokenReserveV2Storage storage d, uint256 amount, uint256 fee) private view returns (uint256) {
        int128 ratio = ABDKMath64x64.divu(d.liquidity + amount, d.liquidity);
        int128 share = ABDKMath64x64.divu(LibDaStorage.PERMILLE - fee, LibDaStorage.PERMILLE);
        int128 power = ABDKMath64x64.exp_2(ABDKMath64x64.mul(ABDKMath64x64.log_2(ratio), share));
        return ABDKMath64x64.mulu(power, d.supply) - d.supply;
    }

    function _process(LibDaStorage.TokenReserveV2Storage storage d, uint256 k, uint256 timestamp, uint256 maxBusy, uint256 fee) private returns (bool) {
        LibDaStorage.Slot memory sl = d.slots[k];
        uint256 offset = k * LibDaStorage.slotSeconds();
        if (timestamp < offset) return true;
        uint256 lastDue = (timestamp - offset) / LibDaStorage.day();
        uint256 busy;
        uint256 day = sl.next;
        while (day <= lastDue) {
            if (sl.rate == 0 && day > sl.pendingUntil) {
                day = lastDue + 1; // nothing scheduled any more
                break;
            }
            int256 change = d.delta[k][day];
            uint256 rate = uint256(int256(uint256(sl.rate)) + change);
            if (rate > 0) {
                if (busy == maxBusy) {
                    sl.next = uint32(day);
                    d.slots[k] = sl;
                    return false;
                }
                busy++;
                uint256 inc = (_averageMint(d, rate, fee) * LibDaStorage.E18) / rate;
                // rounded up: a share is floored over a whole period, the sum of shares never passes the minted
                uint256 da = (rate * inc + LibDaStorage.E18 - 1) / LibDaStorage.E18;
                // reverts past MAX_MINTED: the slot stops until the cap is raised by an upgrade
                if (d.minted + da > LibDaStorage.MAX_MINTED) revert ITokenReserveV2.NotEnoughSupply();
                d.minted += da;
                d.reserved -= rate;
                d.liquidity += rate;
                d.supply += da;
                d.held += da;
                sl.acc += uint96(inc);
                d.accInc[k][day] = (uint256(sl.acc) << 128) | inc;
                emit ITokenReserveV2.SlotBought(k, day, rate, inc, da);
            }
            if (change != 0) delete d.delta[k][day];
            sl.rate = uint96(rate);
            day++;
        }
        sl.next = uint32(day);
        d.slots[k] = sl;
        return true;
    }

    /// @dev Takes the unprocessed part of the schedule off the slot.
    function _unschedule(LibDaStorage.TokenReserveV2Storage storage d, LibDaStorage.User storage u) private {
        if (!u.hasSlot || u.s > u.e) return;
        _pieces(d, u, d.slots[u.slot].next, false);
        u.s = 1;
        u.e = 0;
    }

    /// @dev Adds or removes the schedule's pieces (f, q, r) as slot deltas from `floorDay` on.
    function _pieces(LibDaStorage.TokenReserveV2Storage storage d, LibDaStorage.User storage u, uint256 floorDay, bool add) private {
        uint256 k = u.slot;
        _apply(d, k, u.s, u.s, u.f, floorDay, add);
        if (u.e > u.s) {
            _apply(d, k, uint256(u.s) + 1, uint256(u.e) - 1, u.q, floorDay, add);
            _apply(d, k, u.e, u.e, u.r, floorDay, add);
        }
    }

    /// @dev A daily `amount` over days [from, to] of slot `k` as two deltas, cut below `floorDay`.
    function _apply(LibDaStorage.TokenReserveV2Storage storage d, uint256 k, uint256 from, uint256 to, uint256 amount, uint256 floorDay, bool add) private {
        if (amount == 0 || to < from || to < floorDay) return;
        if (from < floorDay) from = floorDay;
        int256 a = add ? int256(amount) : -int256(amount);
        d.delta[k][from] += a;
        d.delta[k][to + 1] -= a;
    }

    /// @dev Schedules daily steps from the slot's first unprocessed day to the window end, budget end or NFT expiry.
    function _place(LibDaStorage.TokenReserveV2Storage storage d, LibDaStorage.User storage u, uint256 expiry) private {
        if (!u.hasSlot) return;
        LibDaStorage.Slot storage sl = d.slots[u.slot];
        uint256 s = sl.next;
        u.from = uint32(s);
        u.s = 1;
        u.e = 0;
        if (!u.subOn || u.budget == 0 || u.day0 == LibDaStorage.NONE || u.bought == u.limit) return;
        uint256 w = uint256(u.day0) + LibDaStorage.last();
        uint256 offset = uint256(u.slot) * LibDaStorage.slotSeconds();
        if (expiry <= offset) return;
        // last day whose slot time, offset + d * day, comes before expiry
        uint256 last = (expiry - 1 - offset) / LibDaStorage.day();
        if (last < w) w = last;
        if (s > w) return;
        uint256 f = s == u.coveredDay ? 0 : u.stepOf(s);
        uint256 b = u.budget;
        uint256 q;
        uint256 e;
        uint256 r;
        if (f >= b) {
            f = b;
            e = s;
        } else {
            b -= f;
            q = s < w ? u.stepOf(s + 1) : 0; // the same for days s+1 .. w-1
            uint256 n = w > s + 1 ? w - s - 1 : 0;
            if (n > 0 && q * n >= b) {
                uint256 full = b / q;
                uint256 rest = b % q;
                (e, r) = rest > 0 ? (s + full + 1, rest) : (s + full, q);
            } else if (s == w) e = s;
            else {
                b -= q * n;
                e = w;
                r = u.stepOf(w);
                if (r > b) r = b;
            }
        }
        u.s = uint32(s);
        u.e = uint32(e);
        u.f = uint128(f);
        u.q = uint128(q);
        u.r = uint128(r);
        if (e + 1 > sl.pendingUntil) sl.pendingUntil = uint32(e + 1);
        _pieces(d, u, s, true);
    }
}
