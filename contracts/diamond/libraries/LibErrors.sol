// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "./LibTypes.sol";

/// @title LibErrors
/// @notice Custom errors of the diamond.
library LibErrors {
    error Reentrancy();
    // Parameters

    error WrongPercentageSum(LibTypes.PercentageError reason);
    error OutOfRange(uint256 value, uint256 min, uint256 max);
    error UnknownField();
    error UnknownLevel();

    // Resolver
    error LowLevel();
    error RestrictedLevel();
    error NotAnOwner();
    error GiftActive();
    error UserActive();
    error UserNotActive();
    error OutOfStock();
    error WrongType();
    error TooManyGifts();
    error VoucherExpired();
    error VoucherActive();

    // Tree

    error UserExists();

    // Marketing

    error UserNotExists();
    error NotEnoughBalance();
    error ArraySizeMismatch();
    error DeadlineExpired();
    error WrongPercentage();
    error EarlyToWithdraw();
    error NoReferal();
    error AccessRestricted();
    error TooHighLimitToRebought();
    error WrongValue();
    error DaLegacyPricesSet();
    error WrongTxFee();
    error UserBanned();
    error UserSanctioned(address user);
    error NoFreezes();

    // Vouchers
    error TooLateForSending();
    error ZeroValue();
    error ZeroAddress();

    // Roles
    error MissingRole(bytes32);
    error OnlyDAO();

    error EmptyLimit();

    // Signature

    error WrongSignature();
    error SignatureReplay();

    // NFT term
    error MembershipAlreadyInitialized(); // the init runs once
    error NotDocumentTerms(); // on BSC mainnet the init takes only the fixed terms and ranges
    error NoMembershipTerm(); // the NFT term is 0 (no UpgradeInit_Membership): a purchase would expire at once
    error NotOwnerOrUser(); // TestingFacet.setExpiry, test networks only

    // Raffles
    error PrizeReserved(); // the Gift NFT or voucher is a prize of a raffle
    error VoucherTooSmall(); // below VOUCHER_MIN_VALUE
    error VoucherTooShort(uint256 tokenId); // expires before the raffle can end
    error RafflesPaused();
    error RaffleWrongConfig();
    error RaffleWrongPrizes();
    error RaffleWrongDeadline();
    error RaffleTooManyActive();
    error RaffleWrongStatus();
    error RaffleTooEarly();
    error RaffleTooLate();
    error RaffleFeeTooLow(uint256 price);
    error RaffleWrongPlace(uint256 place);
    error RafflePlaceClosed(uint256 place);
    error RaffleNotWinner();
    error RaffleClaimExpired();
    error RaffleBadProof();
    error RaffleNotExpired();
    error RaffleNotReturnable(uint256 place);
    error RaffleNotCreator();
    error RaffleReplaceOrder(uint256 place); // this place was freed earlier: replace it first
    error OnlyVRFWrapper(address caller);
    error ChecksPurchasePaid(uint256 purchaseId);
    error AmlCheckerNotSet();
    error RequestAlreadyPaid(uint256 requestId);
    error SelfTransfer(); // the accumulative balance goes to another account only
}
