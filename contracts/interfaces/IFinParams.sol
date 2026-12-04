// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IFinParams
/// @notice FinPro marketing parameters, the part read by the product contracts.
interface IFinParams {
    /// @notice Earn caps in bps of the position body: passive fills only baseCap, marketing fills the bonus first.
    struct ProductVersion {
        uint32 baseCap;
        uint32 marketingBonus;
        uint40 effectiveAt;
    }

    /// @notice Returns the product version in force, numbered from 1; reverts for an unknown product.
    function currentProductVersion(uint32 productId) external view returns (uint32 version, ProductVersion memory);
}
