// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibResolverStorage} from "../storage/LibResolverStorage.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibRaffleStorage} from "../storage/LibRaffleStorage.sol";
import {LibDiamond} from "./LibDiamond.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {LibSignatureLogic} from "../libraries/LibSignatureLogic.sol";
import {LibPaymentLogic} from "../libraries/LibPaymentLogic.sol";
import {LibMarketingLogic} from "../libraries/LibMarketingLogic.sol";
import {LibTypes} from "./LibTypes.sol";
import {LibErrors} from "./LibErrors.sol";
import {LibEvents} from "./LibEvents.sol";

/// @title LibVoucherLogic
/// @notice Voucher lifecycle: mint, partial or full spend on an NFT purchase, transfer and burn after expiry.
library LibVoucherLogic {
    /// @dev Mints a voucher worth `paid` to msg.sender; the calling code takes the payment.
    function createVoucher(uint256 paid) internal returns (uint256) {
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();

        uint256 tokenId = ds.contracts.voucherContract.safeMint(msg.sender);
        rs.vouchers[tokenId] = LibTypes.Voucher(paid, block.timestamp);
        emit LibEvents.NewVoucher(msg.sender, tokenId, paid, block.timestamp);
        return tokenId;
    }

    /// @dev Burns an expired voucher; its value goes to the Token Reserve balance.
    function burnVoucher(uint256 tokenId) internal {
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();

        LibTypes.Voucher memory voucher = rs.vouchers[tokenId];
        if (voucher.timestamp + LibConstants.VOUCHER_DECAY_TIME >= block.timestamp) revert LibErrors.VoucherActive();
        LibRaffleStorage.releaseBurnedVoucher(tokenId);
        // the holder later tranches the Token Reserve balance to the DA node
        LibPaymentLogic.toTokenReserve(LibMarketingStorage.marketingStorage(), voucher.value);
        emit LibEvents.VoucherSpent(
            tokenId,
            LibTypes.VoucherAction.EXPIRED,
            ds.contracts.voucherContract.ownerOf(tokenId),
            voucher.value,
            0,
            0
        );
        ds.contracts.voucherContract.burn(tokenId);
        delete rs.vouchers[tokenId];
    }

    /// @dev Spends `amount` of the caller's voucher on an NFT of `level`; the token keeps the rest and its term.
    function reduceVoucherValue(uint256 tokenId, uint256 amount, uint32 level, LibTypes.VoucherAction action) internal {
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (ds.contracts.voucherContract.ownerOf(tokenId) != msg.sender) revert LibErrors.NotAnOwner();
        LibRaffleStorage.requireVoucherFree(tokenId);
        LibTypes.Voucher storage voucher = rs.vouchers[tokenId];
        if (voucher.timestamp + LibConstants.VOUCHER_DECAY_TIME < block.timestamp) revert LibErrors.VoucherExpired();

        voucher.value -= amount;
        emit LibEvents.VoucherValueReduced(tokenId, voucher.value);
        emit LibEvents.VoucherSpent(tokenId, action, msg.sender, amount, voucher.value, level);
    }

    /// @dev Spends the caller's whole voucher on an NFT of `level` and burns it.
    function useVoucher(uint256 tokenId, uint32 level, LibTypes.VoucherAction action) internal {
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();

        if (ds.contracts.voucherContract.ownerOf(tokenId) != msg.sender) revert LibErrors.NotAnOwner();
        LibRaffleStorage.requireVoucherFree(tokenId);
        LibTypes.Voucher memory voucher = rs.vouchers[tokenId];
        if (voucher.timestamp + LibConstants.VOUCHER_DECAY_TIME < block.timestamp) revert LibErrors.VoucherExpired();
        emit LibEvents.VoucherSpent(tokenId, action, msg.sender, voucher.value, 0, level);
        ds.contracts.voucherContract.burn(tokenId);
        delete rs.vouchers[tokenId];
    }

    /// @dev Sends the caller's voucher by backend signature; refused within VOUCHER_CUTOFF_PERIOD of expiry.
    function transferVoucher(address to, uint256 tokenId, uint256 deadline, bytes calldata signature) internal {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();

        bytes32 structHash = keccak256(abi.encode(LibSignatureLogic.TRANSFER_VOUCHER_REQUEST_TYPEHASH, msg.sender, to, tokenId, deadline));
        LibSignatureLogic.verify(structHash, deadline, signature);
        if (ds.contracts.voucherContract.ownerOf(tokenId) != msg.sender) revert LibErrors.NotAnOwner();
        LibRaffleStorage.requireVoucherFree(tokenId);
        if (block.timestamp > rs.vouchers[tokenId].timestamp + LibConstants.VOUCHER_DECAY_TIME - LibConstants.VOUCHER_CUTOFF_PERIOD) revert LibErrors.TooLateForSending();
        ds.contracts.voucherContract.send(to, tokenId);
    }
}
