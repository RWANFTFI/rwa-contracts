// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibParametersStorage} from "../diamond/storage/LibParametersStorage.sol";
import {LibParametersLogic} from "../diamond/libraries/LibParametersLogic.sol";
import {LibTypes} from "../diamond/libraries/LibTypes.sol";

/// Test harness: the parameters storage as a diamond deployed before the store by key has it (the old structure
/// filled, nothing under the keys), to run the move of docs/DAv2-plan.md, 7.8
contract ParametersMigrationHarness {
    function fillLegacy(LibTypes.Parameters calldata p) external {
        LibParametersStorage.parametersStorage().legacyParameters = p;
    }

    function migrate() external {
        LibParametersLogic.migrate();
    }

    function set(LibTypes.ParameterField field, uint256 index, uint256 value) external {
        LibParametersStorage.parametersStorage().values[field][index] = value;
    }

    function parameters() external view returns (LibTypes.Parameters memory) {
        return LibParametersLogic.parameters();
    }

    function get(LibTypes.ParameterField field, uint256 index) external view returns (uint256) {
        return LibParametersStorage.parametersStorage().values[field][index];
    }

    function range(LibTypes.ParameterField field, uint256 index) external view returns (uint256 min, uint256 max) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        return (ps.minParamValues[field][index], ps.maxParamValues[field][index]);
    }
}
