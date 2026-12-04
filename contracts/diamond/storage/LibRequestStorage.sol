// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title LibRequestStorage
/// @notice Diamond storage for DAO request payments: the backend request ids already paid.
/// @dev Own fixed slot; append new fields only, never reorder.
library LibRequestStorage {
    bytes32 constant REQUEST_STORAGE_POSITION = keccak256("diamond.standard.request.storage");

    struct RequestStorage {
        /// backend request id => paid; each id is paid once
        mapping(uint256 => bool) paid;
    }

    function requestStorage() internal pure returns (RequestStorage storage s) {
        bytes32 position = REQUEST_STORAGE_POSITION;
        assembly {
            s.slot := position
        }
    }
}
