// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ITokenReserveV2} from "../interfaces/ITokenReserveV2.sol";

/// Test stand-in for the new TokenReserve: the pool money and its top-up by the node; the calls of the diamond do nothing
contract PoolMock is ITokenReserveV2 {
    using SafeERC20 for IERC20;

    IERC20 public immutable payment;
    uint256 public liquidity;

    constructor(IERC20 paymentToken, uint256 initialLiquidity) {
        payment = paymentToken;
        liquidity = initialLiquidity;
    }

    function addLiquidity(uint256 amount) external {
        payment.safeTransferFrom(msg.sender, address(this), amount);
        liquidity += amount;
    }

    function newLimit(uint64) external {}

    function markNewLimit(uint64) external {}

    function changeWallet(address, address) external {}
}
