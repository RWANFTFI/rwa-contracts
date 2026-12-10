// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibTypes} from "../libraries/LibTypes.sol";
import {INFT} from "../../interfaces/INFT.sol";

/// @title UpgradeInit_NftBaseUrl
/// @notice Points the metadata of the regular, ambassador, gift and voucher NFTs to api.rwanftfi.com.
/// @dev Run via diamondCut with no cuts: the NFTs accept setBaseURL only from the diamond. Skips an NFT contract
/// the diamond does not have. Idempotent.
contract UpgradeInit_NftBaseUrl {
    /// @notice The metadata root; each NFT gets it with its own name appended.
    string public constant BASE = "https://api.rwanftfi.com/v1/nft/info-blockchain/";

    /// @notice Sets the base URL of every NFT contract of this diamond.
    function init() external {
        LibTypes.Contracts storage c = LibDiamond.diamondStorage().contracts;
        _set(address(c.regularContract), "Base");
        _set(address(c.ambContract), "Ambassador");
        _set(address(c.giftContract), "Gift");
        _set(address(c.voucherContract), "Voucher");
    }

    function _set(address nft, string memory name) private {
        if (nft != address(0)) INFT(nft).setBaseURL(string.concat(BASE, name));
    }
}
