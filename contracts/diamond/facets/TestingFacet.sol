// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTreeLogic} from "../libraries/LibTreeLogic.sol";
import {LibDiamond} from "../libraries/LibDiamond.sol";
import "../libraries/LibMarketingLogic.sol";
import {FinProFacet} from "./FinProFacet.sol";
import {LibMembershipLogic} from "../libraries/LibMembershipLogic.sol";

/// @title TestingFacet
/// @notice Test helpers that write diamond state directly; test networks only.
/// @dev Most functions have no access control; every function that writes reverts on BSC mainnet.
contract TestingFacet {
    error LimitNotLower(uint256 limit, uint256 newLimit);
    error MainnetForbidden();

    uint256 private constant BSC_MAINNET = 56;

    modifier notMainnet() {
        if (block.chainid == BSC_MAINNET) revert MainnetForbidden();
        _;
    }

    /// @notice Lowers the caller's own income limit to `newLimit`; no money moves.
    /// @dev Emits FinProLimitConsumed with batch id 0 and `payed` equal to the decrease.
    function lowerOwnLimit(uint256 newLimit) external notMainnet {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[msg.sender];
        if (userId == 0) revert LibErrors.UserNotExists();
        uint256 limit = ms.users[userId].limit;
        if (newLimit >= limit) revert LimitNotLower(limit, newLimit);
        ms.users[userId].limit = newLimit;
        uint256 cut = limit - newLimit;
        emit FinProFacet.FinProLimitConsumed(userId, cut, cut, newLimit, bytes32(0));
    }

    /// @notice Sets the end of the NFT term of `user`; 0 falls back to the legacy date.
    /// @dev Callable by `user` or the diamond owner. Emits MembershipRenewed with reason TEST.
    function setExpiry(address user, uint64 expiresAt) external notMainnet {
        uint64 userId = LibMarketingStorage.marketingStorage().identity.userToId[user];
        if (userId == 0) revert LibErrors.UserNotExists();
        if (msg.sender != user && msg.sender != LibDiamond.contractOwner()) revert LibErrors.NotOwnerOrUser();
        LibMembershipLogic.setExpiry(userId, expiresAt);
    }

    /// @notice Registers `user` in the tree under `referal`.
    function registerUser(address user, address referal) external notMainnet {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibMarketingLogic.register(ms, user, ms.identity.userToId[referal], false);
    }

    /// @notice Sets the income limit of `user`.
    function setLimit(address user, uint256 limit) external notMainnet {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        ms.users[ms.identity.userToId[user]].limit = limit;
    }

    /// @notice Adds to the balance and the accumulative balance of `user`.
    function addBalance(address user, uint256 regular, uint256 accumulative) external notMainnet {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibTypes.User storage userStruct = ms.users[ms.identity.userToId[user]];
        userStruct.balance += regular;
        userStruct.accumulativeBalance += accumulative;
    }

    /// @notice Sets the balance and the accumulative balance of `user`.
    function setBalance(address user, uint256 regular, uint256 accumulative) external notMainnet {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibTypes.User storage userStruct = ms.users[ms.identity.userToId[user]];
        userStruct.balance = regular;
        userStruct.accumulativeBalance = accumulative;
    }

    /// @notice Returns the facet version.
    function version() external pure returns(uint256) {
        return 1;
    }

    /// @notice Replaces the contract addresses stored in the diamond.
    function setContracts(LibTypes.Contracts calldata contracts) external notMainnet {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        ds.contracts = contracts;
    }
}
