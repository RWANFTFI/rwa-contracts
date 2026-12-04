// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibTypes} from "../libraries/LibTypes.sol";

/// @title IPaymentFacet
/// @notice Balance calls of the diamond used by other contracts.
interface IPaymentFacet {
    /// @notice Pays up to `amount` USDT from the caller to `user`'s balance, taken from the user's income limit.
    /// @return payed Amount taken from the limit, fee included
    function reduceLimit(
        address user,
        uint256 amount,
        bool deductFee,
        string memory description
    ) external returns (uint256 payed);

    /// @notice On a DA v2 sale, charges the seller's income limit and pays the covered payout part to its balance.
    /// @return toBalance Payout part paid to the balance, pulled from the caller
    /// @return cut Income limit taken
    function chargeSaleLimit(uint64 userId, uint256 value, uint256 payout) external returns (uint256 toBalance, uint256 cut);

    /// @notice Takes `amount` from `user`'s balance and sends it to TokenReserve.
    function takePayment(address user, uint256 amount, LibTypes.Action action) external;

    /// @notice Adds `amount` USDT from the caller to the Token Reserve balance.
    function depositToTokenReserve(uint256 amount) external;

    /// @notice Credits `amount` USDT from the caller to `user`'s balance, creating an account if needed.
    function depositToUser(address user, uint256 amount, string memory source) external;
}
