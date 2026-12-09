// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {SafeERC20, IERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {LibResolverStorage} from "../storage/LibResolverStorage.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibAmlStorage} from "../storage/LibAmlStorage.sol";
import {LibRequestStorage} from "../storage/LibRequestStorage.sol";
import {IMarketingFacet} from "../interfaces/IMarketingFacet.sol";
import {LibDiamond} from "./LibDiamond.sol";
import {LibConstants} from "./LibConstants.sol";
import {LibSignatureLogic} from "./LibSignatureLogic.sol";
import {LibResolverLogic} from "./LibResolverLogic.sol";
import {LibTypes} from "./LibTypes.sol";
import {LibErrors} from "./LibErrors.sol";
import {LibEvents} from "./LibEvents.sol";
import {LibTreeLogic} from "./LibTreeLogic.sol";
import {LibMarketingLogic} from "./LibMarketingLogic.sol";
import {LibVoucherLogic} from "./LibVoucherLogic.sol";
import {IDepositTRv2} from "../../interfaces/IDepositTRv2.sol";
import {ICheckerAML} from "../../interfaces/ICheckerAML.sol";

/// @title LibPaymentLogic
/// @notice User balances and payments: deposits, withdrawals, NFT and voucher payments, Token Reserve and dev
/// balances, DA node transfers, DAO request and check package payments.
library LibPaymentLogic {
    using LibParametersStorage for LibParametersStorage.ParametersStorage;

    using SafeERC20 for IERC20;
    using Strings for uint256;

    function deposit(uint256 amount, uint256 deadline, bytes calldata signature) internal {
        bytes32 structHash = keccak256(
            abi.encode(LibSignatureLogic.DEPOSIT_REQUEST_TYPEHASH, msg.sender, amount, deadline)
        );
        LibSignatureLogic.verify(structHash, deadline, signature);
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();

        uint64 userId = LibMarketingLogic.createUser(msg.sender);
        ds.contracts.paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        ms.users[userId].balance += amount;
        emit LibEvents.Deposit(msg.sender, amount, block.chainid.toString());
    }

    function withdraw(uint256 amount, uint256 deadline, bytes calldata signature) internal {
        bytes32 structHash = keccak256(
            abi.encode(LibSignatureLogic.WITHDRAW_REQUEST_TYPEHASH, msg.sender, amount, deadline)
        );
        LibSignatureLogic.verify(structHash, deadline, signature);

        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();

        if (amount > ms.users[ms.identity.userToId[msg.sender]].balance) revert LibErrors.NotEnoughBalance();
        uint256 fee = (amount * ps.get(LibTypes.ParameterField.WithdrawalFee)) / LibConstants.DENOMINATOR;
        ms.users[ms.identity.userToId[msg.sender]].balance -= amount;
        ds.contracts.paymentToken.safeTransfer(msg.sender, amount - fee);
        toTokenReserve(ms, fee);
        emit LibEvents.Withdraw(msg.sender, amount, fee);
    }

    function transferAccumulative(
        address to,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        LibTypes.User storage recipient = ms.users[ms.identity.userToId[to]];
        uint64 senderId = ms.identity.userToId[msg.sender];

        if (ms.identity.userToId[to] == 0) revert LibErrors.UserNotExists();
        // to oneself it would only restart the burn timer of the accumulative balance
        if (to == msg.sender) revert LibErrors.SelfTransfer();
        LibTypes.UserTokenInfo memory info = LibResolverLogic.getUserTokenInfo(senderId);
        if (info.typeNft == LibTypes.TypeNFT.GIFT) revert LibErrors.AccessRestricted();

        bytes32 structHash = keccak256(
            abi.encode(
                LibSignatureLogic.TRANSFER_ACCUMULATIVE_REQUEST_TYPEHASH,
                msg.sender,
                to,
                amount,
                deadline
            )
        );
        LibSignatureLogic.verify(structHash, deadline, signature);

        uint256 fee = (amount * ps.get(LibTypes.ParameterField.AccumulativeTransferFee)) / LibConstants.DENOMINATOR;
        if (ms.users[senderId].accumulativeBalance < amount + fee) revert LibErrors.NotEnoughBalance();
        ms.users[senderId].accumulativeBalance -= amount + fee;
        if (recipient.accumulativeBalance == 0) {
            recipient.lastAction = block.timestamp;
            emit LibEvents.AccumulativeBalanceTimerStarted(to, block.timestamp);
        }
        recipient.accumulativeBalance += amount;
        toTokenReserve(ms, fee);
        emit LibEvents.BalanceUpdated(msg.sender, address(0), amount + fee, 0, fee, 0, false, LibTypes.Action.TRANSFER);
        emit LibEvents.BalanceUpdated(to, msg.sender, amount, 0, 0, 0, true, LibTypes.Action.TRANSFER);
        emit LibEvents.AccumulativeTransfer(msg.sender, to, amount, fee);
    }

    /// @dev Moves GiftPrice x `count` from the user's balance to the Token Reserve balance in one change.
    function paymentForGiftTransfer(address user, uint256 count) internal {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[user];
        uint256 price = ps.get(LibTypes.ParameterField.GiftPrice) * count;
        if (ms.users[userId].balance < price) revert LibErrors.NotEnoughBalance();
        _updateBalance(ms, userId, 0, 0, price, 0, 0, false, LibTypes.Action.GIFT);
        toTokenReserve(ms, price);
    }

    /// @dev Pays an NFT price: with `vouchers`, vouchers first and the rest from the balance; without, from the
    /// accumulative balance (with its use fee) and the balance. Returns false if short; callers with vouchers revert.
    function paymentForToken(
        LibMarketingStorage.MarketingStorage storage ms,
        LibParametersStorage.ParametersStorage storage ps,
        uint64 buyer,
        uint256 price,
        uint256[] memory vouchers,
        uint32 level,
        LibTypes.VoucherAction action
    ) internal returns (bool canBuy) {
        LibResolverStorage.ResolverStorage storage rs = LibResolverStorage.resolverStorage();
        uint256 priceAccumulative;
        uint256 priceRegular = price;
        uint256 fee;
        if (vouchers.length != 0) {
            // vouchers past the covered price are not touched
            for (uint256 i; i < vouchers.length && priceRegular != 0; i++) {
                uint256 voucherValue = rs.vouchers[vouchers[i]].value;
                if (voucherValue > priceRegular) {
                    LibVoucherLogic.reduceVoucherValue(vouchers[i], priceRegular, level, action);
                    priceRegular = 0;
                    break;
                } else {
                    priceRegular -= voucherValue;
                    LibVoucherLogic.useVoucher(vouchers[i], level, action);
                }
            }
            canBuy = ms.users[buyer].balance >= priceRegular;
        } else {
            (canBuy, priceAccumulative, priceRegular, fee) = paymentCapability(ps, ms.users[buyer], price);
        }
        if (!canBuy) return false;
        updateBalance(buyer, 0, priceAccumulative, priceRegular, fee, 0, false, LibTypes.Action.PURCHASE);
        toTokenReserve(ms, fee);
    }

    function toTokenReserve(LibMarketingStorage.MarketingStorage storage ms, uint256 amount) internal {
        if (amount > 0) {
            ms.tokenReserveBalance += amount;
            emit LibEvents.TokenReserveReplenishment(amount);
        }
    }

    /// @dev Splits `price` between the accumulative balance (net of AccumulativeUseFee) and the balance.
    function paymentCapability(
        LibParametersStorage.ParametersStorage storage ps,
        LibTypes.User memory buyer,
        uint256 price
    ) internal view returns (bool canBuy, uint256 priceAccumulative, uint256 priceRegular, uint256 fee) {
        uint256 maxCoverByAccumulative = (buyer.accumulativeBalance *
            (LibConstants.DENOMINATOR - ps.get(LibTypes.ParameterField.AccumulativeUseFee))) / LibConstants.DENOMINATOR;

        if (price <= maxCoverByAccumulative) {
            priceAccumulative =
                (price * LibConstants.DENOMINATOR) /
                (LibConstants.DENOMINATOR - ps.get(LibTypes.ParameterField.AccumulativeUseFee));
            priceRegular = 0;
            canBuy = true;
        } else {
            priceAccumulative = buyer.accumulativeBalance;
            uint256 covered = (priceAccumulative * (LibConstants.DENOMINATOR - ps.get(LibTypes.ParameterField.AccumulativeUseFee))) /
                LibConstants.DENOMINATOR;
            uint256 remaining = price - covered;
            canBuy = buyer.balance >= remaining;
            priceRegular = remaining;
        }
        fee = (priceAccumulative * ps.get(LibTypes.ParameterField.AccumulativeUseFee)) / LibConstants.DENOMINATOR;
    }

    function updateBalance(
        uint64 user,
        uint64 source,
        uint256 accumulativeBalance,
        uint256 balance,
        uint256 fee,
        uint32 level,
        bool isAdd,
        LibTypes.Action action
    ) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        _updateBalance(ms, user, source, accumulativeBalance, balance, fee, level, isAdd, action);
    }

    function _updateBalance(
        LibMarketingStorage.MarketingStorage storage ms,
        uint64 user,
        uint64 source,
        uint256 accumulativeBalance,
        uint256 balance,
        uint256 fee,
        uint32 level,
        bool isAdd,
        LibTypes.Action action
    ) private {
        if (isAdd) {
            if (ms.users[user].accumulativeBalance == 0 && accumulativeBalance > 0) {
                ms.users[user].lastAction = block.timestamp;
                emit LibEvents.AccumulativeBalanceTimerStarted(ms.identity.idToUser[user], block.timestamp);
            }
            ms.users[user].accumulativeBalance += accumulativeBalance;
            ms.users[user].balance += balance;
        } else {
            ms.users[user].accumulativeBalance -= accumulativeBalance;
            ms.users[user].balance -= balance;
        }
        if (accumulativeBalance > 0 || balance > 0)
            emit LibEvents.BalanceUpdated(
                ms.identity.idToUser[user],
                ms.identity.idToUser[source],
                accumulativeBalance,
                balance,
                fee,
                level,
                isAdd,
                action
            );
    }

    function toDevs(LibMarketingStorage.MarketingStorage storage ms, uint256 amount, LibTypes.Source source) internal {
        if (amount > 0) {
            ms.devBalance += amount;
            emit LibEvents.DevBalanceReplenishment(amount, source);
        }
    }

    /// @dev DA v2 sale: the limit loses SaleLimitPercent of `value`; if it covers only part, the same part of `payout`
    /// is credited and the limit goes to 0. Pulls `toBalance` from msg.sender, which sends the rest to the node.
    function chargeSaleLimit(
        uint64 userId,
        uint256 value,
        uint256 payout
    ) internal returns (uint256 toBalance, uint256 cut) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        address user = ms.identity.idToUser[userId];
        if (user == address(0)) revert LibErrors.UserNotExists();
        uint256 limit = ms.users[userId].limit;
        cut = (value * ps.get(LibTypes.ParameterField.SaleLimitPercent)) / LibConstants.DENOMINATOR;
        toBalance = payout;
        if (limit < cut) {
            toBalance = (payout * limit) / cut;
            cut = limit;
        }
        ms.users[userId].limit = limit - cut;
        if (toBalance > 0) {
            ms.users[userId].balance += toBalance;
            LibDiamond.diamondStorage().contracts.paymentToken.safeTransferFrom(msg.sender, address(this), toBalance);
        }
        emit LibEvents.SaleLimitCharged(user, value, payout, toBalance, cut);
    }

    /// @dev Credits up to the user's limit (less Fee if `deductFee`), pulled from msg.sender; excess is lost profit.
    function reduceLimit(
        address user,
        uint256 amount,
        bool deductFee,
        string memory description
    ) internal returns (uint256 paid) {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        uint64 userId = ms.identity.userToId[user];
        if (userId == 0) return 0;
        uint256 limit = ms.users[userId].limit;
        paid = limit >= amount ? amount : limit;
        uint256 fee = deductFee ? (paid * ps.get(LibTypes.ParameterField.Fee)) / LibConstants.DENOMINATOR : 0;
        ms.users[userId].limit -= paid;
        ms.users[userId].balance += paid - fee;
        if (paid < amount) emit LibEvents.LostProfit(user, amount - paid, LibTypes.LostReason.DA_LIMIT);
        if (paid > 0) {
            toTokenReserve(ms, fee);
            ds.contracts.paymentToken.safeTransferFrom(msg.sender, address(this), paid);
            emit LibEvents.LimitReduced(user, paid - fee, fee, description);
        }
    }

    /// @dev Clears an expired accumulative balance: shares to the dev balance, the sponsor (or the one above) and the
    /// Token Reserve.
    function withdrawAccumulative(address user) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        uint64 userId = ms.identity.userToId[user];
        if (ms.users[userId].lastAction + ps.get(LibTypes.ParameterField.AccumulativeDecayTime) > block.timestamp)
            revert LibErrors.EarlyToWithdraw();
        uint256 balance = ms.users[userId].accumulativeBalance;
        if (balance == 0) revert LibErrors.NotEnoughBalance();
        LibTypes.UserTokenInfo memory info = LibResolverLogic.getUserTokenInfo(userId);
        uint64 sponsor = LibTreeLogic.getSponsor(userId);
        uint256 toDevelopers;
        uint256 toSponsor;
        if (info.typeNft == LibTypes.TypeNFT.REGULAR) {
            toDevelopers = (balance * ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeCompany)) / LibConstants.DENOMINATOR;
            toSponsor = (balance * ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeSponsor)) / LibConstants.DENOMINATOR;
        } else {
            toDevelopers = (balance * ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftCompany)) / LibConstants.DENOMINATOR;
            toSponsor = (balance * ps.get(LibTypes.ParameterField.AccumulativeClaimDistributeGiftSponsor)) / LibConstants.DENOMINATOR;
        }
        uint256 toTR = balance - toDevelopers - toSponsor;
        updateBalance(userId, 0, balance, 0, 0, 0, false, LibTypes.Action.WITHDRAW);
        (uint256 distributed, uint256 fee) = LibMarketingLogic.distributeToUser(
            ms,
            ps,
            sponsor,
            userId,
            toSponsor,
            0,
            LibTypes.Action.SPONSOR_ACCUMULATIVE_CLAIMED,
            false,
            false
        );
        uint256 remainder = toSponsor - distributed - fee;
        if (remainder > 0) {
            uint64 upper = LibTreeLogic.getSponsor(sponsor);
            if (upper != 0) {
                (uint256 upperDistributed, uint256 upperFee) = LibMarketingLogic.distributeToUser(
                    ms,
                    ps,
                    upper,
                    userId,
                    remainder,
                    0,
                    LibTypes.Action.SPONSOR_ACCUMULATIVE_CLAIMED,
                    false,
                    false
                );
                remainder -= upperDistributed + upperFee;
                fee += upperFee;
            }
        }
        toTokenReserve(ms, remainder + fee + toTR);
        emit LibEvents.LostProfit(user, balance, LibTypes.LostReason.ACCUMULATIVE);
        toDevs(ms, toDevelopers, LibTypes.Source.WITHDRAW);
    }

    /// @dev Sends `amount` of the Token Reserve or dev balance to the holder.
    function claim(uint256 amount, bool isTokenReserve) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (isTokenReserve) {
            if (ms.tokenReserveBalance < amount) revert LibErrors.NotEnoughBalance();
            ms.tokenReserveBalance -= amount;
            emit LibEvents.TokenReserveClaimed(amount);
        } else {
            if (ms.devBalance < amount) revert LibErrors.NotEnoughBalance();
            ms.devBalance -= amount;
            emit LibEvents.DevBalanceClaimed(amount);
        }
        ds.contracts.paymentToken.safeTransfer(ms.holder, amount);
    }

    function setTxFee(uint256 fee) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();

        if (fee > ps.txFeeMax || fee < ps.txFeeMin) revert LibErrors.WrongTxFee();
        ms.txFee = fee;
        emit LibEvents.TxFeeChanged(fee);
    }

    /// @dev Credits `amount`, pulled from msg.sender, to `user`'s balance; issues an id on first use.
    function depositToUser(address user, uint256 amount, string memory source) internal {

        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();

        uint64 userId = LibMarketingLogic.createUser(user);
        ds.contracts.paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        ms.users[userId].balance += amount;
        emit LibEvents.Deposit(user, amount, source);
    }

    /// @dev DA v2: sends `amount` of the Token Reserve balance to the DA node; a tranche goes to no other address.
    function trancheToNode(uint256 amount) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        address node = ds.additionalContracts[LibConstants.DA_NODE_CONTRACT];
        if (node == address(0)) revert LibErrors.AccessRestricted();
        if (amount == 0) revert LibErrors.ZeroValue();
        if (ms.tokenReserveBalance < amount) revert LibErrors.NotEnoughBalance();
        ms.tokenReserveBalance -= amount;
        _toNode(ds, node, amount, IDepositTRv2.Source.TRANCHE);
        emit LibEvents.TokenReserveTranche(node, amount);
    }

    /// @dev Any wallet pays a DAO request of `userId` by backend signature over request, account, payer and amount
    /// (the backend computes the amount). Funds go to the DA node, no refund; each request id is paid once.
    function payRequest(
        uint256 requestId,
        uint64 userId,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) internal {
        bytes32 structHash = keccak256(
            abi.encode(LibSignatureLogic.REQUEST_PAYMENT_TYPEHASH, msg.sender, requestId, userId, amount, deadline)
        );
        LibSignatureLogic.verify(structHash, deadline, signature);
        if (amount == 0) revert LibErrors.ZeroValue();
        if (LibMarketingStorage.marketingStorage().identity.idToUser[userId] == address(0)) revert LibErrors.UserNotExists();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        address node = ds.additionalContracts[LibConstants.DA_NODE_CONTRACT];
        if (node == address(0)) revert LibErrors.AccessRestricted();
        LibRequestStorage.RequestStorage storage rq = LibRequestStorage.requestStorage();
        if (rq.paid[requestId]) revert LibErrors.RequestAlreadyPaid(requestId);
        rq.paid[requestId] = true;
        ds.contracts.paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        _toNode(ds, node, amount, IDepositTRv2.Source.REQUEST_PAYMENT);
        emit LibEvents.Payment(userId, LibTypes.PaymentKind.DAO_REQUEST, requestId, 0, amount, 0, 0, msg.sender);
    }

    /// @dev Buys a check package (AML Checker, Revoke) from the balance by backend signature; packages and prices live
    /// on the backend. The whole price goes to CheckerAML.recipient(); no fee or distribution; each id is paid once.
    function buyChecks(
        uint256 purchaseId,
        uint256 packageId,
        uint256 checks,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) internal {
        LibSignatureLogic.verify(
            keccak256(
                abi.encode(
                    LibSignatureLogic.CHECKS_PURCHASE_TYPEHASH,
                    msg.sender,
                    purchaseId,
                    packageId,
                    checks,
                    amount,
                    deadline
                )
            ),
            deadline,
            signature
        );
        if (amount == 0 || checks == 0) revert LibErrors.ZeroValue();
        LibAmlStorage.AmlStorage storage s = LibAmlStorage.amlStorage();
        if (s.purchases[purchaseId]) revert LibErrors.ChecksPurchasePaid(purchaseId);
        address checker = s.checker;
        if (checker == address(0)) revert LibErrors.AmlCheckerNotSet();
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[msg.sender];
        if (userId == 0) revert LibErrors.UserNotExists();
        if (ms.users[userId].balance < amount) revert LibErrors.NotEnoughBalance();
        // read at purchase time: the revenue wallet is managed in CheckerAML only
        address recipient = ICheckerAML(checker).recipient();
        s.purchases[purchaseId] = true;
        ms.users[userId].balance -= amount;
        LibDiamond.diamondStorage().contracts.paymentToken.safeTransfer(recipient, amount);
        emit LibEvents.Payment(userId, LibTypes.PaymentKind.CHECKS, purchaseId, packageId, amount, 0, checks, recipient);
    }

    /// @dev Sets CheckerAML, whose revenue wallet receives check purchases; 0 closes the purchase.
    function setAmlChecker(address checker) internal {
        LibAmlStorage.amlStorage().checker = checker;
        emit LibEvents.AddressUpdated(LibTypes.AddressKind.AML_CHECKER, 0, checker);
    }

    /// @dev Sends the diamond's USDT to the node through its accounted `deposit`.
    function _toNode(LibDiamond.DiamondStorage storage ds, address node, uint256 amount, IDepositTRv2.Source source) private {
        ds.contracts.paymentToken.forceApprove(node, amount);
        IDepositTRv2(node).deposit(amount, source);
    }

    function depositToTokenReserve(uint256 amount) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();

        ds.contracts.paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        toTokenReserve(ms, amount);
    }

    function buyVoucher(uint256 price) internal {
        if (price == 0) revert LibErrors.ZeroValue();
        if (price < LibConstants.VOUCHER_MIN_VALUE) revert LibErrors.VoucherTooSmall();
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        uint64 userId = ms.identity.userToId[msg.sender];
        if (ms.users[userId].balance < price) revert LibErrors.NotEnoughBalance();
        _updateBalance(ms, userId, 0, 0, price, 0, 0, false, LibTypes.Action.VOUCHER);
        LibVoucherLogic.createVoucher(price);
    }

    /// @dev Buys `count` vouchers of `value` per batch, in order; each at least VOUCHER_MIN_VALUE, total paid at once.
    function buyVouchers(LibTypes.VoucherBatch[] calldata batches) internal returns (uint256[] memory tokenIds) {
        uint256 total;
        uint256 count;
        for (uint256 i; i < batches.length; i++) {
            if (batches[i].count == 0) revert LibErrors.ZeroValue();
            if (batches[i].value < LibConstants.VOUCHER_MIN_VALUE) revert LibErrors.VoucherTooSmall();
            total += batches[i].value * batches[i].count;
            count += batches[i].count;
        }
        if (count == 0) revert LibErrors.ZeroValue();
        paymentForVouchers(LibMarketingStorage.marketingStorage().identity.userToId[msg.sender], total);
        tokenIds = new uint256[](count);
        uint256 n;
        for (uint256 i; i < batches.length; i++) {
            for (uint256 j; j < batches[i].count; j++) {
                tokenIds[n++] = LibVoucherLogic.createVoucher(batches[i].value);
            }
        }
    }

    /// @dev Takes the price of new vouchers from the main balance in one change (voucher batches, raffles).
    function paymentForVouchers(uint64 userId, uint256 amount) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        if (ms.users[userId].balance < amount) revert LibErrors.NotEnoughBalance();
        _updateBalance(ms, userId, 0, 0, amount, 0, 0, false, LibTypes.Action.VOUCHER);
    }

    /// @dev Sends the whole BNB balance of the diamond to `to`.
    function withdrawNative(address payable to) internal {
        if (to == address(0)) revert LibErrors.ZeroAddress();
        uint256 amount = address(this).balance;
        if (amount == 0) revert LibErrors.ZeroValue();
        (bool success, ) = to.call{value: amount}("");
        require(success, "Send failed");
    }

    function changeHolder(address holder) internal {
        if (holder == address(0)) revert LibErrors.ZeroAddress();
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        ms.holder = holder;
        emit LibEvents.AddressUpdated(LibTypes.AddressKind.HOLDER, 0, holder);
    }

    /// @dev Takes `amount` from the user's balance and transfers it to the TokenReserve contract.
    function takePayment(address user, uint256 amount, LibTypes.Action action) internal {
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        uint64 userId = ms.identity.userToId[user];
        LibTypes.User storage userStruct = ms.users[userId];
        if (userStruct.balance < amount) revert LibErrors.NotEnoughBalance();
        _updateBalance(ms, userId, 0, 0, amount, 0, 0, false, action);
        ds.contracts.paymentToken.safeTransfer(address(ds.contracts.tokenReserve), amount);
    }
}
