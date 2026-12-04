// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAdminContract} from "./interfaces/IAdminContract.sol";
import {IDepositTRv2} from "./interfaces/IDepositTRv2.sol";
import {ITokenReserveV2} from "./interfaces/ITokenReserveV2.sol";
import {IViewFacet} from "./diamond/interfaces/IViewFacet.sol";

/// @title DepositTRv2
/// @notice DA v2 node: takes USDT through `deposit` from fixed sources and pours shares of it into the DA pool without
/// minting DA. Pours spend only counted deposits; USDT sent by a plain transfer stays `unaccounted`. No withdrawal.
/// @dev Transparent proxy, ERC-7201 storage; roles from the diamond's AdminContract, the pool is the diamond's
/// TokenReserve. The pool cap and the percent and interval ranges are constants: they change only by an upgrade.
contract DepositTRv2 is Initializable, IDepositTRv2 {
    using SafeERC20 for IERC20;

    /// @notice Held by the admin panel (AdminContract role): sets the pour percent and interval.
    bytes32 public constant DA_ADMIN_ROLE = keccak256("DA_ADMIN_ROLE");
    /// @notice Held by the backend (AdminContract role): runs the regular pours.
    bytes32 public constant DA_SERVICE_ROLE = keccak256("DA_SERVICE_ROLE");
    uint256 public constant DENOMINATOR = 1000;
    uint256 public constant MIN_PERCENT = 30; // per mille
    uint256 public constant MAX_PERCENT = 1000; // per mille
    uint256 public constant MIN_INTERVAL = 1 days;
    uint256 public constant MAX_INTERVAL = 30 days;
    uint256 public constant POOL_CAP = 200; // per mille of the pool money: the most a regular pour adds

    /// Fields are only appended.
    /// @custom:storage-location erc7201:rwa.storage.DepositTRv2
    struct NodeStorage {
        IERC20 payment; // USDT
        IViewFacet diamond;
        uint256 percent; // per mille of the counted money a regular pour takes
        uint256 interval; // seconds: at most one regular pour in this time
        uint256 lastPour; // time of the last regular pour
        uint256 accounted; // money that came in through `deposit` and was not poured yet
    }

    // keccak256(abi.encode(uint256(keccak256("rwa.storage.DepositTRv2")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0xe4b6dde1b4fd686cbf18f3d58a8f0081e99f0b43b32970936f9fec0239656d00;

    error OutOfRange(uint256 value, uint256 min, uint256 max);
    /// @param next Earliest time of the next regular pour
    error EarlyToPour(uint256 next);
    error NothingToPour();
    error OnlyHolder();
    /// @notice The caller is not the one allowed for the deposit source.
    error WrongSource(address caller, Source source);
    error ZeroDeposit();
    /// @notice The holder pours more than the counted money.
    error OverAccounted(uint256 amount, uint256 accounted);

    /// @param accounted Counted money after the deposit
    event Deposited(Source indexed source, address indexed from, uint256 amount, uint256 accounted);
    /// @param accounted Counted money before the pour
    /// @param capped The pour was cut to POOL_CAP of the pool money
    event Poured(uint256 amount, uint256 accounted, uint256 poolLiquidity, bool capped);
    event PouredByHolder(uint256 amount);
    event PercentSet(uint256 percent);
    event IntervalSet(uint256 interval);

    modifier onlyRole(bytes32 role) {
        if (!_storage().diamond.getContracts().adminContract.hasRole(role, msg.sender)) revert IAdminContract.MissingRole(role);
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Initializes the node with the diamond, USDT and the regular pour settings.
    /// @param paymentAddress USDT
    /// @param initialPercent Per mille of the counted money a regular pour takes
    /// @param initialInterval Seconds between regular pours
    function initialize(
        address diamondAddress,
        address paymentAddress,
        uint256 initialPercent,
        uint256 initialInterval
    ) external initializer {
        NodeStorage storage $ = _storage();
        $.diamond = IViewFacet(diamondAddress);
        $.payment = IERC20(paymentAddress);
        _setPercent(initialPercent);
        _setInterval(initialInterval);
    }

    /// @notice Returns USDT.
    function payment() external view returns (IERC20) {
        return _storage().payment;
    }

    /// @notice Returns the diamond.
    function diamond() external view returns (IViewFacet) {
        return _storage().diamond;
    }

    /// @notice Returns the per mille of the counted money a regular pour takes.
    function percent() external view returns (uint256) {
        return _storage().percent;
    }

    /// @notice Returns the minimum time between regular pours, seconds.
    function interval() external view returns (uint256) {
        return _storage().interval;
    }

    /// @notice Returns the time of the last regular pour.
    function lastPour() external view returns (uint256) {
        return _storage().lastPour;
    }

    /// @notice Returns the counted money: what the pours may spend.
    function accounted() external view returns (uint256) {
        return _storage().accounted;
    }

    /// @notice Returns USDT on this address beyond the counted money: plain transfers, nothing spends it.
    function unaccounted() external view returns (uint256) {
        NodeStorage storage $ = _storage();
        uint256 balance = $.payment.balanceOf(address(this));
        return balance > $.accounted ? balance - $.accounted : 0;
    }

    /// @inheritdoc IDepositTRv2
    /// @dev Callers: the diamond (tranche, request payment), the pool (loan fee, over limit, unclaimed), the holder.
    function deposit(uint256 amount, Source source) external {
        if (!_isCallerOf(source)) revert WrongSource(msg.sender, source);
        if (amount == 0) revert ZeroDeposit();
        NodeStorage storage $ = _storage();
        $.payment.safeTransferFrom(msg.sender, address(this), amount);
        $.accounted += amount;
        emit Deposited(source, msg.sender, amount, $.accounted);
    }

    /// @notice Pours `percent` of the counted money into the pool, at most POOL_CAP of its money, once per `interval`.
    function pour() external onlyRole(DA_SERVICE_ROLE) {
        NodeStorage storage $ = _storage();
        if (block.timestamp < $.lastPour + $.interval) revert EarlyToPour($.lastPour + $.interval);
        ITokenReserveV2 pool = _pool();
        uint256 counted = $.accounted;
        uint256 liquidity = pool.liquidity();
        uint256 amount = (counted * $.percent) / DENOMINATOR;
        uint256 cap = (liquidity * POOL_CAP) / DENOMINATOR;
        bool capped = amount > cap;
        if (capped) amount = cap;
        if (amount == 0) revert NothingToPour();
        $.lastPour = block.timestamp;
        _send(pool, amount);
        emit Poured(amount, counted, liquidity, capped);
    }

    /// @notice Pours any amount of the counted money into the pool, with no cap and no interval.
    /// @dev The diamond's holder only; does not move `lastPour`.
    function pourByHolder(uint256 amount) external {
        NodeStorage storage $ = _storage();
        if (msg.sender != $.diamond.getHolderAddress()) revert OnlyHolder();
        if (amount == 0) revert NothingToPour();
        if (amount > $.accounted) revert OverAccounted(amount, $.accounted);
        _send(_pool(), amount);
        emit PouredByHolder(amount);
    }

    /// @notice Sets the per mille a regular pour takes, within [MIN_PERCENT, MAX_PERCENT].
    function setPercent(uint256 newPercent) external onlyRole(DA_ADMIN_ROLE) {
        _setPercent(newPercent);
    }

    /// @notice Sets the time between regular pours, within [MIN_INTERVAL, MAX_INTERVAL].
    function setInterval(uint256 newInterval) external onlyRole(DA_ADMIN_ROLE) {
        _setInterval(newInterval);
    }

    /// @dev Whether the caller is the one allowed for `source`: the diamond, the holder or the pool.
    function _isCallerOf(Source source) private view returns (bool) {
        IViewFacet d = _storage().diamond;
        if (source == Source.TRANCHE || source == Source.REQUEST_PAYMENT) return msg.sender == address(d);
        if (source == Source.HOLDER) return msg.sender == d.getHolderAddress();
        return msg.sender == address(d.getContracts().tokenReserve);
    }

    function _pool() private view returns (ITokenReserveV2) {
        return ITokenReserveV2(address(_storage().diamond.getContracts().tokenReserve));
    }

    /// @dev Spends the counted money only.
    function _send(ITokenReserveV2 pool, uint256 amount) private {
        NodeStorage storage $ = _storage();
        $.accounted -= amount;
        $.payment.forceApprove(address(pool), amount);
        pool.addLiquidity(amount);
    }

    function _setPercent(uint256 newPercent) private {
        if (newPercent < MIN_PERCENT || newPercent > MAX_PERCENT) revert OutOfRange(newPercent, MIN_PERCENT, MAX_PERCENT);
        _storage().percent = newPercent;
        emit PercentSet(newPercent);
    }

    function _setInterval(uint256 newInterval) private {
        if (newInterval < MIN_INTERVAL || newInterval > MAX_INTERVAL)
            revert OutOfRange(newInterval, MIN_INTERVAL, MAX_INTERVAL);
        _storage().interval = newInterval;
        emit IntervalSet(newInterval);
    }

    function _storage() private pure returns (NodeStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
