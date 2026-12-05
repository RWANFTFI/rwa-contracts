// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {LibParametersLogic} from "../libraries/LibParametersLogic.sol";
import {LibResolverLogic} from "../libraries/LibResolverLogic.sol";
import {ITokenReserve} from "../../interfaces/ITokenReserve.sol";
import {IDaPoolContracts} from "./UpgradeInit_DaPool.sol";
import {SafeERC20, IERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title IDaNodeDiamond
/// @notice The DepositTRv2 getter used to check that the node belongs to this diamond.
interface IDaNodeDiamond {
    /// @notice Returns the diamond the node was initialized with.
    function diamond() external view returns (address);
}

/// @title UpgradeInit_DAv2
/// @notice DA v2 upgrade initializer, run once via diamondCut: migrates parameters to the key store, sets DA
/// parameters and ranges, NFT upper bounds, legacy level prices, the DA node and the new TokenReserve.
/// @dev Revokes the old TokenReserve's USDT allowance; the new one needs none (it takes money only from the node).
contract UpgradeInit_DAv2 {
    using SafeERC20 for IERC20;

    /// @notice Runs the DA v2 upgrade on this diamond.
    /// @dev Reverts if the diamond owner or DAO differ from the expected ones (layout guard), or if the pool and the node
    /// were not initialized with this diamond, its payment token and this node.
    /// @param expectedOwner Current diamond owner
    /// @param expectedDao Current DAO address
    /// @param priceMax NFT price upper bounds, levels 1..10
    /// @param limitMax NFT income limit upper bounds, levels 1..10
    /// @param node DA v2 node (DepositTRv2)
    /// @param tokenReserve New TokenReserveV2 proxy, initialized with this diamond and the node
    function init(
        address expectedOwner,
        address expectedDao,
        uint256[10] calldata priceMax,
        uint256[10] calldata limitMax,
        address node,
        address tokenReserve
    ) external {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        require(ds.contractOwner == expectedOwner && ds.contracts.dao == expectedDao, "Layout error");
        require(node != address(0), "No node");
        require(tokenReserve != address(0), "No TokenReserve");
        (address payment, address poolDiamond, address poolNode) = IDaPoolContracts(tokenReserve).contracts();
        require(
            poolDiamond == address(this) && poolNode == node && payment == address(ds.contracts.paymentToken),
            "TokenReserve of another diamond"
        );
        require(IDaNodeDiamond(node).diamond() == address(this), "Node of another diamond");
        ds.additionalContracts[LibConstants.DA_NODE_CONTRACT] = node;
        address oldTokenReserve = address(ds.contracts.tokenReserve);
        if (oldTokenReserve != address(0)) ds.contracts.paymentToken.forceApprove(oldTokenReserve, 0);
        ds.contracts.tokenReserve = ITokenReserve(tokenReserve);
        LibParametersLogic.migrate();
        LibParametersLogic.initDa();
        LibParametersLogic.setNftUpperBounds(priceMax, limitMax);
        LibResolverLogic.initDaLegacyPrices();
    }
}
