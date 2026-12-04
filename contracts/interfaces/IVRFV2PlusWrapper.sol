// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title IVRFV2PlusWrapper
/// @notice Subset of the Chainlink VRF v2.5 wrapper (direct funding) used by the raffles: native price and request.
/// @dev The wrapper answers later by calling `rawFulfillRandomWords(uint256,uint256[])` on the requester.
interface IVRFV2PlusWrapper {
    /// @notice Returns the request price in wei at the gas price of the current transaction.
    function calculateRequestPriceNative(uint32 callbackGasLimit, uint32 numWords) external view returns (uint256);

    /// @notice Requests random words paid in native coin; an overpayment stays in the wrapper.
    /// @dev `extraArgs` must set native payment: VRFV2PlusClient._argsToBytes(ExtraArgsV1({nativePayment: true})).
    function requestRandomWordsInNative(
        uint32 callbackGasLimit,
        uint16 requestConfirmations,
        uint32 numWords,
        bytes calldata extraArgs
    ) external payable returns (uint256 requestId);
}
