// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDiamond} from "../diamond/libraries/LibDiamond.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";

/// @dev Test-only. NEVER deploy. diamondCut initializer that points the diamond at another
/// AdminContract, the way a future diamond upgrade would replace it.
contract AdminContractSwitch {
    function switchAdminContract(address adminContract) external {
        LibDiamond.diamondStorage().contracts.adminContract = IAdminContract(adminContract);
    }
}
