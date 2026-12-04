// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IFinProductDeposit} from "../interfaces/IFinProduct.sol";

/// Test only: a FinPro product that calls the diamond back from `depositFromDiamond` (docs/DAv2-plan.md, 7.12) and
/// passes its revert on
contract ReenteringFinProduct is IFinProductDeposit {
    address public immutable diamond;

    constructor(address diamond_) {
        diamond = diamond_;
    }

    function depositFromDiamond(uint64, uint256, uint256, address) external returns (uint256) {
        (bool ok, bytes memory data) = diamond.call(
            abi.encodeWithSignature(
                "depositToFinPro(uint32,uint256,uint256,address,uint256,bytes)",
                uint32(0),
                uint256(0),
                uint256(1),
                address(0),
                uint256(0),
                ""
            )
        );
        if (!ok) {
            assembly {
                revert(add(data, 32), mload(data))
            }
        }
        return 0;
    }
}
