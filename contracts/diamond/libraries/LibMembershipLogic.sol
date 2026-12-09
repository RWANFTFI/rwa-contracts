// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibMembershipStorage} from "../storage/LibMembershipStorage.sol";
import {LibResolverStorage} from "../storage/LibResolverStorage.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibTypes} from "./LibTypes.sol";
import {LibErrors} from "./LibErrors.sol";
import {LibEvents} from "./LibEvents.sol";

/// @title LibMembershipLogic
/// @notice NFT term: a regular NFT runs RegularTerm from each purchase, a gift GiftTerm from its activation; active
/// while block.timestamp < expiresAt.
/// @dev An expired user keeps the account, tree place and income limit; marketing treats the limit as 0, DA and
/// balances use it as is.
library LibMembershipLogic {
    using LibParametersStorage for LibParametersStorage.ParametersStorage;

    // terms required on BSC mainnet: 3 years and 1 year, DAO range 1-5 years; also the legacy date offsets
    uint256 internal constant DOCUMENT_REGULAR_TERM = 1095 days;
    uint256 internal constant DOCUMENT_GIFT_TERM = 365 days;
    uint256 internal constant DOCUMENT_TERM_MIN = 365 days;
    uint256 internal constant DOCUMENT_TERM_MAX = 1825 days;

    /// @dev Term end: the user's own, else the legacy date of the NFT type; 0 without an NFT.
    function expiryOf(uint64 userId) internal view returns (uint64 expiresAt) {
        LibMembershipStorage.MembershipStorage storage s = LibMembershipStorage.membershipStorage();
        expiresAt = s.expiresAt[userId];
        if (expiresAt != 0) return expiresAt;
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        LibTypes.TypeNFT typeNft = rs.registeredTokens[rs.owners[userId]].typeNFT;
        if (typeNft == LibTypes.TypeNFT.REGULAR) return s.legacyRegularDeadline;
        if (typeNft == LibTypes.TypeNFT.GIFT) return s.legacyGiftDeadline;
    }

    /// @dev Active up to the second before `expiresAt`, expired from it on.
    function isActive(uint64 userId) internal view returns (bool) {
        return block.timestamp < expiryOf(userId);
    }

    function autoRenewOn(uint64 userId) internal view returns (bool) {
        return LibMembershipStorage.membershipStorage().autoRenew[userId];
    }

    /// @dev Starts a new term from now with the type's current term length; the rest of the old term is dropped.
    function renew(
        uint64 userId,
        uint256 tokenId,
        uint32 level,
        LibTypes.TypeNFT typeNft,
        LibTypes.RenewReason reason
    ) internal {
        uint256 term = LibParametersStorage.parametersStorage().get(
            typeNft == LibTypes.TypeNFT.GIFT ? LibTypes.ParameterField.GiftTerm : LibTypes.ParameterField.RegularTerm
        );
        if (term == 0) revert LibErrors.NoMembershipTerm();
        uint64 expiresAt = uint64(block.timestamp + term);
        LibMembershipStorage.membershipStorage().expiresAt[userId] = expiresAt;
        emit LibEvents.MembershipRenewed(userId, tokenId, level, typeNft, expiresAt, reason);
    }

    /// @dev The renewal consent of `userId`: the highest price and the NFT level and type it was confirmed at; zeros
    /// without one.
    function renewConsentOf(uint64 userId) internal view returns (LibTypes.RenewConsent memory) {
        return LibMembershipStorage.membershipStorage().renewConsent[userId];
    }

    /// @dev Whether a renewal of `info` (the user's current NFT) is within the user's consent; NO_NFT when it is
    /// (the value means nothing then), else the reason to skip. Only the price counts, whatever changed it: an upgrade,
    /// a lower level bought after the expiry or a DAO price change; the level of the confirmation does not.
    function checkRenewPrice(
        uint64 userId,
        LibTypes.UserTokenInfo memory info
    ) internal view returns (bool ok, LibTypes.RenewSkip reason) {
        uint256 maxPrice = LibMembershipStorage.membershipStorage().renewConsent[userId].maxPrice;
        if (maxPrice == 0) return (false, LibTypes.RenewSkip.PRICE_NOT_CONFIRMED);
        if (info.price > maxPrice) return (false, LibTypes.RenewSkip.PRICE_ABOVE_CONFIRMED);
        return (true, LibTypes.RenewSkip.NO_NFT);
    }

    /// @dev Caller's own switch of renewal when the term runs out. On: confirms `maxPrice`, any value above 0 (no check
    /// against the current price), kept through level changes; the level and type of the current NFT are recorded for
    /// the view and the event only; a new call confirms again. Off: deletes the consent, `maxPrice` is ignored.
    function setAutoRenew(bool enabled, uint256 maxPrice) internal {
        uint64 userId = LibMarketingStorage.marketingStorage().identity.userToId[msg.sender];
        if (userId == 0) revert LibErrors.UserNotExists();
        LibMembershipStorage.MembershipStorage storage s = LibMembershipStorage.membershipStorage();
        s.autoRenew[userId] = enabled;
        if (!enabled) {
            delete s.renewConsent[userId];
            emit LibEvents.AutoRenewSet(userId, false, 0, LibTypes.TypeNFT.NONE, 0);
            return;
        }
        if (maxPrice == 0) revert LibErrors.ZeroValue();
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        LibTypes.RegisteredNFT memory nft = rs.registeredTokens[rs.owners[userId]];
        s.renewConsent[userId] = LibTypes.RenewConsent(nft.level, nft.typeNFT, maxPrice);
        emit LibEvents.AutoRenewSet(userId, true, nft.level, nft.typeNFT, maxPrice);
    }

    /// @dev Turns the renewal of `userId` off and deletes the consent, with the same event as the user's own switch
    /// off; nothing when it is off.
    function resetAutoRenew(uint64 userId) internal {
        LibMembershipStorage.MembershipStorage storage s = LibMembershipStorage.membershipStorage();
        if (!s.autoRenew[userId]) return;
        s.autoRenew[userId] = false;
        delete s.renewConsent[userId];
        emit LibEvents.AutoRenewSet(userId, false, 0, LibTypes.TypeNFT.NONE, 0);
    }

    /// @dev Test networks only (TestingFacet): sets the term end, 0 restores the legacy date; emits MembershipRenewed
    /// (TEST) with the resulting date.
    function setExpiry(uint64 userId, uint64 expiresAt) internal {
        LibMembershipStorage.membershipStorage().expiresAt[userId] = expiresAt;
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        uint256 tokenId = rs.owners[userId];
        LibTypes.RegisteredNFT memory nft = rs.registeredTokens[tokenId];
        emit LibEvents.MembershipRenewed(userId, tokenId, nft.level, nft.typeNFT, expiryOf(userId), LibTypes.RenewReason.TEST);
    }

    /// @dev Once, by UpgradeInit_Membership: terms, DAO ranges and legacy dates (now + 3 years, now + 1 year on every
    /// network). On BSC mainnet only the fixed terms and ranges above are accepted.
    function init(
        uint256 regularTerm,
        uint256 giftTerm,
        uint256 regularMin,
        uint256 regularMax,
        uint256 giftMin,
        uint256 giftMax
    ) internal {
        LibMembershipStorage.MembershipStorage storage s = LibMembershipStorage.membershipStorage();
        if (s.legacyRegularDeadline != 0) revert LibErrors.MembershipAlreadyInitialized();
        if (
            block.chainid == 56 &&
            (regularTerm != DOCUMENT_REGULAR_TERM ||
                giftTerm != DOCUMENT_GIFT_TERM ||
                regularMin != DOCUMENT_TERM_MIN ||
                giftMin != DOCUMENT_TERM_MIN ||
                regularMax != DOCUMENT_TERM_MAX ||
                giftMax != DOCUMENT_TERM_MAX)
        ) revert LibErrors.NotDocumentTerms();
        if (regularTerm == 0 || regularTerm < regularMin || regularTerm > regularMax)
            revert LibErrors.OutOfRange(regularTerm, regularMin, regularMax);
        if (giftTerm == 0 || giftTerm < giftMin || giftTerm > giftMax) revert LibErrors.OutOfRange(giftTerm, giftMin, giftMax);

        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        ps.values[LibTypes.ParameterField.RegularTerm][0] = regularTerm;
        ps.minParamValues[LibTypes.ParameterField.RegularTerm][0] = regularMin;
        ps.maxParamValues[LibTypes.ParameterField.RegularTerm][0] = regularMax;
        ps.values[LibTypes.ParameterField.GiftTerm][0] = giftTerm;
        ps.minParamValues[LibTypes.ParameterField.GiftTerm][0] = giftMin;
        ps.maxParamValues[LibTypes.ParameterField.GiftTerm][0] = giftMax;

        s.legacyRegularDeadline = uint64(block.timestamp + DOCUMENT_REGULAR_TERM);
        s.legacyGiftDeadline = uint64(block.timestamp + DOCUMENT_GIFT_TERM);
        emit LibEvents.MembershipInitialized(
            s.legacyRegularDeadline,
            s.legacyGiftDeadline,
            regularTerm,
            giftTerm,
            [
                LibTypes.ParameterRange(LibTypes.ParameterField.RegularTerm, 0, regularMin, regularMax),
                LibTypes.ParameterRange(LibTypes.ParameterField.GiftTerm, 0, giftMin, giftMax)
            ]
        );
    }
}
