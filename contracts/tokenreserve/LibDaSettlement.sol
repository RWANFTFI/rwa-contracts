// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ITokenReserveV2} from "../interfaces/ITokenReserveV2.sol";
import {LibDaStorage} from "./LibDaStorage.sol";

/// @title LibDaSettlement
/// @notice Settlement of the processed part of a user's slot schedule.
/// @dev Internal functions. Settled DA go to `unclaimed` and stay in `held` until claimed, or burned by a stage.
library LibDaSettlement {
    /// @dev USDT spent and DA bought by the processed, not settled part of the schedule.
    function pending(LibDaStorage.TokenReserveV2Storage storage d, LibDaStorage.User storage u) internal view returns (uint256 spent, uint256 share) {
        if (!u.hasSlot || u.s > u.e) return (0, 0);
        uint256 k = u.slot;
        uint256 next = d.slots[k].next;
        if (next == 0) return (0, 0);
        uint256 a = u.from;
        uint256 b = next - 1 < u.e ? next - 1 : u.e;
        if (a > b) return (0, 0);
        uint256 s = u.s;
        uint256 e = u.e;
        if (a <= s && s <= b && u.f > 0) {
            spent += u.f;
            share += u.f * _incOf(d, k, s);
        }
        if (e > s) {
            uint256 m0 = a > s + 1 ? a : s + 1;
            uint256 m1 = b < e - 1 ? b : e - 1;
            if (m0 <= m1 && u.q > 0) {
                spent += u.q * (m1 - m0 + 1);
                share += u.q * (_accOf(d, k, m1) - (_accOf(d, k, m0) - _incOf(d, k, m0)));
            }
            if (a <= e && e <= b && u.r > 0) {
                spent += u.r;
                share += u.r * _incOf(d, k, e);
            }
        }
        share /= LibDaStorage.E18;
    }

    /// @dev Moves the processed part to the user: the spent amount from the budget to `bought`, the DA to `unclaimed`.
    function settle(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, LibDaStorage.User storage u) internal {
        (uint256 spent, uint256 share) = pending(d, u);
        if (u.hasSlot) {
            uint256 next = d.slots[u.slot].next;
            if (u.from < next) u.from = uint32(next);
        }
        if (spent == 0 && share == 0) return;
        u.bought += uint128(spent);
        u.budget -= uint128(spent);
        u.unclaimed += uint96(share);
        if (u.budget == 0) u.subOn = false;
        emit ITokenReserveV2.Settled(id, spent, share);
    }

    function _incOf(LibDaStorage.TokenReserveV2Storage storage d, uint256 k, uint256 day) private view returns (uint256) {
        return uint128(d.accInc[k][day]);
    }

    function _accOf(LibDaStorage.TokenReserveV2Storage storage d, uint256 k, uint256 day) private view returns (uint256) {
        return d.accInc[k][day] >> 128;
    }
}
