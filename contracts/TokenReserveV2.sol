// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IAdminContract} from "./interfaces/IAdminContract.sol";
import {ITokenReserveV2} from "./interfaces/ITokenReserveV2.sol";
import {IDepositTRv2} from "./interfaces/IDepositTRv2.sol";
import {IViewFacet} from "./diamond/interfaces/IViewFacet.sol";
import {IPaymentFacet} from "./diamond/interfaces/IPaymentFacet.sol";
import {IParametersFacet} from "./diamond/interfaces/IParametersFacet.sol";
import {IResolverFacet} from "./diamond/interfaces/IResolverFacet.sol";
import {IAccountFacet} from "./diamond/interfaces/IAccountFacet.sol";
import {LibTypes} from "./diamond/libraries/LibTypes.sol";
import {LibDaStorage} from "./tokenreserve/LibDaStorage.sol";
import {LibDaLimit} from "./tokenreserve/LibDaLimit.sol";
import {LibDaSubscription} from "./tokenreserve/LibDaSubscription.sol";
import {LibDaBatch} from "./tokenreserve/LibDaBatch.sol";

/// @title TokenReserveV2
/// @notice DA v2 pool: non-transferable DA backed by USDT, a limit opened over a window, autobuy by slots, promos,
/// batches with an auto sale, manual sale and loans against batches.
/// @dev Upgradeable; storage in LibDaStorage (ERC-7201), logic in external libraries, diamond-free views in
/// TokenReserveV2Reader via the fallback. The diamond provides user ids, NFTs, parameters and the users' USDT balances.
contract TokenReserveV2 is ERC20Upgradeable, ITokenReserveV2 {
    using SafeERC20 for IERC20;
    using LibDaLimit for LibDaStorage.User;

    uint256 public constant MIN_MULTIPLIER = 200; // lower bound of the limit multiplier, percent of the NFT price
    /// @notice Held by the backend (AdminContract role): runs `tick` and `autosell`.
    bytes32 public constant DA_SERVICE_ROLE = keccak256("DA_SERVICE_ROLE");
    /// @notice Held by the admin panel (AdminContract role): runs `setSwitches`.
    bytes32 public constant DA_ADMIN_ROLE = keccak256("DA_ADMIN_ROLE");

    modifier onlyDiamond() {
        if (msg.sender != _d().diamond) revert OnlyDiamond();
        _;
    }

    modifier onlyDao() {
        if (msg.sender != IViewFacet(_d().diamond).getDaoAddress()) revert OnlyDao();
        _;
    }

    modifier onlyRole(bytes32 role) {
        if (!IViewFacet(_d().diamond).getContracts().adminContract.hasRole(role, msg.sender))
            revert IAdminContract.MissingRole(role);
        _;
    }

    modifier payFee() {
        _payFee();
        _;
    }

    /// @notice TokenReserveV2Reader that serves the fallback; fixed per implementation, no setter.
    /// @dev Keeps this contract under the EVM size limit; replaced only with the implementation.
    /// @custom:oz-upgrades-unsafe-allow state-variable-immutable
    address public immutable reader;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor(address reader_) {
        reader = reader_;
        _disableInitializers();
    }

    /// @notice Delegatecalls `reader` with any unknown call and returns or reverts with its result.
    /// @dev The reader has view functions only, so nothing is written; a selector it lacks reverts. Not payable.
    /// @custom:oz-upgrades-unsafe-allow delegatecall
    fallback() external {
        address target = reader;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) {
                revert(0, returndatasize())
            }
            return(0, returndatasize())
        }
    }

    /// @notice Initializes the pool; the caller funds the first DA at a price of 1.
    /// @param limitMultiplier Limit, percent of the NFT price, at least MIN_MULTIPLIER; fixed
    /// @param catchUpDays Max days with purchases one call processes in a slot, at least 1; fixed
    /// @param predeposit USDT of the caller behind the first DA; these DA stay on this contract, and no pour comes in
    /// while they are the only DA
    /// @param timing_ DA durations, fixed; on BSC mainnet only the mainnet profile passes
    function initialize(
        address usdt,
        address diamondAddress,
        address nodeAddress,
        uint256 limitMultiplier,
        uint256 catchUpDays,
        uint256 predeposit,
        LibDaStorage.Timing calldata timing_
    ) external initializer {
        if (limitMultiplier < MIN_MULTIPLIER) revert OutOfRange(limitMultiplier, MIN_MULTIPLIER, type(uint256).max);
        if (catchUpDays == 0) revert OutOfRange(catchUpDays, 1, type(uint256).max);
        if (predeposit == 0) revert ZeroAmount();
        _checkTiming(timing_);
        __ERC20_init("Deflationary Assets", "DA");
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        d.payment = usdt;
        d.diamond = diamondAddress;
        d.node = nodeAddress;
        d.multiplier = limitMultiplier;
        d.maxCatchUpDays = catchUpDays;
        d.timing = timing_;
        IERC20(usdt).safeTransferFrom(msg.sender, address(this), predeposit);
        d.liquidity = predeposit;
        d.supply = predeposit;
        d.minted = predeposit;
        d.predeposit = predeposit;
        _mint(address(this), predeposit);
    }

    // ------------------------------------------------------------------ views

    /// @notice Returns the DA price in USDT, 18 decimals.
    function price() public view returns (uint256) {
        return (_d().liquidity * LibDaStorage.E18) / _d().supply;
    }

    /// @inheritdoc ITokenReserveV2
    function liquidity() external view returns (uint256) {
        return _d().liquidity;
    }

    /// @notice Returns what the user can buy today as the next action sees it, unsettled slot purchases counted.
    /// @dev With the subscription on, a manual purchase takes exactly `available`, only while `dayBought` is false.
    /// @return available USDT the user can buy today
    /// @return opened USDT of the limit opened by today
    /// @return dayBought Today is bought by the subscription already
    function availableOf(uint64 userId) external view returns (uint256 available, uint256 opened, bool dayBought) {
        LibDaStorage.User storage u = _d().users[userId];
        uint256 fresh; // the limit of the cycle the next action starts
        if (!u.started || u.limitPending) {
            (uint256 nftPrice, , ) = _nft(userId);
            fresh = _limitFor(userId, nftPrice);
        }
        return LibDaSubscription.availability(_d(), userId, _today(), fresh, _active(userId));
    }

    /// @notice Returns DA bought by the user's slot and not claimed yet.
    function unclaimedOf(address account) external view returns (uint256) {
        uint64 id = _userIdOf(account);
        (, uint256 share) = LibDaSubscription.pending(_d(), id);
        return _d().users[id].unclaimed + share;
    }

    // ------------------------------------------------------------------ roles

    /// @notice Opens or closes the manual purchase and the autobuy.
    /// @dev Closed, they block only new entries (purchase, promo claim, enabling, top-up); placed budgets keep buying.
    function setSwitches(bool buy_, bool autobuy_) external onlyRole(DA_ADMIN_ROLE) {
        _d().buyOpen = buy_;
        _d().autobuyOpen = autobuy_;
        emit Switches(buy_, autobuy_);
    }

    /// @notice Opens or closes the issue of new loans; open from the start.
    /// @dev Loans already out are not affected: they are repaid as usual and the stages burn their collateral.
    function setLoans(bool open) external onlyDao {
        _setLoans(open);
    }

    /// @notice Adds a promo for an NFT level: `bonus` USDT added to the limit, claimable in [start, end).
    /// @dev Promos of a level go one after another: a new one may not start before the previous one ends.
    /// @param level NFT level, 1 to 10
    function setPromo(uint256 level, uint128 bonus, uint64 start, uint64 end) external onlyDao {
        if (level == 0 || level > 10) revert OutOfRange(level, 1, 10);
        if (bonus == 0) revert ZeroAmount();
        if (end <= start) revert OutOfRange(end, start + 1, type(uint64).max);
        _addPromo(level, bonus, start, end);
    }

    /// @inheritdoc ITokenReserveV2
    /// @dev Before the first purchase, or once every DA but the predeposit is sold or burned, a pour would go to the
    /// predeposit DA, which are never sold: reverts with NoHolders.
    function addLiquidity(uint256 amount) external {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        if (msg.sender != d.node) revert OnlyNode();
        if (amount == 0) revert ZeroAmount();
        if (d.supply <= d.predeposit) revert NoHolders();
        IERC20(d.payment).safeTransferFrom(msg.sender, address(this), amount);
        d.liquidity += amount;
        emit LiquidityAdded(amount);
    }

    /// @notice Buys the due days of slot `k`, at most `maxCatchUpDays` days with purchases per call.
    /// @param k Slot index, below LibDaStorage.SLOTS
    function tick(uint256 k) external onlyRole(DA_SERVICE_ROLE) {
        _tick(k);
    }

    /// @notice Runs the due auto sale stages of the users without claiming for them.
    function autosell(uint64[] calldata userIds) external onlyRole(DA_SERVICE_ROLE) {
        uint256 fee = _param(LibTypes.ParameterField.AutoSellFee, 0);
        for (uint256 i = 0; i < userIds.length; i++) _runBatchesAt(userIds[i], false, fee);
    }

    /// @inheritdoc ITokenReserveV2
    /// @dev No-op before the user's first touch: the first cycle reads the NFT price anyway.
    function newLimit(uint64 userId) external onlyDiamond {
        _newLimit(userId);
    }

    /// @inheritdoc ITokenReserveV2
    /// @dev The new limit starts with the user's next action on the limit or the budget, or with `refreshLimit`;
    /// until then the subscription buys the old one.
    function markNewLimit(uint64 userId) external onlyDiamond {
        _markNewLimit(userId);
    }

    /// @inheritdoc ITokenReserveV2
    /// @dev Unclaimed and pledged DA are kept by the user id.
    function changeWallet(address oldOwner, address newOwner) external onlyDiamond {
        uint256 amount = balanceOf(oldOwner);
        if (amount > 0) _transfer(oldOwner, newOwner, amount);
    }

    /// @notice Sends all BNB of this contract to `to`: the transaction fees the holder could not receive.
    /// @dev Only the diamond's holder. Reverts for the zero address, with no BNB, or if `to` rejects it.
    function withdrawNative(address payable to) external {
        if (msg.sender != IViewFacet(_d().diamond).getHolderAddress()) revert OnlyHolder();
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = address(this).balance;
        if (amount == 0) revert ZeroAmount();
        (bool success, ) = to.call{value: amount}("");
        require(success, "Send failed");
    }

    // ------------------------------------------------------------------ user actions

    /// @notice Buys DA for `amount` USDT of the diamond balance or, with `fromBudget`, of the autobuy budget.
    /// @dev With the subscription on, exactly the whole available amount, once a day; otherwise up to it.
    function buy(uint256 amount, bool fromBudget) external payable payFee {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        if (!d.buyOpen) revert Closed();
        uint64 id = _sender();
        _requireActive(id);
        LibDaStorage.User storage u = _user(id);
        (uint256 level, bool regular) = _level(id);
        if (!regular || level < _param(LibTypes.ParameterField.ManualMinLevel, 0)) revert LevelTooLow();
        if (amount == 0) revert ZeroAmount();
        _prepare(id, false);
        uint256 today = _today();
        if (u.subOn) {
            if ((u.coveredDay != LibDaStorage.NONE && u.coveredDay >= today) || d.slots[u.slot].next > today)
                revert DayAlreadyBought();
            uint256 day = u.available(today);
            if (day == 0 || amount != day) revert WholeDayOnly();
            _pay(id, u, amount, fromBudget);
            u.coveredDay = uint32(today);
        } else {
            if (fromBudget) revert SubscriptionOff();
            _firstPurchase(id, u);
            if (amount > u.available(today)) revert AboveAvailable();
            _pay(id, u, amount, false);
        }
        _buyNow(id, u, amount, fromBudget);
        LibDaSubscription.place(d, id, _expiry(id));
    }

    /// @notice Turns the autobuy on with `amount` USDT of the diamond balance as budget; buys today's part from it.
    function enable(uint256 amount) external payable payFee {
        uint64 id = _sender();
        _requireActive(id);
        _enable(id, _user(id), amount);
    }

    /// @notice Adds `amount` USDT of the diamond balance to the autobuy budget; enables the autobuy when it is off.
    function topUp(uint256 amount) external payable payFee {
        uint64 id = _sender();
        _requireActive(id);
        LibDaStorage.User storage u = _user(id);
        if (_daFor(amount) == 0) revert ZeroAmount();
        _prepare(id, false);
        if (!u.subOn) return _enable(id, u, amount);
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        if (!d.autobuyOpen) revert Closed();
        _takeBalance(id, amount, LibTypes.Action.DA_BUDGET);
        d.reserved += amount;
        u.budget += uint128(amount);
        LibDaSubscription.place(d, id, _expiry(id));
        emit BudgetChanged(id, u.budget, true);
    }

    /// @notice Takes `amount` of the autobuy budget back to the diamond balance; buys nothing.
    /// @dev No slot catch-up first; the rest of the budget is scheduled again from the slot's first unprocessed day.
    function withdraw(uint256 amount) external payable payFee {
        uint64 id = _sender();
        LibDaStorage.User storage u = _d().users[id];
        _release(id);
        if (amount == 0 || amount > u.budget) revert AboveBudget();
        u.budget -= uint128(amount);
        if (u.budget == 0) u.subOn = false;
        _d().reserved -= amount;
        _toBalance(id, amount, "DA budget");
        LibDaSubscription.place(_d(), id, _expiry(id));
        emit BudgetChanged(id, u.budget, u.subOn);
    }

    /// @notice Takes the whole autobuy budget back to the diamond balance and turns the autobuy off; buys nothing.
    function cancel() external payable payFee {
        uint64 id = _sender();
        LibDaStorage.User storage u = _d().users[id];
        _release(id);
        if (u.budget == 0) revert NothingToCancel();
        uint256 amount = u.budget;
        u.budget = 0;
        u.subOn = false;
        _d().reserved -= amount;
        _toBalance(id, amount, "DA budget");
        emit BudgetChanged(id, 0, false);
    }

    /// @notice Claims the active promo of the user's NFT level: the bonus is added to the limit of the cycle.
    /// @dev Once a cycle. Claimed from the last window day on with the subscription on, it is bought from the budget.
    function claimPromo() external payable payFee {
        if (!_d().buyOpen) revert Closed();
        uint64 id = _sender();
        _requireActive(id);
        LibDaStorage.User storage u = _user(id);
        (uint256 level, bool regular) = _level(id);
        uint256 bonus = _activePromo(level, _now());
        if (!regular || bonus == 0) revert NoPromo();
        if (u.promoClaimed) revert PromoClaimed();
        if (LibDaBatch.closed(u, _today())) revert BatchClosed();
        _prepare(id, false);
        uint256 today = _today();
        // true: the bonus is bought from the budget now, and the schedule is placed after the purchase
        if (LibDaSubscription.takePromo(_d(), id, bonus, today, _expiry(id))) {
            _buyFromBudget(id, u, today);
            LibDaSubscription.place(_d(), id, _expiry(id));
        }
        emit PromoTaken(id, bonus);
    }

    /// @notice Starts the pending new limit of an auto rebought NFT now instead of with the next action.
    function refreshLimit() external payable payFee {
        uint64 id = _sender();
        if (!_d().users[id].limitPending) revert NoNewLimit();
        _user(id);
    }

    /// @notice Runs the due auto sale stages, then moves the unclaimed DA to the user's wallet.
    /// @dev Reverts only when no DA reached the wallet; a stage before the claim deadline claims as well.
    function claim() external payable payFee {
        if (_runBatches(_sender(), true) == 0) revert NothingToClaim();
    }

    /// @notice Sells free DA at the current price less the sale fee, the oldest batch first, after the due stages.
    /// @dev The diamond charges the income limit and credits the covered part; the rest goes to the node.
    /// @param minToBalance Least USDT of this sale to reach the diamond balance, or the sale reverts; 0 for no minimum.
    /// The payouts of the stages run first in the same transaction do not count
    function sell(uint256 amount, uint256 minToBalance) external payable payFee {
        uint64 id = _sender();
        _runBatches(id, true);
        (uint256 value, uint256 payout) = LibDaBatch.sell(_d(), id, amount, _param(LibTypes.ParameterField.SellFee, 0));
        _burn(_accountOf(id), amount);
        uint256 toBalance = _salePayout(id, value, payout);
        if (toBalance < minToBalance) revert ToBalanceBelowMin(toBalance, minToBalance);
        emit Sold(id, amount, value, payout);
    }

    /// @notice Borrows USDT against free DA of a batch, after the due stages and the claim: LTV of their current value.
    /// @dev The fee goes to the node, the rest to the balance, the collateral to this contract. The income limit is not
    /// checked; the purchase and autobuy switches do not apply, only `setLoans`.
    function loan(uint256 batch, uint256 collateral) external payable payFee {
        if (_d().loansClosed) revert Closed();
        uint64 id = _sender();
        _requireActive(id);
        _runBatches(id, true);
        (uint256 lent, uint256 fee) = LibDaBatch.loan(
            _d(),
            id,
            batch,
            collateral,
            _now(),
            _param(LibTypes.ParameterField.LoanLtv, 0),
            _param(LibTypes.ParameterField.LoanFee, 0)
        );
        _transfer(_accountOf(id), address(this), collateral);
        _toBalance(id, lent - fee, "DA loan");
        if (fee > 0) _toNode(fee, IDepositTRv2.Source.LOAN_FEE);
    }

    /// @notice Repays part of a batch debt from the diamond balance; the same share of its collateral comes back.
    function repay(uint256 batch, uint256 amount) external payable payFee {
        uint64 id = _sender();
        _runBatches(id, true);
        uint256 released = LibDaBatch.repay(_d(), id, batch, amount);
        _takeBalance(id, amount, LibTypes.Action.REPAY);
        if (released > 0) _transfer(address(this), _accountOf(id), released);
    }

    // ------------------------------------------------------------------ DA are not transferable

    /// @notice Always reverts: DA are not transferable.
    function transfer(address, uint256) public pure override returns (bool) {
        revert NonTransferable();
    }

    /// @notice Always reverts: DA are not transferable.
    function transferFrom(address, address, uint256) public pure override returns (bool) {
        revert NonTransferable();
    }

    // ------------------------------------------------------------------ hooks: the diamond and time (virtual)

    function _now() internal view virtual returns (uint256) {
        return block.timestamp;
    }

    function _userIdOf(address account) internal view virtual returns (uint64) {
        return IViewFacet(_d().diamond).getUserIdByAddress(account);
    }

    /// @dev User id of `account`, 0 without an account, and whether the diamond bans it.
    function _userOf(address account) internal view virtual returns (uint64 userId, bool banned) {
        return IViewFacet(_d().diamond).getUserIdAndBan(account);
    }

    function _accountOf(uint64 userId) internal view virtual returns (address) {
        return IViewFacet(_d().diamond).getUserAddressById(userId);
    }

    /// @dev Price, level and whether the NFT is a regular one.
    function _nft(uint64 userId) internal view virtual returns (uint256 nftPrice, uint256 level, bool regular) {
        LibTypes.TypeNFT typeNft;
        (nftPrice, level, typeNft) = IResolverFacet(_d().diamond).getDaNftInfo(userId);
        regular = typeNft == LibTypes.TypeNFT.REGULAR;
    }

    /// @dev End of the user's NFT term: purchases, autobuy, top-up, promo and new loans need it ahead.
    function _expiry(uint64 userId) internal view virtual returns (uint256) {
        return IAccountFacet(_d().diamond).getExpiry(userId);
    }

    /// @dev Limit of a new cycle: `multiplier` percent of the NFT price.
    function _limitFor(uint64, uint256 nftPrice) internal view virtual returns (uint256) {
        return (nftPrice * _d().multiplier) / 100;
    }

    /// @dev A DAO parameter of the diamond, read at the time of the operation; fees per mille, a single value at 0.
    function _param(LibTypes.ParameterField field, uint256 index) internal view virtual returns (uint256) {
        return IParametersFacet(_d().diamond).getParameter(field, index);
    }

    /// @dev USDT from the user's diamond balance to this contract; `action` labels the balance change.
    function _takeBalance(uint64 userId, uint256 amount, LibTypes.Action action) internal virtual {
        IPaymentFacet(_d().diamond).takePayment(_accountOf(userId), amount, action);
    }

    /// @dev USDT from this contract to the user's diamond balance.
    function _toBalance(uint64 userId, uint256 amount, string memory source) internal virtual {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        IERC20(d.payment).forceApprove(d.diamond, amount);
        IPaymentFacet(d.diamond).depositToUser(_accountOf(userId), amount, source);
    }

    /// @dev Sale payout: the diamond charges the income limit and takes the covered part; the rest goes to the node.
    /// @return toBalance The part credited to the user's diamond balance
    function _salePayout(uint64 id, uint256 value, uint256 payout) internal virtual returns (uint256 toBalance) {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        IERC20(d.payment).forceApprove(d.diamond, payout);
        (toBalance, ) = IPaymentFacet(d.diamond).chargeSaleLimit(id, value, payout);
        if (payout > toBalance) _toNode(payout - toBalance, IDepositTRv2.Source.SALE_OVER_LIMIT);
    }

    /// @dev USDT to the node through its counted `deposit`.
    function _toNode(uint256 amount, IDepositTRv2.Source source) internal virtual {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        IERC20(d.payment).forceApprove(d.node, amount);
        IDepositTRv2(d.node).deposit(amount, source);
    }

    /// @dev msg.value must equal the diamond's transaction fee; it is forwarded to the holder. A failed transfer does
    /// not block the user: the fee stays on this contract, and the holder takes it with withdrawNative.
    function _payFee() internal virtual {
        address diamond = _d().diamond;
        if (msg.value != IViewFacet(diamond).getTxFee()) revert WrongValue();
        (bool sent, ) = payable(IViewFacet(diamond).getHolderAddress()).call{value: msg.value}("");
        sent; // a failure is not an error, see above
    }

    // ------------------------------------------------------------------ internals

    function _d() internal pure returns (LibDaStorage.TokenReserveV2Storage storage) {
        return LibDaStorage.data();
    }

    /// @dev Reverts unless the timing profile is consistent; on BSC mainnet only the mainnet profile passes.
    function _checkTiming(LibDaStorage.Timing calldata timing_) internal view {
        LibDaBatch.checkTiming(timing_, block.chainid);
    }

    function _active(uint64 id) internal view returns (bool) {
        return _now() < _expiry(id);
    }

    function _requireActive(uint64 id) internal view {
        if (!_active(id)) revert MembershipExpired();
    }

    /// @dev Number of the current DA day.
    function _today() internal view returns (uint256) {
        return _now() / LibDaStorage.day();
    }

    function _tick(uint256 k) internal {
        if (k >= LibDaStorage.SLOTS) revert UnknownSlot();
        LibDaSubscription.process(_d(), k, _now(), _d().maxCatchUpDays, _param(LibTypes.ParameterField.BuyFee, 0));
    }

    function _setLoans(bool open) internal {
        _d().loansClosed = !open;
        emit LoanSwitch(open);
    }

    function _addPromo(uint256 level, uint128 bonus, uint64 start, uint64 end) internal {
        LibDaStorage.Promo[] storage list = _d().promos[level];
        if (list.length > 0 && start < list[list.length - 1].end) revert PromoOverlap();
        list.push(LibDaStorage.Promo(bonus, start, end));
        emit PromoSet(level, bonus, start, end);
    }

    /// @dev User of an action on the limit or the budget: starts the first cycle from the NFT, or a pending new limit.
    function _user(uint64 id) internal returns (LibDaStorage.User storage u) {
        u = _d().users[id];
        if (!u.started) {
            u.started = true;
            (uint256 nftPrice, uint256 level, ) = _nft(id);
            u.level = uint8(level);
            u.startCycle(_limitFor(id, nftPrice), false);
            emit NewCycle(id, u.limit);
        } else if (u.limitPending) _startNewLimit(id, u);
    }

    /// @dev No mark before the first touch: the first cycle reads the NFT price anyway.
    function _markNewLimit(uint64 id) internal {
        LibDaStorage.User storage u = _d().users[id];
        if (!u.started || u.limitPending) return;
        u.limitPending = true;
        emit NewLimitPending(id);
    }

    function _newLimit(uint64 id) internal {
        LibDaStorage.User storage u = _d().users[id];
        if (u.started) _startNewLimit(id, u);
    }

    function _startNewLimit(uint64 id, LibDaStorage.User storage u) private {
        u.limitPending = false;
        _prepare(id, false);
        (uint256 nftPrice, uint256 level, ) = _nft(id);
        // an expired NFT moved to a lower level below the autobuy minimum stops the autobuy; the budget stays for
        // `cancel` or `withdraw`. A raised minimum alone stops nobody: it is for new enablings
        if (u.subOn && level < u.level && level < _param(LibTypes.ParameterField.AutoMinLevel, 0)) {
            u.subOn = false;
            emit BudgetChanged(id, u.budget, false);
        }
        u.level = uint8(level);
        u.startCycle(_limitFor(id, nftPrice), u.subOn);
        emit NewCycle(id, u.limit);
        // an expired NFT (refreshLimit) starts the new limit without buying; the first purchase waits for a renewal
        if (u.subOn && _active(id)) {
            _firstPurchase(id, u);
            _buyFromBudget(id, u, _today());
        }
        LibDaSubscription.place(_d(), id, _expiry(id));
    }

    /// @dev Promos of a level run one after another: the active one is the last started, if not ended.
    function _activePromo(uint256 level, uint256 timestamp) private view returns (uint256) {
        LibDaStorage.Promo[] storage list = _d().promos[level];
        for (uint256 i = list.length; i > 0; i--) {
            LibDaStorage.Promo storage p = list[i - 1];
            if (p.start <= timestamp) return timestamp < p.end ? p.bonus : 0;
        }
        return 0;
    }

    /// @dev The caller's user id; a banned account takes no action in the pool, its slot purchases and stages go on.
    function _sender() private view returns (uint64 id) {
        bool banned;
        (id, banned) = _userOf(msg.sender);
        if (id == 0) revert UnknownUser();
        if (banned) revert UserBanned();
    }

    function _level(uint64 id) private view returns (uint256 level, bool regular) {
        (, level, regular) = _nft(id);
    }

    /// @dev First step of a user action: slot catch-up (subscribed or `force`), settle, unschedule, then the batches.
    function _prepare(uint64 id, bool force) private {
        LibDaSubscription.prepare(_d(), id, _now(), force, _param(LibTypes.ParameterField.BuyFee, 0));
        _runBatches(id, true);
    }

    /// @dev `_prepare` without the slot catch-up, for taking money out of the budget: nothing is bought, no lag check.
    function _release(uint64 id) private {
        LibDaSubscription.release(_d(), id);
        _runBatches(id, true);
    }

    /// @dev Runs the due stages and, with `claimAll`, the claim; returns the claimed DA minted to the wallet.
    function _runBatches(uint64 id, bool claimAll) internal returns (uint256) {
        return _runBatchesAt(id, claimAll, _param(LibTypes.ParameterField.AutoSellFee, 0));
    }

    /// @dev `_runBatches` at an auto sale fee read once for many users.
    function _runBatchesAt(uint64 id, bool claimAll, uint256 fee) private returns (uint256) {
        LibDaBatch.Outcome memory o = LibDaBatch.run(_d(), id, _now(), claimAll, fee);
        if (o.mint > 0 || o.burn > 0) {
            address account = _accountOf(id);
            if (o.mint > 0) _mint(account, o.mint);
            if (o.burn > 0) _burn(account, o.burn);
        }
        if (o.pledged > 0) _burn(address(this), o.pledged);
        if (o.payout > 0) _salePayout(id, o.value, o.payout);
        if (o.toNode > 0) _toNode(o.toNode, IDepositTRv2.Source.UNCLAIMED);
        return o.mint;
    }

    /// @dev The first purchase of a cycle opens its window and its batch.
    function _firstPurchase(uint64 id, LibDaStorage.User storage u) private {
        if (u.day0 != LibDaStorage.NONE) return;
        u.firstPurchase(_now());
        uint16[3] memory percents;
        for (uint256 i = 0; i < 3; i++) percents[i] = uint16(_param(LibTypes.ParameterField.AutoSellPercents, i));
        LibDaBatch.open(_d(), id, u, percents, _param(LibTypes.ParameterField.ClaimDeadline, 0));
    }

    function _enable(uint64 id, LibDaStorage.User storage u, uint256 amount) private {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        if (!d.autobuyOpen) revert Closed();
        (uint256 level, bool regular) = _level(id);
        if (!regular || level < _param(LibTypes.ParameterField.AutoMinLevel, 0)) revert LevelTooLow();
        (uint256 spent, ) = LibDaSubscription.pending(d, id);
        if (u.subOn && u.budget > spent) revert AlreadyOn();
        if (_daFor(amount) == 0) revert ZeroAmount(); // a budget worth no DA unit would buy nothing
        _takeBalance(id, amount, LibTypes.Action.DA_BUDGET);
        d.reserved += amount;
        u.budget += uint128(amount);
        _firstPurchase(id, u);
        _prepare(id, true); // the new budget is not scheduled yet, so the catch-up buys nothing from it
        u.subOn = true;
        _buyFromBudget(id, u, _today());
        LibDaSubscription.place(d, id, _expiry(id));
        emit BudgetChanged(id, u.budget, u.subOn);
    }

    function _pay(uint64 id, LibDaStorage.User storage u, uint256 amount, bool fromBudget) private {
        if (!fromBudget) return _takeBalance(id, amount, LibTypes.Action.DA_PURCHASE);
        if (amount > u.budget) revert AboveBudget();
        u.budget -= uint128(amount);
        _d().reserved -= amount;
        if (u.budget == 0) u.subOn = false;
    }

    /// @dev Buys DA in the user's transaction at the current price less the purchase fee; none past the last stage.
    /// An amount worth less than one DA unit reverts with ZeroAmount: no USDT is taken for zero DA.
    function _buyNow(uint64 id, LibDaStorage.User storage u, uint256 amount, bool fromBudget) private {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        if (LibDaBatch.closed(u, _today())) revert BatchClosed();
        uint256 da = _daFor(amount);
        if (da == 0) revert ZeroAmount();
        if (d.minted + da > LibDaStorage.MAX_MINTED) revert NotEnoughSupply();
        d.minted += da;
        d.liquidity += amount;
        d.supply += da;
        u.bought += uint128(amount);
        LibDaBatch.add(d, id, u, da);
        _mint(_accountOf(id), da);
        emit Bought(id, amount, da, fromBudget);
    }

    /// @dev DA for `amount` USDT at the current price less the purchase fee, rounded down.
    function _daFor(uint256 amount) private view returns (uint256) {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        return (amount * (LibDaStorage.PERMILLE - _param(LibTypes.ParameterField.BuyFee, 0)) * d.supply) / (LibDaStorage.PERMILLE * d.liquidity);
    }

    /// @dev Buys today's available amount from the budget, at most the budget, and marks today as covered. An amount
    /// worth zero DA is skipped and stays in the budget, so a batch never fails on it.
    function _buyFromBudget(uint64 id, LibDaStorage.User storage u, uint256 today) private {
        uint256 amount = u.available(today);
        if (amount > u.budget) amount = u.budget;
        u.coveredDay = uint32(today);
        if (amount > 0 && _daFor(amount) > 0) {
            u.budget -= uint128(amount);
            _d().reserved -= amount;
            _buyNow(id, u, amount, true);
        }
        if (u.budget == 0) u.subOn = false;
    }
}
