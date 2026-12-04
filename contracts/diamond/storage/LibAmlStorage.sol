// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title LibAmlStorage
/// @notice Diamond storage for check packages (AML Checker, Revoke) bought from the balance.
/// @dev Own fixed slot; append new fields only, never reorder.
library LibAmlStorage {
    bytes32 constant AML_STORAGE_POSITION = keccak256("diamond.standard.aml.storage");

    struct AmlStorage {
        /// CheckerAML; the diamond pays its `recipient()`. 0 closes the purchase
        address checker;
        /// backend purchase id => paid; each id is paid once
        mapping(uint256 => bool) purchases;
    }

    function amlStorage() internal pure returns (AmlStorage storage s) {
        bytes32 position = AML_STORAGE_POSITION;
        assembly {
            s.slot := position
        }
    }
}
