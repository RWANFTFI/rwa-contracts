// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title LibConstants
/// @notice Roles, fixed periods, limits and storage keys of the diamond.
library LibConstants {
    bytes32 public constant SECURED_ROLE = keccak256("SECURED_ROLE");
    bytes32 public constant SERVICE_ROLE = keccak256("SERVICE_ROLE");
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant SIGNER_ROLE = keccak256("SIGNER_ROLE");
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    uint256 public constant DENOMINATOR = 1000; // shares are per mille
    uint256 public constant FREEZE_TIME = 72 hours;
    uint256 public constant PRICE_IMPACT_EVENT_DURATION = 24 hours;
    uint256 public constant VOUCHER_DECAY_TIME = 365 days;
    uint256 public constant VOUCHER_CUTOFF_PERIOD = 1 days;
    uint256 public constant VOUCHER_MIN_VALUE = 5 * 10 ** 18; // any new voucher, USDT has 18 decimals on BSC

    // Raffles
    bytes32 public constant RAFFLE_SERVICE_ROLE = keccak256("RAFFLE_SERVICE_ROLE"); // the backend: the list, refusals
    bytes32 public constant RAFFLE_ADMIN_ROLE = keccak256("RAFFLE_ADMIN_ROLE"); // the pause
    uint256 public constant RAFFLE_CLAIM_PERIOD_MIN = 7 days;
    uint256 public constant RAFFLE_CLAIM_PERIOD_MAX = 14 days;
    uint256 public constant RAFFLE_VOUCHER_MARGIN = 30 days; // a won voucher is good this long after the claim period
    // prizes of one raffle at most: 100 new vouchers take about 12.6 million gas to create, the BSC transaction cap is
    // 16,777,216
    uint256 public constant RAFFLE_MAX_PRIZES = 100;
    uint256 public constant UNFREEZE_LIMIT = 5;
    uint256 public constant TREE_LEVELS = 22; // levels of the tree distribution, the bound of a personal depth

    // TokenReserve
    uint256 public constant LOAN_CUTOFF_PERIOD = 30 days;
    uint256 public constant SELL_AFTER_FEE = 750;
    uint256 public constant AUTOSELL_AFTER_FEE = 700;

    // DAO

    uint256 public constant VOTES_DECAY_TIME = 31 days;
    uint256 public constant VOTES_GRACE_PERIOD = 7 days;

    // keys of additionalContracts

    bytes32 public constant SANCTIONS_CONTRACT = keccak256("SANCTIONS_CONTRACT");
    bytes32 public constant DA_NODE_CONTRACT = keccak256("DA_NODE"); // DA v2 node, DepositTRv2
}
