// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibParametersLogic} from "../libraries/LibParametersLogic.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {Modifiers} from "../libraries/Modifiers.sol";
import {LibConstants} from "../libraries/LibConstants.sol";

/// @title ParametersFacet
/// @notice NFT types and project parameters: admin and DAO setters with range checks, and getters.
contract ParametersFacet is Modifiers {
    /// @notice Adds a new Gift NFT level.
    /// @param gift Gift parameters; its level is ignored, the next free one is used
    /// @param ranges Allowed price and limit ranges
    function addGiftNFT(
        LibTypes.GiftNFT memory gift,
        LibTypes.RangesGift memory ranges
    ) external onlyRole(LibConstants.ADMIN_ROLE) {
        LibParametersLogic.addGiftNFT(gift, ranges);
    }

    /// @notice Changes price, limit or supply of a Gift NFT level within its ranges.
    /// @dev The limit has only a lower bound.
    /// @param level Gift NFT level
    function changeGiftNFT(
        uint32 level,
        LibTypes.GiftUpdate[] calldata updates
    ) external onlyRole(LibConstants.ADMIN_ROLE) {
        LibParametersLogic.changeGiftNFT(level, updates);
    }

    /// @notice Applies DAO parameter updates, each within its range.
    /// @dev Reverts if a value is out of its range or the percentage sums break after the updates.
    function applyParameterUpdates(LibTypes.ParameterUpdate[] calldata updates) external onlyDAO {
        LibParametersLogic.applyParameterUpdates(updates);
    }

    /// @notice Changes fields of a regular NFT level within their ranges.
    /// @param level Regular NFT level
    function changeNFT(uint256 level, LibTypes.NFTUpdate[] calldata updates) external onlyDAO {
        LibParametersLogic.changeNFT(level, updates);
    }

    /// @notice Closes or reopens a regular NFT level.
    /// @param level Regular NFT level
    /// @param isDisabled True to close the level
    function setDisabledStatus(uint32 level, bool isDisabled) external onlyDAO {
        LibParametersLogic.setDisabledStatus(level, isDisabled);
    }

    /// @notice Sets the farming periods of a regular NFT level.
    /// @dev 1-2 periods, each 50-500; the level must already have periods.
    /// @param level Regular NFT level
    function setFarmingPeriods(uint32 level, uint32[] memory periods) external onlyDAO {
        LibParametersLogic.setFarmingPeriods(level, periods);
    }

    /// @notice Sets the range the admin may set the txFee in.
    function setTxFeeRanges(uint256 min, uint256 max) external onlyDAO() {
        LibParametersLogic.setTxFeeRanges(min, max);
    }

    // -------- Getters --------
    /// @notice Returns the parameters of regular NFT level `level`.
    function getRegular(uint32 level) external view returns (LibTypes.NFT memory) {
        return LibParametersStorage.parametersStorage().regularTypes[level];
    }

    /// @notice Returns the current price of regular NFT level `level`.
    function getRegularPrice(uint32 level) external view returns (uint256) {
        return LibParametersStorage.parametersStorage().regularTypes[level].price;
    }

    /// @notice Returns the parameters of Gift NFT level `level`.
    function getGift(uint32 level) external view returns (LibTypes.GiftNFT memory) {
        return LibParametersStorage.parametersStorage().giftTypes[level];
    }

    /// @notice Returns the matching bonus thresholds.
    function matchingThresholds() public view returns (uint80[3] memory) {
        return LibParametersLogic.matchingThresholds();
    }

    /// @notice Returns the split of an expired accumulative balance of a regular NFT: sponsor, company, Token Reserve.
    function accumulativeClaimDistribute() public view returns (uint16[3] memory) {
        return LibParametersLogic.accumulativeClaimDistribute();
    }

    /// @notice Returns the split of an expired accumulative balance of a Gift NFT: sponsor, company, Token Reserve.
    function accumulativeClaimDistributeGift() public view returns (uint16[3] memory) {
        return LibParametersLogic.accumulativeClaimDistributeGift();
    }

    /// @notice Returns the tree distribution shares per level, in DENOMINATOR units.
    function distribution() public view returns (uint8[22] memory) {
        return LibParametersLogic.distribution();
    }

    /// @notice Returns the auto sale periods.
    function autoSellPeriods() public view returns (uint24[4] memory) {
        return LibParametersLogic.autoSellPeriods();
    }

    /// @notice Returns the project parameters as one structure.
    function getParameters() external view returns (LibTypes.Parameters memory) {
        return LibParametersLogic.parameters();
    }

    /// @notice Returns the fee on income accruals (Fee).
    function getFee() external view returns (uint256) {
        return LibParametersStorage.parametersStorage().values[LibTypes.ParameterField.Fee][0];
    }

    /// @notice Returns the DA loan fee.
    function getLoanFee() external view returns (uint256) {
        return LibParametersStorage.parametersStorage().values[LibTypes.ParameterField.LoanFee][0];
    }

    /// @notice Returns the DA v2 parameters as one structure.
    function getDaParameters() external view returns (LibTypes.DaParameters memory) {
        return LibParametersLogic.daParameters();
    }

    /// @notice Returns one parameter by its key.
    /// @param index Value index; a single value has index 0
    function getParameter(LibTypes.ParameterField field, uint256 index) external view returns (uint256) {
        return LibParametersStorage.parametersStorage().values[field][index];
    }

    /// @notice Returns the DAO range of a parameter.
    function getParameterRange(
        LibTypes.ParameterField field,
        uint256 index
    ) external view returns (uint256 min, uint256 max) {
        LibParametersStorage.ParametersStorage storage ps = LibParametersStorage.parametersStorage();
        return (ps.minParamValues[field][index], ps.maxParamValues[field][index]);
    }
}
