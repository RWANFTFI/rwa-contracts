// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDaStorage} from "./tokenreserve/LibDaStorage.sol";
import {LibDaSettlement} from "./tokenreserve/LibDaSettlement.sol";

/// @title TokenReserveV2Reader
/// @notice Views of TokenReserveV2 that need nothing from the diamond; called on the TokenReserveV2 address.
/// @dev Reached by DELEGATECALL from TokenReserveV2's fallback, so it reads that storage. Views only, no own storage,
/// no selector of TokenReserveV2 (never reached). Deployed and replaced with each TokenReserveV2 implementation.
contract TokenReserveV2Reader {
    /// @notice Returns all DA: settled ones and the ones held for subscribers.
    function supply() external view returns (uint256) {
        return _d().supply;
    }

    /// @notice Returns DA minted over all time.
    function minted() external view returns (uint256) {
        return _d().minted;
    }

    /// @notice Returns DA bought by slots and not claimed yet.
    function held() external view returns (uint256) {
        return _d().held;
    }

    /// @notice Returns the autobuy budgets: USDT on the pool address, not in the pool money.
    function reserved() external view returns (uint256) {
        return _d().reserved;
    }

    /// @notice Returns whether the manual purchase is open.
    function buyOpen() external view returns (bool) {
        return _d().buyOpen;
    }

    /// @notice Returns whether the autobuy is open.
    function autobuyOpen() external view returns (bool) {
        return _d().autobuyOpen;
    }

    /// @notice Returns the limit multiplier, percent of the NFT price.
    function multiplier() external view returns (uint256) {
        return _d().multiplier;
    }

    /// @notice Returns the max days with purchases one call processes in a slot.
    function maxCatchUpDays() external view returns (uint256) {
        return _d().maxCatchUpDays;
    }

    /// @notice Returns the DA durations: the day, the window, the stage days, the loan interval and cutoff.
    function timing() external view returns (LibDaStorage.Timing memory) {
        return _d().timing;
    }

    /// @notice Returns USDT, the diamond and the node.
    function contracts() external view returns (address payment, address diamond, address node) {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        return (d.payment, d.diamond, d.node);
    }

    /// @notice Returns slot `k`.
    function slots(uint256 k) external view returns (LibDaStorage.Slot memory) {
        return _d().slots[k];
    }

    /// @notice Returns the change of the daily amount of slot `k` on `day`.
    function delta(uint256 k, uint256 day) external view returns (int256) {
        return _d().delta[k][day];
    }

    /// @notice Returns the promos of an NFT level, one after another.
    function promosOf(uint256 level) external view returns (LibDaStorage.Promo[] memory) {
        return _d().promos[level];
    }

    /// @notice Returns USDT lent out of the pool, counted in the pool money.
    function debt() external view returns (uint256) {
        return _d().debt;
    }

    /// @notice Returns the number of batches the user opened; the last one is the current.
    function batchCount(uint64 userId) external view returns (uint256) {
        return _d().users[userId].batchCount;
    }

    /// @notice Returns batch `i` of the user.
    function batchOf(uint64 userId, uint256 i) external view returns (LibDaStorage.Batch memory) {
        return _d().batches[userId][i];
    }

    /// @notice Returns the time before which the user takes no new loan.
    function loanAfter(uint64 userId) external view returns (uint256) {
        return _d().users[userId].loanAfter;
    }

    /// @notice Returns whether a new limit of an auto rebought NFT waits for the user's action or `refreshLimit`.
    function limitPending(uint64 userId) external view returns (bool) {
        return _d().users[userId].limitPending;
    }

    /// @notice Returns the user's state as if settled now.
    /// @dev `slot` is LibDaStorage.NONE without a slot; `day0` is NONE before the cycle's first purchase.
    function userView(uint64 userId)
        external
        view
        returns (uint256 bought, uint256 budget, uint256 unclaimed, uint256 limit, uint256 day0, uint256 slot, bool subOn)
    {
        LibDaStorage.User storage u = _d().users[userId];
        (uint256 spent, uint256 share) = LibDaSettlement.pending(_d(), u);
        bought = u.bought + spent;
        budget = u.budget - spent;
        unclaimed = u.unclaimed + share;
        limit = u.limit;
        day0 = u.day0;
        slot = u.hasSlot ? u.slot : LibDaStorage.NONE;
        subOn = u.subOn && budget > 0;
    }

    /// @notice Returns whether the issue of new loans is open.
    function loansOpen() external view returns (bool) {
        return !_d().loansClosed;
    }

    function _d() private pure returns (LibDaStorage.TokenReserveV2Storage storage) {
        return LibDaStorage.data();
    }
}
