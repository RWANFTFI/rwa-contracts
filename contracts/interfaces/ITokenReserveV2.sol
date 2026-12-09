// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ITokenReserveV2
/// @notice Interface of the DA v2 pool, TokenReserveV2.
/// @dev Declares every error and event of the pool and its libraries, so one ABI decodes all of them.
interface ITokenReserveV2 {
    /// @notice The NFT is not a regular one, or its level is below the DAO minimum.
    error LevelTooLow();
    error ZeroAmount();
    /// @notice With the subscription on, today is bought already.
    error DayAlreadyBought();
    /// @notice With the subscription on, a manual purchase takes exactly the amount open today.
    error WholeDayOnly();
    error SubscriptionOff();
    error AboveAvailable();
    error AboveBudget();
    /// @notice The autobuy is on with an unspent budget.
    error AlreadyOn();
    error NothingToCancel();
    /// @notice No active promo for the NFT level, or the NFT is not a regular one.
    error NoPromo();
    error PromoClaimed();
    error NothingToClaim();
    /// @notice Not enough free DA in the batches, or an unknown batch.
    error AboveBalance();
    /// @notice The user's slot has more due days with purchases than one call may process.
    error SlotLagging();
    /// @notice The purchase would mint past MAX_MINTED.
    error NotEnoughSupply();
    /// @notice The purchase, the autobuy or the issue of new loans is closed.
    error Closed();
    error UnknownUser();
    error UnknownSlot();
    /// @notice msg.value is not the diamond's transaction fee.
    error WrongValue();
    error OutOfRange(uint256 value, uint256 min, uint256 max);
    error PromoOverlap();
    error NonTransferable();
    error OnlyDiamond();
    error OnlyDao();
    error OnlyNode();
    /// @notice Only the diamond's holder.
    error OnlyHolder();
    error ZeroAddress();
    /// @notice The cycle's batch passed its last stage: no purchases and no promo until a new limit.
    error BatchClosed();
    /// @notice One new loan per user per `loanInterval`.
    error LoanTooEarly();
    /// @notice No loan within `loanCutoff` days of the batch's next stage, nor after its last one.
    error AutoSaleSoon();
    /// @notice The collateral is worth less than 100 USDT at the current price.
    error CollateralTooSmall();
    /// @notice The pool money not lent out does not cover the loan.
    error NotEnoughLiquidity();
    /// @notice Repays nothing, more than the batch debt, or an unknown batch.
    error LoanOverpayment();
    /// @notice No new limit of an auto rebought NFT is pending.
    error NoNewLimit();
    /// @notice The timing profile is inconsistent, or not the mainnet profile on BSC mainnet.
    error WrongTiming();
    /// @notice The NFT term ran out: no purchase, autobuy, top-up, promo or new loan until a renewal.
    error MembershipExpired();
    /// @notice The manual sale would credit the diamond balance with less than the caller's minimum.
    error ToBalanceBelowMin(uint256 toBalance, uint256 minToBalance);
    /// @notice Only the predeposit DA exist: a pour would raise the price of DA nobody holds.
    error NoHolders();
    /// @notice The account is banned in the diamond.
    error UserBanned();

    /// @notice A slot bought for its subscribers on a DA day.
    /// @param total USDT of the day
    /// @param inc DA per 1 USDT of the day, 18 decimals
    /// @param minted DA minted
    event SlotBought(uint256 indexed slot, uint256 day, uint256 total, uint256 inc, uint256 minted);
    event Bought(uint64 indexed userId, uint256 amount, uint256 da, bool fromBudget);
    event BudgetChanged(uint64 indexed userId, uint256 budget, bool subscribed);
    /// @notice Slot purchases moved to the user's unclaimed DA.
    event Settled(uint64 indexed userId, uint256 spent, uint256 da);
    /// @notice Unclaimed DA moved to the user's wallet and the current batch.
    event Claimed(uint64 indexed userId, uint256 da);
    /// @param deadline DA day from which the stages burn the unclaimed DA
    event BatchOpened(uint64 indexed userId, uint256 batch, uint256 day0, uint256 deadline);
    /// @notice An auto sale stage of a batch; stage 0 sells DA that came after the last stage.
    /// @param sold Free DA sold for the user
    /// @param payout Payout of `sold` before the income limit
    /// @param burned Unclaimed DA burned, their payout to the node
    /// @param pledged Collateral DA burned with the same share of the debt
    event AutoSale(uint64 indexed userId, uint256 indexed batch, uint256 stage, uint256 sold, uint256 payout, uint256 burned, uint256 pledged);
    event Sold(uint64 indexed userId, uint256 amount, uint256 value, uint256 payout);
    /// @notice Free DA of a batch pledged for a USDT debt; the user gets the debt less the fee, the node the fee.
    event Loan(uint64 indexed userId, uint256 indexed batch, uint256 collateral, uint256 debt, uint256 fee);
    /// @notice Part of a batch debt repaid from the balance; the same share of the collateral back to the user.
    event Repaid(uint64 indexed userId, uint256 indexed batch, uint256 amount, uint256 released, uint256 debtLeft);
    event NewCycle(uint64 indexed userId, uint256 limit);
    /// @notice The NFT was auto rebought; its new limit starts with the user's next action on the limit or the budget.
    event NewLimitPending(uint64 indexed userId);
    event PromoSet(uint256 indexed level, uint256 bonus, uint256 start, uint256 end);
    event PromoTaken(uint64 indexed userId, uint256 bonus);
    event LiquidityAdded(uint256 amount);
    event Switches(bool buyOpen, bool autobuyOpen);
    event LoanSwitch(bool open);

    /// @notice Returns the pool money: USDT behind DA, loans out included, autobuy budgets excluded.
    function liquidity() external view returns (uint256);

    /// @notice Adds USDT of the caller to the pool without minting DA; the node only, once DA beyond the predeposit exist.
    function addLiquidity(uint256 amount) external;

    /// @notice Starts a new limit from the NFT price at once; the diamond calls it after an upgrade or a manual rebuy.
    function newLimit(uint64 userId) external;

    /// @notice Marks a pending new limit; the diamond calls it after an auto rebuy of the NFT. Never reverts for it.
    function markNewLimit(uint64 userId) external;

    /// @notice Moves the free DA to the new wallet; the diamond calls it after the user's wallet changes.
    function changeWallet(address oldOwner, address newOwner) external;
}
