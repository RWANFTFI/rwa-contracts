// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTreeLogic} from "../libraries/LibTreeLogic.sol";
import {LibParametersLogic} from "../libraries/LibParametersLogic.sol";
import {LibResolverLogic} from "../libraries/LibResolverLogic.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibResolverStorage} from "../storage/LibResolverStorage.sol";
import {LibTreeStorage} from "../storage/LibTreeStorage.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibConstants} from "../libraries/LibConstants.sol";

/// @title ViewFacet
/// @notice Read-only getters of accounts, balances, NFTs, vouchers and diamond settings.
contract ViewFacet {
    /// @notice Returns the account record of `user`.
    function getUser(address user) external view returns (LibTypes.User memory) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        return ms.users[ms.identity.userToId[user]];
    }

    /// @notice Returns the depth the tree distribution pays `user` to.
    /// @return levels Personal DAO depth if set, else the depth of the user's NFT (0 without an NFT)
    /// @return isPersonal True if the personal DAO depth applies
    function getUserEarnLevels(address user) external view returns (uint32 levels, bool isPersonal) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[user];
        uint8 personal = ms.users[userId].earnLevelsOverride;
        if (personal != 0) return (personal, true);
        return (LibResolverLogic.getUserTokenInfo(userId).allowedDeep, false);
    }

    /// @notice Returns freeze `index` of `user`.
    function getFreeze(address user, uint256 index) external view returns (LibTypes.Freeze memory) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        return ms.freezes[ms.identity.userToId[user]][index];
    }

    /// @notice Returns the index of the last resolved freeze of `user`.
    function getLastResolverFreeze(address user) external view returns (uint256) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        return ms.lastResolvedFreezes[ms.identity.userToId[user]];
    }

    /// @notice Returns the transaction fee in native coin wei.
    function getTxFee() external view returns (uint256) {
        return LibMarketingStorage.marketingStorage().txFee;
    }

    /// @notice Returns the allowed range of the transaction fee.
    function getTxFeeRanges() external view returns (uint256 min, uint256 max) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        return (ps.txFeeMin, ps.txFeeMax);
    }

    /// @notice Returns the dev (company) balance.
    function getDevBalance() external view returns (uint256) {
        return LibMarketingStorage.marketingStorage().devBalance;
    }

    /// @notice Returns the Token Reserve balance.
    function getTokenReserveBalance() external view returns (uint256) {
        return LibMarketingStorage.marketingStorage().tokenReserveBalance;
    }

    /// @notice Returns the holder address.
    function getHolderAddress() external view returns (address) {
        return LibMarketingStorage.marketingStorage().holder;
    }

    /// @notice Returns the tree node of `user`.
    function getTreeUser(address user) external view returns (LibTypes.Tree memory) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        return LibTreeStorage.treeStorage().treeUsers[ms.identity.userToId[user]];
    }

    /// @notice Returns the registration record of NFT `tokenId`.
    function getRegisteredToken(uint256 tokenId) external view returns (LibTypes.RegisteredNFT memory) {
        return LibResolverStorage.resolverStorage().registeredTokens[tokenId];
    }

    /// @notice Returns the number of regular NFTs minted at `level`, upgrades included.
    function getRegularMintedAmountByLevel(uint32 level) external view returns (uint256) {
        return LibResolverStorage.resolverStorage().minted[level];
    }

    /// @notice Returns the number of Gift NFTs minted at `level`.
    function getGiftMintedAmountByLevel(uint32 level) external view returns (uint256) {
        return LibResolverStorage.resolverStorage().giftsMinted[level];
    }

    /// @notice Returns the value and the creation time of voucher `tokenId`.
    function getVoucher(uint256 tokenId) external view returns (LibTypes.Voucher memory) {
        return LibResolverStorage.resolverStorage().vouchers[tokenId];
    }

    /// @notice Returns the sponsor wallet of `user`.
    function getSponsor(address user) external view returns(address) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibTreeStorage.TreeStorage storage fs = LibTreeStorage.treeStorage();
        return ms.identity.idToUser[fs.treeUsers[ms.identity.userToId[user]].sponsor];
    }

    /// @notice Returns the wallet of account `id`.
    function getUserAddressById(uint64 id) external view returns(address) {
        return LibMarketingStorage.marketingStorage().identity.idToUser[id];
    }

    /// @notice Returns the account id of `user`; 0 if none.
    function getUserIdByAddress(address user) external view returns(uint64) {
        return LibMarketingStorage.marketingStorage().identity.userToId[user];
    }

    /// @notice Returns the account id of `user`, 0 if none, and whether the account is banned.
    /// @dev One call for TokenReserveV2: every user action there checks both.
    function getUserIdAndBan(address user) external view returns (uint64 userId, bool banned) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        userId = ms.identity.userToId[user];
        banned = userId != 0 && ms.users[userId].isBanned;
    }

    /// @notice Returns the contract addresses stored in the diamond.
    function getContracts() external view returns(LibTypes.Contracts memory) {
        return LibDiamond.diamondStorage().contracts;
    }

    /// @notice Returns the token id of the account NFT of `user` (regular or activated gift); 0 if none.
    function getActiveToken(address user) external view returns(uint256) {
        uint64 userId = LibMarketingStorage.marketingStorage().identity.userToId[user];
        return LibResolverStorage.resolverStorage().owners[userId];
    }

    /// @notice Returns whether backend signatures are checked.
    function getSignatureVerifyStatus() external view returns(bool) {
        return LibDiamond.diamondStorage().signatureVerify;
    }

    /// @notice Returns the DAO address.
    function getDaoAddress() external view returns(address) {
        return LibDiamond.diamondStorage().contracts.dao;
    }

    /// @notice Returns the protocol constants.
    function getConstants() external pure returns(LibTypes.Constants memory) {
        return LibParametersLogic.getConstants();
    }

    /// @notice Returns the additional contract registered under `name`.
    function getAdditionalContract(string calldata name) external view returns(address) {
        return LibDiamond.diamondStorage().additionalContracts[keccak256(abi.encodePacked(name))];
    }
}
