// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Modifiers} from "../libraries/Modifiers.sol";
import {LibMarketingLogic} from "../libraries/LibMarketingLogic.sol";
import {LibVoucherLogic} from "../libraries/LibVoucherLogic.sol";
import {LibPaymentLogic} from "../libraries/LibPaymentLogic.sol";
import {LibConstants} from "../libraries/LibConstants.sol";

/// @title ServiceFacet
/// @notice Backend batches (SERVICE_ROLE): expired freezes, vouchers and accumulative balances, deposits, renewals.
contract ServiceFacet is Modifiers {
    /// @notice Claims expired freezes of the given users; a sponsor share is paid up, the rest goes to Token Reserve.
    /// @param usrs Users with expired freezes
    /// @param amounts Maximum number of freezes to claim per user
    function claimFreezes(address[] calldata usrs, uint256[] calldata amounts) external onlyRole(LibConstants.SERVICE_ROLE) {
        LibMarketingLogic.claimFreezes(usrs, amounts);
    }

    /// @notice Credits `amount` USDT from the caller to `user`'s balance, creating an account if needed.
    /// @param source Source label for the event
    function depositToUser(address user, uint256 amount, string memory source) external onlyRole(LibConstants.SERVICE_ROLE) {
        LibPaymentLogic.depositToUser(user, amount, source);
    }

    /// @notice Burns an expired voucher; its value goes to the Token Reserve balance.
    function burnVoucher(uint256 tokenId) external onlyRole(LibConstants.SERVICE_ROLE) {
        LibVoucherLogic.burnVoucher(tokenId);
    }

    /// @notice Takes the expired accumulative balance of `user`: shares to the company and the sponsor, the rest to
    /// Token Reserve.
    /// @dev Reverts before AccumulativeDecayTime has passed since the user's last action.
    function withdrawAccumulative(address user) external onlyRole(LibConstants.SERVICE_ROLE) {
        LibPaymentLogic.withdrawAccumulative(user);
    }

    /// @notice Renews expired NFTs by term with an AutoBuy of the same level from the balance.
    /// @dev A user that does not qualify is skipped with AutoRenewSkipped. Each renewal runs the full distribution.
    /// @param userIds Account ids to renew
    function autoRenewExpired(uint64[] calldata userIds) external onlyRole(LibConstants.SERVICE_ROLE) nonReentrant {
        LibMarketingLogic.autoRenewExpired(userIds);
    }

    /// @notice Emits UserCreated with the current wallet for ids `fromId`..`toId`; changes no state.
    /// @dev Lets the backend map every id to its wallet from events only.
    /// @param fromId First id, from 1
    /// @param toId Last id, inclusive; capped at the last issued id
    function emitUserIds(uint64 fromId, uint64 toId) external onlyRole(LibConstants.SERVICE_ROLE) {
        LibMarketingLogic.emitUserIds(fromId, toId);
    }
}
