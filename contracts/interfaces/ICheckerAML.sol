// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ICheckerAML
/// @notice The part of CheckerAML the diamond uses: the wallet that receives check payments.
interface ICheckerAML {
    /// @notice Returns the wallet that receives check payments.
    function recipient() external view returns (address);
}
