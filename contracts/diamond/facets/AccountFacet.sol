// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibMarketingLogic} from "../libraries/LibMarketingLogic.sol";
import {LibMembershipLogic} from "../libraries/LibMembershipLogic.sol";
import {LibMembershipStorage} from "../storage/LibMembershipStorage.sol";
import {Modifiers} from "../libraries/Modifiers.sol";
import {IAccountFacet} from "../interfaces/IAccountFacet.sol";
import {LibTypes} from "../libraries/LibTypes.sol";

/// @title AccountFacet
/// @notice The user's own account settings and the NFT term.
contract AccountFacet is IAccountFacet, Modifiers {
    /// @notice Returns the account id of `user`, assigning a new one if it has none.
    /// @dev Callable only by the diamond itself.
    function createUser(address user) external onlySelf returns (uint64 userId) {
        return LibMarketingLogic.createUser(user);
    }

    /// @notice Sells the caller's account (id, NFT, structure) to `newOwner`.
    /// @dev Needs BusinessSale on and a backend signature; BusinessSaleFee goes from the balance to the Token Reserve.
    /// AutoBuy and the renewal by term (with its confirmed price) are turned off for the buyer; the FinPro consent and
    /// the DA budget stay. A wallet change by DAO keeps all of them.
    /// @param newOwner Buyer address, must have no account
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function sellBusiness(address newOwner, uint256 deadline, bytes calldata signature) external payable notBanned nonReentrant payFee {
        LibMarketingLogic.sellBusiness(newOwner, deadline, signature);
    }

    /// @notice Toggles AutoBuy for the caller's account.
    function toggleAutoBuy() external payable notBanned payFee {
        LibMarketingLogic.toggleAutoBuy();
    }

    /// @notice Releases the caller's frozen income, as far as the current income limit covers it.
    /// @dev Reverts with no pending freezes, a zero limit or an expired NFT; at most UNFREEZE_LIMIT freezes per call.
    function tryUnfreeze() external payable notBanned payFee {
        LibMarketingLogic.tryUnfreeze();
    }

    /// @notice Turns the caller's renewal by term on with a confirmed price, or off.
    /// @dev An expired NFT is then renewed by an AutoBuy of the same level from the balance (backend batch or the next
    /// accrual); it uses one AutoBuy attempt and sets a full new limit, the old one is not carried over. The renewal
    /// runs only while the current price of the NFT level is at most `maxPrice`, whatever changed it (an upgrade, a
    /// lower level bought after the expiry, a DAO price change); else it is skipped and nothing is taken.
    /// @param maxPrice The highest price the caller agrees to pay for a renewal; above 0, not checked against the
    /// current price; ignored when off
    function setAutoRenew(bool enabled, uint256 maxPrice) external payable notBanned payFee {
        LibMembershipLogic.setAutoRenew(enabled, maxPrice);
    }

    /// @inheritdoc IAccountFacet
    function getExpiry(uint64 userId) external view returns (uint64) {
        return LibMembershipLogic.expiryOf(userId);
    }

    /// @inheritdoc IAccountFacet
    function isMembershipActive(uint64 userId) external view returns (bool) {
        return LibMembershipLogic.isActive(userId);
    }

    /// @notice Returns whether renewal by term is on for `userId`.
    function autoRenewOf(uint64 userId) external view returns (bool) {
        return LibMembershipLogic.autoRenewOn(userId);
    }

    /// @notice Returns the renewal consent of `userId`: the NFT level and type at the confirmation (for display, the
    /// check takes only the price) and the price; zeros without one.
    function autoRenewPriceOf(uint64 userId) external view returns (LibTypes.RenewConsent memory) {
        return LibMembershipLogic.renewConsentOf(userId);
    }

    /// @notice Returns the term ends used for NFTs that have no own term.
    /// @return regular Term end of regular NFTs
    /// @return gift Term end of activated Gift NFTs
    function legacyDeadlines() external view returns (uint64 regular, uint64 gift) {
        LibMembershipStorage.MembershipStorage storage s = LibMembershipStorage.membershipStorage();
        return (s.legacyRegularDeadline, s.legacyGiftDeadline);
    }
}
