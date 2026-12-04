// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibMarketingLogic} from "../libraries/LibMarketingLogic.sol";
import {LibPaymentLogic} from "../libraries/LibPaymentLogic.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {LibAmlStorage} from "../storage/LibAmlStorage.sol";
import {LibRequestStorage} from "../storage/LibRequestStorage.sol";
import {Modifiers} from "../libraries/Modifiers.sol";

/// @title PaymentFacet
/// @notice Balance operations: deposits, withdrawals, vouchers, check purchases, DAO request payments, and the
/// balance calls of the DA side (TokenReserve, sale limit).
contract PaymentFacet is Modifiers {

    /// @notice Deposits `amount` USDT from the caller into its balance, creating an account if needed.
    /// @param amount USDT amount
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function deposit(uint256 amount, uint256 deadline, bytes calldata signature) external payable notBanned payFee {
        LibPaymentLogic.deposit(amount, deadline, signature);
    }

    /// @notice Withdraws `amount` from the caller's balance (not the accumulative one).
    /// @dev WithdrawalFee is kept from `amount` and goes to the Token Reserve balance.
    /// @param amount USDT amount, fee included
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function withdraw(uint256 amount, uint256 deadline, bytes calldata signature) external payable notBanned payFee {
        LibPaymentLogic.withdraw(amount, deadline, signature);
    }

    /// @notice Moves `amount` of the caller's accumulative balance to the account of `to`.
    /// @dev AccumulativeTransferFee is charged on top and goes to the Token Reserve balance. Reverts if the sender
    /// holds a Gift NFT or no NFT.
    /// @param to Recipient, must have an account
    /// @param amount USDT amount received
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function transferAccumulative(
        address to,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) external payable notBanned payFee {
        LibPaymentLogic.transferAccumulative(to, amount, deadline, signature);
    }

    /// @notice Buys a voucher worth `price` from the caller's balance.
    /// @param price Voucher value in USDT, at least VOUCHER_MIN_VALUE
    function buyVoucher(uint256 price) external payable notBanned nonReentrant payFee {
        LibPaymentLogic.buyVoucher(price);
    }

    /// @notice Buys several vouchers of one or several values from the caller's balance; txFee is paid once.
    /// @param batches Value and count of each kind
    /// @return tokenIds New voucher ids in the order of `batches`
    function buyVouchers(
        LibTypes.VoucherBatch[] calldata batches
    ) external payable notBanned nonReentrant payFee returns (uint256[] memory tokenIds) {
        return LibPaymentLogic.buyVouchers(batches);
    }

    /// @notice Pays up to `amount` USDT from the caller to `user`'s balance, taken from the user's income limit.
    /// @dev Only the part the limit covers is pulled from the caller; a user without an account gets nothing.
    /// @param amount USDT amount
    /// @param deductFee True to keep Fee for the Token Reserve balance
    /// @param description Source label for the event
    /// @return Amount taken from the limit, fee included
    function reduceLimit(address user, uint256 amount, bool deductFee, string memory description) external onlyRole(LibConstants.ADMIN_ROLE) returns (uint256) {
        return LibPaymentLogic.reduceLimit(user, amount, deductFee, description);
    }

    /// @notice On a DA v2 sale, charges the seller's income limit and pays the covered payout part to its balance.
    /// @dev Takes SaleLimitPercent of `value` from the limit; a short limit pays the payout pro rata and drops to 0.
    /// @param userId Seller account id
    /// @param value Value of the sold DA before the sale fee
    /// @param payout Payout of the sale
    /// @return toBalance Payout part paid to the balance, pulled from the caller
    /// @return cut Income limit taken
    function chargeSaleLimit(
        uint64 userId,
        uint256 value,
        uint256 payout
    ) external onlyRole(LibConstants.ADMIN_ROLE) returns (uint256 toBalance, uint256 cut) {
        return LibPaymentLogic.chargeSaleLimit(userId, value, payout);
    }

    /// @notice Pays for a DAO request from any wallet; the amount goes to the DA node, no refund.
    /// @dev The amount is signed by the backend signer; the payer approves the diamond first. A request is paid once.
    /// @param requestId Request id on the backend
    /// @param userId Account the request is about
    /// @param amount USDT to pay, as signed
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function payRequest(
        uint256 requestId,
        uint64 userId,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) external nonReentrant {
        LibPaymentLogic.payRequest(requestId, userId, amount, deadline, signature);
    }

    /// @notice Buys a package of tool checks from the caller's balance; the price goes to the CheckerAML wallet.
    /// @dev No fee, no marketing distribution. The backend credits the checks from the Payment (CHECKS) event.
    /// @param purchaseId Purchase id on the backend, paid once
    /// @param packageId Package id on the backend
    /// @param checks Number of checks in the package
    /// @param amount Package price, taken from the balance
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    function buyChecks(
        uint256 purchaseId,
        uint256 packageId,
        uint256 checks,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) external payable notBanned nonReentrant payFee {
        LibPaymentLogic.buyChecks(purchaseId, packageId, checks, amount, deadline, signature);
    }

    /// @notice Sets CheckerAML, whose revenue wallet receives check purchases; 0 closes purchases.
    function setAmlChecker(address checker) external onlyRole(LibConstants.SECURED_ROLE) {
        LibPaymentLogic.setAmlChecker(checker);
    }

    /// @notice Returns the CheckerAML address.
    function amlChecker() external view returns (address) {
        return LibAmlStorage.amlStorage().checker;
    }

    /// @notice Returns whether check purchase `purchaseId` is paid.
    function checksPurchasePaid(uint256 purchaseId) external view returns (bool) {
        return LibAmlStorage.amlStorage().purchases[purchaseId];
    }

    /// @notice Returns whether DAO request `requestId` is paid.
    function requestPaid(uint256 requestId) external view returns (bool) {
        return LibRequestStorage.requestStorage().paid[requestId];
    }

    /// @notice Adds `amount` USDT from the caller to the Token Reserve balance.
    function depositToTokenReserve(uint256 amount) external {
        LibPaymentLogic.depositToTokenReserve(amount);
    }

    /// @notice Takes `amount` from `user`'s balance and sends it to TokenReserve.
    /// @param action Balance change label: DA_PURCHASE, DA_BUDGET or REPAY
    function takePayment(address user, uint256 amount, LibTypes.Action action) external onlyTokenReserve {
        LibPaymentLogic.takePayment(user, amount, action);
    }
}
