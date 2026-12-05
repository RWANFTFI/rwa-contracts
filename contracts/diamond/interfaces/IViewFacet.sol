// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "../libraries/LibTypes.sol";

/// @title IViewFacet
/// @notice Getters of the diamond used by other contracts.
interface IViewFacet {
    /// @notice Returns the transaction fee in native coin wei.
    function getTxFee() external view returns (uint256);
    /// @notice Returns the account record of `user`.
    function getUser(address user) external view returns (LibTypes.User memory);
    /// @notice Returns the holder address.
    function getHolderAddress() external view returns (address);
    /// @notice Returns the wallet of account `id`.
    function getUserAddressById(uint64 id) external view returns(address);
    /// @notice Returns the account id of `user`; 0 if none.
    function getUserIdByAddress(address user) external view returns(uint64);
    /// @notice Returns the account id of `user`, 0 if none, and whether the account is banned.
    function getUserIdAndBan(address user) external view returns (uint64 userId, bool banned);
    /// @notice Returns the DAO address.
    function getDaoAddress() external view returns(address);
    /// @notice Returns the contract addresses stored in the diamond.
    function getContracts() external view returns(LibTypes.Contracts memory);
}
