// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IFinProduct
/// @notice Invest contract of a FinPro product, the part called by FinLedger.
interface IFinProduct {
    /// @notice Position status; only OPEN takes money.
    enum Status {
        OPEN,
        CLOSED, // the earn cap is over, the body may still be refunded
        REFUNDED // the body went to a FinClaim request
    }

    /// @notice Returns the product id.
    function productId() external view returns (uint32);

    /// @notice Returns the owner and status of a position; owner 0 for an unknown one.
    function positionState(uint256 positionId) external view returns (uint64 owner, Status status);

    /// @notice Returns the position a reinvest or compound goes into: an own open one, or a new one for 0.
    function reinvestInto(uint64 userId, uint256 positionId) external returns (uint256);

    /// @notice Closes open positions; the others stay as they are.
    function closePositions(uint256[] calldata positionIds) external;

    /// @notice Marks an own open or closed position as refunded.
    function refund(uint64 userId, uint256 positionId) external;
}

/// @title IFinProductDeposit
/// @notice Invest contract of a FinPro product, the part called by the diamond.
interface IFinProductDeposit {
    /// @notice Credits a deposit from the user's balance in the diamond; positionId 0 opens a new position.
    /// @dev The diamond sends `amount` before the call and checks the backend signature. The first deposit places
    /// the user in the tree under `sponsor`.
    /// @return Target position id
    function depositFromDiamond(uint64 userId, uint256 positionId, uint256 amount, address sponsor) external returns (uint256);
}
