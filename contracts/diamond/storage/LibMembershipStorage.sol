// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "../libraries/LibTypes.sol";

/// @title LibMembershipStorage
/// @notice Diamond storage for the NFT term (membership expiry).
/// @dev Own fixed slot; append new fields only, never reorder. The term lengths are DAO parameters
/// (`RegularTerm`, `GiftTerm`) in the parameters storage.
library LibMembershipStorage {
    bytes32 constant MEMBERSHIP_STORAGE_POSITION = keccak256("diamond.standard.membership.storage");

    struct MembershipStorage {
        /// user id => term end, set by each regular NFT purchase and gift activation; 0 — the legacy date applies
        mapping(uint64 => uint64) expiresAt;
        /// user id => renewal by AutoBuy when the term runs out; set by the user only
        mapping(uint64 => bool) autoRenew;
        /// membership init time + 3 years: regular NFTs without an own term; written once
        uint64 legacyRegularDeadline;
        /// membership init time + 1 year: gifts activated without an own term; written once
        uint64 legacyGiftDeadline;
        /// user id => the price the user agreed to pay for a renewal by term, for the NFT level and type it was given
        /// for; set by setAutoRenew(true), deleted by setAutoRenew(false)
        mapping(uint64 => LibTypes.RenewConsent) renewConsent;
    }

    function membershipStorage() internal pure returns (MembershipStorage storage s) {
        bytes32 position = MEMBERSHIP_STORAGE_POSITION;
        assembly {
            s.slot := position
        }
    }
}
