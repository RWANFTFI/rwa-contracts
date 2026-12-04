// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title LibFinProStorage
/// @notice Diamond storage for FinPro: the ledger allowed to spend limits, user consent and the products a user may
/// fund from the balance.
/// @dev Own fixed slot; append new fields only, never reorder. Keyed by user id, so consent survives a wallet change.
library LibFinProStorage {
    bytes32 constant FINPRO_STORAGE_POSITION = keccak256("diamond.standard.finpro.storage");

    struct FinProStorage {
        address ledger;
        mapping(uint64 => bool) consent; // user id => consent
        /// product id => its invest contract, set by the secured role; 0 — no deposits from the balance
        mapping(uint32 => address) products;
    }

    function finProStorage() internal pure returns (FinProStorage storage fs) {
        bytes32 position = FINPRO_STORAGE_POSITION;
        assembly {
            fs.slot := position
        }
    }
}
