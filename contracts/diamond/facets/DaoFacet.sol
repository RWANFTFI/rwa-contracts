// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Modifiers} from "../libraries/Modifiers.sol";
import {LibMarketingLogic} from "../libraries/LibMarketingLogic.sol";
import {LibEvents} from "../libraries/LibEvents.sol";
import {LibSignatureLogic} from "../libraries/LibSignatureLogic.sol";
import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibErrors} from "../libraries/LibErrors.sol";

/// @title DaoFacet
/// @notice DAO calls about accounts and the diamond; DAO parameters are in ParametersFacet.
contract DaoFacet is Modifiers {
    /// @notice Sets the DAO contract.
    /// @dev Reverts for the zero address.
    function setDAO(address newDAO) external onlyDAO {
        if (newDAO == address(0)) revert LibErrors.ZeroAddress();
        LibDiamond.diamondStorage().contracts.dao = newDAO;
        emit LibEvents.NewDAO(newDAO);
    }

    /// @notice Bans or unbans an account.
    /// @dev Reverts for an address without an account.
    /// @param status True to ban
    function setBanStatus(address user, bool status) external onlyDAO {
        LibMarketingLogic.setBanStatus(user, status);
    }

    /// @notice Sets the personal depth of the tree distribution for an account.
    /// @dev Stored by account id, so a wallet change or a business sale keeps it.
    /// @param levels 1-22 replaces the NFT depth, 0 goes back to it
    function setUserEarnLevels(address user, uint8 levels) external onlyDAO {
        LibMarketingLogic.setUserEarnLevels(user, levels);
    }

    /// @notice Moves the account of `oldOwner` to `newOwner`, with its NFT and its TokenReserve wallet.
    /// @dev Reverts if `newOwner` already has an account.
    function changeWallet(address newOwner, address oldOwner) external onlyDAO nonReentrant {
        LibMarketingLogic.changeWallet(newOwner, oldOwner);
    }

    /// @notice Turns the backend signature check on or off.
    /// @dev While off, every backend-signed action runs without any signature check.
    /// @param status True to check signatures
    function signatureVerifyStatus(bool status) external onlyDAO {
        LibSignatureLogic.signatureVerifyStatus(status);
    }
}
