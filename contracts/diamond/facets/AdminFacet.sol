// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Modifiers} from "../libraries/Modifiers.sol";
import {LibPaymentLogic} from "../libraries/LibPaymentLogic.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {LibResolverLogic} from "../libraries/LibResolverLogic.sol";

/// @title AdminFacet
/// @notice Holder and admin calls: company and Token Reserve balances, transaction fee, Gift and Ambassador NFTs.
contract AdminFacet is Modifiers {
    /// @notice Sends `amount` of the dev balance or of the Token Reserve balance to the holder.
    /// @param amount USDT amount
    /// @param isTokenReserve True to take from the Token Reserve balance
    function claim(uint256 amount, bool isTokenReserve) external onlyHolder {
        LibPaymentLogic.claim(amount, isTokenReserve);
    }

    /// @notice Sends `amount` of the Token Reserve balance to the DA node.
    /// @dev Reverts if the DA node is not set.
    /// @param amount USDT amount, at most the Token Reserve balance
    function trancheToNode(uint256 amount) external onlyHolder {
        LibPaymentLogic.trancheToNode(amount);
    }

    /// @notice Sets a new holder.
    /// @dev Reverts for the zero address.
    function changeHolder(address newHolder) external onlyHolder {
        LibPaymentLogic.changeHolder(newHolder);
    }

    /// @notice Sends all BNB of the diamond to `to`: the transaction fees the holder could not receive.
    /// @dev Reverts for the zero address, with no BNB on the diamond, or if `to` rejects it.
    function withdrawNative(address payable to) external onlyHolder {
        LibPaymentLogic.withdrawNative(to);
    }

    /// @notice Mints Gift NFTs of the given levels to the given recipients.
    /// @dev Reverts if a level's supply would be exceeded.
    /// @param toMint Levels, recipients and amounts
    function mintGiftNFT(LibTypes.GiftToMint[] calldata toMint) external onlyRole(LibConstants.MINTER_ROLE) nonReentrant {
        LibResolverLogic.mintGiftNFT(toMint);
    }

    /// @notice Sets the transaction fee that payable user actions must send.
    /// @dev Must lie within the DAO range (setTxFeeRanges).
    /// @param fee Fee in native coin wei
    function setTxFee(uint256 fee) external onlyRole(LibConstants.ADMIN_ROLE) {
        LibPaymentLogic.setTxFee(fee);
    }

    /// @notice Mints an Ambassador NFT to `user`.
    /// @dev `user` must hold a regular NFT.
    function mintAmb(address user) external onlyRole(LibConstants.MINTER_ROLE) {
        LibResolverLogic.mintAmb(user);
    }

    /// @notice Moves Ambassador NFT `tokenId` to `recipient`.
    /// @dev `recipient` must hold a regular NFT or have ADMIN_ROLE.
    /// @param recipient New owner
    function transferAmb(address recipient, uint256 tokenId) external onlyRole(LibConstants.ADMIN_ROLE) {
        LibResolverLogic.transferAmb(recipient, tokenId);
    }
}
