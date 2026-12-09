// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IAdminContract} from "../../interfaces/IAdminContract.sol";
import {IVoucher} from "../../interfaces/IVoucher.sol";
import {INFT} from "../../interfaces/INFT.sol";
import {IGiftNFT} from "../../interfaces/IGiftNFT.sol";
import {ITokenReserve} from "../../interfaces/ITokenReserve.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";

/// @title LibTypes
/// @notice Structs and enums shared by the diamond facets, libraries and events.
library LibTypes {
    struct Contracts {
        IERC20 paymentToken;
        IAdminContract adminContract;
        INFT regularContract;
        INFT ambContract;
        IGiftNFT giftContract;
        IVoucher voucherContract;
        ITokenReserve tokenReserve;
        address dao;
    }

    struct Constants {
        uint256 denominator;
        uint256 priceImpactEventDuration;
        uint256 voucherDecayTime;
        uint256 voucherCutoffPeriod;
        uint256 unfreezeLimit;
        uint256 freezeTime;
        uint256 loanCutoffPeriod;
        uint256 sellAfterFee;
        uint256 autosellAfterFee;
        uint256 votesDecayTime;
        uint256 votesGracePeriod;
    }

    // Parameters

    enum PercentageError {
        AccumulativeClaimDistribute,
        TotalDistributePercent,
        TreeDistributePercent
    }

    /// key of a parameter in the store; the values key stored mappings, so append only
    enum ParameterField {
        AccumulativeTransferFee,
        AccumulativePercent,
        AccumulativeUseFee,
        SponsorPercentFirst,
        SponsorPercent,
        TokenReservePercentFirst,
        TokenReservePercent,
        ToDevsPercentFirst,
        ToDevsPercent,
        Fee,
        LoanFee,
        WithdrawalFee,
        GiftPrice,
        ClaimFrozenSponsorPercent,
        BusinessSaleFee,
        AccumulativeDecayTime,
        DecayTimeNFTM,
        TotalDistributePercent,
        GiftHoldLimit,
        BusinessSale,
        MatchingThreshold,
        AccumulativeClaimDistributeSponsor,
        AccumulativeClaimDistributeCompany,
        AccumulativeClaimDistributeTokenReserve,
        AccumulativeClaimDistributeGiftSponsor,
        AccumulativeClaimDistributeGiftCompany,
        AccumulativeClaimDistributeGiftTokenReserve,
        Distribution,
        AutoSellPeriods,
        // DA v2
        RebuyThreshold,
        SaleLimitPercent,
        LoanLtv,
        AutoSellPercents,
        ClaimDeadline,
        ManualMinLevel,
        AutoMinLevel,
        // fixed: its DAO range is the value itself
        MatchingPercent,
        // DA fees, per mille; a change applies to every later operation
        BuyFee,
        SellFee,
        AutoSellFee,
        // DAO request fee, read by the backend: max(main NFT price * percent, minimum), the minimum in USDT
        RequestFeePercent,
        RequestFeeMin,
        // NFT term, seconds from a purchase or a gift activation; a change applies to later ones, written dates stay
        RegularTerm,
        GiftTerm,
        // fee of a deposit into FinPro from the balance, per mille, to the dev balance; separate from WithdrawalFee
        FinProDepositFee
    }

    enum NftField {
        Price,
        Limit,
        AutoBuys,
        FarmingTime,
        MiningTime,
        EarnLevels
    }

    enum GiftField {
        Price,
        Limit,
        Supply
    }

    struct ParameterUpdate {
        ParameterField field;
        uint256 index;
        uint256 value;
    }

    struct ParameterRange {
        ParameterField field;
        uint256 index;
        uint256 min;
        uint256 max;
    }

    struct NFTUpdate {
        NftField field;
        uint256 value;
    }

    struct GiftUpdate {
        GiftField field;
        uint256 value;
    }

    struct Parameters {
        uint256 accumulativeTransferFee;
        uint256 accumulativePercent;
        uint256 accumulativeUseFee;
        uint256 sponsorPercentFirst;
        uint256 sponsorPercent;
        uint256 tokenReservePercentFirst;
        uint256 tokenReservePercent;
        uint256 toDevsPercentFirst;
        uint256 toDevsPercent;
        uint256 matchingPercent;
        uint256 fee;
        uint256 loanFee;
        uint256 withdrawalFee;
        uint256 giftPrice;
        uint256 claimFrozenSponsorPercent;
        uint256 businessSaleFee;
        uint32 accumulativeDecayTime;
        uint32 decayTimeNFTM;
        uint16 totalDistributePercent;
        uint16 giftHoldLimit;
        bool businessSale;
        uint80[3] matchingThresholds;
        uint16[3] accumulativeClaimDistribute;
        uint16[3] accumulativeClaimDistributeGift;
        uint8[22] distribution;
        uint24[4] autoSellPeriods;
    }

    /// DA v2 parameters the DAO changes within their ranges; shares are per mille (DENOMINATOR)
    struct DaParameters {
        uint16 rebuyThreshold; // rebuy only while the income limit left is at most this share of the NFT limit
        uint16 saleLimitPercent; // a sale takes this share of the sold value from the income limit
        uint16 loanLtv; // a loan against this share of the collateral value
        uint16[3] autoSellPercents; // auto sale stages 1-3 sell this share of the batch rest, stage 4 sells all of it
        uint32 claimDeadline; // unclaimed DA of a batch go to the node this long after the batch day 90
        uint8 manualMinLevel; // manual DA purchase from this NFT level
        uint8 autoMinLevel; // auto purchase from this NFT level
        uint16 buyFee; // of a DA purchase: this share of the money buys no DA and stays in the pool
        uint16 sellFee; // of a manual DA sale: this share of the value stays in the pool
        uint16 autoSellFee; // the same for the auto sale stages, the unclaimed DA burned to the node included
    }

    struct NFT {
        uint256 price;
        uint256 limit;
        uint256 supply;
        uint64 unlocksAfter;
        uint32 autoBuys;
        uint32 earnLevels;
        uint32 farmingTime;
        uint32 miningTime;
        uint32 level;
        bool isDisabled;
        uint32[] periods;
    }

    struct RangesNFT {
        uint256 priceMin;
        uint256 priceMax;
        uint256 limitMin;
        uint256 limitMax;
        uint256 autoBuysMin;
        uint256 autoBuysMax;
        uint256 farmingTimeMin;
        uint256 farmingTimeMax;
        uint256 miningTimeMin;
        uint256 miningTimeMax;
        uint256 earnLevelsMin;
        uint256 earnLevelsMax;
    }

    struct GiftNFT {
        uint256 price;
        uint256 limit;
        uint256 supply;
        uint256 accumulativePercent;
        uint32 earnLevels;
        uint32 level;
        uint32 allowedUpgradeLevel;
    }

    struct RangesGift {
        uint256 priceMin;
        uint256 priceMax;
        uint256 limitMin;
        uint256 limitMax;
    }

    // Resolver

    enum TypeNFT {
        NONE,
        REGULAR,
        GIFT
    }

    struct GiftRecipient {
        address recipient;
        uint256 amount;
    }

    struct GiftToMint {
        uint32 level;
        GiftRecipient[] recipients;
    }

    /// one recipient of `sendGiftBatch`: these gift token ids of the caller go to `to`
    struct GiftTransfer {
        address to;
        uint256[] tokenIds;
    }

    struct RegisteredNFT {
        uint64 owner;
        uint32 level;
        TypeNFT typeNFT;
        bool isActive;
    }

    struct UserTokenInfo {
        uint256 tokenId;
        uint256 accumulativePercent;
        uint256 price;
        uint256 limit;
        uint32 autoBuys;
        uint32 allowedDeep;
        uint32 level;
        TypeNFT typeNft;
        bool isDisabled;
        uint32[] periods;
        uint32 farmingTime;
        uint32 miningTime;
    }

    struct Voucher {
        uint256 value;
        uint256 timestamp;
    }

    /// `count` vouchers of `value` each, one kind in a purchase of several vouchers
    struct VoucherBatch {
        uint256 value;
        uint256 count;
    }

    // Tree

    struct Tree {
        uint64 up;
        uint64 left;
        uint64 right;
        uint64 sponsor;
        bool active;
    }

    // Marketing

    enum Action {
        DISTRIBUTION,
        MATCHING,
        SPONSOR,
        PURCHASE,
        TRANSFER,
        UNFREEZE,
        GIFT,
        WITHDRAW,
        BUSINESS_SALE,
        VOUCHER,
        REPAY,
        SPONSOR_ACCUMULATIVE_CLAIMED,
        SPONSOR_FREEZE_CLAIMED,
        DA_PURCHASE, // a DA purchase paid from the balance
        DA_BUDGET // the DA autobuy budget taken from the balance
    }

    enum Source {
        DISTRIBUTION,
        MATCHING,
        UNDISTRIBUTED,
        WITHDRAW,
        DEVPERCENT,
        FINPRO_DEPOSIT // the fee of a deposit into FinPro from the balance
    }

    enum LostReason {
        DEEP,
        LIMIT,
        FROZEN,
        ACCUMULATIVE,
        MATCHING,
        DA_LIMIT
    }

    enum BuyAction {
        PURCHASE,
        UPGRADE_GIFT
    }

    struct User {
        uint256 balance;
        uint256 accumulativeBalance;
        uint256 tokenId;
        uint256 limit;
        uint256 earnedByRef;
        uint256 autoBuys;
        uint256 lastAction;
        bool autoBuyEnabled;
        bool isBanned;
        // personal tree depth set by the DAO, 1-22, overrides the NFT depth either way; 0 means the NFT depth
        uint8 earnLevelsOverride;
    }

    struct Freeze {
        uint64 buyer;
        uint256 amount;
        uint256 deadline;
        bool autoBuy;
    }

    struct UserId {
        mapping(address => uint64) userToId;
        mapping(uint64 => address) idToUser;
    }

    struct BalanceUpdate {
        address user;
        uint256 amountaccumulative;
        uint256 amount;
    }

    struct Buy {
        uint256 tokenId;
        uint256 level;
    }

    struct PlaceUser {
        address up;
        bool isLeft;
        bool toBePlaced;
    }

    struct DistributionContext {
        uint256 toTokenReserve;
        uint256 toSponsor;
        uint256 toDevs;
        uint256 totalDistributed;
    }

    struct TreeDistributionContext {
        uint256 distributed;
        uint256 fee;
        uint256 undistributed;
    }

    struct ProcessPurchaseArgs {
        uint256 tokenId;
        uint256 price;
        uint256 limit;
        uint64 buyer;
        uint64 referal;
        uint32 level;
        bool exists;
        bool autoBuy;
        bool isUpgrade;
        RenewReason reason; // of the new term (MembershipRenewed)
    }

    // NFT term

    /// why a new term was written: MembershipRenewed
    enum RenewReason {
        PURCHASE, // the first regular NFT
        REBUY,
        UPGRADE, // a regular upgrade or a gift upgraded to a regular NFT, the NFT active
        AUTO_BUY, // the income limit ran out
        AUTO_RENEW, // the term ran out: the backend batch or an accrual
        AFTER_EXPIRY, // a manual purchase of any level, a rebuy or a gift upgrade of an expired NFT
        GIFT_ACTIVATION,
        TEST // TestingFacet.setExpiry, test networks only
    }

    /// why the backend batch did not renew a user: AutoRenewSkipped
    enum RenewSkip {
        NO_NFT,
        BANNED,
        ACTIVE, // not expired yet
        DISABLED, // the user's renewal is off
        GIFT, // a gift renews only by a purchase of a regular NFT
        LEVEL_CLOSED, // DAO closed the level for purchases
        NO_ATTEMPTS, // no AutoBuy left
        LOW_BALANCE, // the balance does not cover the current level price
        PRICE_NOT_CONFIRMED, // no price confirmed: the renewal was turned on before the price had to be confirmed
        PRICE_ABOVE_CONFIRMED // the current level price is above the confirmed one
    }

    /// the user's consent to a renewal by term: only `maxPrice` counts, at any level; `level` and `typeNft` are those
    /// of the NFT at the confirmation, for display
    struct RenewConsent {
        uint32 level;
        TypeNFT typeNft;
        uint256 maxPrice; // the highest price the renewal may take from the balance
    }

    // Event kinds: one event per shape, the kind tells what happened

    /// what AddressUpdated set
    enum AddressKind {
        AML_CHECKER, // setAmlChecker
        FINPRO_LEDGER, // setFinProLedger
        FINPRO_PRODUCT, // setFinProProduct, the id is the product
        HOLDER, // changeHolder
        TOKEN_RESERVE // UpgradeInit_DaPool, test networks only
    }

    /// what UserFlagSet switched
    enum UserFlag {
        AUTO_BUY, // toggleAutoBuy
        AUTO_RENEW, // not emitted any more: setAutoRenew emits AutoRenewSet; kept for the numbering
        FINPRO_CONSENT // approveFinPro, revokeFinPro
    }

    /// what Payment paid
    enum PaymentKind {
        CHECKS, // buyChecks, from the balance
        FINPRO_DEPOSIT, // depositToFinPro, from the balance
        DAO_REQUEST // payRequest, from the wallet of the payer
    }

    enum RaffleRandomnessAction {
        REQUESTED, // the value is the price paid to the VRF wrapper
        FULFILLED // the value is the random number
    }

    enum RaffleWinnerAction {
        SELECTED, // a first winner
        EXPIRED, // replaced: the claim period ran out
        CONDITIONS // replaced: the backend got a clear refusal of the conditions
    }

    enum RafflePrizeAction {
        LOCKED, // createRaffle
        RETURNED, // reclaimRafflePrizes, to the current wallet of the creator
        BURNED // a locked voucher expired and was burned
    }

    /// why a campaign stops counting against the creator's limit
    enum RaffleEndReason {
        NO_PARTICIPANTS, // cancelled
        COMMIT_TIMEOUT, // cancelled
        VRF_TIMEOUT, // cancelled
        CLOSED // drawn: every place got a winner or became returnable
    }

    /// how a voucher was spent: VoucherSpent
    enum VoucherAction {
        PURCHASE, // buyNFT
        UPGRADE, // upgradeRegular
        GIFT_UPGRADE, // upgradeGift
        REBUY, // reBuy
        EXPIRED // burnVoucher: the value left went to the Token Reserve
    }

    struct DistributeToUserVars {
        bool active; // the NFT is active or renewed in this accrual: the limit is the user's and is written back
        uint256 limit;
        uint256 toDistribute;
        uint256 fee;
        uint256 accumulativePercent;
        uint256 amountAccumulative;
        uint256 amountRegular;
        uint256 lost;
    }

    // Farming
    
    struct Mining {
        uint256 endTime;
        uint256 reward;
        uint256 tokenId;
        uint256 period;
        bool isActive;
    }   

    struct Farming {
        uint256 endTime;
        bool isActive;
    }
}
