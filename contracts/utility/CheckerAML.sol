// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";

/// @title CheckerAML
/// @notice Payment point for checks: takes payment tokens from payers and forwards them to the recipient wallet.
/// @dev The diamond reads `recipient` to pay for checks bought from a user balance. Roles live in the admin contract.
contract CheckerAML {
    using SafeERC20 for IERC20;

    bytes32 public constant SECURED_ROLE = keccak256("SECURED_ROLE");

    IAdminContract public immutable adminContract;
    IERC20 public paymentToken;
    /// @notice Wallet that receives check payments
    address public recipient;

    event Paid(
        address indexed payer,
        uint256 amount
    );
    event PaymentTokenUpdated(address paymentToken);
    event RecipientUpdated(address recipient);

    error MissingRole(bytes32 role);
    error ZeroAddress();

    modifier onlyRole(bytes32 role) {
        if (!adminContract.hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    constructor(address _adminContract, address _paymentToken, address _recipient) {
        if (_adminContract == address(0) || _paymentToken == address(0) || _recipient == address(0))
            revert ZeroAddress();
        adminContract = IAdminContract(_adminContract);
        paymentToken = IERC20(_paymentToken);
        recipient = _recipient;
    }

    /// @notice Transfers `amount` of the payment token from the caller to the recipient.
    function pay(uint256 amount) external {
        paymentToken.safeTransferFrom(msg.sender, recipient, amount);
        emit Paid(msg.sender, amount);
    }

    /// @notice Sets the token accepted by pay.
    function setPaymentToken(address newPaymentToken) external onlyRole(SECURED_ROLE) {
        if (newPaymentToken == address(0)) revert ZeroAddress();
        paymentToken = IERC20(newPaymentToken);
        emit PaymentTokenUpdated(newPaymentToken);
    }

    /// @notice Sets the wallet that receives check payments.
    function setRecipient(address newRecipient) external onlyRole(SECURED_ROLE) {
        if (newRecipient == address(0)) revert ZeroAddress();
        recipient = newRecipient;
        emit RecipientUpdated(newRecipient);
    }
}
