// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDiamond} from "./libraries/LibDiamond.sol";
import {LibTreeStorage} from "./storage/LibTreeStorage.sol";
import {LibResolverStorage} from "./storage/LibResolverStorage.sol";
import {LibParametersStorage} from "./storage/LibParametersStorage.sol";
import {LibMarketingStorage} from "./storage/LibMarketingStorage.sol";
import {LibFarmingStorage} from "./storage/LibFarmingStorage.sol";
import {LibMembershipStorage} from "./storage/LibMembershipStorage.sol";
import {LibFinProStorage} from "./storage/LibFinProStorage.sol";
import {LibAmlStorage} from "./storage/LibAmlStorage.sol";
import {LibRequestStorage} from "./storage/LibRequestStorage.sol";
import {LibRaffleStorage} from "./storage/LibRaffleStorage.sol";
import {LibDaStorage} from "../tokenreserve/LibDaStorage.sol";

/// @title StorageLayoutProbe
/// @notice Compile-only probe. NEVER deploy this contract.
/// @dev Makes solc emit each diamond storage struct's layout (fixed slots, not state variables), so a layout check
/// confirms upgrades only append fields. Slots are relative per struct; add one variable per new struct.
contract StorageLayoutProbe {
    LibDiamond.DiamondStorage internal diamond;
    LibTreeStorage.TreeStorage internal tree;
    LibResolverStorage.ResolverStorage internal resolver;
    LibParametersStorage.ParametersStorage internal parameters;
    LibMarketingStorage.MarketingStorage internal marketing;
    LibFarmingStorage.FarmingStorage internal farming;
    LibMembershipStorage.MembershipStorage internal membership; // NFT term
    LibFinProStorage.FinProStorage internal finPro; // FinPro ledger, consent, products
    LibAmlStorage.AmlStorage internal aml; // check packages: CheckerAML, paid purchases
    LibRequestStorage.RequestStorage internal request; // paid DAO requests
    LibRaffleStorage.RaffleStorage internal raffle; // Gift NFT and voucher raffles
    LibDaStorage.TokenReserveV2Storage internal tokenReserveV2; // not the diamond: TokenReserveV2 in its ERC-7201 slot
}
