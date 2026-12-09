// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev Test-only. NEVER deploy. A holder that rejects BNB: no receive and no fallback.
contract RejectingHolder {
    /// Arbitrary call on behalf of this contract, reverts with the callee's reason
    function exec(address to, bytes calldata data) external returns (bytes memory result) {
        bool success;
        (success, result) = to.call(data);
        if (!success) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }
}
