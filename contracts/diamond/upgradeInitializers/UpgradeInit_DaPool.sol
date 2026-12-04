// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {LibEvents} from "../libraries/LibEvents.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {ITokenReserve} from "../../interfaces/ITokenReserve.sol";

/// @title IDaPoolContracts
/// @notice The TokenReserveV2 getter used to check that a new pool belongs to this diamond.
interface IDaPoolContracts {
    /// @notice Returns the payment token, the diamond and the DA node the pool was initialized with.
    function contracts() external view returns (address payment, address diamond, address node);
}

/// @title UpgradeInit_DaPool
/// @notice Replaces the current TokenReserveV2 with a new one, run via diamondCut with no cuts. Intended for test
/// networks only.
/// @dev The new pool must be initialized with this diamond and its node; the old pool keeps its DA state.
contract UpgradeInit_DaPool {
    /// @notice Points the diamond to `newPool` and emits AddressUpdated(TOKEN_RESERVE).
    /// @param expectedOwner Current diamond owner (layout guard)
    /// @param oldPool The current TokenReserve
    /// @param newPool The new TokenReserveV2 proxy
    function init(address expectedOwner, address oldPool, address newPool) external {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        require(ds.contractOwner == expectedOwner, "Layout error");
        require(address(ds.contracts.tokenReserve) == oldPool, "Not the current TokenReserve");
        require(newPool != oldPool && newPool.code.length > 0, "No new TokenReserve");
        (, address diamond, address node) = IDaPoolContracts(newPool).contracts();
        require(diamond == address(this) && node == ds.additionalContracts[LibConstants.DA_NODE_CONTRACT], "TokenReserve of another diamond");
        ds.contracts.tokenReserve = ITokenReserve(newPool);
        emit LibEvents.AddressUpdated(LibTypes.AddressKind.TOKEN_RESERVE, 0, newPool);
    }
}
