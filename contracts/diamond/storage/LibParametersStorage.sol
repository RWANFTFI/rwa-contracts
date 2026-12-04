// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "../libraries/LibTypes.sol";

/// @title LibParametersStorage
/// @notice Diamond storage for the DAO parameters, stored by key (field, index) with a DAO range per key.
/// @dev Own fixed slot; append new fields only, never reorder. A single value lives at index 0, an array field at its
/// element indexes; a new parameter is a new `LibTypes.ParameterField` appended to the enum.
library LibParametersStorage {
    bytes32 constant PARAMETERS_STORAGE_POSITION = keccak256("diamond.standard.parameters.storage");

    /// @dev Range arrays were declared `uint256[22]`. An array in a mapping value starts at its key's hashed slot,
    /// element i at +i, so the longer declaration keeps elements 0..21 in place.
    uint256 constant MAX_INDEX = 2 ** 32;

    struct ParametersStorage {
        /// pre-key-store values; read only by `migrate`, never written
        LibTypes.Parameters legacyParameters;
        mapping(LibTypes.ParameterField => uint256[MAX_INDEX]) minParamValues;
        mapping(LibTypes.ParameterField => uint256[MAX_INDEX]) maxParamValues;
        mapping(LibTypes.NftField => uint256[11]) minNftValues;
        mapping(LibTypes.NftField => uint256[11]) maxNftValues;
        mapping(LibTypes.GiftField => uint256[]) minGiftValues;
        mapping(LibTypes.GiftField => uint256[]) maxGiftValues;
        LibTypes.NFT[] regularTypes;
        LibTypes.GiftNFT[] giftTypes;
        uint256 txFeeMin;
        uint256 txFeeMax;
        mapping(LibTypes.ParameterField => mapping(uint256 => uint256)) values; // field => index => value
    }

    function parametersStorage() internal pure returns (ParametersStorage storage ps) {
        bytes32 position = PARAMETERS_STORAGE_POSITION;
        assembly {
            ps.slot := position
        }
    }

    /// @dev Single value (index 0).
    function get(ParametersStorage storage ps, LibTypes.ParameterField field) internal view returns (uint256) {
        return ps.values[field][0];
    }

    /// @dev Element `index` of an array field.
    function get(
        ParametersStorage storage ps,
        LibTypes.ParameterField field,
        uint256 index
    ) internal view returns (uint256) {
        return ps.values[field][index];
    }
}
