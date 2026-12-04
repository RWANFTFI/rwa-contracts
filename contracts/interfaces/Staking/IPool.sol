// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice External liquidity pool with an LP token and rewards, used by Staking.
interface IPool {
    function deposit(uint256 amount) external;
    function withdraw(uint256 amountLp) external;
    function claimRewards() external;
    function accRewardPerShareP() external view returns (uint256);
    function pendingReward(address user) external view returns (uint256);
    function router() external view returns (address);
}