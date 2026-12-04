// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";

/// @title CardsPaymasterRWA
/// @notice Payout pool for cards: users claim backend-signed amounts from a reserve topped up by the admin.
/// @dev Not upgradeable; roles are read from a fixed AdminContract. Operational withdrawals are capped per
/// transaction and per 24h window; the SECURED_CARDS_ROLE emergency withdrawal is not.
contract CardsPaymasterRWA is EIP712 {
    using SafeERC20 for IERC20;
    using ECDSA for bytes32;

    /// @notice Safe: withdrawal limits and the emergency withdrawal.
    bytes32 public constant SECURED_CARDS_ROLE = keccak256("SECURED_CARDS_ROLE");
    /// @notice Operational wallet: deposits and limited withdrawals.
    bytes32 public constant CARDS_ADMIN_ROLE = keccak256("CARDS_ADMIN_ROLE");
    /// @notice Backend key that signs claims.
    bytes32 public constant SIGNER_ROLE = keccak256("SIGNER_ROLE");

    bytes32 private constant CLAIM_TYPEHASH =
        keccak256("Claim(address sender,uint256 amount,uint256 deadline,uint256 nonce)");

    uint256 public constant WITHDRAW_WINDOW = 1 days;

    // whole token units; the constructor scales them by the payment token decimals
    uint256 private constant DEFAULT_WITHDRAW_PER_TX = 10_000;
    uint256 private constant DEFAULT_WITHDRAW_DAILY = 100_000;

    IAdminContract public immutable adminContract;
    IERC20 public immutable paymentToken;

    /// @notice Reserve backing user claims; tokens sent directly are surplus above it.
    uint256 public claimReserve;

    uint256 public withdrawPerTxLimit;
    uint256 public withdrawDailyLimit;
    uint256 public withdrawWindowStart;
    uint256 public withdrawnInWindow;

    /// @notice Used claim nonces (backend payment ids); single-use globally, not per user.
    mapping(uint256 => bool) public usedNonces;

    mapping(bytes32 => bool) private _usedHashes;

    event Deposited(address indexed from, uint256 amount);
    event Claimed(address indexed user, uint256 indexed nonce, uint256 amount);
    event TokenWithdrawn(address indexed token, address indexed recipient, uint256 amount);
    event PaymentWithdrawn(address indexed operator, address indexed recipient, uint256 amount);
    event WithdrawLimitsUpdated(uint256 perTxLimit, uint256 dailyLimit);

    error MissingRole(bytes32 role);
    error DeadlineExpired();
    error SignatureReplay();
    error NonceUsed(uint256 nonce);
    error WrongSignature();
    error NothingRequested();
    error ZeroAddress();
    error InsufficientClaimReserve(uint256 available, uint256 required);
    error PerTxLimitExceeded(uint256 limit, uint256 requested);
    error DailyLimitExceeded(uint256 available, uint256 requested);
    error InvalidLimits(uint256 perTxLimit, uint256 dailyLimit);

    modifier onlyRole(bytes32 role) {
        if (!adminContract.hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    modifier checkDeadline(uint256 deadline) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        _;
    }

    /// @notice Sets the AdminContract, the payment token and the default withdrawal limits.
    /// @param _adminContract Source of the roles
    /// @param _paymentToken Token paid out; its decimals scale the default limits
    constructor(address _adminContract, address _paymentToken) EIP712("CardsPaymasterRWA", "1") {
        if (_adminContract == address(0) || _paymentToken == address(0)) revert ZeroAddress();

        adminContract = IAdminContract(_adminContract);
        paymentToken = IERC20(_paymentToken);

        uint256 unit = 10 ** IERC20Metadata(_paymentToken).decimals();
        withdrawPerTxLimit = DEFAULT_WITHDRAW_PER_TX * unit;
        withdrawDailyLimit = DEFAULT_WITHDRAW_DAILY * unit;

        emit WithdrawLimitsUpdated(withdrawPerTxLimit, withdrawDailyLimit);
    }

    /// @notice Tops up the reserve that backs user claims.
    /// @dev Needs an approve of paymentToken to this contract.
    /// @param amount Tokens pulled from the caller
    function deposit(uint256 amount) external onlyRole(CARDS_ADMIN_ROLE) {
        if (amount == 0) revert NothingRequested();

        paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        claimReserve += amount;

        emit Deposited(msg.sender, amount);
    }

    /// @notice Pays a backend-signed amount to the caller from the reserve.
    /// @param amount Tokens to receive
    /// @param deadline Signature expiry timestamp
    /// @param nonce Payment id, single-use globally
    /// @param signature EIP-712 Claim by SIGNER_ROLE for this caller
    function claim(
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) {
        if (amount == 0) revert NothingRequested();

        bytes32 structHash = keccak256(abi.encode(CLAIM_TYPEHASH, msg.sender, amount, deadline, nonce));
        _verifySignature(structHash, signature);

        if (usedNonces[nonce]) revert NonceUsed(nonce);
        usedNonces[nonce] = true;

        _spendClaimReserve(amount);
        paymentToken.safeTransfer(msg.sender, amount);

        emit Claimed(msg.sender, nonce, amount);
    }

    /// @notice Operational withdrawal of the payment token, capped per transaction and per 24h window.
    /// @dev Takes the surplus above the reserve first, then the reserve.
    /// @param recipient Destination
    /// @param amount Tokens to send
    function withdrawPayment(address recipient, uint256 amount) external onlyRole(CARDS_ADMIN_ROLE) {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert NothingRequested();

        if (amount > withdrawPerTxLimit) revert PerTxLimitExceeded(withdrawPerTxLimit, amount);

        (uint256 windowStart, uint256 spent) = _withdrawWindow();
        uint256 available = _remainingDaily(spent);
        if (amount > available) revert DailyLimitExceeded(available, amount);

        withdrawWindowStart = windowStart;
        withdrawnInWindow = spent + amount;

        _settlePaymentOutflow(amount);
        paymentToken.safeTransfer(recipient, amount);

        emit PaymentWithdrawn(msg.sender, recipient, amount);
    }

    /// @notice Sets the withdrawal limits.
    /// @dev Applies to the window in progress; the spent counter is not reset.
    /// @param perTxLimit Cap for one withdrawPayment, payment token units
    /// @param dailyLimit Cap per 24h window, at least perTxLimit
    function setWithdrawLimits(uint256 perTxLimit, uint256 dailyLimit) external onlyRole(SECURED_CARDS_ROLE) {
        if (dailyLimit < perTxLimit) revert InvalidLimits(perTxLimit, dailyLimit);

        withdrawPerTxLimit = perTxLimit;
        withdrawDailyLimit = dailyLimit;

        emit WithdrawLimitsUpdated(perTxLimit, dailyLimit);
    }

    /// @notice Returns the withdrawal budget available now.
    /// @return perTxLimit Cap for one withdrawPayment
    /// @return dailyRemaining Left in the current window, window expiry included
    /// @return windowResetsAt Time the spent counter rolls over
    function withdrawAllowance()
        external
        view
        returns (uint256 perTxLimit, uint256 dailyRemaining, uint256 windowResetsAt)
    {
        (uint256 windowStart, uint256 spent) = _withdrawWindow();

        perTxLimit = withdrawPerTxLimit;
        dailyRemaining = _remainingDaily(spent);
        windowResetsAt = windowStart + WITHDRAW_WINDOW;
    }

    /// @notice Emergency withdrawal of any ERC20, without the limits.
    /// @dev For the payment token, takes the surplus above the reserve first, then the reserve.
    /// @param tokenAddress Token to send
    /// @param recipient Destination
    /// @param amount Tokens to send
    function withdrawToken(
        address tokenAddress,
        address recipient,
        uint256 amount
    ) external onlyRole(SECURED_CARDS_ROLE) {
        if (tokenAddress == address(0) || recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert NothingRequested();

        if (tokenAddress == address(paymentToken)) {
            _settlePaymentOutflow(amount);
        }

        IERC20(tokenAddress).safeTransfer(recipient, amount);

        emit TokenWithdrawn(tokenAddress, recipient, amount);
    }

    /// @dev A payment token outflow takes the surplus above the reserve first, then the reserve.
    function _settlePaymentOutflow(uint256 amount) private {
        uint256 reserve = claimReserve;
        uint256 balance = paymentToken.balanceOf(address(this));
        uint256 surplus = balance > reserve ? balance - reserve : 0;
        if (amount > surplus) {
            uint256 fromReserve = amount - surplus;
            claimReserve = fromReserve < reserve ? reserve - fromReserve : 0;
        }
    }

    function _withdrawWindow() private view returns (uint256 windowStart, uint256 spent) {
        windowStart = withdrawWindowStart;
        if (block.timestamp >= windowStart + WITHDRAW_WINDOW) return (block.timestamp, 0);
        return (windowStart, withdrawnInWindow);
    }

    /// @dev spent may exceed the limit after SECURED_CARDS_ROLE lowers it mid-window.
    function _remainingDaily(uint256 spent) private view returns (uint256) {
        return withdrawDailyLimit > spent ? withdrawDailyLimit - spent : 0;
    }

    function _spendClaimReserve(uint256 amount) private {
        uint256 available = claimReserve;
        if (available < amount) revert InsufficientClaimReserve(available, amount);
        claimReserve = available - amount;
    }

    /// @dev Used once, keyed by the digest; the signer must hold SIGNER_ROLE.
    function _verifySignature(bytes32 structHash, bytes calldata signature) private {
        bytes32 digest = _hashTypedDataV4(structHash);
        if (_usedHashes[digest]) revert SignatureReplay();
        _usedHashes[digest] = true;
        address signer = digest.recover(signature);
        if (!adminContract.hasRole(SIGNER_ROLE, signer)) revert WrongSignature();
    }
}
