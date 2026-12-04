// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibMarketingLogic} from "../libraries/LibMarketingLogic.sol";
import {Modifiers} from "../libraries/Modifiers.sol";

/// @title MarketingFacet
/// @notice NFT purchases, upgrades and rebuys with the marketing distribution.
/// @dev Each purchase sets a new NFT term and a full new income limit. msg.value must equal the txFee.
contract MarketingFacet is Modifiers {
    /// @notice Buys a regular NFT of `level`; a new caller is registered under `referal`.
    /// @dev Reverts if the caller already has an NFT. Vouchers pay first, then the balance; with no vouchers the
    /// accumulative balance pays first (minus AccumulativeUseFee), then the balance.
    /// @param referal Sponsor address, must have an account
    /// @param vouchers Voucher token ids to spend, in order
    function buyNFT(uint32 level, address referal, uint256[] memory vouchers) external payable notBanned nonReentrant payFee {
        LibMarketingLogic.buyNFT(level, referal, vouchers);
    }

    /// @notice Moves the caller's regular NFT to `level`.
    /// @dev An active NFT goes only up; an expired one may go to any other level.
    /// @param level New level
    /// @param vouchers Voucher token ids to spend, in order
    function upgradeRegular(uint32 level, uint256[] memory vouchers) external payable notBanned nonReentrant payFee {
        LibMarketingLogic.upgradeRegular(level, vouchers);
    }

    /// @notice Replaces the caller's Gift NFT with a regular NFT of `level`.
    /// @dev An active gift needs at least its allowedUpgradeLevel; an expired one may take any level.
    /// @param level Regular NFT level
    /// @param vouchers Voucher token ids to spend, in order
    function upgradeGift(uint32 level, uint256[] memory vouchers) external payable notBanned nonReentrant payFee {
        LibMarketingLogic.upgradeGift(level, vouchers);
    }

    /// @notice Buys the caller's current regular NFT level again at its current price.
    /// @dev While the NFT is active, reverts if the limit left is above RebuyThreshold of the level limit.
    /// @param vouchers Voucher token ids to spend, in order
    function reBuy(uint256[] memory vouchers) external payable notBanned nonReentrant payFee {
        LibMarketingLogic.reBuy(vouchers);
    }
}
