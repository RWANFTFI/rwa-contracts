// SPDX-License-Identifier: MIT
// Compatible with OpenZeppelin Contracts ^5.0.0
pragma solidity ^0.8.28;

import {ERC20Upgradeable, IERC20} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPool} from "./interfaces/Staking/IPool.sol";
import {Context} from "@openzeppelin/contracts/utils/Context.sol";
import {LibTypes} from "./diamond/libraries/LibTypes.sol";
import {LibErrors} from "./diamond/libraries/LibErrors.sol";
import {LibConstants} from "./diamond/libraries/LibConstants.sol";
import {IAdminContract} from "./interfaces/IAdminContract.sol";
import {ITokenReserve} from "./interfaces/ITokenReserve.sol";
import {IParametersFacet} from "./diamond/interfaces/IParametersFacet.sol";
import {IPaymentFacet} from "./diamond/interfaces/IPaymentFacet.sol";
import {IViewFacet} from "./diamond/interfaces/IViewFacet.sol";
import {IDepositTR} from "./interfaces/IDepositTR.sol";

/// @title TokenReserve
/// @notice DA v1 reserve: the DA token backed by USDT liquidity, given out in stacks with auto-sell periods and loans.
/// @dev Behind a transparent proxy. Replaced by TokenReserveV2 in the DA v2 upgrade. Holders cannot transfer DA.
contract TokenReserve is ERC20Upgradeable, ITokenReserve {
    using SafeERC20 for IERC20;

    uint256 private startPrice; // price while there is no liquidity

    /// @notice DA left to mint under the 21 million cap
    uint256 public supply;
    /// @notice Minted DA held by the reserve and not yet given out as stacks
    uint256 public availableTokens;
    /// @notice USDT backing the DA price
    uint256 public liquidity;

    /// @notice Per user id: index of the first stack that may still hold DA or a loan
    mapping(uint64 => uint256) public currentStack;
    /// @notice Per user id: DA stacks, oldest first
    mapping(uint64 => TokenStack[]) public userTokens;

    IERC20 public payment;
    address public diamondContract;
    /// @notice DepositTR: takes the USDT of a sale above the user's limit
    address public tokenReserveDeposit;

    /// @dev Requires msg.value equal to the diamond tx fee and forwards it to the holder address.
    modifier payFee() {
        uint256 txFee = IViewFacet(diamondContract).getTxFee();
        if (msg.value != txFee) revert LibErrors.WrongValue();
        address holder = IViewFacet(diamondContract).getHolderAddress();
        (bool success, ) = payable(holder).call{value: msg.value}("");
        require(success, "Send failed");
        _;
    }

    modifier onlyDiamond() {
        if (_msgSender() != diamondContract) revert OnlyDiamond();
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Sets up the DA token, the 21 million DA cap and the first liquidity from a pre-deposit.
    /// @dev Approves the diamond and the DepositTR to pull any USDT of the reserve. The DA minted for the pre-deposit
    /// stays in the reserve and is not available for stacks.
    /// @param trd DepositTR contract
    /// @param predeposit USDT seeding the liquidity, nonzero
    function initialize(address usdt, address diamond, address trd, uint256 predeposit) public initializer {
        if (predeposit == 0) revert ZeroDeposit();
        __ERC20_init("Deflationary Assets", "DA");
        payment = IERC20(usdt);
        payment.approve(diamond, type(uint256).max);
        payment.approve(trd, type(uint256).max);
        diamondContract = diamond;
        tokenReserveDeposit = trd;
        supply = 21_000_000 * 10 ** decimals();
        startPrice = 10 ** decimals();
        payment.safeTransferFrom(_msgSender(), address(this), predeposit);
        _mintSupply(predeposit);
        availableTokens -= predeposit;
        liquidity += predeposit;
    }

    /// @notice Returns 18.
    function decimals() public pure override returns (uint8) {
        return 18;
    }

    /// @notice Returns the DA price in USDT, 18 decimals: liquidity over total supply, or the start price with none.
    function getPrice() public view returns (uint256 price) {
        if (liquidity == 0) return startPrice;
        else return (liquidity * 10 ** decimals()) / totalSupply();
    }

    /// @notice Adds USDT to the liquidity and mints DA for it into the reserve at the current price.
    /// @dev Callable by the diamond, the DepositTR or a SERVICE_ROLE holder.
    /// @param amount USDT to deposit
    function deposit(uint256 amount) external {
        address sender = _msgSender();
        if (
            sender != diamondContract &&
            sender != tokenReserveDeposit &&
            !IViewFacet(diamondContract).getContracts().adminContract.hasRole(LibConstants.SERVICE_ROLE, sender)
        ) revert IAdminContract.MissingRole(LibConstants.SERVICE_ROLE);
        if (amount == 0) revert ZeroDeposit();
        payment.safeTransferFrom(_msgSender(), address(this), amount);
        _mintSupply(amount);
        liquidity += amount;
    }

    /// @notice Adds USDT to the liquidity, mints DA for it and gives the DA to the diamond as a stack.
    /// @dev A zero amount is a no-op.
    /// @param amount USDT to deposit
    function depositWithClaim(uint256 amount) external onlyDiamond {
        if (amount == 0) return;
        payment.safeTransferFrom(_msgSender(), address(this), amount);
        uint256 minted = _mintSupply(amount);
        liquidity += amount;
        _sendStack(_msgSender(), minted);
    }

    /// @notice Gives available reserve DA to `to` as a new stack.
    /// @dev `to` must be a registered user or the diamond.
    /// @param amount DA amount
    function claimReserveTo(address to, uint256 amount) external onlyDiamond {
        if (availableTokens < amount) revert NotEnoughReserveBalance();
        _sendStack(to, amount);
    }

    /// @notice Moves the whole DA balance of the old wallet to the new one; stacks are keyed by user id.
    function changeWallet(address oldOwner, address newOwner) external onlyDiamond {
        uint256 balance = balanceOf(oldOwner);
        if (balance > 0) _transfer(oldOwner, newOwner, balanceOf(oldOwner));
    }

    /// @dev Adds a stack to the user id of `to` and transfers the DA from the reserve.
    function _sendStack(address to, uint256 amount) internal {
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(to);
        if (userId == 0 && to != diamondContract) revert UnknownUser();
        userTokens[userId].push(TokenStack(amount, block.timestamp, 0, Loan(0, 0)));
        availableTokens -= amount;
        _transfer(address(this), to, amount);
        emit TokenStackCreated(to, amount, userTokens[userId].length - 1, block.timestamp);
    }

    /// @dev Mints DA worth `amountUSD` at the current price into the reserve, within the supply cap.
    function _mintSupply(uint256 amountUSD) internal returns (uint256 toMint) {
        toMint = (amountUSD * 10 ** decimals()) / getPrice();
        if (supply < toMint) revert NotEnoughSupply();
        supply -= toMint;
        availableTokens += toMint;
        _mint(address(this), toMint);
        emit Deposit(amountUSD, toMint);
    }

    /// @dev Copies the first `count` items.
    function _reduceArray(StackDecrease[] memory input, uint256 count) private pure returns (StackDecrease[] memory) {
        StackDecrease[] memory decreasedStacks = new StackDecrease[](count);
        for (uint256 ind = 0; ind < count; ind++) {
            decreasedStacks[ind] = input[ind];
        }
        return decreasedStacks;
    }

    /// @dev Takes `amount` DA out of the user's stacks, oldest first; returns the decreases.
    function _removeStack(address user, uint64 userId, uint256 amount) private returns (StackDecrease[] memory) {
        uint256 i = currentStack[userId];
        TokenStack[] storage stacks = userTokens[userId];
        StackDecrease[] memory temp = new StackDecrease[](stacks.length - i);
        uint256 count = 0;

        while (amount > 0 && i < stacks.length) {
            TokenStack storage stack = stacks[i];
            if (stack.amount == 0 && stack.loan.amount == 0) {
                i++;
                continue;
            }
            if (stack.amount > amount) {
                temp[count] = StackDecrease(i, amount);
                stack.amount -= amount;
                amount = 0;
            } else {
                temp[count] = StackDecrease(i, stack.amount);
                amount -= stack.amount;
                stack.amount = 0;
                i++;
                if (stack.loan.amount == 0) emit TokenStackLiquidated(user, i - 1);
            }
            count++;
        }
        StackDecrease[] memory decreasedStacks = _reduceArray(temp, count);
        return decreasedStacks;
    }

    /// @dev Moves currentStack past the stacks with no DA and no loan.
    function _movePointer(uint64 userId) private {
        for (uint256 i = currentStack[userId]; i < userTokens[userId].length; i++) {
            TokenStack memory stack = userTokens[userId][i];
            if (stack.amount > 0 || stack.loan.amount > 0) return;
            currentStack[userId]++;
        }
    }

    /// @dev Ends of the four auto-sell periods, in seconds after the stack creation.
    function _getPeriods() private view returns (uint256[4] memory periods) {
        LibTypes.Parameters memory params = IParametersFacet(diamondContract).getParameters();
        periods[0] = params.autoSellPeriods[0];
        periods[1] = periods[0] + params.autoSellPeriods[1];
        periods[2] = periods[1] + params.autoSellPeriods[2];
        periods[3] = periods[2] + params.autoSellPeriods[3];
    }

    /// @dev Time left to the end of the current period of a stack and that period (0-3, 4 after all).
    function _getPeriodInfo(
        uint64 userId,
        uint256 stackIndex
    ) private view returns (uint256 timeToAutoSale, uint256 period) {
        uint256[4] memory periods = _getPeriods();
        TokenStack memory stack = userTokens[userId][stackIndex];
        uint256 elapsed = block.timestamp - stack.claimedAt;
        if (elapsed <= periods[0]) return (periods[0] - elapsed, 0);
        else if (elapsed <= periods[1]) return (periods[1] - elapsed, 1);
        else if (elapsed <= periods[2]) return (periods[2] - elapsed, 2);
        else if (elapsed <= periods[3]) return (periods[3] - elapsed, 3);
        else return (0, 4);
    }

    /// @notice Runs the auto-sell of the user's stacks whose periods have passed.
    /// @dev SERVICE_ROLE only.
    function processExpiredStacks(address user) external {
        if (!IViewFacet(diamondContract).getContracts().adminContract.hasRole(LibConstants.SERVICE_ROLE, _msgSender()))
            revert IAdminContract.MissingRole(LibConstants.SERVICE_ROLE);
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(user);
        _processExpiredStacks(user, userId);
    }

    /// @dev For each period passed sells 25%, 40%, 50%, then all of the stack DA and burns the same share of its loan
    /// collateral. Stacks are in creation order, so the scan stops at the first one still in period 0.
    function _processExpiredStacks(address user, uint64 userId) private {
        uint256 i = currentStack[userId];
        TokenStack[] storage stacks = userTokens[userId];
        uint256[4] memory periods = _getPeriods();
        StackDecrease[] memory temp = new StackDecrease[](stacks.length - i);
        uint256 count = 0;
        uint256 totalToSell;
        uint256 totalLoanBurn;
        uint256 liquidityDecrease;

        while (i < stacks.length) {
            TokenStack storage stack = stacks[i];
            uint256 sellInStack = 0;

            if (stack.amount == 0 && stack.loan.amount == 0) {
                i++;
                continue;
            }

            uint256 elapsed = block.timestamp - stack.claimedAt;

            if (elapsed <= periods[0]) {
                break;
            }

            if (elapsed > periods[0] && stack.period < 1) {
                uint256 toBurn = (stack.loan.amount * 25) / 100;
                if (toBurn > 0) {
                    stack.loan.amount -= toBurn;
                    totalLoanBurn += toBurn;
                    liquidityDecrease += (stack.loan.price * toBurn) / 10 ** decimals();
                    emit Burned(user, toBurn, i);
                }

                uint256 toSell = (stack.amount * 25) / 100;
                if (toSell > 0) {
                    sellInStack += toSell;
                    stack.amount -= toSell;
                }

                stack.period++;
            }

            if (elapsed > periods[1] && stack.period < 2) {
                uint256 toBurn = (stack.loan.amount * 40) / 100;
                if (toBurn > 0) {
                    stack.loan.amount -= toBurn;
                    totalLoanBurn += toBurn;
                    liquidityDecrease += (stack.loan.price * toBurn) / 10 ** decimals();
                    emit Burned(user, toBurn, i);
                }

                uint256 toSell = (stack.amount * 40) / 100;
                if (toSell > 0) {
                    sellInStack += toSell;
                    stack.amount -= toSell;
                }

                stack.period++;
            }

            if (elapsed > periods[2] && stack.period < 3) {
                uint256 toBurn = (stack.loan.amount * 50) / 100;
                if (toBurn > 0) {
                    stack.loan.amount -= toBurn;
                    totalLoanBurn += toBurn;
                    liquidityDecrease += (stack.loan.price * toBurn) / 10 ** decimals();
                    emit Burned(user, toBurn, i);
                }

                uint256 toSell = (stack.amount * 50) / 100;
                if (toSell > 0) {
                    sellInStack += toSell;
                    stack.amount -= toSell;
                }

                stack.period++;
            }

            if (elapsed > periods[3] && stack.period < 4) {
                uint256 toBurn = stack.loan.amount;
                if (toBurn > 0) {
                    totalLoanBurn += stack.loan.amount;
                    liquidityDecrease += (stack.loan.price * stack.loan.amount) / 10 ** decimals();
                    stack.loan.amount = 0;
                    emit Burned(user, toBurn, i);
                }

                sellInStack += stack.amount;
                stack.amount = 0;

                stack.period++;
                emit TokenStackLiquidated(user, i);
            }
            if (sellInStack > 0) {
                temp[count] = StackDecrease(i, sellInStack);
                totalToSell += sellInStack;
                count++;
            }
            i++;
        }

        StackDecrease[] memory decreasedStacks = _reduceArray(temp, count);

        if (totalToSell > 0) {
            _forceSell(user, totalToSell, decreasedStacks);
        }
        if (totalLoanBurn > 0) {
            // the loan value of the burned collateral leaves the liquidity
            liquidity -= (liquidityDecrease * LibConstants.AUTOSELL_AFTER_FEE) / LibConstants.DENOMINATOR;
            _burn(address(this), totalLoanBurn);
        }
        if (totalToSell > 0 || totalLoanBurn > 0) _movePointer(userId);
    }

    /// @dev Burns `amount` DA of the user at the current price after the auto-sell fee; the part above the user's limit
    /// goes to the DepositTR.
    function _forceSell(address user, uint256 amount, StackDecrease[] memory decreasedStacks) private {
        uint256 price = getPrice();
        uint256 totalAmount = (amount * price) / 10 ** decimals();
        uint256 amountToPayDirt = (totalAmount * LibConstants.AUTOSELL_AFTER_FEE) / LibConstants.DENOMINATOR;
        uint256 canPay = IPaymentFacet(diamondContract).reduceLimit(user, amountToPayDirt, false, "Forced sell");
        uint256 remainder = amountToPayDirt - canPay;
        if (remainder > 0) IDepositTR(tokenReserveDeposit).depositUSDT(remainder);

        _burn(user, amount);
        liquidity -= amountToPayDirt;
        emit Sold(user, decreasedStacks, amount, canPay, price, true);
    }

    /// @notice Sells the caller's DA at the current price after the sell fee, within the caller's marketing limit.
    /// @dev Runs the auto-sell first. The part above the limit goes to the DepositTR, not to the caller.
    /// @param amount DA to sell
    function sell(uint256 amount) external payable payFee {
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(_msgSender());
        _processExpiredStacks(_msgSender(), userId);
        if (amount > balanceOf(_msgSender())) revert NotEnoughBalance();
        uint256 price = getPrice();
        uint256 amountToPayDirt = (amount * price * LibConstants.SELL_AFTER_FEE) /
            (10 ** decimals() * LibConstants.DENOMINATOR);
        uint256 canPay = IPaymentFacet(diamondContract).reduceLimit(
            _msgSender(),
            amountToPayDirt,
            false,
            "Manual sell"
        );
        uint256 remainder = amountToPayDirt - canPay;
        if (remainder > 0) IDepositTR(tokenReserveDeposit).depositUSDT(remainder);

        StackDecrease[] memory decreasedStacks = _removeStack(_msgSender(), userId, amount);
        _movePointer(userId);
        _burn(_msgSender(), amount);
        liquidity -= amountToPayDirt;
        emit Sold(_msgSender(), decreasedStacks, amount, canPay, price, false);
    }

    /// @notice Lends USDT against DA of a stack at the current price, after the auto-sell fee and the loan fee.
    /// @dev One loan per stack, at least LOAN_CUTOFF_PERIOD before the end of the stack's current period.
    /// @param amount DA collateral
    /// @param stackIndex Stack of the caller
    function loan(uint256 amount, uint256 stackIndex) external payable payFee {
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(_msgSender());
        _processExpiredStacks(_msgSender(), userId);
        TokenStack storage ts = userTokens[userId][stackIndex];
        if (ts.amount < amount || ts.amount == 0) revert NotEnoughReserveBalance();
        if (ts.loan.amount > 0) revert UnpaidLoan();
        // one loan per stack: loan.price is set by the first loan and never reset
        if (ts.loan.price != 0) revert LoanAlreadyTaken();
        (uint256 timeToAutoSale, ) = _getPeriodInfo(userId, stackIndex);
        if (timeToAutoSale < LibConstants.LOAN_CUTOFF_PERIOD) revert AutoSaleSoon();
        ts.loan.price = getPrice();
        uint256 usdAmount = (amount * ts.loan.price * LibConstants.AUTOSELL_AFTER_FEE) /
            (10 ** decimals() * LibConstants.DENOMINATOR);
        if (usdAmount == 0) revert ZeroPayment();
        uint256 fee = (usdAmount * IParametersFacet(diamondContract).getLoanFee()) / LibConstants.DENOMINATOR;
        ts.amount -= amount;
        ts.loan.amount += amount;
        _transfer(_msgSender(), address(this), amount);
        IPaymentFacet(diamondContract).depositToTokenReserve(fee);
        IPaymentFacet(diamondContract).depositToUser(_msgSender(), usdAmount - fee, "Loan");
        emit LoanTaken(_msgSender(), stackIndex, amount, usdAmount, ts.loan.price, block.timestamp);
    }

    /// @notice Repays a loan in part or in full at the loan price and returns the collateral DA to the stack.
    /// @dev The caller pays the loan value of `amount` after the auto-sell fee through the diamond.
    /// @param amount DA collateral to release
    /// @param stackIndex Stack of the caller
    function repay(uint256 amount, uint256 stackIndex) external payable payFee {
        if (amount == 0) revert ZeroPayment();
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(_msgSender());
        _processExpiredStacks(_msgSender(), userId);
        TokenStack storage ts = userTokens[userId][stackIndex];
        if (ts.loan.amount == 0) revert LoanPaid();
        if (ts.loan.amount < amount) revert LoanOverpayment();
        uint256 toPay = (amount * ts.loan.price * LibConstants.AUTOSELL_AFTER_FEE) /
            (10 ** decimals() * LibConstants.DENOMINATOR);
        if (toPay == 0) revert ZeroPayment();
        IPaymentFacet(diamondContract).takePayment(_msgSender(), toPay, LibTypes.Action.REPAY);
        ts.loan.amount -= amount;
        ts.amount += amount;
        _transfer(address(this), _msgSender(), amount);
        emit LoanRepaid(_msgSender(), stackIndex, amount, ts.loan.amount == 0);
    }

    /// @notice Returns a stack of the user.
    function getStack(address user, uint256 index) external view returns (TokenStack memory) {
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(user);
        return userTokens[userId][index];
    }

    /// @notice Returns currentStack of the user: the stacks before it hold no DA and no loan.
    function getLastResolvedStack(address user) external view returns (uint256 lastResolvedStack) {
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(user);
        return currentStack[userId];
    }

    /// @notice Returns the number of stacks of the user.
    /// @return amount Number of stacks
    function getStacksCount(address user) external view returns (uint256 amount) {
        uint64 userId = IViewFacet(diamondContract).getUserIdByAddress(user);
        return userTokens[userId].length;
    }

    /// @notice Always reverts: holders cannot transfer DA.
    function transfer(address to, uint256 amount) public pure override(ERC20Upgradeable, IERC20) returns (bool) {
        revert CannotTransfer();
    }

    /// @notice Always reverts: holders cannot transfer DA.
    function transferFrom(
        address from,
        address to,
        uint256 amount
    ) public pure override(ERC20Upgradeable, IERC20) returns (bool) {
        revert CannotTransfer();
    }
}
