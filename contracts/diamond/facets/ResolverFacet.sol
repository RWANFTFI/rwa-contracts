// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibResolverLogic} from "../libraries/LibResolverLogic.sol";
import {LibVoucherLogic} from "../libraries/LibVoucherLogic.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {Modifiers} from "../libraries/Modifiers.sol";

/// @title ResolverFacet
/// @notice Gift NFT activation and transfers, voucher transfers, NFT info of users, and the NFT steps of purchases.
contract ResolverFacet is Modifiers {
    /// @notice Activates the caller's Gift NFT and registers the caller in the tree under `referal`.
    /// @dev Reverts if the caller is already in the tree or the gift is locked in a raffle. The gift's term starts now.
    /// @param tokenId Gift NFT token id
    /// @param referal Sponsor address, must have an account
    function activateGift(uint256 tokenId, address referal) external payable notBanned nonReentrant payFee {
        LibResolverLogic.activateGift(tokenId, referal);
    }

    /// @notice Sends the caller's not activated Gift NFT to `to`, paying GiftPrice from the balance.
    /// @dev Reverts if `to` already holds GiftHoldLimit gifts or the gift is locked in a raffle.
    /// @param tokenId Gift NFT token id
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function giftNFT(address to, uint256 tokenId, uint256 deadline, bytes calldata signature) external payable notBanned payFee {
        LibResolverLogic.giftNFT(to, tokenId, deadline, signature);
    }

    /// @notice Sends several of the caller's Gift NFTs to several recipients under one backend signature.
    /// @dev Each gift is checked and paid (GiftPrice) as in `giftNFT`; txFee once. Any failed check reverts the batch.
    /// @param gifts Recipients, each with its gift token ids
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature over the caller, the list and the deadline
    function sendGiftBatch(
        LibTypes.GiftTransfer[] calldata gifts,
        uint256 deadline,
        bytes calldata signature
    ) external payable notBanned nonReentrant payFee {
        LibResolverLogic.sendGiftBatch(gifts, deadline, signature);
    }

    /// @notice Sends the caller's voucher to `to`.
    /// @dev Reverts within VOUCHER_CUTOFF_PERIOD of the voucher expiry or if the voucher is locked in a raffle.
    /// @param tokenId Voucher token id
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function transferVoucher(address to, uint256 tokenId, uint256 deadline, bytes calldata signature) external payable notBanned payFee {
        LibVoucherLogic.transferVoucher(to, tokenId, deadline, signature);
    }

    /// @notice Returns the NFT parameters of account `user`.
    /// @dev An account without an NFT reads as a Gift NFT of level 0.
    function getUserTokenInfo(uint64 user) external view returns (LibTypes.UserTokenInfo memory info) {
        return LibResolverLogic.getUserTokenInfo(user);
    }

    /// @notice Returns the NFT parameters of several accounts.
    function getUsersTokenInfo(uint64[] memory users) external view returns (LibTypes.UserTokenInfo[] memory info) {
        return LibResolverLogic.getUserTokenInfo(users);
    }

    /// @notice Returns the NFT behind the DA limit of account `user`.
    /// @return price Price of the last purchase, upgrade or rebuy, else the legacy level price; 0 without a regular NFT
    /// @return level NFT level
    /// @return typeNft NFT type
    function getDaNftInfo(uint64 user) external view returns (uint256 price, uint32 level, LibTypes.TypeNFT typeNft) {
        return LibResolverLogic.getDaNftInfo(user);
    }

    /// @notice Mints a regular NFT of `level` to account `user` and returns the level terms.
    /// @dev Callable only by the diamond itself.
    function processRegularBought(
        uint64 user,
        uint32 level
    ) external onlySelf returns (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys) {
        return LibResolverLogic.processRegularBought(user, level);
    }

    /// @notice Moves the regular NFT of account `user` to `level` and returns the level terms.
    /// @dev Callable only by the diamond itself.
    function processRegularUpgrade(
        uint64 user,
        uint32 level
    ) external onlySelf returns (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys) {
        return LibResolverLogic.processRegularUpgrade(user, level);
    }

    /// @notice Burns the Gift NFT of account `user`, mints a regular NFT of `level` and returns the level terms.
    /// @dev Callable only by the diamond itself.
    function processGiftUpgrade(
        uint64 user,
        uint32 level
    ) external onlySelf returns (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys) {
        return LibResolverLogic.processGiftUpgrade(user, level);
    }
}
