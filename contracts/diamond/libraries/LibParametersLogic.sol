// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibTypes} from "./LibTypes.sol";
import {LibErrors} from "./LibErrors.sol";
import {LibEvents} from "./LibEvents.sol";
import {LibConstants} from "./LibConstants.sol";

/// @title LibParametersLogic
/// @notice Marketing and DA parameters: initial values, DAO ranges, updates and NFT type settings.
/// @dev Parameters live in a key-value store (ParameterField, index); parameter, NFT and gift updates check ranges.
library LibParametersLogic {
    using LibParametersStorage for LibParametersStorage.ParametersStorage;

    // lengths of the array parameters: the key-value store keeps no length
    uint256 constant DISTRIBUTION_LEVELS = 22;
    uint256 constant MATCHING_LEVELS = 3;
    uint256 constant AUTO_SELL_PERIODS = 4;
    uint256 constant AUTO_SELL_STAGES = 3;

    // DA purchase fee, per mille: 10% (DAO 10-20%)
    uint256 constant BUY_FEE = 100;
    uint256 constant BUY_FEE_MIN = 100;
    uint256 constant BUY_FEE_MAX = 200;

    // DA loan fee, per mille of the loan, taken at issue: 15% (DAO 5-25%)
    uint256 constant LOAN_FEE = 150;
    uint256 constant LOAN_FEE_MIN = 50;
    uint256 constant LOAN_FEE_MAX = 250;

    // DA sale fees, per mille: a manual sale 15% (DAO 10-20%), the auto sale 20% (DAO 20-25%)
    uint256 constant SELL_FEE = 150;
    uint256 constant SELL_FEE_MIN = 100;
    uint256 constant SELL_FEE_MAX = 200;
    uint256 constant AUTO_SELL_FEE = 200;
    uint256 constant AUTO_SELL_FEE_MIN = 200;
    uint256 constant AUTO_SELL_FEE_MAX = 250;

    // fee of a deposit into FinPro from the balance, per mille: 0 by default (DAO 0-5%)
    uint256 constant FINPRO_DEPOSIT_FEE_MAX = 50;

    struct RangeSetup {
        LibTypes.ParameterField field;
        uint256 index;
        uint256 min;
        uint256 max;
    }

    /// @dev Sets the NFT and gift types, parameters, DAO ranges and tx fee bounds; unlocksAfter is relative to now.
    function init(
        LibTypes.NFT[] memory nfts,
        LibTypes.RangesNFT[] memory nftRanges,
        LibTypes.GiftNFT[] memory gifts,
        LibTypes.RangesGift[] memory giftRanges
    ) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        ps.regularTypes.push();
        ps.giftTypes.push();
        ps.minGiftValues[LibTypes.GiftField.Price].push();
        ps.maxGiftValues[LibTypes.GiftField.Price].push();
        ps.minGiftValues[LibTypes.GiftField.Limit].push();
        ps.maxGiftValues[LibTypes.GiftField.Limit].push();
        ps.minGiftValues[LibTypes.GiftField.Supply].push();
        ps.maxGiftValues[LibTypes.GiftField.Supply].push();

        ps.txFeeMin = 0.00003 ether;
        ps.txFeeMax = 0.005 ether;

        for (uint256 i = 0; i < nfts.length; i++) {
            nfts[i].unlocksAfter += uint64(block.timestamp);
            ps.regularTypes.push(nfts[i]);
        }

        for (uint256 i = 0; i < gifts.length; i++) {
            addGiftNFT(gifts[i], giftRanges[i]);
        }

        uint8[22] memory distributionPercents = [
            0,
            10,
            20,
            20,
            30,
            30,
            40,
            40,
            40,
            40,
            40,
            40,
            40,
            40,
            50,
            0,
            0,
            0,
            0,
            0,
            0,
            0
        ];
        _store(
            ps,
            LibTypes.Parameters({
                accumulativeTransferFee: 200,
                accumulativePercent: 200,
                accumulativeUseFee: 200,
                sponsorPercentFirst: 300,
                sponsorPercent: 200,
                tokenReservePercentFirst: 0,
                tokenReservePercent: 100,
                toDevsPercentFirst: 70,
                toDevsPercent: 70,
                matchingPercent: 50,
                fee: 50,
                loanFee: 50,
                withdrawalFee: 0,
                giftPrice: 0,
                claimFrozenSponsorPercent: 300,
                businessSaleFee: 500 * 10 ** 18,
                accumulativeDecayTime: 120 days,
                decayTimeNFTM: 72 hours,
                totalDistributePercent: 480,
                giftHoldLimit: 100,
                businessSale: false,
                matchingThresholds: [0, uint80(1000 * 10 ** 18), uint80(3000 * 10 ** 18)],
                accumulativeClaimDistribute: [uint16(300), uint16(0), uint16(700)],
                accumulativeClaimDistributeGift: [uint16(200), 0, uint16(800)],
                distribution: distributionPercents,
                autoSellPeriods: [120 days, 90 days, 90 days, 65 days]
            })
        );

        _setRangesNFT(nftRanges, nfts);
        _setRanges();

        _checkParameters();
        emit LibEvents.InitialParameters(parameters(), getConstants());
    }

    /// @dev Appends a gift type with its price and limit ranges; its supply is unbounded.
    function addGiftNFT(LibTypes.GiftNFT memory gift, LibTypes.RangesGift memory ranges) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        gift.level = uint32(ps.giftTypes.length);
        ps.giftTypes.push(gift);
        _setRangeGift(ps, LibTypes.GiftField.Price, ranges.priceMin, ranges.priceMax);
        _setRangeGift(ps, LibTypes.GiftField.Limit, ranges.limitMin, ranges.limitMax);
        _setRangeGift(ps, LibTypes.GiftField.Supply, 0, type(uint256).max);
        emit LibEvents.NewGiftNFT(gift.level, gift, ranges);
    }

    function _setRangeGift(
        LibParametersStorage.ParametersStorage storage ps,
        LibTypes.GiftField field,
        uint256 min,
        uint256 max
    ) private {
        ps.minGiftValues[field].push(min);
        ps.maxGiftValues[field].push(max);
    }

    function _updateGiftField(
        LibParametersStorage.ParametersStorage storage ps,
        uint32 level,
        LibTypes.GiftUpdate calldata update
    ) private {
        uint256 minVal = ps.minGiftValues[update.field][level];
        // the limit has no upper bound, only the minimum
        uint256 maxVal = update.field == LibTypes.GiftField.Limit
            ? type(uint256).max
            : ps.maxGiftValues[update.field][level];
        if (update.value < minVal || update.value > maxVal) revert LibErrors.OutOfRange(update.value, minVal, maxVal);
        if (update.field == LibTypes.GiftField.Price) {
            ps.giftTypes[level].price = update.value;
        } else if (update.field == LibTypes.GiftField.Limit) {
            ps.giftTypes[level].limit = update.value;
        } else if (update.field == LibTypes.GiftField.Supply) {
            ps.giftTypes[level].supply = update.value;
        } else {
            revert LibErrors.UnknownField();
        }
    }

    function _applyParameterUpdate(LibTypes.ParameterUpdate calldata update) private {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        uint256 minVal = ps.minParamValues[update.field][update.index];
        uint256 maxVal = ps.maxParamValues[update.field][update.index];
        // a key without a range is not a parameter; a single value has its range at index 0 only
        if (update.index != 0 && minVal == 0 && maxVal == 0) revert LibErrors.OutOfRange(update.index, 0, 0);
        if (update.value < minVal || update.value > maxVal) revert LibErrors.OutOfRange(update.value, minVal, maxVal);
        ps.values[update.field][update.index] = update.value;
    }

    /// @dev Writes a Parameters struct into the store; the matching percent is fixed (range = its value).
    function _store(LibParametersStorage.ParametersStorage storage ps, LibTypes.Parameters memory p) private {
        _set(ps, LibTypes.ParameterField.AccumulativeTransferFee, p.accumulativeTransferFee);
        _set(ps, LibTypes.ParameterField.AccumulativePercent, p.accumulativePercent);
        _set(ps, LibTypes.ParameterField.AccumulativeUseFee, p.accumulativeUseFee);
        _set(ps, LibTypes.ParameterField.SponsorPercentFirst, p.sponsorPercentFirst);
        _set(ps, LibTypes.ParameterField.SponsorPercent, p.sponsorPercent);
        _set(ps, LibTypes.ParameterField.TokenReservePercentFirst, p.tokenReservePercentFirst);
        _set(ps, LibTypes.ParameterField.TokenReservePercent, p.tokenReservePercent);
        _set(ps, LibTypes.ParameterField.ToDevsPercentFirst, p.toDevsPercentFirst);
        _set(ps, LibTypes.ParameterField.ToDevsPercent, p.toDevsPercent);
        _set(ps, LibTypes.ParameterField.MatchingPercent, p.matchingPercent);
        _set(ps, LibTypes.ParameterField.Fee, p.fee);
        _set(ps, LibTypes.ParameterField.LoanFee, p.loanFee);
        _set(ps, LibTypes.ParameterField.WithdrawalFee, p.withdrawalFee);
        _set(ps, LibTypes.ParameterField.GiftPrice, p.giftPrice);
        _set(ps, LibTypes.ParameterField.ClaimFrozenSponsorPercent, p.claimFrozenSponsorPercent);
        _set(ps, LibTypes.ParameterField.BusinessSaleFee, p.businessSaleFee);
        _set(ps, LibTypes.ParameterField.AccumulativeDecayTime, p.accumulativeDecayTime);
        _set(ps, LibTypes.ParameterField.DecayTimeNFTM, p.decayTimeNFTM);
        _set(ps, LibTypes.ParameterField.TotalDistributePercent, p.totalDistributePercent);
        _set(ps, LibTypes.ParameterField.GiftHoldLimit, p.giftHoldLimit);
        _set(ps, LibTypes.ParameterField.BusinessSale, p.businessSale ? 1 : 0);
        _set(ps, LibTypes.ParameterField.AccumulativeClaimDistributeSponsor, p.accumulativeClaimDistribute[0]);
        _set(ps, LibTypes.ParameterField.AccumulativeClaimDistributeCompany, p.accumulativeClaimDistribute[1]);
        _set(ps, LibTypes.ParameterField.AccumulativeClaimDistributeTokenReserve, p.accumulativeClaimDistribute[2]);
        _set(ps, LibTypes.ParameterField.AccumulativeClaimDistributeGiftSponsor, p.accumulativeClaimDistributeGift[0]);
        _set(ps, LibTypes.ParameterField.AccumulativeClaimDistributeGiftCompany, p.accumulativeClaimDistributeGift[1]);
        _set(ps, LibTypes.ParameterField.AccumulativeClaimDistributeGiftTokenReserve, p.accumulativeClaimDistributeGift[2]);
        for (uint256 i; i < MATCHING_LEVELS; i++) ps.values[LibTypes.ParameterField.MatchingThreshold][i] = p.matchingThresholds[i];
        for (uint256 i; i < DISTRIBUTION_LEVELS; i++) ps.values[LibTypes.ParameterField.Distribution][i] = p.distribution[i];
        for (uint256 i; i < AUTO_SELL_PERIODS; i++) ps.values[LibTypes.ParameterField.AutoSellPeriods][i] = p.autoSellPeriods[i];
        _setRange(ps, LibTypes.ParameterField.MatchingPercent, p.matchingPercent, p.matchingPercent);
    }

    function _set(
        LibParametersStorage.ParametersStorage storage ps,
        LibTypes.ParameterField field,
        uint256 value
    ) private {
        ps.values[field][0] = value;
    }

    /// @dev Copies legacyParameters into the store unless filled (MatchingPercent range set); then checks the sums.
    function migrate() internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        if (ps.maxParamValues[LibTypes.ParameterField.MatchingPercent][0] == 0) {
            _store(ps, ps.legacyParameters);
            emit LibEvents.ParametersMigrated(parameters());
        }
        _checkParameters();
    }

    /// @dev The stored values as a Parameters struct, for the getters and events.
    function parameters() internal view returns (LibTypes.Parameters memory p) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        p.accumulativeTransferFee = ps.get(LibTypes.ParameterField.AccumulativeTransferFee);
        p.accumulativePercent = ps.get(LibTypes.ParameterField.AccumulativePercent);
        p.accumulativeUseFee = ps.get(LibTypes.ParameterField.AccumulativeUseFee);
        p.sponsorPercentFirst = ps.get(LibTypes.ParameterField.SponsorPercentFirst);
        p.sponsorPercent = ps.get(LibTypes.ParameterField.SponsorPercent);
        p.tokenReservePercentFirst = ps.get(LibTypes.ParameterField.TokenReservePercentFirst);
        p.tokenReservePercent = ps.get(LibTypes.ParameterField.TokenReservePercent);
        p.toDevsPercentFirst = ps.get(LibTypes.ParameterField.ToDevsPercentFirst);
        p.toDevsPercent = ps.get(LibTypes.ParameterField.ToDevsPercent);
        p.matchingPercent = ps.get(LibTypes.ParameterField.MatchingPercent);
        p.fee = ps.get(LibTypes.ParameterField.Fee);
        p.loanFee = ps.get(LibTypes.ParameterField.LoanFee);
        p.withdrawalFee = ps.get(LibTypes.ParameterField.WithdrawalFee);
        p.giftPrice = ps.get(LibTypes.ParameterField.GiftPrice);
        p.claimFrozenSponsorPercent = ps.get(LibTypes.ParameterField.ClaimFrozenSponsorPercent);
        p.businessSaleFee = ps.get(LibTypes.ParameterField.BusinessSaleFee);
        p.accumulativeDecayTime = uint32(ps.get(LibTypes.ParameterField.AccumulativeDecayTime));
        p.decayTimeNFTM = uint32(ps.get(LibTypes.ParameterField.DecayTimeNFTM));
        p.totalDistributePercent = uint16(ps.get(LibTypes.ParameterField.TotalDistributePercent));
        p.giftHoldLimit = uint16(ps.get(LibTypes.ParameterField.GiftHoldLimit));
        p.businessSale = ps.get(LibTypes.ParameterField.BusinessSale) != 0;
        p.accumulativeClaimDistribute = accumulativeClaimDistribute();
        p.accumulativeClaimDistributeGift = accumulativeClaimDistributeGift();
        p.matchingThresholds = matchingThresholds();
        p.distribution = distribution();
        p.autoSellPeriods = autoSellPeriods();
    }

    function matchingThresholds() internal view returns (uint80[3] memory a) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        for (uint256 i; i < MATCHING_LEVELS; i++) a[i] = uint80(ps.get(LibTypes.ParameterField.MatchingThreshold, i));
    }

    function accumulativeClaimDistribute() internal view returns (uint16[3] memory a) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        a[0] = uint16(ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeSponsor));
        a[1] = uint16(ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeCompany));
        a[2] = uint16(ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeTokenReserve));
    }

    function accumulativeClaimDistributeGift() internal view returns (uint16[3] memory a) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        a[0] = uint16(ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftSponsor));
        a[1] = uint16(ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftCompany));
        a[2] = uint16(ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftTokenReserve));
    }

    function distribution() internal view returns (uint8[22] memory a) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        for (uint256 i; i < DISTRIBUTION_LEVELS; i++) a[i] = uint8(ps.get(LibTypes.ParameterField.Distribution, i));
    }

    function autoSellPeriods() internal view returns (uint24[4] memory a) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        for (uint256 i; i < AUTO_SELL_PERIODS; i++) a[i] = uint24(ps.get(LibTypes.ParameterField.AutoSellPeriods, i));
    }

    function daParameters() internal view returns (LibTypes.DaParameters memory p) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        p.rebuyThreshold = uint16(ps.get(LibTypes.ParameterField.RebuyThreshold));
        p.saleLimitPercent = uint16(ps.get(LibTypes.ParameterField.SaleLimitPercent));
        p.loanLtv = uint16(ps.get(LibTypes.ParameterField.LoanLtv));
        for (uint256 i; i < AUTO_SELL_STAGES; i++) p.autoSellPercents[i] = uint16(ps.get(LibTypes.ParameterField.AutoSellPercents, i));
        p.claimDeadline = uint32(ps.get(LibTypes.ParameterField.ClaimDeadline));
        p.manualMinLevel = uint8(ps.get(LibTypes.ParameterField.ManualMinLevel));
        p.autoMinLevel = uint8(ps.get(LibTypes.ParameterField.AutoMinLevel));
        p.buyFee = uint16(ps.get(LibTypes.ParameterField.BuyFee));
        p.sellFee = uint16(ps.get(LibTypes.ParameterField.SellFee));
        p.autoSellFee = uint16(ps.get(LibTypes.ParameterField.AutoSellFee));
    }

    /// @dev Reverts unless claim splits sum to 100%, tree levels to TotalDistributePercent, purchase shares fit 100%.
    function _checkParameters() private view {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        uint256 accumulativeClaimDistributeSum = ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeSponsor) +
            ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeCompany) +
            ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeTokenReserve);
        uint256 accumulativeClaimDistributeGiftSum = ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftSponsor) +
            ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftCompany) +
            ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftTokenReserve);
        if (
            accumulativeClaimDistributeSum != LibConstants.DENOMINATOR ||
            accumulativeClaimDistributeGiftSum != LibConstants.DENOMINATOR
        ) revert LibErrors.WrongPercentageSum(LibTypes.PercentageError.AccumulativeClaimDistribute);

        uint256 totalDistributePercent = ps.get(LibTypes.ParameterField.TotalDistributePercent);
        uint256 treeDistributed;
        for (uint256 index; index < DISTRIBUTION_LEVELS; index++) {
            treeDistributed += ps.get(LibTypes.ParameterField.Distribution, index);
        }
        if (treeDistributed != totalDistributePercent)
            revert LibErrors.WrongPercentageSum(LibTypes.PercentageError.TreeDistributePercent);

        // the three matching levels are counted rounded up: a purchase pays each of them its share of the sponsor's
        // bonus, and a share rounded down here would let the sum of a purchase pass its price
        uint256 matchingPercent = ps.get(LibTypes.ParameterField.MatchingPercent);
        uint256 sponsorPercentFirst = ps.get(LibTypes.ParameterField.SponsorPercentFirst);
        uint256 sponsorPercent = ps.get(LibTypes.ParameterField.SponsorPercent);
        uint256 totalDistributedFirst = totalDistributePercent +
            sponsorPercentFirst +
            ps.get(LibTypes.ParameterField.TokenReservePercentFirst) +
            ps.get(LibTypes.ParameterField.ToDevsPercentFirst) +
            (sponsorPercentFirst * matchingPercent * 3 + LibConstants.DENOMINATOR - 1) /
            LibConstants.DENOMINATOR;
        uint256 totalDistributed = totalDistributePercent +
            sponsorPercent +
            ps.get(LibTypes.ParameterField.TokenReservePercent) +
            ps.get(LibTypes.ParameterField.ToDevsPercent) +
            (sponsorPercent * matchingPercent * 3 + LibConstants.DENOMINATOR - 1) /
            LibConstants.DENOMINATOR;
        if (totalDistributedFirst > LibConstants.DENOMINATOR || totalDistributed > LibConstants.DENOMINATOR)
            revert LibErrors.WrongPercentageSum(LibTypes.PercentageError.TotalDistributePercent);
    }

    function _applyNftUpdate(
        LibParametersStorage.ParametersStorage storage ps,
        uint256 level,
        LibTypes.NFTUpdate calldata update
    ) internal {
        uint256 minVal = ps.minNftValues[update.field][level];
        uint256 maxVal = ps.maxNftValues[update.field][level];
        if (update.value < minVal || update.value > maxVal) revert LibErrors.OutOfRange(update.value, minVal, maxVal);

        if (update.field == LibTypes.NftField.Price) {
            ps.regularTypes[level].price = update.value;
        } else if (update.field == LibTypes.NftField.Limit) {
            ps.regularTypes[level].limit = update.value;
        } else if (update.field == LibTypes.NftField.AutoBuys) {
            ps.regularTypes[level].autoBuys = uint32(update.value);
        } else if (update.field == LibTypes.NftField.FarmingTime) {
            ps.regularTypes[level].farmingTime = uint32(update.value);
        } else if (update.field == LibTypes.NftField.MiningTime) {
            ps.regularTypes[level].miningTime = uint32(update.value);
        } else if (update.field == LibTypes.NftField.EarnLevels) {
            ps.regularTypes[level].earnLevels = uint32(update.value);
        }
    }

    function _setRange(
        LibParametersStorage.ParametersStorage storage ps,
        LibTypes.ParameterField field,
        uint256 minVal,
        uint256 maxVal
    ) private returns (LibTypes.ParameterRange memory) {
        return _setRange(ps, field, 0, minVal, maxVal);
    }

    function _setRange(
        LibParametersStorage.ParametersStorage storage ps,
        LibTypes.ParameterField field,
        uint256 index,
        uint256 minVal,
        uint256 maxVal
    ) private returns (LibTypes.ParameterRange memory) {
        ps.minParamValues[field][index] = minVal;
        ps.maxParamValues[field][index] = maxVal;
        return LibTypes.ParameterRange(field, index, minVal, maxVal);
    }

    function _setRanges() private {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        LibTypes.ParameterRange[55] memory ranges;

        RangeSetup[55] memory setups = [
            RangeSetup(LibTypes.ParameterField.ToDevsPercentFirst, 0, 20, 100),
            RangeSetup(LibTypes.ParameterField.ToDevsPercent, 0, 20, 100),
            RangeSetup(LibTypes.ParameterField.AccumulativePercent, 0, 150, 300),
            RangeSetup(LibTypes.ParameterField.AccumulativeUseFee, 0, 100, 300),
            RangeSetup(LibTypes.ParameterField.AccumulativeClaimDistributeSponsor, 0, 0, 300),
            RangeSetup(LibTypes.ParameterField.AccumulativeClaimDistributeCompany, 0, 0, 300),
            RangeSetup(LibTypes.ParameterField.AccumulativeClaimDistributeTokenReserve, 0, 500, 1000),
            RangeSetup(LibTypes.ParameterField.AccumulativeClaimDistributeGiftSponsor, 0, 0, 300),
            RangeSetup(LibTypes.ParameterField.AccumulativeClaimDistributeGiftCompany, 0, 0, 300),
            RangeSetup(LibTypes.ParameterField.AccumulativeClaimDistributeGiftTokenReserve, 0, 500, 1000),
            RangeSetup(LibTypes.ParameterField.AccumulativeDecayTime, 0, 90 days, 180 days),
            RangeSetup(LibTypes.ParameterField.MatchingThreshold, 0, 0, 0),
            RangeSetup(LibTypes.ParameterField.MatchingThreshold, 1, 1_000 * 10 ** 18, 5_000 * 10 ** 18),
            RangeSetup(LibTypes.ParameterField.MatchingThreshold, 2, 3_000 * 10 ** 18, 7_000 * 10 ** 18),
            RangeSetup(LibTypes.ParameterField.Fee, 0, 50, 150),
            RangeSetup(LibTypes.ParameterField.LoanFee, 0, 0, 50),
            RangeSetup(LibTypes.ParameterField.WithdrawalFee, 0, 0, 50),
            RangeSetup(LibTypes.ParameterField.GiftPrice, 0, 0, 25 * 10 ** 18),
            RangeSetup(LibTypes.ParameterField.ClaimFrozenSponsorPercent, 0, 0, 300),
            RangeSetup(LibTypes.ParameterField.BusinessSaleFee, 0, 0, 500 * 10 ** 18),
            RangeSetup(LibTypes.ParameterField.TokenReservePercentFirst, 0, 0, 300),
            RangeSetup(LibTypes.ParameterField.TokenReservePercent, 0, 100, 300),
            RangeSetup(LibTypes.ParameterField.AccumulativeTransferFee, 0, 100, 300),
            RangeSetup(LibTypes.ParameterField.DecayTimeNFTM, 0, 24 hours, 96 hours),
            RangeSetup(LibTypes.ParameterField.TotalDistributePercent, 0, 0, 1000),
            RangeSetup(LibTypes.ParameterField.GiftHoldLimit, 0, 1, 400),
            RangeSetup(LibTypes.ParameterField.BusinessSale, 0, 0, 1),
            RangeSetup(LibTypes.ParameterField.SponsorPercentFirst, 0, 100, 350),
            RangeSetup(LibTypes.ParameterField.SponsorPercent, 0, 100, 350),
            RangeSetup(LibTypes.ParameterField.Distribution, 0, 0, 0),
            RangeSetup(LibTypes.ParameterField.Distribution, 1, 10, 20),
            RangeSetup(LibTypes.ParameterField.Distribution, 2, 20, 30),
            RangeSetup(LibTypes.ParameterField.Distribution, 3, 20, 30),
            RangeSetup(LibTypes.ParameterField.Distribution, 4, 30, 40),
            RangeSetup(LibTypes.ParameterField.Distribution, 5, 30, 40),
            RangeSetup(LibTypes.ParameterField.Distribution, 6, 40, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 7, 40, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 8, 40, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 9, 30, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 10, 30, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 11, 30, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 12, 30, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 13, 30, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 14, 30, 50),
            RangeSetup(LibTypes.ParameterField.Distribution, 15, 0, 25),
            RangeSetup(LibTypes.ParameterField.Distribution, 16, 0, 25),
            RangeSetup(LibTypes.ParameterField.Distribution, 17, 0, 25),
            RangeSetup(LibTypes.ParameterField.Distribution, 18, 0, 25),
            RangeSetup(LibTypes.ParameterField.Distribution, 19, 0, 25),
            RangeSetup(LibTypes.ParameterField.Distribution, 20, 0, 25),
            RangeSetup(LibTypes.ParameterField.Distribution, 21, 0, 25),
            RangeSetup(LibTypes.ParameterField.AutoSellPeriods, 0, 60 days, 120 days),
            RangeSetup(LibTypes.ParameterField.AutoSellPeriods, 1, 60 days, 120 days),
            RangeSetup(LibTypes.ParameterField.AutoSellPeriods, 2, 60 days, 120 days),
            RangeSetup(LibTypes.ParameterField.AutoSellPeriods, 3, 60 days, 120 days)
        ];
        for (uint256 i = 0; i < setups.length; i++) {
            ranges[i] = _setRange(ps, setups[i].field, setups[i].index, setups[i].min, setups[i].max);
        }
        emit LibEvents.ParametersRanges(ranges);
    }

    /// @dev Sets the DA v2 parameters, fees and DAO ranges; fixes each auto sale period (range = its value).
    function initDa() internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        _set(ps, LibTypes.ParameterField.RebuyThreshold, 900);
        _set(ps, LibTypes.ParameterField.SaleLimitPercent, 100);
        _set(ps, LibTypes.ParameterField.LoanLtv, 800);
        ps.values[LibTypes.ParameterField.AutoSellPercents][0] = 250;
        ps.values[LibTypes.ParameterField.AutoSellPercents][1] = 400;
        ps.values[LibTypes.ParameterField.AutoSellPercents][2] = 500;
        _set(ps, LibTypes.ParameterField.ClaimDeadline, 120 days);
        _set(ps, LibTypes.ParameterField.ManualMinLevel, 3);
        _set(ps, LibTypes.ParameterField.AutoMinLevel, 4);
        _set(ps, LibTypes.ParameterField.LoanFee, LOAN_FEE);

        _set(ps, LibTypes.ParameterField.BuyFee, BUY_FEE);
        _set(ps, LibTypes.ParameterField.SellFee, SELL_FEE);
        _set(ps, LibTypes.ParameterField.AutoSellFee, AUTO_SELL_FEE);
        // DAO request fee: 5% of the main NFT price, at least 10 USDT (18 decimals, as BSC USDT)
        _set(ps, LibTypes.ParameterField.RequestFeePercent, 50);
        _set(ps, LibTypes.ParameterField.RequestFeeMin, 10e18);
        // fee of a deposit into FinPro from the balance: 0 until the DAO sets it
        _set(ps, LibTypes.ParameterField.FinProDepositFee, 0);

        RangeSetup[16] memory setups = [
            RangeSetup(LibTypes.ParameterField.FinProDepositFee, 0, 0, FINPRO_DEPOSIT_FEE_MAX),
            RangeSetup(LibTypes.ParameterField.RequestFeePercent, 0, 10, 200),
            RangeSetup(LibTypes.ParameterField.RequestFeeMin, 0, 5e18, 1000e18),
            RangeSetup(LibTypes.ParameterField.BuyFee, 0, BUY_FEE_MIN, BUY_FEE_MAX),
            RangeSetup(LibTypes.ParameterField.SellFee, 0, SELL_FEE_MIN, SELL_FEE_MAX),
            RangeSetup(LibTypes.ParameterField.AutoSellFee, 0, AUTO_SELL_FEE_MIN, AUTO_SELL_FEE_MAX),
            RangeSetup(LibTypes.ParameterField.RebuyThreshold, 0, 300, 1000),
            RangeSetup(LibTypes.ParameterField.SaleLimitPercent, 0, 100, 500),
            RangeSetup(LibTypes.ParameterField.LoanLtv, 0, 700, 800),
            RangeSetup(LibTypes.ParameterField.LoanFee, 0, LOAN_FEE_MIN, LOAN_FEE_MAX),
            RangeSetup(LibTypes.ParameterField.AutoSellPercents, 0, 250, 400),
            RangeSetup(LibTypes.ParameterField.AutoSellPercents, 1, 400, 600),
            RangeSetup(LibTypes.ParameterField.AutoSellPercents, 2, 500, 700),
            RangeSetup(LibTypes.ParameterField.ClaimDeadline, 0, 120 days, 365 days),
            RangeSetup(LibTypes.ParameterField.ManualMinLevel, 0, 1, 10),
            RangeSetup(LibTypes.ParameterField.AutoMinLevel, 0, 1, 10)
        ];
        LibTypes.ParameterRange[] memory ranges = new LibTypes.ParameterRange[](setups.length + AUTO_SELL_PERIODS);
        for (uint256 i = 0; i < setups.length; i++) {
            ranges[i] = _setRange(ps, setups[i].field, setups[i].index, setups[i].min, setups[i].max);
        }
        for (uint256 i = 0; i < AUTO_SELL_PERIODS; i++) {
            uint256 period = ps.get(LibTypes.ParameterField.AutoSellPeriods, i);
            ranges[setups.length + i] = _setRange(ps, LibTypes.ParameterField.AutoSellPeriods, i, period, period);
        }
        emit LibEvents.DaParametersInitialized(daParameters(), ps.get(LibTypes.ParameterField.LoanFee), ranges);
        // the request fee values are not in DaParameters: the backend gets them as a DAO change, from events only
        LibTypes.ParameterUpdate[] memory updates = new LibTypes.ParameterUpdate[](2);
        updates[0] = LibTypes.ParameterUpdate(LibTypes.ParameterField.RequestFeePercent, 0, ps.get(LibTypes.ParameterField.RequestFeePercent));
        updates[1] = LibTypes.ParameterUpdate(LibTypes.ParameterField.RequestFeeMin, 0, ps.get(LibTypes.ParameterField.RequestFeeMin));
        emit LibEvents.ParametersUpdated(updates);
    }

    /// @dev Rewrites the sale fees and ranges of initDa over an older DA v2 init (test networks only); no range event.
    function setDaSaleFees() internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        require(ps.maxParamValues[LibTypes.ParameterField.SellFee][0] != 0, "DA v2 not initialized");
        _set(ps, LibTypes.ParameterField.SellFee, SELL_FEE);
        _set(ps, LibTypes.ParameterField.AutoSellFee, AUTO_SELL_FEE);
        _setRange(ps, LibTypes.ParameterField.SellFee, 0, SELL_FEE_MIN, SELL_FEE_MAX);
        _setRange(ps, LibTypes.ParameterField.AutoSellFee, 0, AUTO_SELL_FEE_MIN, AUTO_SELL_FEE_MAX);
        LibTypes.ParameterUpdate[] memory updates = new LibTypes.ParameterUpdate[](2);
        updates[0] = LibTypes.ParameterUpdate(LibTypes.ParameterField.SellFee, 0, SELL_FEE);
        updates[1] = LibTypes.ParameterUpdate(LibTypes.ParameterField.AutoSellFee, 0, AUTO_SELL_FEE);
        emit LibEvents.ParametersUpdated(updates);
    }

    /// @dev Sets the FinPro deposit fee range over an older DA v2 init (test networks only); value kept, no event.
    function setFinProDepositFeeRange() internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        require(ps.maxParamValues[LibTypes.ParameterField.SellFee][0] != 0, "DA v2 not initialized");
        _setRange(ps, LibTypes.ParameterField.FinProDepositFee, 0, 0, FINPRO_DEPOSIT_FEE_MAX);
    }

    /// @dev Sets the DA purchase fee range over an older DA v2 init (test networks only); value kept, no event.
    function setDaBuyFeeRange() internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        require(ps.maxParamValues[LibTypes.ParameterField.SellFee][0] != 0, "DA v2 not initialized");
        _setRange(ps, LibTypes.ParameterField.BuyFee, 0, BUY_FEE_MIN, BUY_FEE_MAX);
    }

    /// @dev Rewrites the loan fee and range of initDa over an older DA v2 init (test networks only); emits the value.
    function setDaLoanFee() internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        require(ps.maxParamValues[LibTypes.ParameterField.SellFee][0] != 0, "DA v2 not initialized");
        _set(ps, LibTypes.ParameterField.LoanFee, LOAN_FEE);
        _setRange(ps, LibTypes.ParameterField.LoanFee, 0, LOAN_FEE_MIN, LOAN_FEE_MAX);
        LibTypes.ParameterUpdate[] memory updates = new LibTypes.ParameterUpdate[](1);
        updates[0] = LibTypes.ParameterUpdate(LibTypes.ParameterField.LoanFee, 0, LOAN_FEE);
        emit LibEvents.ParametersUpdated(updates);
    }

    /// @dev Sets the range maxima of regular NFT price and limit, levels 1-10; a bound below the current value reverts.
    function setNftUpperBounds(uint256[10] calldata priceMax, uint256[10] calldata limitMax) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        for (uint256 i = 0; i < 10; i++) {
            uint256 level = i + 1;
            LibTypes.NFT storage nft = ps.regularTypes[level];
            if (priceMax[i] < nft.price) revert LibErrors.OutOfRange(priceMax[i], nft.price, type(uint256).max);
            if (limitMax[i] < nft.limit) revert LibErrors.OutOfRange(limitMax[i], nft.limit, type(uint256).max);
            ps.maxNftValues[LibTypes.NftField.Price][level] = priceMax[i];
            ps.maxNftValues[LibTypes.NftField.Limit][level] = limitMax[i];
        }
        emit LibEvents.NftUpperBounds(priceMax, limitMax);
    }

    function _setRangesNFT(LibTypes.RangesNFT[] memory nftRanges, LibTypes.NFT[] memory nfts) private {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        for (uint256 i = 0; i < nftRanges.length; i++) {
            uint256 index = i + 1;
            _setRangeNFT(ps, LibTypes.NftField.Price, index, nftRanges[i].priceMin, nftRanges[i].priceMax);
            _setRangeNFT(ps, LibTypes.NftField.Limit, index, nftRanges[i].limitMin, nftRanges[i].limitMax);
            _setRangeNFT(ps, LibTypes.NftField.AutoBuys, index, nftRanges[i].autoBuysMin, nftRanges[i].autoBuysMax);
            _setRangeNFT(
                ps,
                LibTypes.NftField.FarmingTime,
                index,
                nftRanges[i].farmingTimeMin,
                nftRanges[i].farmingTimeMax
            );
            _setRangeNFT(
                ps,
                LibTypes.NftField.MiningTime,
                index,
                nftRanges[i].miningTimeMin,
                nftRanges[i].miningTimeMax
            );
            _setRangeNFT(
                ps,
                LibTypes.NftField.EarnLevels,
                index,
                nftRanges[i].earnLevelsMin,
                nftRanges[i].earnLevelsMax
            );
            emit LibEvents.NewNFT(index, nfts[i], nftRanges[i]);
        }
    }

    function _setRangeNFT(
        LibParametersStorage.ParametersStorage storage ps,
        LibTypes.NftField field,
        uint256 level,
        uint256 minVal,
        uint256 maxVal
    ) private {
        ps.minNftValues[field][level] = minVal;
        ps.maxNftValues[field][level] = maxVal;
    }

    /// @dev Applies the updates within their ranges, then checks the sums.
    function applyParameterUpdates(LibTypes.ParameterUpdate[] calldata updates) internal {
        for (uint256 i = 0; i < updates.length; i++) {
            _applyParameterUpdate(updates[i]);
        }
        _checkParameters();
        emit LibEvents.ParametersUpdated(updates);
    }

    function changeGiftNFT(uint32 level, LibTypes.GiftUpdate[] calldata updates) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        if (level == 0 || level >= ps.giftTypes.length) revert LibErrors.UnknownLevel();
        for (uint256 i = 0; i < updates.length; i++) {
            _updateGiftField(ps, level, updates[i]);
        }
        emit LibEvents.GiftUpdated(level, updates);
    }

    function changeNFT(uint256 level, LibTypes.NFTUpdate[] calldata updates) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        if (level == 0 || level >= ps.regularTypes.length) revert LibErrors.UnknownLevel();
        for (uint256 i = 0; i < updates.length; i++) {
            LibParametersLogic._applyNftUpdate(ps, level, updates[i]);
        }
        emit LibEvents.NftUpdated(level, updates);
    }

    function setDisabledStatus(uint32 level, bool isDisabled) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        ps.regularTypes[level].isDisabled = isDisabled;
        emit LibEvents.NftDisabledStatus(level, isDisabled);
    }

    /// @dev 1-2 periods of 50-500 each, only for a level that already has periods.
    function setFarmingPeriods(uint32 level, uint32[] memory periods) internal {
        if (periods.length > 2 || periods.length == 0) revert LibErrors.OutOfRange(periods.length, 1, 2);
        for (uint256 i; i < periods.length; i++) {
            if (periods[i] < 50 || periods[i] > 500) revert LibErrors.OutOfRange(periods[i], 50, 500);
        }
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        if (ps.regularTypes[level].periods.length == 0) revert LibErrors.OutOfRange(periods.length, 0, 0);
        ps.regularTypes[level].periods = periods;
        emit LibEvents.FarmingPeriodsUpdated(level, periods);
    }

    function setTxFeeRanges(uint256 min, uint256 max) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        ps.txFeeMin = min;
        ps.txFeeMax = max;
        emit LibEvents.TxFeeRangesChanged(min, max);
    }

    function getConstants() internal pure returns(LibTypes.Constants memory) {
        return LibTypes.Constants({
            denominator: LibConstants.DENOMINATOR,
            priceImpactEventDuration: LibConstants.PRICE_IMPACT_EVENT_DURATION,
            voucherDecayTime: LibConstants.VOUCHER_DECAY_TIME,
            voucherCutoffPeriod: LibConstants.VOUCHER_CUTOFF_PERIOD,
            freezeTime: LibConstants.FREEZE_TIME,
            unfreezeLimit: LibConstants.UNFREEZE_LIMIT,
            loanCutoffPeriod: LibConstants.LOAN_CUTOFF_PERIOD,
            sellAfterFee: LibConstants.SELL_AFTER_FEE,
            autosellAfterFee: LibConstants.AUTOSELL_AFTER_FEE,
            votesDecayTime: LibConstants.VOTES_DECAY_TIME,
            votesGracePeriod: LibConstants.VOTES_GRACE_PERIOD
        });
    }
}
