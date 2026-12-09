// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibResolverStorage} from "../storage/LibResolverStorage.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibTreeStorage} from "../storage/LibTreeStorage.sol";
import {LibPaymentLogic} from "./LibPaymentLogic.sol";
import {LibTreeLogic} from "./LibTreeLogic.sol";
import {LibDiamond} from "./LibDiamond.sol";
import {LibTypes} from "./LibTypes.sol";
import {LibErrors} from "./LibErrors.sol";
import {LibEvents} from "./LibEvents.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {IResolverFacet} from "../interfaces/IResolverFacet.sol";
import {IPaymentFacet} from "../interfaces/IPaymentFacet.sol";
import {LibResolverLogic} from "./LibResolverLogic.sol";
import {LibSignatureLogic} from "./LibSignatureLogic.sol";
import {ITokenReserveV2} from "../../interfaces/ITokenReserveV2.sol";
import {LibMembershipLogic} from "./LibMembershipLogic.sol";

/// @title LibMarketingLogic
/// @notice Marketing logic of the diamond: accounts, NFT purchases, sponsor, matching and tree payouts, freezes.
/// @dev Internal library run in the diamond context; the calling facets apply access control.
library LibMarketingLogic {
    using LibParametersStorage for LibParametersStorage.ParametersStorage;

    /// @dev Returns the user's id, issuing the next one on first use.
    function createUser(address user) internal returns (uint64 userId) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        if (ms.identity.userToId[user] == 0) {
            userId = ms.nextId++;
            ms.identity.userToId[user] = userId;
            ms.identity.idToUser[userId] = user;
            emit LibEvents.UserCreated(user, userId);
        } else return ms.identity.userToId[user];
    }

    /// @dev Emits UserCreated for ids fromId..toId (toId capped at the last id) with current wallets; ~4.1k gas an id.
    function emitUserIds(uint64 fromId, uint64 toId) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 last = ms.nextId - 1;
        if (toId > last) toId = last;
        if (fromId == 0 || fromId > toId) revert LibErrors.OutOfRange(fromId, 1, toId);
        for (uint64 id = fromId; id <= toId; id++) {
            address user = ms.identity.idToUser[id];
            if (user != address(0)) emit LibEvents.UserCreated(user, id);
        }
    }

    function toggleAutoBuy() internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[msg.sender];
        if (userId == 0) revert LibErrors.UserNotExists();
        ms.users[userId].autoBuyEnabled = !ms.users[userId].autoBuyEnabled;
        emit LibEvents.UserFlagSet(userId, LibTypes.UserFlag.AUTO_BUY, ms.users[userId].autoBuyEnabled);
    }

    /// @dev Issues the id, places the user in the tree and opens the freeze list (index 0 unused).
    function register(
        LibMarketingStorage.MarketingStorage storage ms,
        address user,
        uint64 sponsor,
        bool bypassSponsorCheck
    ) internal returns (uint64 userId) {
        userId = createUser(user);
        LibTreeLogic.registerUser(userId, sponsor, bypassSponsorCheck);
        ms.freezes[userId].push();
    }

    /// @dev Releases the caller's freezes from the limit; reverts with no freezes, no limit or an expired NFT.
    function tryUnfreeze() internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        uint64 userId = ms.identity.userToId[msg.sender];
        if (ms.freezes[userId].length == ms.lastResolvedFreezes[userId] + 1) revert LibErrors.NoFreezes();
        // an expired NFT has no marketing limit; a purchase renews it and releases the freezes itself
        if (ms.users[userId].limit == 0 || !LibMembershipLogic.isActive(userId)) revert LibErrors.EmptyLimit();
        _unfreeze(ms, ps, userId);
    }

    /// @dev Pays up to the user's income limit, AutoBuying while it is short; a banned user or id 0 gets nothing.
    /// @param isDirect Sponsor payment: no LostProfit, the caller handles the rest
    /// @param autoBuy Called inside an AutoBuy: no nested AutoBuy
    /// @return toDistribute Paid to the user, net of the fee
    /// @return fee Fee on the paid part
    function distributeToUser(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 user,
        uint64 source,
        uint256 amount,
        uint32 deep,
        LibTypes.Action action,
        bool isDirect,
        bool autoBuy
    ) internal returns (uint256 toDistribute, uint256 fee) {
        LibTypes.DistributeToUserVars memory vars; // avoids stack too deep
        if (ms.users[user].isBanned || user == 0) return (0, 0);
        vars.accumulativePercent = _accumulativePercent(ps, user);
        // an expired NFT counts as limit 0 here (storage keeps it for the DA sale) unless an AutoBuy renews it now
        vars.active = LibMembershipLogic.isActive(user);
        if (vars.active) vars.limit = ms.users[user].limit;
        while (vars.limit < amount) {
            if (ms.users[user].autoBuys == 0) break;
            (bool bought, uint256 left) = _tryAutoBuy(ms, ps, user, autoBuy);
            if (!bought) break;
            // the new limit, net of the freezes it released, adds to the rest of the old one (0 when expired)
            vars.limit += left;
            vars.active = true;
        }
        vars.toDistribute = vars.limit > amount ? amount : vars.limit;
        vars.fee = (vars.toDistribute * ps.get(LibTypes.ParameterField.Fee)) / LibConstants.DENOMINATOR;
        vars.toDistribute -= vars.fee;
        vars.amountAccumulative = (vars.toDistribute * vars.accumulativePercent) / LibConstants.DENOMINATOR;
        vars.amountRegular = vars.toDistribute - vars.amountAccumulative;
        LibPaymentLogic.updateBalance(
            user,
            source,
            vars.amountAccumulative,
            vars.amountRegular,
            vars.fee,
            deep,
            true,
            action
        );
        if (vars.active) ms.users[user].limit = vars.limit - vars.toDistribute - vars.fee;
        vars.lost = amount - vars.toDistribute - vars.fee;
        toDistribute = vars.toDistribute;
        fee = vars.fee;
        if (vars.lost > 0 && !isDirect)
            emit LibEvents.LostProfit(ms.identity.idToUser[user], vars.lost, LibTypes.LostReason.LIMIT);
    }

    /// @dev Records a sponsor payment over the limit as a freeze for FREEZE_TIME.
    function _freeze(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 user,
        uint64 buyer,
        uint256 amount,
        bool autoBuy
    ) private {
        ms.freezes[user].push(
            LibTypes.Freeze({
                buyer: buyer,
                amount: amount,
                deadline: block.timestamp + LibConstants.FREEZE_TIME,
                autoBuy: autoBuy
            })
        );
        emit LibEvents.Frozen(
            ms.identity.idToUser[user],
            ms.identity.idToUser[buyer],
            amount,
            block.timestamp + LibConstants.FREEZE_TIME,
            ms.freezes[user].length - 1,
            autoBuy
        );
    }

    /// @dev Pays freezes in order from the limit: up to UNFREEZE_LIMIT whole ones a call, the last partly if it ends.
    function _unfreeze(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 user
    ) private {
        uint256 limit = ms.users[user].limit;
        uint256 unfreezed;
        address userAddress = ms.identity.idToUser[user];
        bool finished = true;
        uint256 counter = 0;
        for (uint256 i = ms.lastResolvedFreezes[user] + 1; i < ms.freezes[user].length; i++) {
            if (counter == LibConstants.UNFREEZE_LIMIT) {
                ms.lastResolvedFreezes[user] = i - 1;
                finished = false;
                break;
            }
            LibTypes.Freeze storage freeze = ms.freezes[user][i];
            uint256 toUnfreeze = freeze.amount;
            address buyerAddress = ms.identity.idToUser[freeze.buyer];
            if (unfreezed + toUnfreeze > limit) {
                ms.lastResolvedFreezes[user] = i - 1;
                finished = false;
                if (limit > unfreezed) {
                    freeze.amount -= limit - unfreezed;
                    emit LibEvents.Unfrozen(userAddress, buyerAddress, limit - unfreezed, i, false, freeze.autoBuy);
                    unfreezed = limit;
                }
                break;
            } else {
                freeze.amount = 0;
                unfreezed += toUnfreeze;
                counter++;
                emit LibEvents.Unfrozen(userAddress, buyerAddress, toUnfreeze, i, true, freeze.autoBuy);
            }
        }
        if (finished) ms.lastResolvedFreezes[user] = ms.freezes[user].length - 1;
        ms.users[user].limit -= unfreezed;
        uint256 fee = (unfreezed * ps.get(LibTypes.ParameterField.Fee)) / LibConstants.DENOMINATOR;
        uint256 toDistribute = unfreezed - fee;
        uint256 accumulative = (toDistribute * ps.get(LibTypes.ParameterField.AccumulativePercent)) / LibConstants.DENOMINATOR;
        LibPaymentLogic.toTokenReserve(ms, fee);
        LibPaymentLogic.updateBalance(
            user,
            0,
            accumulative,
            toDistribute - accumulative,
            fee,
            0,
            true,
            LibTypes.Action.UNFREEZE
        );
    }

    /// @dev Pays the sponsor; the part over the limit is frozen on a first purchase or an AutoBuy, else lost.
    /// The root has no sponsor (0): its share stays in the remainder of the company.
    function _sponsorDistribute(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 sponsor,
        uint64 buyer,
        uint256 amount,
        bool isFirst,
        bool autoBuy
    ) private returns (uint256 distributed, uint256 fee, uint256 toFreeze) {
        if (sponsor == 0 || ms.users[sponsor].isBanned) return (0, 0, 0);
        (distributed, fee) = distributeToUser(
            ms,
            ps,
            sponsor,
            buyer,
            amount,
            0,
            LibTypes.Action.SPONSOR,
            true,
            autoBuy
        );
        uint256 undistributed = amount - distributed - fee;
        if (undistributed > 0) {
            if (isFirst || autoBuy) {
                toFreeze = undistributed;
                if (toFreeze > 0) _freeze(ms, ps, sponsor, buyer, toFreeze, autoBuy);
            } else {
                toFreeze = 0;
                emit LibEvents.LostProfit(ms.identity.idToUser[sponsor], undistributed, LibTypes.LostReason.LIMIT);
            }
        }
    }

    /// @dev Matching bonus to up to 3 non-banned sponsors above the sponsor; unqualified ones' shares go to the devs.
    function _matchingDistribute(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 upper,
        uint64 buyer,
        uint256 amount,
        bool autoBuy
    )
        private
        returns (
            uint256[3] memory result // totalDistributed, toDevs, totalFee
        )
    {
        uint256 totalDistributed;
        uint256 toDevs;
        uint256 totalFee;
        uint32 matchingLevel = 0;
        while (true) {
            upper = LibTreeLogic.getSponsor(upper);
            if (upper == 0) break;
            if (ms.users[upper].isBanned) {
                continue;
            }
            (, uint32 nftLevel) = _nft(upper);
            uint256 matching = (amount * ps.get(LibTypes.ParameterField.MatchingPercent)) / LibConstants.DENOMINATOR;
            if (ms.users[upper].earnedByRef < ps.get(LibTypes.ParameterField.MatchingThreshold, matchingLevel) || nftLevel < 4) {
                toDevs += matching;
                emit LibEvents.LostProfit(ms.identity.idToUser[upper], matching, LibTypes.LostReason.MATCHING);
            } else {
                (uint256 distributed, uint256 fee) = distributeToUser(
                    ms,
                    ps,
                    upper,
                    buyer,
                    matching,
                    matchingLevel + 1,
                    LibTypes.Action.MATCHING,
                    false,
                    autoBuy
                );
                totalDistributed += distributed;
                totalFee += fee;
            }
            matchingLevel++;
            if (matchingLevel == 3) break;
        }
        result[0] = totalDistributed;
        result[1] = toDevs;
        result[2] = totalFee;
        LibPaymentLogic.toDevs(ms, toDevs, LibTypes.Source.MATCHING);
    }

    /// @dev Pays tree levels 1-22 up the tree, skipping banned users; the unpaid tree share goes to the devs.
    function _distributeTree(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 buyer,
        uint256 amount,
        bool autoBuy
    ) private returns (LibTypes.TreeDistributionContext memory tree) {
        uint64[] memory upper = LibTreeLogic.getUpperUsers(buyer, 22);
        uint8 level = 1;
        uint32 index;
        while (true) {
            if (index == 22) {
                upper = LibTreeLogic.getUpperUsers(upper[index - 1], 22);
                index = 0;
            }
            if (upper[index] == 0 || level == 23) break;
            if (ms.users[upper[index]].isBanned) {
                index++;
                continue;
            }
            uint256 toDistribute = (amount * ps.get(LibTypes.ParameterField.Distribution, level - 1)) / LibConstants.DENOMINATOR;
            if (toDistribute == 0) {
                index++;
                level++;
                continue;
            }

            // the depth the user is paid to, personal or of the NFT; an AutoBuy does not change it
            bool earns = _earnLevels(ms, ps, upper[index]) >= level;

            // no limit or an expired NFT: the level's share passes to the next user up unless an AutoBuy renews the
            // NFT; AutoBuy only for a level the user earns, otherwise it would rebuy and get nothing
            if (ms.users[upper[index]].limit == 0 || !LibMembershipLogic.isActive(upper[index])) {
                bool bought;
                if (earns) (bought, ) = _tryAutoBuy(ms, ps, upper[index], autoBuy);
                if (!bought) {
                    emit LibEvents.LostProfit(
                        ms.identity.idToUser[upper[index]],
                        toDistribute,
                        LibTypes.LostReason.LIMIT
                    );
                    index++;
                    continue;
                }
            }

            if (earns) {
                (uint256 distributed, uint256 fee) = distributeToUser(
                    ms,
                    ps,
                    upper[index],
                    buyer,
                    toDistribute,
                    level,
                    LibTypes.Action.DISTRIBUTION,
                    false,
                    autoBuy
                );
                tree.fee += fee;
                tree.distributed += distributed;
                if (toDistribute - distributed - fee > 0)
                    emit LibEvents.LostProfit(
                        ms.identity.idToUser[upper[index]],
                        toDistribute - distributed - fee,
                        LibTypes.LostReason.LIMIT
                    );
            } else {
                emit LibEvents.LostProfit(ms.identity.idToUser[upper[index]], toDistribute, LibTypes.LostReason.DEEP);
            }
            index++;
            level++;
        }
        tree.undistributed =
            (amount * ps.get(LibTypes.ParameterField.TotalDistributePercent)) /
            LibConstants.DENOMINATOR -
            tree.distributed -
            tree.fee;
        LibPaymentLogic.toDevs(ms, tree.undistributed, LibTypes.Source.DISTRIBUTION);
    }

    /// @dev Splits the price of any purchase or AutoBuy, then sets the new term, DA limit and income limit.
    function _processPurchase(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        LibTypes.ProcessPurchaseArgs memory args
    ) private {
        // the rebuy threshold: a manual purchase only, so the NFT is read only then
        if (!args.autoBuy && !args.isUpgrade) {
            LibTypes.UserTokenInfo memory info = LibResolverLogic.getUserTokenInfo(args.buyer);
            // an expired NFT (the term before this purchase) rebuys at any limit left
            if (
                ms.users[args.buyer].limit > (info.limit * ps.get(LibTypes.ParameterField.RebuyThreshold)) / LibConstants.DENOMINATOR &&
                info.level == args.level &&
                LibMembershipLogic.isActive(args.buyer)
            ) revert LibErrors.TooHighLimitToRebought();
        }
        LibTypes.DistributionContext memory dc;
        uint64 sponsor = LibTreeLogic.getSponsor(args.buyer);

        if (!args.exists) {
            dc.toSponsor = (args.price * ps.get(LibTypes.ParameterField.SponsorPercentFirst)) / LibConstants.DENOMINATOR;
            dc.toDevs = (args.price * ps.get(LibTypes.ParameterField.ToDevsPercentFirst)) / LibConstants.DENOMINATOR;
            dc.toTokenReserve += (args.price * ps.get(LibTypes.ParameterField.TokenReservePercentFirst)) / LibConstants.DENOMINATOR;
        } else {
            dc.toSponsor = (args.price * ps.get(LibTypes.ParameterField.SponsorPercent)) / LibConstants.DENOMINATOR;
            dc.toDevs = (args.price * ps.get(LibTypes.ParameterField.ToDevsPercent)) / LibConstants.DENOMINATOR;
            dc.toTokenReserve += (args.price * ps.get(LibTypes.ParameterField.TokenReservePercent)) / LibConstants.DENOMINATOR;
        }

        emit LibEvents.TokenBought(
            ms.identity.idToUser[args.buyer],
            args.tokenId,
            args.level,
            ms.users[args.buyer].autoBuys,
            args.autoBuy
        );

        (uint256 distributed, uint256 fee, uint256 toFreeze) = _sponsorDistribute(
            ms,
            ps,
            sponsor,
            args.buyer,
            dc.toSponsor,
            !args.exists,
            args.autoBuy
        );

        uint256[3] memory matchingResult = _matchingDistribute(
            ms,
            ps,
            sponsor,
            args.buyer,
            dc.toSponsor,
            args.autoBuy
        );

        LibTypes.TreeDistributionContext memory tree = _distributeTree(
            ms,
            ps,
            args.buyer,
            args.price,
            args.autoBuy
        );

        dc.totalDistributed += distributed + tree.distributed + matchingResult[0];

        // accrual fees go to the TokenReserve
        dc.toTokenReserve += fee + tree.fee + matchingResult[2];

        uint256 remainder = args.price -
            (dc.toDevs +
                dc.toTokenReserve +
                dc.totalDistributed +
                toFreeze +
                tree.undistributed +
                matchingResult[1]);

        LibPaymentLogic.toDevs(ms, remainder, LibTypes.Source.UNDISTRIBUTED);

        ms.users[sponsor].earnedByRef += args.price;
        // the new term before the DA limit and the freezes: both see the NFT active
        LibMembershipLogic.renew(args.buyer, args.tokenId, args.level, LibTypes.TypeNFT.REGULAR, args.reason);
        // DA limit from this price: a manual purchase starts the new DA cycle now, an AutoBuy only marks it. Runs
        // before the income limit is replaced, so auto sale stages due now charge the old limit
        LibResolverStorage.resolverStorage().daPrices[args.tokenId] = args.price;
        ITokenReserveV2 pool = ITokenReserveV2(address(LibDiamond.diamondStorage().contracts.tokenReserve));
        if (args.autoBuy) pool.markNewLimit(args.buyer);
        else pool.newLimit(args.buyer);
        ms.users[args.buyer].limit = args.limit;


        // every purchase, AutoBuy included, releases freezes from the new limit; a calling accrual reads it after
        if (ms.freezes[args.buyer].length > ms.lastResolvedFreezes[args.buyer] + 1) _unfreeze(ms, ps, args.buyer);

        LibPaymentLogic.toDevs(ms, dc.toDevs, LibTypes.Source.DEVPERCENT);
        LibPaymentLogic.toTokenReserve(ms, dc.toTokenReserve);
        if (!args.autoBuy) {
            ms.users[args.buyer].lastAction = block.timestamp;
            emit LibEvents.AccumulativeBalanceTimerStarted(ms.identity.idToUser[args.buyer], block.timestamp);
        }
    }

    /// @dev Reverts for an address without an account: user 0's flag is read by every such address.
    function setBanStatus(address user, bool status) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[user];
        if (userId == 0) revert LibErrors.UserNotExists();
        ms.users[userId].isBanned = status;
        emit LibEvents.UserBanStatus(user, status);
    }

    /// @dev Personal tree depth 1-22, above or below the NFT depth; 0 restores the NFT depth. Kept by user id.
    function setUserEarnLevels(address user, uint8 levels) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[user];
        if (userId == 0) revert LibErrors.UserNotExists();
        if (levels > LibConstants.TREE_LEVELS) revert LibErrors.OutOfRange(levels, 0, LibConstants.TREE_LEVELS);
        uint8 old = ms.users[userId].earnLevelsOverride;
        ms.users[userId].earnLevelsOverride = levels;
        emit LibEvents.UserEarnLevelsChanged(user, old, levels);
    }

    /// @dev Tree depth the user is paid to: the personal one if set, else that of the NFT type.
    function _earnLevels(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 userId
    ) private view returns (uint256) {
        uint8 personal = ms.users[userId].earnLevelsOverride;
        if (personal != 0) return personal;
        (LibTypes.TypeNFT typeNft, uint32 level) = _nft(userId);
        return typeNft == LibTypes.TypeNFT.REGULAR ? ps.regularTypes[level].earnLevels : ps.giftTypes[level].earnLevels;
    }

    /// @dev Accumulative share of an accrual: the parameter for a regular NFT, else the gift type's own.
    function _accumulativePercent(LibParametersStorage.ParametersStorage storage ps, uint64 userId) private view returns (uint256) {
        (LibTypes.TypeNFT typeNft, uint32 level) = _nft(userId);
        return typeNft == LibTypes.TypeNFT.REGULAR
            ? ps.get(LibTypes.ParameterField.AccumulativePercent)
            : ps.giftTypes[level].accumulativePercent;
    }

    /// @dev Type and level of the user's NFT from one slot; cheaper than copying UserTokenInfo per upline.
    function _nft(uint64 userId) private view returns (LibTypes.TypeNFT typeNft, uint32 level) {
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        LibTypes.RegisteredNFT storage nft = rs.registeredTokens[rs.owners[userId]];
        return (nft.typeNFT, nft.level);
    }

    /// @dev Splits an expired freeze: a share to the sponsor, its overflow one sponsor up, the rest to TokenReserve.
    function _claimFreeze(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 userId,
        uint256 index
    ) private {
        uint256 amount = ms.freezes[userId][index].amount;
        address userAddress = ms.identity.idToUser[userId];

        uint64 sponsor = LibTreeLogic.getSponsor(userId);
        uint256 toSponsor = (amount * ps.get(LibTypes.ParameterField.ClaimFrozenSponsorPercent)) / LibConstants.DENOMINATOR;
        (uint256 distributed, uint256 fee) = distributeToUser(
            ms,
            ps,
            sponsor,
            userId,
            toSponsor,
            0,
            LibTypes.Action.SPONSOR_FREEZE_CLAIMED,
            false,
            false
        );
        uint256 remainder = toSponsor - distributed - fee;
        if (remainder > 0) {
            uint64 upper = LibTreeLogic.getSponsor(sponsor);
            if (upper != 0) {
                (uint256 upperDistributed, uint256 upperFee) = distributeToUser(
                    ms,
                    ps,
                    upper,
                    sponsor,
                    remainder,
                    0,
                    LibTypes.Action.SPONSOR_FREEZE_CLAIMED,
                    false,
                    false
                );
                remainder -= upperDistributed + upperFee;
                fee += upperFee;
            }
        }
        LibPaymentLogic.toTokenReserve(ms, amount - toSponsor + remainder + fee);
        emit LibEvents.LostProfit(userAddress, amount, LibTypes.LostReason.FROZEN);
        emit LibEvents.FreezeClaimed(userAddress, amount, index);
    }

    /// @dev For each user claims up to amounts[i] expired freezes in order, stopping at the first unexpired one.
    function claimFreezes(address[] calldata usrs, uint256[] calldata amounts) internal {
        if (usrs.length != amounts.length) revert LibErrors.ArraySizeMismatch();
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        for (uint256 index; index < usrs.length; index++) {
            uint64 userId = ms.identity.userToId[usrs[index]];
            uint256 last = ms.lastResolvedFreezes[userId] + 1;
            uint256 counter = 0;
            for (uint256 i = last; i < ms.freezes[userId].length; i++) {
                if (counter == amounts[index]) break;
                if (ms.freezes[userId][last].deadline <= block.timestamp) {
                    _claimFreeze(ms, ps, userId, last);
                    last++;
                    counter++;
                } else break;
            }
            ms.lastResolvedFreezes[userId] = last - 1;
        }
    }

    /// @dev Buys a regular NFT for the caller, registering a new caller under referal.
    function buyNFT(uint32 level, address referal, uint256[] memory vouchers) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        if (level == 0 || level >= ps.regularTypes.length) revert LibErrors.UnknownLevel();

        if (ms.identity.userToId[referal] == 0) revert LibErrors.NoReferal();

        bool exists = LibTreeLogic.isUserExists(msg.sender);
        uint64 userId;

        if (!exists) userId = register(ms, msg.sender, ms.identity.userToId[referal], false);
        else userId = ms.identity.userToId[msg.sender];
        (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys) = IResolverFacet(address(this))
            .processRegularBought(userId, level);
        bool canBuy = LibPaymentLogic.paymentForToken(ms, ps, userId, price, vouchers, level, LibTypes.VoucherAction.PURCHASE);
        if (!canBuy) revert LibErrors.NotEnoughBalance();
        ms.users[userId].autoBuys = autoBuys;

        _processPurchase(
            ms,
            ps,
            LibTypes.ProcessPurchaseArgs(
                tokenId,
                price,
                limit,
                userId,
                ms.identity.userToId[referal],
                level,
                exists,
                false,
                false,
                LibTypes.RenewReason.PURCHASE
            )
        );
    }

    function upgradeRegular(uint32 level, uint256[] memory vouchers) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        if (level == 0 || level >= ps.regularTypes.length) revert LibErrors.UnknownLevel();

        uint64 userId = ms.identity.userToId[msg.sender];
        LibTypes.RenewReason reason = _manualReason(userId, LibTypes.RenewReason.UPGRADE);

        (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys) = IResolverFacet(address(this))
            .processRegularUpgrade(userId, level);

        bool canBuy = LibPaymentLogic.paymentForToken(ms, ps, userId, price, vouchers, level, LibTypes.VoucherAction.UPGRADE);
        if (!canBuy) revert LibErrors.NotEnoughBalance();
        ms.users[userId].autoBuys = autoBuys;

        _processPurchase(
            ms,
            ps,
            LibTypes.ProcessPurchaseArgs(tokenId, price, limit, userId, 0, level, true, false, true, reason)
        );
    }

    /// @dev Upgrades the caller's Gift NFT to a regular NFT of `level`.
    function upgradeGift(uint32 level, uint256[] memory vouchers) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        if (level == 0 || level >= ps.regularTypes.length) revert LibErrors.UnknownLevel();

        uint64 userId = ms.identity.userToId[msg.sender];
        // read before the resolver turns the gift into a regular NFT
        LibTypes.RenewReason reason = _manualReason(userId, LibTypes.RenewReason.UPGRADE);

        (uint256 tokenId, uint256 limit, uint256 price, uint256 autoBuys) = IResolverFacet(address(this))
            .processGiftUpgrade(userId, level);

        bool canBuy = LibPaymentLogic.paymentForToken(
            ms,
            ps,
            userId,
            price,
            vouchers,
            level,
            LibTypes.VoucherAction.GIFT_UPGRADE
        );
        if (!canBuy) revert LibErrors.NotEnoughBalance();
        ms.users[userId].autoBuys = autoBuys;

        _processPurchase(
            ms,
            ps,
            LibTypes.ProcessPurchaseArgs(tokenId, price, limit, userId, 0, level, true, false, true, reason)
        );
    }

    /// @dev Rebuys the caller's regular NFT at its current price; not for a Gift NFT or a disabled level.
    function reBuy(uint256[] memory vouchers) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();

        uint64 userId = ms.identity.userToId[msg.sender];
        uint256 tokenId = rs.owners[userId];

        if (tokenId == 0) revert LibErrors.UserNotActive();
        LibTypes.UserTokenInfo memory buyerInfo = LibResolverLogic.getUserTokenInfo(userId);

        // a gift renews only through upgradeGift
        if (buyerInfo.typeNft != LibTypes.TypeNFT.REGULAR) revert LibErrors.WrongType();
        if (buyerInfo.isDisabled) revert LibErrors.RestrictedLevel();
        bool canBuy = LibPaymentLogic.paymentForToken(
            ms,
            ps,
            userId,
            buyerInfo.price,
            vouchers,
            buyerInfo.level,
            LibTypes.VoucherAction.REBUY
        );
        if (!canBuy) revert LibErrors.NotEnoughBalance();
        _processPurchase(
            ms,
            ps,
            LibTypes.ProcessPurchaseArgs(
                tokenId,
                buyerInfo.price,
                buyerInfo.limit,
                userId,
                0,
                buyerInfo.level,
                true,
                false,
                false,
                _manualReason(userId, LibTypes.RenewReason.REBUY)
            )
        );
    }

    /// @dev RenewReason of a manual purchase: AFTER_EXPIRY when the NFT is expired, else `active`.
    function _manualReason(uint64 userId, LibTypes.RenewReason active) private view returns (LibTypes.RenewReason) {
        return LibMembershipLogic.isActive(userId) ? active : LibTypes.RenewReason.AFTER_EXPIRY;
    }

    /// @dev Rebuys the current NFT from the balance: AutoBuy on, or renewal on with the current price within the
    /// confirmed one if expired; never inside an AutoBuy.
    /// @return bought Whether the AutoBuy happened
    /// @return left Limit after the purchase, net of the freezes it released; can be 0
    function _tryAutoBuy(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 userId,
        bool autoBuy
    ) private returns (bool bought, uint256 left) {
        if (autoBuy || ms.users[userId].autoBuys == 0) return (false, 0);
        LibTypes.UserTokenInfo memory buyerInfo = LibResolverLogic.getUserTokenInfo(userId);
        if (buyerInfo.isDisabled) return (false, 0);
        bool expired = !LibMembershipLogic.isActive(userId);
        if (expired) {
            if (!LibMembershipLogic.autoRenewOn(userId)) return (false, 0);
            (bool priceOk, ) = LibMembershipLogic.checkRenewPrice(userId, buyerInfo);
            if (!priceOk) return (false, 0);
        } else if (!ms.users[userId].autoBuyEnabled) return (false, 0);
        if (
            !LibPaymentLogic.paymentForToken(
                ms,
                ps,
                userId,
                buyerInfo.price,
                new uint256[](0),
                buyerInfo.level,
                LibTypes.VoucherAction.REBUY
            )
        ) return (false, 0);
        _autoBuy(ms, ps, userId, buyerInfo, expired ? LibTypes.RenewReason.AUTO_RENEW : LibTypes.RenewReason.AUTO_BUY);
        return (true, ms.users[userId].limit);
    }

    /// @dev Processes a paid AutoBuy: uses one attempt; the payout up runs without nested AutoBuys.
    function _autoBuy(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 userId,
        LibTypes.UserTokenInfo memory info,
        LibTypes.RenewReason reason
    ) private {
        ms.users[userId].autoBuys--;
        _processPurchase(
            ms,
            ps,
            LibTypes.ProcessPurchaseArgs(info.tokenId, info.price, info.limit, userId, 0, info.level, true, true, false, reason)
        );
    }

    /// @dev Renews expired NFTs as AutoBuys; a user failing a condition is skipped with AutoRenewSkipped, nothing of
    /// theirs changes.
    function autoRenewExpired(uint64[] calldata userIds) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        for (uint256 i; i < userIds.length; i++) {
            uint64 userId = userIds[i];
            (bool paid, LibTypes.RenewSkip reason, LibTypes.UserTokenInfo memory info) = _payRenewal(ms, ps, userId);
            if (paid) _autoBuy(ms, ps, userId, info, LibTypes.RenewReason.AUTO_RENEW);
            else emit LibEvents.AutoRenewSkipped(userId, reason);
        }
    }

    /// @dev Checks the renewal conditions in order and, when all hold, takes the price from the balance.
    function _payRenewal(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 userId
    ) private returns (bool paid, LibTypes.RenewSkip reason, LibTypes.UserTokenInfo memory info) {
        if (LibResolverStorage.resolverStorage().owners[userId] == 0) return (false, LibTypes.RenewSkip.NO_NFT, info);
        if (ms.users[userId].isBanned) return (false, LibTypes.RenewSkip.BANNED, info);
        if (LibMembershipLogic.isActive(userId)) return (false, LibTypes.RenewSkip.ACTIVE, info);
        if (!LibMembershipLogic.autoRenewOn(userId)) return (false, LibTypes.RenewSkip.DISABLED, info);
        info = LibResolverLogic.getUserTokenInfo(userId);
        if (info.typeNft != LibTypes.TypeNFT.REGULAR) return (false, LibTypes.RenewSkip.GIFT, info);
        if (info.isDisabled) return (false, LibTypes.RenewSkip.LEVEL_CLOSED, info);
        if (ms.users[userId].autoBuys == 0) return (false, LibTypes.RenewSkip.NO_ATTEMPTS, info);
        (bool priceOk, LibTypes.RenewSkip priceSkip) = LibMembershipLogic.checkRenewPrice(userId, info);
        if (!priceOk) return (false, priceSkip, info);
        if (!LibPaymentLogic.paymentForToken(ms, ps, userId, info.price, new uint256[](0), info.level, LibTypes.VoucherAction.REBUY))
            return (false, LibTypes.RenewSkip.LOW_BALANCE, info);
        paid = true;
    }

    /// @dev Moves the account of oldOwner to newOwner.
    function changeWallet(address newOwner, address oldOwner) internal {
        LibResolverLogic.changeUserAddress(newOwner, oldOwner);
        emit LibEvents.WalletAddressSwapped(oldOwner, newOwner);
    }

    /// @dev Moves the caller's account to newOwner for BusinessSaleFee by SIGNER_ROLE signature; needs BusinessSale.
    function sellBusiness(address newOwner, uint256 deadline, bytes calldata signature) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        if (ps.get(LibTypes.ParameterField.BusinessSale) == 0) revert LibErrors.AccessRestricted();
        bytes32 structHash = keccak256(
            abi.encode(LibSignatureLogic.SELL_BUSINESS_REQUEST_TYPEHASH, msg.sender, newOwner, deadline)
        );
        LibSignatureLogic.verify(structHash, deadline, signature);
        uint64 userId = ms.identity.userToId[msg.sender];
        uint256 fee = ps.get(LibTypes.ParameterField.BusinessSaleFee);
        if (ms.users[userId].balance < fee) revert LibErrors.NotEnoughBalance();
        LibPaymentLogic.updateBalance(userId, 0, 0, fee, 0, 0, false, LibTypes.Action.BUSINESS_SALE);
        LibPaymentLogic.toTokenReserve(ms, fee);

        LibResolverLogic.changeUserAddress(newOwner, msg.sender);
        // the switches that buy an NFT from the balance were the seller's: off for the buyer; the FinPro consent and
        // the DA budget stay
        if (ms.users[userId].autoBuyEnabled) {
            ms.users[userId].autoBuyEnabled = false;
            emit LibEvents.UserFlagSet(userId, LibTypes.UserFlag.AUTO_BUY, false);
        }
        LibMembershipLogic.resetAutoRenew(userId);
        emit LibEvents.BusinessSold(msg.sender, newOwner);
    }
}
