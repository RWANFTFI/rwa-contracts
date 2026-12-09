// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {LibErrors} from "../libraries/LibErrors.sol";
import {LibConstants} from "./LibConstants.sol";

/// @title Modifiers
/// @notice Access, ban, fee and reentrancy modifiers inherited by the facets.
contract Modifiers {
    /// @dev Only the diamond itself, e.g. one facet calling another through the diamond.
    modifier onlySelf() {
        require(msg.sender == address(this), "Only diamond");
        _;
    }

    /// @dev Roles are held in the admin contract.
    modifier onlyRole(bytes32 role) {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (!ds.contracts.adminContract.hasRole(role, msg.sender)) revert LibErrors.MissingRole(role);
        _;
    }

    modifier notBanned() {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        if (ms.users[ms.identity.userToId[msg.sender]].isBanned) revert LibErrors.UserBanned();
        _;
    }

    modifier onlyHolder() {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        if (msg.sender != ms.holder) revert LibErrors.AccessRestricted();
        _;
    }

    modifier onlyDAO() {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (msg.sender != ds.contracts.dao) revert LibErrors.OnlyDAO();
        _;
    }

    /// @dev Reverts with OnlyDAO for any other caller.
    modifier onlyTokenReserve() {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (msg.sender != address(ds.contracts.tokenReserve)) revert LibErrors.OnlyDAO();
        _;
    }

    /// @dev Requires msg.value equal to txFee and forwards it to the holder before the function body. A failed
    /// transfer does not block the user: the fee stays on the diamond, and the holder takes it with withdrawNative.
    modifier payFee() {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        if (msg.value != ms.txFee) revert LibErrors.WrongValue();
        (bool sent, ) = payable(ms.holder).call{value: msg.value}("");
        sent; // a failure is not an error, see above
        _;
    }

    /// @dev Lock flag in diamond storage, shared by all facets.
    modifier nonReentrant() {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (ds.reentrancyStatus == 2) revert LibErrors.Reentrancy();
        ds.reentrancyStatus = 2;
        _;
        ds.reentrancyStatus = 1;
    }
}
