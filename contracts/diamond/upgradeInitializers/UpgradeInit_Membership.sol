// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibMembershipLogic} from "../libraries/LibMembershipLogic.sol";

/// @title UpgradeInit_Membership
/// @notice NFT term initializer, run once via diamondCut after UpgradeInit_DAv2: sets the regular and gift terms with
/// their DAO ranges and the legacy expiry dates of NFTs without an own term.
/// @dev Without it a purchase reverts NoMembershipTerm and every earlier NFT counts as expired.
contract UpgradeInit_Membership {
    /// @notice Sets the terms and ranges (seconds) and the legacy dates.
    /// @dev On BSC mainnet (chain id 56) only 1095 / 365 days with ranges 365-1825 days are accepted.
    function init(
        uint256 regularTerm,
        uint256 giftTerm,
        uint256 regularMin,
        uint256 regularMax,
        uint256 giftMin,
        uint256 giftMax
    ) external {
        LibMembershipLogic.init(regularTerm, giftTerm, regularMin, regularMax, giftMin, giftMax);
    }
}
