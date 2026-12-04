// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibConstants} from "./LibConstants.sol";
import {LibDiamond} from "./LibDiamond.sol";
import {LibEvents} from "./LibEvents.sol";
import {LibErrors} from "./LibErrors.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title LibSignatureLogic
/// @notice EIP-712 type hashes and verification of one-time backend signatures for user actions.
/// @dev The signer must hold SIGNER_ROLE in the admin contract; the domain separator is set by DiamondInit.
library LibSignatureLogic {
    using ECDSA for bytes32;

    bytes32 public constant GIFT_REQUEST_TYPEHASH =
        keccak256("GiftNFT(address sender,address to,uint256 tokenId,uint256 deadline)");
    /// @dev Gift batch: the backend signs the whole list, each recipient with its token ids (EIP-712 array of structs).
    bytes32 public constant GIFT_TRANSFER_TYPEHASH = keccak256("GiftTransfer(address to,uint256[] tokenIds)");
    bytes32 public constant GIFT_BATCH_REQUEST_TYPEHASH =
        keccak256("GiftBatch(address sender,GiftTransfer[] gifts,uint256 deadline)GiftTransfer(address to,uint256[] tokenIds)");
    bytes32 public constant WITHDRAW_REQUEST_TYPEHASH =
        keccak256("Withdraw(address sender,uint256 amount,uint256 deadline)");
    bytes32 public constant SELL_BUSINESS_REQUEST_TYPEHASH =
        keccak256("SellBusiness(address sender,address newOwner,uint256 deadline)");
    bytes32 public constant TRANSFER_VOUCHER_REQUEST_TYPEHASH =
        keccak256("TransferVoucher(address sender,address to,uint256 tokenId,uint256 deadline)");
    bytes32 public constant TRANSFER_ACCUMULATIVE_REQUEST_TYPEHASH =
        keccak256("TransferAccumulative(address sender,address to,uint256 amount,uint256 deadline)");
    bytes32 public constant DEPOSIT_REQUEST_TYPEHASH = keccak256("Deposit(address sender,uint256 amount,uint256 deadline)");
    /// @dev DAO request payment: binds the request to the account, the payer and the amount the backend counted.
    bytes32 public constant REQUEST_PAYMENT_TYPEHASH =
        keccak256("RequestPayment(address sender,uint256 requestId,uint64 userId,uint256 amount,uint256 deadline)");
    /// @dev FinPro deposit from the balance: binds the product, position, amount and sponsor of the first deposit.
    bytes32 public constant FINPRO_DEPOSIT_TYPEHASH =
        keccak256(
            "FinProDeposit(address sender,uint32 productId,uint256 positionId,uint256 amount,address sponsor,uint256 deadline)"
        );
    /// @dev Check package from the balance: binds the backend purchase id, package, number of checks and price.
    bytes32 public constant CHECKS_PURCHASE_TYPEHASH =
        keccak256(
            "ChecksPurchase(address sender,uint256 purchaseId,uint256 packageId,uint256 checks,uint256 amount,uint256 deadline)"
        );
    /// @dev Raffles: the backend signs the prizes in place order, and each claim of a place.
    bytes32 public constant RAFFLE_PRIZE_TYPEHASH = keccak256("PrizeInput(uint256 tokenId,uint256 voucherValue)");
    bytes32 public constant RAFFLE_CREATE_TYPEHASH =
        keccak256(
            "RaffleCreate(address sender,uint8 prizeType,PrizeInput[] prizes,uint64 entryDeadline,bytes32 rulesHash,uint256 deadline)PrizeInput(uint256 tokenId,uint256 voucherValue)"
        );
    bytes32 public constant RAFFLE_CLAIM_TYPEHASH =
        keccak256("RaffleClaim(address sender,uint256 raffleId,uint256 place,uint256 deadline)");

    function domainSeparatorV4() internal view returns (bytes32) {
        return LibDiamond.diamondStorage().domainSeparator;
    }

    function _toTypedDataHash(bytes32 domainSeparator, bytes32 structHash) private pure returns (bytes32 digest) {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, hex"19_01")
            mstore(add(ptr, 0x02), domainSeparator)
            mstore(add(ptr, 0x22), structHash)
            digest := keccak256(ptr, 0x42)
        }
    }

    function _hashTypedDataV4(bytes32 structHash) private view returns (bytes32) {
        return _toTypedDataHash(domainSeparatorV4(), structHash);
    }

    /// @dev Checks a one-time backend signature, valid until `deadline` inclusive; no-op while verification is off.
    /// No nonce: each digest is spent once, so a repeated identical operation needs a different deadline.
    function verify(bytes32 structHash, uint256 deadline, bytes calldata signature) internal {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (!ds.signatureVerify) return;
        if (block.timestamp > deadline) revert LibErrors.DeadlineExpired();

        bytes32 digest = _hashTypedDataV4(structHash);
        if (ds._usedHashes[digest]) revert LibErrors.SignatureReplay();
        ds._usedHashes[digest] = true;
        address signer = digest.recover(signature);
        if (!ds.contracts.adminContract.hasRole(LibConstants.SIGNER_ROLE, signer)) revert LibErrors.WrongSignature();
    }

    function signatureVerifyStatus(bool status) internal {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        ds.signatureVerify = status;
        emit LibEvents.SignatureVerificationStatus(status);
    }
}
