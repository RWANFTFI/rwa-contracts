// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibParametersLogic} from "../libraries/LibParametersLogic.sol";

/// @title UpgradeInit_DaLoanFee
/// @notice Sets the DA loan fee to 15% with DAO range 5-25% (per mille) on a diamond already upgraded to DA v2.
/// @dev Run via diamondCut with no cuts; UpgradeInit_DAv2 sets the same itself. Issued loans keep their fee.
/// Idempotent.
contract UpgradeInit_DaLoanFee {
    /// @notice Writes the loan fee and its range; reverts if DA v2 parameters are not initialized.
    function init() external {
        LibParametersLogic.setDaLoanFee();
    }
}
