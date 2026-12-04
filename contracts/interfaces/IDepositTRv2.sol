// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IDepositTRv2
/// @notice Interface of the DA v2 node, DepositTRv2: the counted way in for USDT.
interface IDepositTRv2 {
    /// Where the money of a deposit comes from; each source has one caller.
    enum Source {
        TRANCHE, // the diamond: a tranche of its pool accounting
        REQUEST_PAYMENT, // the diamond: a paid DAO request
        LOAN_FEE, // the pool: the fee of a DA loan
        SALE_OVER_LIMIT, // the pool: the payout of a sale over the income limit
        UNCLAIMED, // the pool: the payout of the unclaimed DA burned after the claim deadline
        HOLDER // the multisig, holder of the diamond: a top-up
    }

    /// @notice Takes `amount` USDT from the caller by transferFrom and counts it; only the caller of `source` may call.
    function deposit(uint256 amount, Source source) external;
}
