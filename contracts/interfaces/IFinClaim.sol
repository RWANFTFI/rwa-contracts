// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IFinClaim
/// @notice FinPro claim contract, the part called by FinLedger.
interface IFinClaim {
    /// @notice What a request pays out.
    enum Kind {
        MARKETING,
        PASSIVE,
        BODY // refunded position body
    }

    /// @notice Creates a withdrawal request waiting for the funding; FinLedger only.
    function createRequest(
        uint64 userId,
        uint32 productId,
        uint256 amount,
        Kind kind
    ) external returns (uint256 requestId);
}
