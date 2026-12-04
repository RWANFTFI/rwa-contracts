// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title ITokenReserve
/// @notice Interface of the DA v1 token reserve: DA stacks, loans and the calls of the diamond.
interface ITokenReserve is IERC20 {
    struct Loan {
        uint256 amount; // DA collateral
        uint256 price; // DA price when the loan was taken, 18 decimals
    }

    struct TokenStack {
        uint256 amount; // DA in the stack
        uint256 claimedAt; // creation time; the auto-sell periods count from it
        uint256 period; // auto-sell steps done, 0-4
        Loan loan;
    }

    struct StackDecrease {
        uint256 stackIndex;
        uint256 amount; // DA taken out of the stack
    }
    
    event TokenStackCreated(address indexed user, uint256 amount, uint256 stackIndex, uint256 timestamp);
    /// @notice A stack is left with no DA and no loan
    event TokenStackLiquidated(address indexed user, uint256 stackIndex);

    /// @param amount DA collateral
    /// @param paid USDT value of the loan before the loan fee
    event LoanTaken(address indexed user, uint256 stackIndex, uint256 amount, uint256 paid, uint256 price, uint256 timestamp);
    /// @param amount DA collateral released
    /// @param full True if the loan is repaid in full
    event LoanRepaid(address indexed user, uint256 stackIndex, uint256 amount, bool full);
    /// @notice Loan collateral DA burned by the auto-sell
    event Burned(address indexed user, uint256 amount, uint256 stackIndex);
    /// @notice USDT added to the liquidity and the DA minted for it
    event Deposit(uint256 amountUSDT, uint256 amountDA);

    /// @param tokenAmount DA sold
    /// @param usdAmount USDT paid to the user within the limit
    /// @param isAuto True for the auto-sell
    event Sold(address indexed user, StackDecrease[] decreasedStacks, uint256 tokenAmount, uint256 usdAmount, uint256 price, bool isAuto);

    /// @notice Not enough available DA in the reserve or in the stack
    error NotEnoughReserveBalance();
    error NotEnoughBalance();
    error NotEnoughSupply();
    error UnpaidLoan();
    error LoanAlreadyTaken();
    error LoanPaid();
    error LoanOverpayment();
    /// @notice The current period of the stack ends too soon for a loan
    error AutoSaleSoon();
    error OnlyDiamond();
    error CannotTransfer();
    error UnknownUser();
    error ZeroDeposit();    
    error ZeroPayment();

    /// @notice Returns the DA price in USDT, 18 decimals.
    function getPrice() external view returns (uint256 price);
    /// @notice Adds USDT to the liquidity and mints DA for it into the reserve.
    function deposit(uint256 amount) external;
    /// @notice Gives available reserve DA to `to` as a new stack.
    function claimReserveTo(address to, uint256 amount) external;
    /// @notice Adds USDT to the liquidity and gives the DA minted for it to the diamond as a stack.
    function depositWithClaim(uint256 amount) external;
    /// @notice Moves the DA balance of a user to a new wallet.
    function changeWallet(address oldOwner, address newOwner) external;
}