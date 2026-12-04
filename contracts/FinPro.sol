// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IAdminContract} from "./interfaces/IAdminContract.sol";
import {ISanctionsList} from "./interfaces/ISanctionsList.sol";
import {FinProNFT} from "./FinProNFT.sol";

/// @title FinPro
/// @notice Investment product: a deposit mints a soulbound FinProNFT; claims and refunds are paid from a claim reserve.
/// @dev User actions need an EIP-712 signature of a SIGNER_ROLE holder; each digest is usable once, `nonce` only makes
/// it unique, `deadline` is the signature expiry. Roles are checked in the admin contract.
contract FinPro is EIP712 {
    using SafeERC20 for IERC20;
    using ECDSA for bytes32;

    bytes32 public constant SECURED_ROLE = keccak256("SECURED_ROLE");
    bytes32 public constant FINFLOW_MAIN_ADMIN_ROLE = keccak256("FINFLOW_MAIN_ADMIN_ROLE");
    bytes32 public constant FINFLOW_ADMIN_ROLE = keccak256("FINFLOW_ADMIN_ROLE");
    bytes32 public constant FINFLOW_CLAIMER_ROLE = keccak256("FINFLOW_CLAIMER_ROLE");
    bytes32 public constant SIGNER_ROLE = keccak256("SIGNER_ROLE");

    /// @notice Lifetime of a claim request
    uint256 public constant CLAIM_TTL = 365 days;

    // EIP-712 type hashes of the signed user actions
    bytes32 private constant CREATE_NFT_TYPEHASH =
        keccak256("CreateNFT(address sender,uint256 amount,bool autoReinvest,uint256 lockDuration,uint256 deadline,uint256 nonce)");
    bytes32 private constant ENABLE_AUTO_REINVEST_TYPEHASH =
        keccak256(
            "EnableAutoReinvest(address sender,uint256 tokenId,uint256 lockDuration,uint256 deadline,uint256 nonce)"
        );
    bytes32 private constant DISABLE_AUTO_REINVEST_TYPEHASH =
        keccak256("DisableAutoReinvest(address sender,uint256 tokenId,uint256 deadline,uint256 nonce)");
    bytes32 private constant REQUEST_TYPEHASH =
        keccak256(
            "Request(address sender,uint256 tokenId,uint256 reinvestAmount,uint256 claimAmount,uint256 nextRequestDeadline,uint256 deadline,uint256 nonce)"
        );
    bytes32 private constant BATCH_REQUEST_TYPEHASH =
        keccak256(
            "BatchRequest(address sender,uint256[] tokenIds,uint256[] claimAmounts,uint256 nextRequestDeadline,uint256 deadline,uint256 nonce)"
        );
    bytes32 private constant ADD_FUNDS_TYPEHASH =
        keccak256("AddFunds(address sender,uint256 tokenId,uint256 amount,uint256 deadline,uint256 nonce)");
    bytes32 private constant CLAIM_TYPEHASH =
        keccak256("Claim(address sender,uint256[] requestIds,uint256 deadline,uint256 nonce)");
    bytes32 private constant REQUEST_REFUND_TYPEHASH =
        keccak256("RequestRefund(address sender,uint256 tokenId,uint256 amount,uint256 deadline,uint256 nonce)");
    bytes32 private constant REFUND_TYPEHASH =
        keccak256("Refund(address sender,uint256 tokenId,uint256 deadline,uint256 nonce)");

    IAdminContract public immutable adminContract;
    ISanctionsList public immutable aml;
    IERC20 public immutable paymentToken;
    FinProNFT public immutable nft;

    /// @notice May force-transfer NFTs and replace itself
    address public dao;
    string public projectName;

    /// @notice Payment tokens set aside for claims and refunds
    uint256 public claimReserve;
    /// @notice User deposits not yet withdrawn by the claimer role
    uint256 public withdrawableBalance;

    struct ClaimRequest {
        uint256 tokenId;
        uint256 amount;
        uint256 expiresAt; // claimable until this timestamp
        bool claimed; // claimed or swept
    }

    mapping(bytes32 => bool) private _usedHashes; // EIP-712 digests already used

    mapping(uint256 => ClaimRequest) public claimRequests;
    /// @notice Id of the last claim request; ids start at 1
    uint256 public nextRequestId;

    /// @notice Per token: earliest time of the next request
    mapping(uint256 => uint256) public nextRequestAllowedAt;
    /// @notice Per token: claim requests not yet claimed or swept
    mapping(uint256 => uint256) public outstandingClaims;

    /// @notice Per token: time auto-reinvest was enabled, 0 if off
    mapping(uint256 => uint256) public autoReinvestEnabledAt;
    /// @notice Per token: time after which auto-reinvest may be disabled
    mapping(uint256 => uint256) public autoReinvestUnlockAt;

    /// @notice Per token: refund amount set by requestRefund
    mapping(uint256 => uint256) public refundAmounts;
    mapping(uint256 => bool) public refundRequested;
    mapping(uint256 => bool) public refunded;

    /// @notice Emitted on deploy with the address of the NFT contract
    event Initialized(address nft);
    event NFTCreated(address indexed user, uint256 indexed tokenId, uint256 deposit);
    event AutoReinvestEnabled(address indexed user, uint256 indexed tokenId, uint256 unlockAt);
    event AutoReinvestDisabled(address indexed user, uint256 indexed tokenId);
    /// @notice A reinvest request; the contract only records the event
    event ReinvestRequested(address indexed user, uint256 indexed tokenId, uint256 amount);
    event ClaimRequested(address indexed user, uint256 indexed tokenId, uint256 indexed requestId, uint256 amount);
    event Claimed(address indexed user, uint256 indexed tokenId, uint256 indexed requestId, uint256 amount);
    /// @notice An expired claim request paid to `recipient` by an admin
    event ClaimSwept(uint256 indexed tokenId, uint256 indexed requestId, address recipient, uint256 amount);
    event ClaimExtended(uint256 indexed tokenId, uint256 indexed requestId, uint256 newExpiresAt);
    event FundsAdded(address indexed user, uint256 indexed tokenId, uint256 amount);
    event RefundRequested(address indexed user, uint256 indexed tokenId, uint256 amount);
    event Refunded(address indexed user, uint256 indexed tokenId, uint256 amount);
    /// @notice User deposits withdrawn from the withdrawable balance
    event Withdrawn(address indexed recipient, uint256 amount);
    event ClaimReserveWithdrawn(address indexed recipient, uint256 amount);
    /// @notice The claim reserve topped up
    event Deposited(uint256 amount);
    /// @notice Ownership of the NFT contract transferred
    event OwnershipTransferred(address indexed newOwner);
    /// @notice An NFT moved by the DAO
    event NFTTransferred(address indexed from, address indexed to, uint256 indexed tokenId);
    event DAOChanged(address indexed oldDAO, address indexed newDAO);

    error MissingRole(bytes32 role);
    error UserSanctioned(address user);
    error DeadlineExpired();
    error SignatureReplay();
    error WrongSignature();
    error NotTokenOwner(uint256 tokenId);
    error TokenRefunded(uint256 tokenId);
    error NoRefundRequested(uint256 tokenId);
    error RefundAlreadyRequested(uint256 tokenId);
    error NothingRequested();
    /// @notice The next request of the token is not allowed yet
    error RequestCooldown(uint256 tokenId);
    error AutoReinvestActive(uint256 tokenId);
    error AutoReinvestAlreadyEnabled(uint256 tokenId);
    error AutoReinvestLocked(uint256 tokenId);
    error AutoReinvestNotEnabled(uint256 tokenId);
    /// @notice A refund needs every claim request of the token claimed or swept
    error OutstandingClaimsExist(uint256 tokenId);
    error ClaimAlreadyExecuted(uint256 requestId);
    error ClaimExpired(uint256 requestId);
    error ClaimNotExpired(uint256 requestId);
    error OnlyDAO();
    error ZeroAddress();
    error ArrayLengthMismatch();
    error InsufficientClaimReserve(uint256 available, uint256 required);
    error InsufficientWithdrawable(uint256 available, uint256 required);

    /// @dev The role is checked in the admin contract.
    modifier onlyRole(bytes32 role) {
        if (!adminContract.hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    modifier onlyDAO() {
        if (msg.sender != dao) revert OnlyDAO();
        _;
    }

    modifier checkDeadline(uint256 deadline) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        _;
    }

    /// @dev The caller owns the token and no refund was requested for it.
    modifier onlyTokenOwner(uint256 tokenId) {
        if (nft.ownerOf(tokenId) != msg.sender) revert NotTokenOwner(tokenId);
        if (refundRequested[tokenId]) revert RefundAlreadyRequested(tokenId);
        _;
    }

    /// @dev The caller owns the token, a refund was requested and not yet paid.
    modifier onlyRefundable(uint256 tokenId) {
        if (nft.ownerOf(tokenId) != msg.sender) revert NotTokenOwner(tokenId);
        if (!refundRequested[tokenId]) revert NoRefundRequested(tokenId);
        if (refunded[tokenId]) revert TokenRefunded(tokenId);
        _;
    }

    modifier whenAutoReinvestOff(uint256 tokenId) {
        if (autoReinvestEnabledAt[tokenId] != 0) revert AutoReinvestActive(tokenId);
        _;
    }

    /// @notice Deploys the FinProNFT contract, owned by this contract.
    /// @param _aml Sanctions list checked on createNFT
    constructor(
        address _adminContract,
        string memory _projectName,
        string memory nftName,
        string memory nftSymbol,
        string memory baseUrl,
        address _paymentToken,
        address _aml,
        address _dao
    ) EIP712("FinPro", "1") {
        adminContract = IAdminContract(_adminContract);
        paymentToken = IERC20(_paymentToken);
        aml = ISanctionsList(_aml);
        projectName = _projectName;
        dao = _dao;
        nft = new FinProNFT(nftName, nftSymbol, baseUrl);
        emit Initialized(address(nft));
    }

    /// @notice Transfers ownership of the NFT contract.
    /// @dev Afterwards this contract cannot mint, move NFTs or set the base URL.
    function transferOwnership(address newOwner) external onlyRole(SECURED_ROLE) {
        nft.transferOwnership(newOwner);
        emit OwnershipTransferred(newOwner);
    }

    /// @notice Moves NFTs from `from` to `to`, bypassing the soulbound lock.
    function transferNFT(address from, address to, uint256[] calldata tokenIds) external onlyDAO {
        for (uint256 i = 0; i < tokenIds.length; i++) {
            uint256 tokenId = tokenIds[i];
            nft.forceTransfer(from, to, tokenId);
            emit NFTTransferred(from, to, tokenId);
        }
    }

    /// @notice Replaces the DAO address.
    function setDAO(address newDAO) external onlyDAO {
        if (newDAO == address(0)) revert ZeroAddress();
        emit DAOChanged(dao, newDAO);
        dao = newDAO;
    }

    /// @notice Sets the base URL of the NFT metadata.
    function setBaseURL(string calldata baseUrl) external onlyRole(FINFLOW_MAIN_ADMIN_ROLE) {
        nft.setBaseURL(baseUrl);
    }

    /// @notice Takes a deposit from the caller and mints a FinPro NFT, optionally with auto-reinvest on.
    /// @dev Reverts for a sanctioned caller. The deposit goes to the withdrawable balance.
    /// @param amount Deposit in payment token units
    /// @param lockDuration Seconds before auto-reinvest may be disabled
    function createNFT(
        uint256 amount,
        bool autoReinvest,
        uint256 lockDuration,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) {
        if (aml.isSanctioned(msg.sender)) revert UserSanctioned(msg.sender);

        bytes32 structHash = keccak256(abi.encode(CREATE_NFT_TYPEHASH, msg.sender, amount, autoReinvest, lockDuration, deadline, nonce));
        _verifySignature(structHash, signature);

        paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        withdrawableBalance += amount;

        uint256 tokenId = nft.mint(msg.sender);
        emit NFTCreated(msg.sender, tokenId, amount);

        if (autoReinvest) {
            autoReinvestEnabledAt[tokenId] = block.timestamp;
            uint256 unlockAt = block.timestamp + lockDuration;
            autoReinvestUnlockAt[tokenId] = unlockAt;
            emit AutoReinvestEnabled(msg.sender, tokenId, unlockAt);
        }
    }

    /// @notice Turns auto-reinvest on for a token, locked for `lockDuration` seconds.
    function enableAutoReinvest(
        uint256 tokenId,
        uint256 lockDuration,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) onlyTokenOwner(tokenId) {
        if (autoReinvestEnabledAt[tokenId] != 0) revert AutoReinvestAlreadyEnabled(tokenId);

        bytes32 structHash = keccak256(
            abi.encode(ENABLE_AUTO_REINVEST_TYPEHASH, msg.sender, tokenId, lockDuration, deadline, nonce)
        );
        _verifySignature(structHash, signature);

        autoReinvestEnabledAt[tokenId] = block.timestamp;
        uint256 unlockAt = block.timestamp + lockDuration;
        autoReinvestUnlockAt[tokenId] = unlockAt;
        emit AutoReinvestEnabled(msg.sender, tokenId, unlockAt);
    }

    /// @notice Turns auto-reinvest off for a token once its lock has passed.
    function disableAutoReinvest(
        uint256 tokenId,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) {
        if (nft.ownerOf(tokenId) != msg.sender) revert NotTokenOwner(tokenId);
        if (autoReinvestEnabledAt[tokenId] == 0) revert AutoReinvestNotEnabled(tokenId);
        if (block.timestamp < autoReinvestUnlockAt[tokenId]) revert AutoReinvestLocked(tokenId);

        bytes32 structHash = keccak256(
            abi.encode(DISABLE_AUTO_REINVEST_TYPEHASH, msg.sender, tokenId, deadline, nonce)
        );
        _verifySignature(structHash, signature);

        autoReinvestEnabledAt[tokenId] = 0;
        emit AutoReinvestDisabled(msg.sender, tokenId);
    }

    /// @notice Records a reinvest request, a claim request or both for a token.
    /// @dev Needs auto-reinvest off and `nextRequestAllowedAt` passed.
    /// @param reinvestAmount Amount to reinvest; only emitted
    /// @param claimAmount Amount of a new claim request; 0 for none
    /// @param nextRequestDeadline Earliest time of the next request of the token
    function request(
        uint256 tokenId,
        uint256 reinvestAmount,
        uint256 claimAmount,
        uint256 nextRequestDeadline,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) onlyTokenOwner(tokenId) whenAutoReinvestOff(tokenId) {
        if (reinvestAmount == 0 && claimAmount == 0) revert NothingRequested();
        if (block.timestamp < nextRequestAllowedAt[tokenId]) revert RequestCooldown(tokenId);

        bytes32 structHash = keccak256(
            abi.encode(
                REQUEST_TYPEHASH,
                msg.sender,
                tokenId,
                reinvestAmount,
                claimAmount,
                nextRequestDeadline,
                deadline,
                nonce
            )
        );
        _verifySignature(structHash, signature);

        nextRequestAllowedAt[tokenId] = nextRequestDeadline;

        if (reinvestAmount > 0) {
            emit ReinvestRequested(msg.sender, tokenId, reinvestAmount);
        }

        if (claimAmount > 0) {
            uint256 requestId = ++nextRequestId;
            claimRequests[requestId] = ClaimRequest({
                tokenId: tokenId,
                amount: claimAmount,
                expiresAt: block.timestamp + CLAIM_TTL,
                claimed: false
            });
            outstandingClaims[tokenId] += 1;
            emit ClaimRequested(msg.sender, tokenId, requestId, claimAmount);
        }
    }

    /// @notice Records claim requests for several tokens of the caller.
    /// @dev Each token needs the same conditions as in request; every claim amount must be nonzero.
    /// @param nextRequestDeadline Earliest time of the next request of each token
    function batchRequest(
        uint256[] calldata tokenIds,
        uint256[] calldata claimAmounts,
        uint256 nextRequestDeadline,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) {
        if (tokenIds.length != claimAmounts.length) revert ArrayLengthMismatch();

        bytes32 structHash = keccak256(
            abi.encode(
                BATCH_REQUEST_TYPEHASH,
                msg.sender,
                keccak256(abi.encodePacked(tokenIds)),
                keccak256(abi.encodePacked(claimAmounts)),
                nextRequestDeadline,
                deadline,
                nonce
            )
        );
        _verifySignature(structHash, signature);

        for (uint256 i = 0; i < tokenIds.length; i++) {
            uint256 tokenId = tokenIds[i];
            uint256 claimAmount = claimAmounts[i];

            if (nft.ownerOf(tokenId) != msg.sender) revert NotTokenOwner(tokenId);
            if (refundRequested[tokenId]) revert RefundAlreadyRequested(tokenId);
            if (autoReinvestEnabledAt[tokenId] != 0) revert AutoReinvestActive(tokenId);
            if (claimAmount == 0) revert NothingRequested();
            if (block.timestamp < nextRequestAllowedAt[tokenId]) revert RequestCooldown(tokenId);

            nextRequestAllowedAt[tokenId] = nextRequestDeadline;

            uint256 requestId = ++nextRequestId;
            claimRequests[requestId] = ClaimRequest({
                tokenId: tokenId,
                amount: claimAmount,
                expiresAt: block.timestamp + CLAIM_TTL,
                claimed: false
            });
            outstandingClaims[tokenId] += 1;
            emit ClaimRequested(msg.sender, tokenId, requestId, claimAmount);
        }
    }

    /// @notice Pays unexpired claim requests to the caller from the claim reserve.
    /// @dev The caller must own the token of each request at claim time.
    function claim(
        uint256[] calldata requestIds,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) {
        bytes32 structHash = keccak256(
            abi.encode(CLAIM_TYPEHASH, msg.sender, keccak256(abi.encodePacked(requestIds)), deadline, nonce)
        );
        _verifySignature(structHash, signature);

        uint256 total;
        for (uint256 i = 0; i < requestIds.length; i++) {
            uint256 requestId = requestIds[i];
            ClaimRequest storage req = claimRequests[requestId];

            if (req.claimed) revert ClaimAlreadyExecuted(requestId);
            if (block.timestamp > req.expiresAt) revert ClaimExpired(requestId);
            if (nft.ownerOf(req.tokenId) != msg.sender) revert NotTokenOwner(req.tokenId);

            req.claimed = true;
            outstandingClaims[req.tokenId] -= 1;
            total += req.amount;

            emit Claimed(msg.sender, req.tokenId, requestId, req.amount);
        }

        _spendClaimReserve(total);
        paymentToken.safeTransfer(msg.sender, total);
    }

    /// @notice Pays expired, unclaimed claim requests to `recipient` from the claim reserve.
    function sweepExpiredClaims(
        uint256[] calldata requestIds,
        address recipient
    ) external onlyRole(FINFLOW_MAIN_ADMIN_ROLE) {
        uint256 total;
        for (uint256 i = 0; i < requestIds.length; i++) {
            uint256 requestId = requestIds[i];
            ClaimRequest storage req = claimRequests[requestId];

            if (req.claimed) revert ClaimAlreadyExecuted(requestId);
            if (block.timestamp <= req.expiresAt) revert ClaimNotExpired(requestId);

            req.claimed = true;
            outstandingClaims[req.tokenId] -= 1;
            total += req.amount;

            emit ClaimSwept(req.tokenId, requestId, recipient, req.amount);
        }

        _spendClaimReserve(total);
        paymentToken.safeTransfer(recipient, total);
    }

    /// @notice Gives expired, unclaimed claim requests a new CLAIM_TTL from now.
    function extendExpiredClaims(uint256[] calldata requestIds) external onlyRole(FINFLOW_MAIN_ADMIN_ROLE) {
        for (uint256 i = 0; i < requestIds.length; i++) {
            uint256 requestId = requestIds[i];
            ClaimRequest storage req = claimRequests[requestId];

            if (req.claimed) revert ClaimAlreadyExecuted(requestId);
            if (block.timestamp <= req.expiresAt) revert ClaimNotExpired(requestId);

            uint256 newExpiresAt = block.timestamp + CLAIM_TTL;
            req.expiresAt = newExpiresAt;
            emit ClaimExtended(req.tokenId, requestId, newExpiresAt);
        }
    }

    /// @notice Adds a deposit to a token; the amount goes to the withdrawable balance.
    function addFunds(
        uint256 tokenId,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) onlyTokenOwner(tokenId) {
        bytes32 structHash = keccak256(
            abi.encode(ADD_FUNDS_TYPEHASH, msg.sender, tokenId, amount, deadline, nonce)
        );
        _verifySignature(structHash, signature);

        paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        withdrawableBalance += amount;
        emit FundsAdded(msg.sender, tokenId, amount);
    }

    /// @notice Requests a refund of a token for the signed amount.
    /// @dev Needs auto-reinvest off and no outstanding claims; afterwards requests and top-ups of the token revert.
    function requestRefund(
        uint256 tokenId,
        uint256 amount,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) onlyTokenOwner(tokenId) whenAutoReinvestOff(tokenId) {
        if (outstandingClaims[tokenId] != 0) revert OutstandingClaimsExist(tokenId);

        bytes32 structHash = keccak256(
            abi.encode(REQUEST_REFUND_TYPEHASH, msg.sender, tokenId, amount, deadline, nonce)
        );
        _verifySignature(structHash, signature);

        refundRequested[tokenId] = true;
        refundAmounts[tokenId] = amount;
        emit RefundRequested(msg.sender, tokenId, amount);
    }

    /// @notice Pays the requested refund of a token to its owner from the claim reserve; the NFT stays.
    function refund(
        uint256 tokenId,
        uint256 deadline,
        uint256 nonce,
        bytes calldata signature
    ) external checkDeadline(deadline) onlyRefundable(tokenId) {
        bytes32 structHash = keccak256(abi.encode(REFUND_TYPEHASH, msg.sender, tokenId, deadline, nonce));
        _verifySignature(structHash, signature);

        refunded[tokenId] = true;
        uint256 amount = refundAmounts[tokenId];
        _spendClaimReserve(amount);
        paymentToken.safeTransfer(msg.sender, amount);

        emit Refunded(msg.sender, tokenId, amount);
    }

    /// @notice Withdraws user deposits to `recipient`, up to the withdrawable balance.
    function withdraw(uint256 amount, address recipient) external onlyRole(FINFLOW_CLAIMER_ROLE) {
        _spendWithdrawable(amount);
        paymentToken.safeTransfer(recipient, amount);
        emit Withdrawn(recipient, amount);
    }

    /// @notice Withdraws from the claim reserve to `recipient`.
    function withdrawClaimReserve(uint256 amount, address recipient) external onlyRole(SECURED_ROLE) {
        _spendClaimReserve(amount);
        paymentToken.safeTransfer(recipient, amount);
        emit ClaimReserveWithdrawn(recipient, amount);
    }

    /// @notice Tops up the claim reserve from the caller.
    function deposit(uint256 amount) external onlyRole(FINFLOW_ADMIN_ROLE) {
        paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        claimReserve += amount;
        emit Deposited(amount);
    }

    function _spendClaimReserve(uint256 amount) private {
        uint256 available = claimReserve;
        if (available < amount) revert InsufficientClaimReserve(available, amount);
        claimReserve = available - amount;
    }

    function _spendWithdrawable(uint256 amount) private {
        uint256 available = withdrawableBalance;
        if (available < amount) revert InsufficientWithdrawable(available, amount);
        withdrawableBalance = available - amount;
    }

    /// @dev Marks the EIP-712 digest used and checks that its signer has SIGNER_ROLE.
    function _verifySignature(bytes32 structHash, bytes calldata signature) private {
        bytes32 digest = _hashTypedDataV4(structHash);
        if (_usedHashes[digest]) revert SignatureReplay();
        _usedHashes[digest] = true;
        address signer = digest.recover(signature);
        if (!adminContract.hasRole(SIGNER_ROLE, signer)) revert WrongSignature();
    }
}
