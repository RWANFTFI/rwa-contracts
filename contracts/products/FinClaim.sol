// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";
import {IFinClaim} from "../interfaces/IFinClaim.sol";
import {IViewFacet} from "../diamond/interfaces/IViewFacet.sol";
import {IPaymentFacet} from "../diamond/interfaces/IPaymentFacet.sol";

/// @title FinClaim
/// @notice FinPro claim contract: holds the payout reserve and pays out the withdrawal requests FinLedger creates
/// (marketing, passive, refunded bodies). Users are keyed by the diamond user id.
/// @dev Transparent proxy, ERC-7201 storage. Only FinLedger creates requests; the relayer only earmarks the reserve
/// for whole requests and can not move tokens; claims need a backend signature.
contract FinClaim is Initializable, EIP712Upgradeable, IFinClaim {
    using ECDSA for bytes32;
    using SafeERC20 for IERC20;

    /// @notice Multisig: tops up and withdraws the reserve.
    bytes32 public constant FINPRO_ADMIN_ROLE = keccak256("FINPRO_ADMIN_ROLE");
    /// @notice Backend key that signs claims.
    bytes32 public constant FINPRO_SIGNER_ROLE = keccak256("FINPRO_SIGNER_ROLE");
    /// @notice Backend relayer: funds requests from the reserve.
    bytes32 public constant FINPRO_RELAYER_ROLE = keccak256("FINPRO_RELAYER_ROLE");

    /// @notice Claim period after funding; an expired request may be swept to the diamond's Token Reserve balance.
    uint256 public constant CLAIM_TTL = 365 days;

    bytes32 private constant CLAIM_TYPEHASH = keccak256("Claim(address sender,uint256[] requestIds,uint256 deadline)");

    enum Status {
        NONE,
        PENDING,
        FUNDED,
        CLAIMED,
        EXPIRED
    }

    struct Request {
        uint64 userId;
        uint32 productId;
        Status status;
        uint40 createdAt;
        uint40 fundedAt;
        uint128 amount;
        Kind kind;
    }

    /// @custom:storage-location erc7201:rwa.storage.FinClaim
    struct ClaimStorage {
        address diamond;
        IERC20 paymentToken;
        address ledger;
        uint256 nextRequestId;
        uint256 outstanding; // funded and not yet claimed or expired
        mapping(uint256 => Request) requests;
        mapping(uint64 => uint256[]) userRequests;
        mapping(uint32 => uint256) fundedByProduct;
        mapping(uint32 => uint256) claimedByProduct;
        mapping(uint32 => uint256) expiredByProduct;
        mapping(bytes32 => bool) usedSignatures;
        uint256 reserve; // deposited and not yet given to requests
    }

    // keccak256(abi.encode(uint256(keccak256("rwa.storage.FinClaim")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0x8b28ff5dbed2254510bb8da87b24d000f66d057d930a58987c6df53c73cdf000;

    event RequestCreated(
        uint256 indexed requestId,
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 amount,
        Kind kind
    );
    event RequestFunded(
        uint256 indexed requestId,
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 amount,
        uint256 expiresAt
    );
    event RequestClaimed(
        uint256 indexed requestId,
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 amount,
        address recipient
    );
    /// @notice A funded request expired and was swept to the diamond's Token Reserve balance.
    event RequestExpired(uint256 indexed requestId, uint64 indexed userId, uint32 indexed productId, uint256 amount);
    /// @notice The reserve was topped up.
    event Deposited(address indexed from, uint256 amount);
    event ReserveWithdrawn(address indexed recipient, uint256 amount);

    error MissingRole(bytes32 role);
    error ZeroAddress();
    error ZeroAmount();
    error NotLedger(address caller);
    error UserNotExists(address user);
    error DeadlineExpired();
    error WrongSignature();
    error SignatureUsed();
    error NothingToClaim();
    error WrongStatus(uint256 requestId, Status status);
    error NotRequestOwner(uint256 requestId);
    error ClaimExpired(uint256 requestId);
    error InsufficientReserve(uint256 available, uint256 required);

    /// @dev Checks the role in the AdminContract the diamond points at now.
    modifier onlyRole(bytes32 role) {
        if (!_adminContract().hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Sets the diamond, the payment token and FinLedger; request ids start at 1.
    function initialize(address diamond_, address paymentToken_, address ledger_) external initializer {
        if (diamond_ == address(0) || paymentToken_ == address(0) || ledger_ == address(0)) revert ZeroAddress();
        __EIP712_init("FinClaim", "1");
        ClaimStorage storage $ = _storage();
        $.diamond = diamond_;
        $.paymentToken = IERC20(paymentToken_);
        $.ledger = ledger_;
        $.nextRequestId = 1;
    }

    /// @notice Returns the implementation version.
    function version() external pure returns (string memory) {
        return "1";
    }

    /// @notice Creates a pending withdrawal request.
    /// @dev FinLedger only; it has already taken the amount from the marketing balance, the passive or the body.
    function createRequest(
        uint64 userId,
        uint32 productId,
        uint256 amount,
        Kind kind
    ) external returns (uint256 requestId) {
        ClaimStorage storage $ = _storage();
        if (msg.sender != $.ledger) revert NotLedger(msg.sender);
        if (amount == 0) revert ZeroAmount();
        requestId = $.nextRequestId++;
        $.requests[requestId] = Request({
            userId: userId,
            productId: productId,
            status: Status.PENDING,
            createdAt: uint40(block.timestamp),
            fundedAt: 0,
            amount: SafeCast.toUint128(amount),
            kind: kind
        });
        $.userRequests[userId].push(requestId);
        emit RequestCreated(requestId, userId, productId, amount, kind);
    }

    /// @notice Tops up the reserve the requests are funded from; pulls the tokens from the caller.
    function deposit(uint256 amount) external onlyRole(FINPRO_ADMIN_ROLE) {
        if (amount == 0) revert ZeroAmount();
        ClaimStorage storage $ = _storage();
        $.reserve += amount;
        $.paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount);
    }

    /// @notice Withdraws the part of the reserve not given to requests.
    function withdrawReserve(uint256 amount, address recipient) external onlyRole(FINPRO_ADMIN_ROLE) {
        if (recipient == address(0)) revert ZeroAddress();
        _spendReserve(amount);
        _storage().paymentToken.safeTransfer(recipient, amount);
        emit ReserveWithdrawn(recipient, amount);
    }

    /// @notice Funds the listed pending requests in full from the reserve; no tokens move.
    /// @dev Starts the claim period of each request.
    function fund(uint256[] calldata requestIds) external onlyRole(FINPRO_RELAYER_ROLE) {
        ClaimStorage storage $ = _storage();
        uint256 total;
        for (uint256 i; i < requestIds.length; i++) {
            Request storage r =$.requests[requestIds[i]];
            if (r.status != Status.PENDING) revert WrongStatus(requestIds[i], r.status);
            r.status = Status.FUNDED;
            r.fundedAt = uint40(block.timestamp);
            $.fundedByProduct[r.productId] += r.amount;
            total += r.amount;
            emit RequestFunded(
                requestIds[i],
                r.userId,
                r.productId,
                r.amount,
                block.timestamp + CLAIM_TTL
            );
        }
        _spendReserve(total);
        $.outstanding += total;
    }

    /// @notice Pays the caller's listed funded, unexpired requests with one transfer.
    /// @dev Signed by the backend signer over the caller and the request ids.
    /// @return total Amount paid
    function claim(
        uint256[] calldata requestIds,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint256 total) {
        if (block.timestamp > deadline) revert DeadlineExpired();
        if (requestIds.length == 0) revert NothingToClaim();
        _verifySignature(
            keccak256(abi.encode(CLAIM_TYPEHASH, msg.sender, keccak256(abi.encodePacked(requestIds)), deadline)),
            signature
        );
        ClaimStorage storage $ = _storage();
        uint64 userId = IViewFacet($.diamond).getUserIdByAddress(msg.sender);
        if (userId == 0) revert UserNotExists(msg.sender);

        for (uint256 i; i < requestIds.length; i++) {
            Request storage r =$.requests[requestIds[i]];
            if (r.userId != userId) revert NotRequestOwner(requestIds[i]);
            if (r.status != Status.FUNDED) revert WrongStatus(requestIds[i], r.status);
            if (_expired(r)) revert ClaimExpired(requestIds[i]);
            r.status = Status.CLAIMED;
            $.claimedByProduct[r.productId] += r.amount;
            total += r.amount;
            emit RequestClaimed(requestIds[i], userId, r.productId, r.amount, msg.sender);
        }
        $.outstanding -= total;
        $.paymentToken.safeTransfer(msg.sender, total);
    }

    /// @notice Sends expired funded requests to the diamond's Token Reserve balance.
    /// @dev Anyone may call, the money has one destination; ids not funded or not expired are skipped.
    /// @return total Amount swept
    function sweep(uint256[] calldata requestIds) external returns (uint256 total) {
        ClaimStorage storage $ = _storage();
        for (uint256 i; i < requestIds.length; i++) {
            Request storage r =$.requests[requestIds[i]];
            if (r.status != Status.FUNDED || !_expired(r)) continue;
            r.status = Status.EXPIRED;
            $.expiredByProduct[r.productId] += r.amount;
            total += r.amount;
            emit RequestExpired(requestIds[i], r.userId, r.productId, r.amount);
        }
        if (total == 0) return 0;
        $.outstanding -= total;
        $.paymentToken.forceApprove($.diamond, total);
        IPaymentFacet($.diamond).depositToTokenReserve(total);
    }

    /// @notice Returns the AdminContract the diamond points at now.
    function adminContract() external view returns (IAdminContract) {
        return _adminContract();
    }

    /// @notice Returns the main diamond.
    function diamond() external view returns (address) {
        return _storage().diamond;
    }

    /// @notice Returns the payout token.
    function paymentToken() external view returns (IERC20) {
        return _storage().paymentToken;
    }

    /// @notice Returns FinLedger, the only request creator.
    function ledger() external view returns (address) {
        return _storage().ledger;
    }

    /// @notice Returns a request; status NONE for an unknown id.
    function request(uint256 requestId) external view returns (Request memory) {
        return _storage().requests[requestId];
    }

    /// @notice Returns the claim deadline of a request, 0 while it is not funded.
    function expiresAt(uint256 requestId) external view returns (uint256) {
        Request storage r = _storage().requests[requestId];
        return r.fundedAt == 0 ? 0 : r.fundedAt + CLAIM_TTL;
    }

    /// @notice Returns the number of requests of the user.
    function requestsCount(uint64 userId) external view returns (uint256) {
        return _storage().userRequests[userId].length;
    }

    /// @notice Returns request ids of the user in creation order, one page.
    /// @return ids Request ids of the page
    /// @return nextCursor Cursor of the next page, 0 when the list is over
    function requestsOf(
        uint64 userId,
        uint256 cursor,
        uint256 limit
    ) external view returns (uint256[] memory ids, uint256 nextCursor) {
        uint256[] storage all = _storage().userRequests[userId];
        if (cursor >= all.length) return (new uint256[](0), 0);
        uint256 end = cursor + limit < all.length ? cursor + limit : all.length;
        ids = new uint256[](end - cursor);
        for (uint256 i = cursor; i < end; i++) ids[i - cursor] = all[i];
        nextCursor = end < all.length ? end : 0;
    }

    /// @notice Returns the id the next request gets.
    function nextRequestId() external view returns (uint256) {
        return _storage().nextRequestId;
    }

    /// @notice Returns the funded amount not yet claimed or expired.
    function outstanding() external view returns (uint256) {
        return _storage().outstanding;
    }

    /// @notice Returns the deposited amount not yet given to requests.
    /// @dev Tokens sent to the contract directly are not counted.
    function reserve() external view returns (uint256) {
        return _storage().reserve;
    }

    /// @notice Returns the total funded for the product.
    function fundedByProduct(uint32 productId) external view returns (uint256) {
        return _storage().fundedByProduct[productId];
    }

    /// @notice Returns the total claimed for the product.
    function claimedByProduct(uint32 productId) external view returns (uint256) {
        return _storage().claimedByProduct[productId];
    }

    /// @notice Returns the total swept to the diamond's Token Reserve balance for the product.
    function expiredByProduct(uint32 productId) external view returns (uint256) {
        return _storage().expiredByProduct[productId];
    }

    /// @notice Returns whether an EIP-712 digest was already used.
    function usedSignatures(bytes32 digest) external view returns (bool) {
        return _storage().usedSignatures[digest];
    }

    function _spendReserve(uint256 amount) private {
        ClaimStorage storage $ = _storage();
        uint256 available = $.reserve;
        if (available < amount) revert InsufficientReserve(available, amount);
        $.reserve = available - amount;
    }

    function _expired(Request storage r) private view returns (bool) {
        return block.timestamp > r.fundedAt + CLAIM_TTL;
    }

    /// @dev Used once, keyed by the digest, so another encoding of the same signature can not bypass the registry.
    function _verifySignature(bytes32 structHash, bytes calldata signature) private {
        ClaimStorage storage $ = _storage();
        bytes32 digest = _hashTypedDataV4(structHash);
        if ($.usedSignatures[digest]) revert SignatureUsed();
        address signer = digest.recover(signature);
        if (!_adminContract().hasRole(FINPRO_SIGNER_ROLE, signer)) revert WrongSignature();
        $.usedSignatures[digest] = true;
    }

    function _adminContract() private view returns (IAdminContract) {
        return IViewFacet(_storage().diamond).getContracts().adminContract;
    }

    function _storage() private pure returns (ClaimStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
