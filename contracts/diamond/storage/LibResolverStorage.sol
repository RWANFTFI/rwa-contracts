// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "../libraries/LibTypes.sol";

/// @title LibResolverStorage
/// @notice Diamond storage for NFT registration, mint counters, vouchers and the NFT prices behind the DA limit.
/// @dev Own fixed slot; append new fields only, never reorder.
library LibResolverStorage {
    bytes32 constant RESOLVER_STORAGE_POSITION = keccak256("diamond.standard.resolver.storage");

    struct ResolverStorage {
        mapping(uint256 => LibTypes.RegisteredNFT) registeredTokens;
        mapping(uint64 => uint256) owners; // user id => active tokenId
        mapping(uint32 => uint256) minted; // level => regular NFTs counted against supply (purchases, upgrades)
        mapping(uint32 => uint256) giftsMinted; // level => gift NFTs minted
        mapping(uint256 => LibTypes.Voucher) vouchers;
        // DA v2 fields: the NFT price behind the DA limit
        mapping(uint256 => uint256) daPrices; // tokenId => price of its last purchase, upgrade or rebuy
        uint256[11] daLegacyPrices; // level prices at the DA v2 upgrade, for NFTs bought before it; written once
    }

    function resolverStorage() internal pure returns (ResolverStorage storage rs) {
        bytes32 position = RESOLVER_STORAGE_POSITION;
        assembly {
            rs.slot := position
        }
    }
}
