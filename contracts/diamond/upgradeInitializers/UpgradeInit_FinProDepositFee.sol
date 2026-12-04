// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibParametersLogic} from "../libraries/LibParametersLogic.sol";

/// @title UpgradeInit_FinProDepositFee
/// @notice Sets the DAO range (0-5%, per mille) of the fee on FinPro deposits from the balance, on a diamond already
/// upgraded to DA v2.
/// @dev Run via diamondCut with no cuts; UpgradeInit_DAv2 sets the same range itself. The value is kept. Idempotent.
contract UpgradeInit_FinProDepositFee {
    /// @notice Writes the FinPro deposit fee range; reverts if DA v2 parameters are not initialized.
    function init() external {
        LibParametersLogic.setFinProDepositFeeRange();
    }
}
