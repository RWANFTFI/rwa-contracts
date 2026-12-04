// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDaStorage} from "./LibDaStorage.sol";

/// @title LibDaLimit
/// @notice The limit of a cycle and its daily opening over the window.
/// @dev Internal functions, used by TokenReserveV2 and LibDaSubscription.
library LibDaLimit {
    /// @dev Resets the cycle to a new limit; the slot is kept only with `keepSlot`.
    function startCycle(LibDaStorage.User storage u, uint256 limit, bool keepSlot) internal {
        u.limit = uint128(limit);
        u.day0 = LibDaStorage.NONE;
        if (!keepSlot) u.hasSlot = false;
        u.step = 0;
        u.bought = 0;
        u.promoClaimed = false;
        u.promoDay = LibDaStorage.NONE;
        u.promoOpened = 0;
        u.promoStep = 0;
        u.coveredDay = LibDaStorage.NONE;
    }

    /// @dev The first purchase of a cycle opens its window; a new slot is the time of day of that purchase.
    function firstPurchase(LibDaStorage.User storage u, uint256 timestamp) internal {
        if (u.day0 != LibDaStorage.NONE) return;
        uint256 day = LibDaStorage.day();
        u.day0 = uint32(timestamp / day);
        if (!u.hasSlot) {
            u.slot = uint8((timestamp % day) / LibDaStorage.slotSeconds());
            u.hasSlot = true;
        }
        u.step = u.limit / uint128(LibDaStorage.window());
    }

    /// @dev Limit opened by `day`: a step a window day, after a promo claim the promo step, all of it on the last day.
    function opened(LibDaStorage.User storage u, uint256 day) internal view returns (uint256) {
        if (u.day0 == LibDaStorage.NONE || day < u.day0) return 0;
        uint256 k = day - u.day0;
        if (k >= LibDaStorage.last()) return u.limit;
        if (u.promoDay != LibDaStorage.NONE && k > u.promoDay) return u.promoOpened + u.promoStep * (k - u.promoDay);
        return u.step * (k + 1);
    }

    /// @dev Limit opened on `day` itself.
    function stepOf(LibDaStorage.User storage u, uint256 day) internal view returns (uint256) {
        return opened(u, day) - (day == 0 ? 0 : opened(u, day - 1));
    }

    /// @dev Opened by `day` less bought; needs a settled user.
    function available(LibDaStorage.User storage u, uint256 day) internal view returns (uint256) {
        return opened(u, day) - u.bought;
    }
}
