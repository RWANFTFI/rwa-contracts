// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "../libraries/LibTypes.sol";

/// @title IParametersFacet
/// @notice Parameter getters of the diamond used by other contracts.
interface IParametersFacet {
    /// @notice Returns the project parameters as one structure.
    function getParameters() external view returns (LibTypes.Parameters memory);

    /// @notice Returns the parameters of regular NFT level `level`.
    function getRegular(uint32 level) external view returns (LibTypes.NFT memory);

    /// @notice Returns the DA loan fee.
    function getLoanFee() external view returns (uint256);

    /// @notice Returns the DA v2 parameters as one structure.
    function getDaParameters() external view returns (LibTypes.DaParameters memory);

    /// @notice Returns one parameter by its key; a single value has index 0.
    function getParameter(LibTypes.ParameterField field, uint256 index) external view returns (uint256);
}
