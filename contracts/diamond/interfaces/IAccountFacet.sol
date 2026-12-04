// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IAccountFacet
/// @notice NFT term of a user, as other contracts read it (TokenReserveV2, FinCoreInvestV2, FinLedger).
interface IAccountFacet {
    /// @notice Returns the end of the user's NFT term: its own, else the legacy date of its NFT type; 0 without an NFT.
    function getExpiry(uint64 userId) external view returns (uint64);

    /// @notice Returns whether the user's NFT term is running (block.timestamp < getExpiry).
    function isMembershipActive(uint64 userId) external view returns (bool);
}
