// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";
import {IFinTree} from "../interfaces/IFinTree.sol";
import {IFinParams} from "../interfaces/IFinParams.sol";
import {IFinProduct, IFinProductDeposit} from "../interfaces/IFinProduct.sol";
import {IViewFacet} from "../diamond/interfaces/IViewFacet.sol";
import {IResolverFacet} from "../diamond/interfaces/IResolverFacet.sol";
import {IAccountFacet} from "../diamond/interfaces/IAccountFacet.sol";
import {LibTypes} from "../diamond/libraries/LibTypes.sol";

/// @title FinCoreInvestV2
/// @notice FinCore invest contract: entry into the FinPro tree and deposits into positions owned by the diamond
/// user id. Takes the USDT and keeps position owners and statuses; bodies, earn caps and passive are the backend's.
/// @dev Transparent proxy, ERC-7201 storage. Joins and deposits need a backend signature; position hooks come only
/// from FinLedger, depositFromDiamond only from the diamond. Calls nothing of the diamond that moves money.
contract FinCoreInvestV2 is Initializable, EIP712Upgradeable, IFinProduct, IFinProductDeposit {
    using ECDSA for bytes32;
    using SafeERC20 for IERC20;

    /// @notice Multisig: hands the tree writer rights to the next product contract.
    bytes32 public constant SECURED_ROLE = keccak256("SECURED_ROLE");
    /// @notice Backend key that signs joins and deposits.
    bytes32 public constant FINCORE_SIGNER_ROLE = keccak256("FINCORE_SIGNER_ROLE");
    /// @notice Multisig: sends the deposits to the strategy.
    bytes32 public constant FINCORE_ADMIN_ROLE = keccak256("FINCORE_ADMIN_ROLE");

    bytes32 private constant JOIN_TYPEHASH = keccak256("Join(address sender,address sponsor,uint256 deadline)");
    bytes32 private constant DEPOSIT_TYPEHASH =
        keccak256("Deposit(address sender,uint256 positionId,uint256 amount,address sponsor,uint256 deadline)");

    struct Position {
        uint64 owner; // diamond user id
        uint40 openedAt;
        uint32 paramsVersion; // FinParams product version at the opening
        uint128 initialDeposit; // not written, the amounts are the backend's; kept for the storage layout
        uint128 body; // not written, kept for the storage layout
        Status status;
    }

    /// @custom:storage-location erc7201:rwa.storage.FinCoreInvest
    struct InvestStorage {
        IFinTree tree;
        address diamond;
        IERC20 paymentToken;
        IFinParams params;
        address ledger;
        uint32 productId;
        uint256 nextPositionId;
        uint256 balance; // deposits not yet sent to the strategy
        mapping(bytes32 => bool) usedSignatures;
        mapping(uint256 => Position) positions;
        mapping(uint64 => uint256[]) userPositions;
    }

    // keccak256(abi.encode(uint256(keccak256("rwa.storage.FinCoreInvest")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0x42722b4d1d7c2a7db04977732fa429ea2f72683c11cff3ab2a2e1a9e5cc84700;

    event Joined(address indexed user, address indexed sponsor, uint64 userId);
    event PositionOpened(uint64 indexed userId, uint256 indexed positionId, uint32 paramsVersion);
    event Deposited(uint64 indexed userId, uint256 indexed positionId, uint256 amount);
    event PositionClosed(uint64 indexed userId, uint256 indexed positionId);
    event PositionRefunded(uint64 indexed userId, uint256 indexed positionId);
    /// @notice Deposits sent to the strategy.
    event FundsWithdrawn(address indexed recipient, uint256 amount);
    event TreeWriterTransferred(address indexed newWriter);

    error MissingRole(bytes32 role);
    error ZeroAddress();
    error ZeroAmount();
    error UserNotExists(address user);
    error NoNFT(address user);
    error MembershipExpired(uint64 userId); // NFT term ran out: no join, deposit or new position until renewed
    error DeadlineExpired();
    error WrongSignature();
    error SignatureUsed();
    error NotLedger(address caller);
    error NotDiamond(address caller);
    error NotPositionOwner(uint256 positionId);
    error UnknownPosition(uint256 positionId);
    error WrongPositionStatus(uint256 positionId, Status status);
    error NotEnoughBalance(uint256 available, uint256 requested);

    /// @dev Checks the role in the AdminContract the diamond points at now.
    modifier onlyRole(bytes32 role) {
        if (!_adminContract().hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    modifier onlyLedger() {
        if (msg.sender != _storage().ledger) revert NotLedger(msg.sender);
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Sets the linked contracts and the product id; position ids start at 1.
    function initialize(
        address diamond_,
        address tree_,
        address paymentToken_,
        address params_,
        address ledger_,
        uint32 productId_
    ) external initializer {
        if (
            diamond_ == address(0) ||
            tree_ == address(0) ||
            paymentToken_ == address(0) ||
            params_ == address(0) ||
            ledger_ == address(0)
        ) revert ZeroAddress();
        __EIP712_init("FinCoreInvest", "2");
        InvestStorage storage $ = _storage();
        $.diamond = diamond_;
        $.tree = IFinTree(tree_);
        $.paymentToken = IERC20(paymentToken_);
        $.params = IFinParams(params_);
        $.ledger = ledger_;
        $.productId = productId_;
        $.nextPositionId = 1;
    }

    /// @notice Returns the implementation version.
    function version() external pure returns (string memory) {
        return "2";
    }

    /// @notice Claim spot: places the caller in the tree under `sponsor` without a deposit.
    /// @dev Signed by the backend signer; needs an active NFT of the main platform.
    function join(address sponsor, uint256 deadline, bytes calldata signature) external returns (uint64 userId) {
        _checkDeadline(deadline);
        _verifySignature(keccak256(abi.encode(JOIN_TYPEHASH, msg.sender, sponsor, deadline)), signature);
        userId = _userId(msg.sender);
        _join(msg.sender, userId, sponsor);
    }

    /// @notice Deposits into a new position (positionId 0) or tops up an own open one.
    /// @dev Signed by the backend signer; needs an active NFT. The first deposit places the caller in the tree under
    /// `sponsor`, later the sponsor is ignored.
    /// @return Target position id
    function deposit(
        uint256 positionId,
        uint256 amount,
        address sponsor,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint256) {
        _checkDeadline(deadline);
        if (amount == 0) revert ZeroAmount();
        _verifySignature(
            keccak256(abi.encode(DEPOSIT_TYPEHASH, msg.sender, positionId, amount, sponsor, deadline)),
            signature
        );
        uint64 userId = _userId(msg.sender);
        positionId = _credit(msg.sender, userId, positionId, amount, sponsor);
        _storage().paymentToken.safeTransferFrom(msg.sender, address(this), amount);
        return positionId;
    }

    /// @notice Credits a deposit paid from the user's balance in the diamond; otherwise as `deposit`.
    /// @dev Diamond only (FinProFacet.depositToFinPro); it sends the USDT before the call and checks the signature.
    function depositFromDiamond(
        uint64 userId,
        uint256 positionId,
        uint256 amount,
        address sponsor
    ) external returns (uint256) {
        InvestStorage storage $ = _storage();
        if (msg.sender != $.diamond) revert NotDiamond(msg.sender);
        if (amount == 0) revert ZeroAmount();
        return _credit(IViewFacet($.diamond).getUserAddressById(userId), userId, positionId, amount, sponsor);
    }

    /// @notice Returns the position a FinLedger reinvest or compound goes into; 0 opens a new one.
    /// @dev No tokens move. A new position needs an active NFT; an existing one must be own and open.
    function reinvestInto(uint64 userId, uint256 positionId) external onlyLedger returns (uint256) {
        return _target(userId, positionId);
    }

    /// @notice Closes open positions whose earn cap is over; closed and refunded ones stay as they are.
    /// @dev Reverts on an unknown position.
    function closePositions(uint256[] calldata positionIds) external onlyLedger {
        InvestStorage storage $ = _storage();
        for (uint256 i; i < positionIds.length; i++) {
            Position storage p = $.positions[positionIds[i]];
            if (p.owner == 0) revert UnknownPosition(positionIds[i]);
            if (p.status != Status.OPEN) continue;
            p.status = Status.CLOSED;
            emit PositionClosed(p.owner, positionIds[i]);
        }
    }

    /// @notice Marks an own open or closed position as refunded, once; the body leaves through a FinClaim request.
    /// @dev The right, the locks and the amount are the backend's.
    function refund(uint64 userId, uint256 positionId) external onlyLedger {
        Position storage p = _storage().positions[positionId];
        if (p.owner != userId) revert NotPositionOwner(positionId);
        if (p.status == Status.REFUNDED) revert WrongPositionStatus(positionId, p.status);
        p.status = Status.REFUNDED;
        emit PositionRefunded(userId, positionId);
    }

    /// @notice Sends deposits to the strategy, up to the balance.
    function withdrawFunds(uint256 amount, address recipient) external onlyRole(FINCORE_ADMIN_ROLE) {
        if (recipient == address(0)) revert ZeroAddress();
        InvestStorage storage $ = _storage();
        if ($.balance < amount) revert NotEnoughBalance($.balance, amount);
        $.balance -= amount;
        $.paymentToken.safeTransfer(recipient, amount);
        emit FundsWithdrawn(recipient, amount);
    }

    /// @notice Hands the tree writer rights to the next product contract; this one can not place users afterwards.
    function transferTreeWriter(address newWriter) external onlyRole(SECURED_ROLE) {
        _storage().tree.transferWriter(newWriter);
        emit TreeWriterTransferred(newWriter);
    }

    /// @notice Returns the AdminContract the diamond points at now.
    function adminContract() external view returns (IAdminContract) {
        return _adminContract();
    }

    /// @notice Returns the FinPro tree.
    function tree() external view returns (IFinTree) {
        return _storage().tree;
    }

    /// @notice Returns the main diamond.
    function diamond() external view returns (address) {
        return _storage().diamond;
    }

    /// @notice Returns the deposit token.
    function paymentToken() external view returns (IERC20) {
        return _storage().paymentToken;
    }

    /// @notice Returns the FinParams contract.
    function params() external view returns (IFinParams) {
        return _storage().params;
    }

    /// @notice Returns FinLedger, the only caller of the position hooks.
    function ledger() external view returns (address) {
        return _storage().ledger;
    }

    /// @notice Returns the product id.
    function productId() external view returns (uint32) {
        return _storage().productId;
    }

    /// @notice Returns a position; owner 0 for an unknown one.
    function position(
        uint256 positionId
    ) external view returns (uint64 owner, uint40 openedAt, uint32 paramsVersion, Status status) {
        Position storage p = _storage().positions[positionId];
        return (p.owner, p.openedAt, p.paramsVersion, p.status);
    }

    /// @notice Returns the owner and status of a position; owner 0 for an unknown one.
    function positionState(uint256 positionId) external view returns (uint64 owner, Status status) {
        Position storage p = _storage().positions[positionId];
        return (p.owner, p.status);
    }

    /// @notice Returns the number of positions of the user.
    function positionsCount(uint64 userId) external view returns (uint256) {
        return _storage().userPositions[userId].length;
    }

    /// @notice Returns position ids of the user in opening order, one page.
    /// @return ids Position ids of the page
    /// @return nextCursor Cursor of the next page, 0 when the list is over
    function positionsOf(
        uint64 userId,
        uint256 cursor,
        uint256 limit
    ) external view returns (uint256[] memory ids, uint256 nextCursor) {
        uint256[] storage all = _storage().userPositions[userId];
        if (cursor >= all.length) return (new uint256[](0), 0);
        uint256 end = cursor + limit < all.length ? cursor + limit : all.length;
        ids = new uint256[](end - cursor);
        for (uint256 i = cursor; i < end; i++) ids[i - cursor] = all[i];
        nextCursor = end < all.length ? end : 0;
    }

    /// @notice Returns the id the next position gets.
    function nextPositionId() external view returns (uint256) {
        return _storage().nextPositionId;
    }

    /// @notice Returns the deposits not yet sent to the strategy.
    function balance() external view returns (uint256) {
        return _storage().balance;
    }

    /// @notice Returns whether an EIP-712 digest was already used.
    function usedSignatures(bytes32 digest) external view returns (bool) {
        return _storage().usedSignatures[digest];
    }

    /// @dev positionId 0 opens a new position (active NFT only); any other must be an own open one.
    function _target(uint64 userId, uint256 positionId) private returns (uint256) {
        InvestStorage storage $ = _storage();
        if (positionId == 0) {
            _requireActive(userId);
            positionId = $.nextPositionId++;
            (uint32 paramsVersion, ) = $.params.currentProductVersion($.productId);
            Position storage opened = $.positions[positionId];
            opened.owner = userId;
            opened.openedAt = uint40(block.timestamp);
            opened.paramsVersion = paramsVersion;
            $.userPositions[userId].push(positionId);
            emit PositionOpened(userId, positionId, paramsVersion);
            return positionId;
        }
        Position storage p = $.positions[positionId];
        if (p.owner != userId) revert NotPositionOwner(positionId);
        if (p.status != Status.OPEN) revert WrongPositionStatus(positionId, p.status);
        return positionId;
    }

    function _checkDeadline(uint256 deadline) private view {
        if (block.timestamp > deadline) revert DeadlineExpired();
    }

    /// @dev Books fresh money, received or coming in the same call; the first deposit places the user in the tree.
    function _credit(address user, uint64 userId, uint256 positionId, uint256 amount, address sponsor) private returns (uint256) {
        InvestStorage storage $ = _storage();
        // fresh money needs an active NFT, into an open position too; _join checks it itself
        if (!$.tree.isUserExists(userId)) _join(user, userId, sponsor);
        else _requireActive(userId);

        positionId = _target(userId, positionId);
        $.balance += amount;
        emit Deposited(userId, positionId, amount);
        return positionId;
    }

    /// @dev Needs an unexpired NFT of the main platform, regular or gift; level 0 is the fake token of the tree root.
    function _join(address user, uint64 userId, address sponsor) private {
        InvestStorage storage $ = _storage();
        LibTypes.UserTokenInfo memory token = IResolverFacet($.diamond).getUserTokenInfo(userId);
        if (token.tokenId == 0 || token.level == 0) revert NoNFT(user);
        _requireActive(userId);
        $.tree.registerById(userId, IViewFacet($.diamond).getUserIdByAddress(sponsor));
        emit Joined(user, sponsor, userId);
    }

    /// @dev NFT term check backing the backend's; reinvest and compound into an open position go on after expiry.
    function _requireActive(uint64 userId) private view {
        if (!IAccountFacet(_storage().diamond).isMembershipActive(userId)) revert MembershipExpired(userId);
    }

    function _userId(address user) private view returns (uint64 userId) {
        userId = IViewFacet(_storage().diamond).getUserIdByAddress(user);
        if (userId == 0) revert UserNotExists(user);
    }

    /// @dev Used once, keyed by the digest (another encoding can not bypass it); the deadline serves as the nonce.
    function _verifySignature(bytes32 structHash, bytes calldata signature) private {
        InvestStorage storage $ = _storage();
        bytes32 digest = _hashTypedDataV4(structHash);
        if ($.usedSignatures[digest]) revert SignatureUsed();
        address signer = digest.recover(signature);
        if (!_adminContract().hasRole(FINCORE_SIGNER_ROLE, signer)) revert WrongSignature();
        $.usedSignatures[digest] = true;
    }

    function _adminContract() private view returns (IAdminContract) {
        return IViewFacet(_storage().diamond).getContracts().adminContract;
    }

    function _storage() private pure returns (InvestStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
