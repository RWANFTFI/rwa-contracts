// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IFinProFacet
/// @notice FinPro marketing spending of the NFT income limit, called by FinLedger.
interface IFinProFacet {
    /// @notice Takes min(amount, limit) from the income limit of each consenting user with an active NFT.
    /// @dev Callable only by FinLedger.
    /// @param batchId FinLedger batch id
    /// @return payed Amount taken per row
    function consumeLimitForFinPro(
        uint64[] calldata userIds,
        uint256[] calldata amounts,
        bytes32 batchId
    ) external returns (uint256[] memory payed);
}
