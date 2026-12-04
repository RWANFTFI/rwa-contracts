// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev Test-only. NEVER deploy. An NFT receiver that calls back into a target from onERC721Received
/// (bug bounty #14, #17: reentrancy through the safeMint callback).
contract ReentrantReceiver {
    address public target;
    uint256 public reenterValue;
    bytes public reenterData;

    receive() external payable {}

    /// Call made from the next onERC721Received; empty data turns it off
    function setReenter(address newTarget, uint256 value, bytes calldata data) external {
        target = newTarget;
        reenterValue = value;
        reenterData = data;
    }

    /// Arbitrary call on behalf of this contract, reverts with the callee's reason
    function exec(address to, uint256 value, bytes calldata data) external payable returns (bytes memory) {
        return _call(to, value, data);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4) {
        if (reenterData.length > 0) _call(target, reenterValue, reenterData);
        return this.onERC721Received.selector;
    }

    function _call(address to, uint256 value, bytes memory data) private returns (bytes memory result) {
        bool success;
        (success, result) = to.call{value: value}(data);
        if (!success) {
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
    }
}
