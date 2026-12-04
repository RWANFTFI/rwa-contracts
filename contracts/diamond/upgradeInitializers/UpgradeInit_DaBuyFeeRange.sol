// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibParametersLogic} from "../libraries/LibParametersLogic.sol";

/// @title UpgradeInit_DaBuyFeeRange
/// @notice Sets the DAO range of the DA purchase fee to 10-20% (per mille) on a diamond already upgraded to DA v2.
/// @dev Run via diamondCut with no cuts; UpgradeInit_DAv2 sets the same range itself. The value is kept. Idempotent.
contract UpgradeInit_DaBuyFeeRange {
    /// @notice Writes the purchase fee range; reverts if DA v2 parameters are not initialized.
    function init() external {
        LibParametersLogic.setDaBuyFeeRange();
    }
}
