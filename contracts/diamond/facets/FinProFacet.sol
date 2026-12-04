// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {SafeERC20, IERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibFinProStorage} from "../storage/LibFinProStorage.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibErrors} from "../libraries/LibErrors.sol";
import {LibEvents} from "../libraries/LibEvents.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {Modifiers} from "../libraries/Modifiers.sol";
import {LibMembershipLogic} from "../libraries/LibMembershipLogic.sol";
import {LibPaymentLogic} from "../libraries/LibPaymentLogic.sol";
import {LibSignatureLogic} from "../libraries/LibSignatureLogic.sol";
import {IFinProFacet} from "../interfaces/IFinProFacet.sol";
import {IFinProductDeposit} from "../../interfaces/IFinProduct.sol";

/// @title FinProFacet
/// @notice FinPro marketing spends the NFT income limit of consenting users; users deposit from the balance into
/// FinPro products.
/// @dev Limit spending: FinLedger only, no tokens move, no AutoBuy, no fee. Deposits: the diamond pushes the money to
/// the product contract; products never pull from the diamond.
contract FinProFacet is IFinProFacet, Modifiers {
    using SafeERC20 for IERC20;
    using LibParametersStorage for LibParametersStorage.ParametersStorage;

    /// @notice One row of a FinPro limit batch.
    /// @param amount Requested amount
    /// @param payed Amount actually taken from the limit
    /// @param newLimit Income limit left
    event FinProLimitConsumed(
        uint64 indexed userId,
        uint256 amount,
        uint256 payed,
        uint256 newLimit,
        bytes32 indexed batchId
    );

    error NotFinProLedger(address caller);
    error ZeroAddress();
    error UnknownFinProProduct(uint32 productId);

    /// @notice Takes min(amount, limit) from the income limit of each consenting user with an active NFT.
    /// @dev Callable only by FinLedger. A row without consent, limit or active NFT takes 0; every row emits an event.
    /// @param batchId FinLedger batch id
    /// @return payed Amount taken per row
    function consumeLimitForFinPro(
        uint64[] calldata userIds,
        uint256[] calldata amounts,
        bytes32 batchId
    ) external returns (uint256[] memory payed) {
        LibFinProStorage.FinProStorage storage fs = LibFinProStorage.finProStorage();
        if (msg.sender != fs.ledger) revert NotFinProLedger(msg.sender);
        if (userIds.length != amounts.length) revert LibErrors.ArraySizeMismatch();
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();

        payed = new uint256[](userIds.length);
        for (uint256 i; i < userIds.length; i++) {
            uint64 userId = userIds[i];
            LibTypes.User storage user = ms.users[userId];
            uint256 limit = user.limit;
            // an expired NFT spends nothing
            if (fs.consent[userId] && limit > 0 && LibMembershipLogic.isActive(userId)) {
                uint256 value = amounts[i] < limit ? amounts[i] : limit;
                limit -= value;
                user.limit = limit;
                payed[i] = value;
            }
            emit FinProLimitConsumed(userId, amounts[i], payed[i], limit, batchId);
        }
    }

    /// @notice Gives the caller's consent to FinPro marketing spending its income limit.
    /// @dev The consent alone spends nothing; spending needs a FinLedger batch.
    function approveFinPro() external {
        uint64 userId = _userId();
        LibFinProStorage.finProStorage().consent[userId] = true;
        emit LibEvents.UserFlagSet(userId, LibTypes.UserFlag.FINPRO_CONSENT, true);
    }

    /// @notice Revokes the caller's FinPro consent.
    function revokeFinPro() external {
        uint64 userId = _userId();
        LibFinProStorage.finProStorage().consent[userId] = false;
        emit LibEvents.UserFlagSet(userId, LibTypes.UserFlag.FINPRO_CONSENT, false);
    }

    /// @notice Sets FinLedger, the only caller allowed to spend consenting users' limits.
    function setFinProLedger(address ledger) external onlyRole(LibConstants.SECURED_ROLE) {
        if (ledger == address(0)) revert ZeroAddress();
        LibFinProStorage.finProStorage().ledger = ledger;
        emit LibEvents.AddressUpdated(LibTypes.AddressKind.FINPRO_LEDGER, 0, ledger);
    }

    /// @notice Moves `amount` from the caller's balance into a FinPro product, opening or topping up a position.
    /// @dev Backend-signed. FinProDepositFee goes to the dev balance, the rest to the product; the limit is untouched.
    /// @param positionId Position to top up, 0 for a new one
    /// @param amount USDT taken from the balance, fee included
    /// @param sponsor Sponsor passed to the product for a first deposit
    /// @param deadline Signature expiry timestamp
    /// @param signature Backend signer signature
    /// @return Position id returned by the product
    function depositToFinPro(
        uint32 productId,
        uint256 positionId,
        uint256 amount,
        address sponsor,
        uint256 deadline,
        bytes calldata signature
    ) external payable notBanned nonReentrant payFee returns (uint256) {
        LibSignatureLogic.verify(
            keccak256(
                abi.encode(
                    LibSignatureLogic.FINPRO_DEPOSIT_TYPEHASH,
                    msg.sender,
                    productId,
                    positionId,
                    amount,
                    sponsor,
                    deadline
                )
            ),
            deadline,
            signature
        );
        address product = LibFinProStorage.finProStorage().products[productId];
        if (product == address(0)) revert UnknownFinProProduct(productId);
        if (amount == 0) revert LibErrors.ZeroValue();
        uint64 userId = _userId();
        LibMarketingStorage.MarketingStorage storage ms = LibMarketingStorage.marketingStorage();
        if (ms.users[userId].balance < amount) revert LibErrors.NotEnoughBalance();
        uint256 fee = (amount * LibParametersStorage.parametersStorage().get(LibTypes.ParameterField.FinProDepositFee)) /
            LibConstants.DENOMINATOR;
        ms.users[userId].balance -= amount;
        LibPaymentLogic.toDevs(ms, fee, LibTypes.Source.FINPRO_DEPOSIT);
        // external calls after all state changes; nonReentrant blocks the product from re-entering guarded calls
        LibDiamond.diamondStorage().contracts.paymentToken.safeTransfer(product, amount - fee);
        positionId = IFinProductDeposit(product).depositFromDiamond(userId, positionId, amount - fee, sponsor);
        emit LibEvents.Payment(userId, LibTypes.PaymentKind.FINPRO_DEPOSIT, positionId, productId, amount, fee, 0, product);
        return positionId;
    }

    /// @notice Sets the contract that receives deposits into FinPro product `productId`; 0 closes deposits.
    function setFinProProduct(uint32 productId, address product) external onlyRole(LibConstants.SECURED_ROLE) {
        LibFinProStorage.finProStorage().products[productId] = product;
        emit LibEvents.AddressUpdated(LibTypes.AddressKind.FINPRO_PRODUCT, productId, product);
    }

    /// @notice Returns the deposit contract of FinPro product `productId`.
    function finProProduct(uint32 productId) external view returns (address) {
        return LibFinProStorage.finProStorage().products[productId];
    }

    /// @notice Returns the FinLedger address.
    function finProLedger() external view returns (address) {
        return LibFinProStorage.finProStorage().ledger;
    }

    /// @notice Returns whether `userId` consents to FinPro limit spending.
    function finProConsent(uint64 userId) external view returns (bool) {
        return LibFinProStorage.finProStorage().consent[userId];
    }

    function _userId() private view returns (uint64 userId) {
        userId = LibMarketingStorage.marketingStorage().identity.userToId[msg.sender];
        if (userId == 0) revert LibErrors.UserNotExists();
    }
}
