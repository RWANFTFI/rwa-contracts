// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "../libraries/LibTypes.sol";

/// @title IResolverFacet
/// @notice NFT info of users and the NFT steps of purchases.
interface IResolverFacet {
    /// @notice Returns the NFT parameters of account `user`.
    function getUserTokenInfo(uint64 user) external view returns (LibTypes.UserTokenInfo memory info);

    /// @notice Returns the NFT parameters of several accounts.
    function getUsersTokenInfo(uint64[] memory user) external view returns (LibTypes.UserTokenInfo[] memory info);

    /// @notice Returns the price, level and type of the NFT behind the DA limit; price 0 without a regular NFT.
    function getDaNftInfo(uint64 user) external view returns (uint256 price, uint32 level, LibTypes.TypeNFT typeNft);

    /// @notice Mints a regular NFT of `level` to account `user` and returns the level terms; diamond only.
    function processRegularBought(
        uint64 user,
        uint32 level
    ) external returns (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys);

    /// @notice Moves the regular NFT of account `user` to `level` and returns the level terms; diamond only.
    function processRegularUpgrade(
        uint64 user,
        uint32 level
    ) external returns (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys);

    /// @notice Replaces the Gift NFT of account `user` with a regular NFT of `level`; diamond only.
    function processGiftUpgrade(
        uint64 user,
        uint32 level
    ) external returns (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys);
}
