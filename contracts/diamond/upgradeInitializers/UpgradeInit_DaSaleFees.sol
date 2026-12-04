// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibParametersLogic} from "../libraries/LibParametersLogic.sol";

/// @title UpgradeInit_DaSaleFees
/// @notice Sets DA sale fees on a diamond already upgraded to DA v2: manual sale 15% (DAO 10-20%), auto sale 20%
/// (DAO 20-25%), per mille.
/// @dev Run via diamondCut with no cuts; UpgradeInit_DAv2 sets the same itself. Idempotent.
contract UpgradeInit_DaSaleFees {
    /// @notice Writes the sale fees and their ranges; reverts if DA v2 parameters are not initialized.
    function init() external {
        LibParametersLogic.setDaSaleFees();
    }
}
