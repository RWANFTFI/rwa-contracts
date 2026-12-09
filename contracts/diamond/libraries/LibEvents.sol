// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "./LibTypes.sol";

/// @title LibEvents
/// @notice Events emitted by the diamond facets and libraries.
library LibEvents {
    event NewDAO(address dao);

    // Parameters

    event InitialParameters(LibTypes.Parameters params, LibTypes.Constants constants);
    event ParametersRanges(LibTypes.ParameterRange[55] ranges);
    event ParametersUpdated(LibTypes.ParameterUpdate[] updates);
    event DaLegacyPrices(uint256[11] prices);
    event NftUpperBounds(uint256[10] priceMax, uint256[10] limitMax);
    event ParametersMigrated(LibTypes.Parameters params);
    event DaParametersInitialized(LibTypes.DaParameters params, uint256 loanFee, LibTypes.ParameterRange[] ranges);
    event NewNFT(uint256 index, LibTypes.NFT nft, LibTypes.RangesNFT ranges);
    event NftUpdated(uint256 level, LibTypes.NFTUpdate[] updates);
    event NftDisabledStatus(uint32 level, bool isDisabled);
    event NewGiftNFT(uint256 index, LibTypes.GiftNFT nft, LibTypes.RangesGift ranges);
    event GiftUpdated(uint32 level, LibTypes.GiftUpdate[] updates);
    event FarmingPeriodsUpdated(uint32 level, uint32[] periods);
    event TxFeeRangesChanged(uint256 min, uint256 max);
    event TxFeeChanged(uint256 fee);

    // Resolver

    event GiftGranted(address user, uint256 tokenId, uint256 level);
    event AmbassadorGranted(address indexed user, uint256 tokenId);
    event AmbassadorRevoked(address indexed user, uint256 tokenId);
    event GiftActivated(address user, uint256 tokenId);
    
    // Voucher

    event NewVoucher(address user, uint256 tokenId, uint256 price, uint256 timestamp);
    event VoucherValueReduced(uint256 tokenId, uint256 newValue);
    /// @notice A voucher spent on a purchase or burned after expiry; emitted before its burn Transfer, if any.
    /// @param action Purchase kind, or EXPIRED for a burn after the voucher's term
    /// @param amount Purchase: taken from the voucher. EXPIRED: its value moved to the Token Reserve balance
    /// @param remainder Value left on the same tokenId; 0 — used up and burned (always 0 for EXPIRED)
    /// @param level NFT level bought; 0 for EXPIRED
    event VoucherSpent(
        uint256 indexed tokenId,
        LibTypes.VoucherAction indexed action,
        address owner,
        uint256 amount,
        uint256 remainder,
        uint32 level
    );

    // Tree

    event UserPlaced(address indexed user, address sponsor, address up, bool isLeft);
    /// @notice The id of an address: a new id, or an earlier one re-emitted with its current wallet (emitUserIds).
    /// @dev A wallet change moves the id to the new address (WalletAddressSwapped, BusinessSold).
    event UserCreated(address indexed user, uint64 indexed userId);

    // Marketing

    event BalanceUpdated(
        address indexed user,
        address indexed source,
        uint256 accumulativeBalance,
        uint256 balance,
        uint256 fee,
        uint32 level,
        bool isAdd,
        LibTypes.Action action
    );
    event TokenReserveReplenishment(uint256 amount);
    event DevBalanceReplenishment(uint256 amount, LibTypes.Source source);
    event TokenBought(address indexed user, uint256 tokenId, uint256 level, uint256 autoBuys, bool autoBuy);
    event Frozen(address indexed user, address buyer, uint256 amount, uint256 deadline, uint256 index, bool autoBuy);
    event Unfrozen(address indexed user, address buyer, uint256 amount, uint256 index, bool resolved, bool autoBuy);
    event FreezeClaimed(address indexed user, uint256 amount, uint256 index);
    event Deposit(address indexed user, uint256 amount, string source);
    event Withdraw(address indexed user, uint256 amount, uint256 fee);
    event LostProfit(address indexed user, uint256 amount, LibTypes.LostReason reason);
    event BusinessSold(address indexed oldOwner, address indexed newOwner);
    event WalletAddressSwapped(address indexed oldOwner, address indexed newOwner);
    event UserBanStatus(address indexed user, bool isBanned);
    /// @notice The DAO set a user's personal depth of the tree distribution; 0 — none, the NFT's depth applies.
    event UserEarnLevelsChanged(address indexed user, uint8 oldLevels, uint8 newLevels);
    event TokenReserveClaimed(uint256 amount);
    event TokenReserveTranche(address indexed node, uint256 amount);
    event DevBalanceClaimed(uint256 amount);
    event AccumulativeTransfer(address indexed from, address indexed to, uint256 amount, uint256 fee);
    event LimitReduced(address indexed user, uint256 amount, uint256 fee, string descripion);
    event SaleLimitCharged(address indexed user, uint256 value, uint256 payout, uint256 toBalance, uint256 cut);
    event AccumulativeBalanceTimerStarted(address indexed user, uint256 timestamp);

    // Signature
    event SignatureVerificationStatus(bool status);

    // Events with an action enum

    /// @notice An address the diamond works with was set.
    /// @param id Product id for FINPRO_PRODUCT, 0 for other kinds
    /// @param value New address; 0 closes the way where the setter allows it
    event AddressUpdated(LibTypes.AddressKind indexed kind, uint256 indexed id, address value);
    /// @notice A user switch changed: AutoBuy, FinPro consent (the renewal by term emits AutoRenewSet).
    event UserFlagSet(uint64 indexed userId, LibTypes.UserFlag indexed flag, bool value);
    /// @notice A payment by backend signature; fields by `kind` below.
    /// @dev CHECKS and FINPRO_DEPOSIT lower `userId`'s balance by `amount`; DAO_REQUEST does not change any balance.
    /// @param refId CHECKS: purchase id. FINPRO_DEPOSIT: position id (new or topped up). DAO_REQUEST: request id
    /// @param itemId CHECKS: package id. FINPRO_DEPOSIT: product id. DAO_REQUEST: 0
    /// @param amount Whole sum paid. DAO_REQUEST: sent to the DA node
    /// @param fee FINPRO_DEPOSIT: part of `amount` to the dev balance. Others: 0
    /// @param count CHECKS: number of checks. Others: 0
    /// @param account CHECKS: CheckerAML revenue wallet (got `amount`). FINPRO_DEPOSIT: product invest contract (got
    /// `amount - fee`). DAO_REQUEST: the paying wallet
    event Payment(
        uint64 indexed userId,
        LibTypes.PaymentKind indexed kind,
        uint256 indexed refId,
        uint256 itemId,
        uint256 amount,
        uint256 fee,
        uint256 count,
        address account
    );

    // Raffles
    event RaffleCreated(
        uint256 indexed raffleId,
        uint64 indexed creatorId,
        address creator,
        uint8 prizeType,
        uint256 places,
        uint64 entryDeadline,
        uint32 claimPeriod,
        bytes32 rulesHash
    );
    /// @notice The prize of `place` was locked, returned to the creator's current wallet, or burned (voucher).
    /// @param voucherValue LOCKED, RETURNED: the voucher value; 0 for a Gift NFT and for BURNED
    /// @param giftLevel LOCKED: the Gift NFT level; otherwise 0
    /// @param newVoucher LOCKED: the voucher was created from the main balance for this raffle
    event RafflePrize(
        uint256 indexed raffleId,
        LibTypes.RafflePrizeAction indexed action,
        uint256 place,
        uint256 tokenId,
        uint256 voucherValue,
        uint32 giftLevel,
        bool newVoucher
    );
    event RaffleCommitted(uint256 indexed raffleId, bytes32 root, uint256 participants, string listURI);
    /// @notice A VRF request was sent or answered.
    /// @param value REQUESTED: the price paid to the VRF wrapper (wei). FULFILLED: the random number
    event RaffleRandomness(
        uint256 indexed raffleId,
        LibTypes.RaffleRandomnessAction indexed action,
        uint256 requestId,
        uint256 value
    );
    /// @notice `place` goes to participant `newIndex`: SELECTED for a first winner (pick place - 1), EXPIRED or
    /// CONDITIONS for a replacement of `oldIndex`.
    /// @param oldIndex Replaced participant; type(uint256).max for SELECTED
    /// @param newIndex New holder; type(uint256).max — no backup left, the prize is returnable to the creator
    event RaffleWinner(
        uint256 indexed raffleId,
        LibTypes.RaffleWinnerAction indexed action,
        uint256 place,
        uint256 oldIndex,
        uint256 newIndex
    );
    event RafflePrizeClaimed(
        uint256 indexed raffleId,
        uint256 place,
        uint256 index,
        address winner,
        uint256 tokenId,
        uint256 voucherValue,
        bool hasAccount
    );
    /// @notice The raffle stops counting against the creator's active limit: cancelled (all prizes returnable) or
    /// CLOSED (every place claimed or returnable).
    event RaffleEnded(uint256 indexed raffleId, LibTypes.RaffleEndReason indexed reason);
    /// @notice All raffles paused (`pausedFor` 0) or unpaused after `pausedFor` seconds.
    event RafflesPauseSet(bool paused, uint256 pausedFor);

    // NFT term

    /// @notice A new term end for the user's NFT: regular NFT purchase, gift activation or test-network setExpiry.
    /// @param expiresAt The NFT is active while block.timestamp < expiresAt
    event MembershipRenewed(
        uint64 indexed userId,
        uint256 tokenId,
        uint32 level,
        LibTypes.TypeNFT typeNft,
        uint64 expiresAt,
        LibTypes.RenewReason reason
    );
    event AutoRenewSkipped(uint64 indexed userId, LibTypes.RenewSkip reason);
    /// @notice The user turned the renewal by term on with a confirmed price, or off (level, type and price 0).
    /// @param level NFT level at the confirmation, for display; a renewal at another level still takes this price
    /// @param maxPrice The highest price a renewal may take at any level; a higher current price skips the renewal
    event AutoRenewSet(uint64 indexed userId, bool enabled, uint32 level, LibTypes.TypeNFT typeNft, uint256 maxPrice);
    /// @notice Emitted once by UpgradeInit_Membership: legacy expiry dates for NFTs without an own term, the terms
    /// (seconds) and their DAO ranges.
    event MembershipInitialized(
        uint64 legacyRegularDeadline,
        uint64 legacyGiftDeadline,
        uint256 regularTerm,
        uint256 giftTerm,
        LibTypes.ParameterRange[2] ranges
    );
    event RaffleConfigUpdated(
        address vrfWrapper,
        uint32 callbackGasLimit,
        uint16 requestConfirmations,
        uint32 claimPeriod,
        uint32 commitGrace,
        uint32 vrfTimeout,
        uint16 maxPrizes,
        uint16 maxActive
    );
}
