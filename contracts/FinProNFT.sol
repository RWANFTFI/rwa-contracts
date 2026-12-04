// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @title FinProNFT
/// @notice Soulbound ERC-721 of FinPro positions; holders cannot transfer or approve.
/// @dev The owner (the FinPro contract that deploys it) mints, burns and moves tokens.
contract FinProNFT is ERC721, Ownable {
    using Strings for uint256;
    uint256 private _nextTokenId;
    string private baseURL;

    error Soulbound();
    error WrongOwner();

    constructor(string memory name, string memory symbol, string memory baseUrl) ERC721(name, symbol) Ownable(msg.sender) {
        baseURL = baseUrl;
    }

    /// @notice Returns `<baseURL>/finpro/<this contract>/<tokenId>/metadata.json`.
    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        string memory metadataURI = string(abi.encodePacked(baseURL, "/finpro/", Strings.toHexString(address(this)), "/", tokenId.toString(), "/metadata.json"));
        return metadataURI;
    }

    /// @notice Mints the next token id to `to`; ids start at 0.
    function mint(address to) external onlyOwner returns (uint256 tokenId) {
        tokenId = _nextTokenId++;
        _mint(to, tokenId);
    }

    /// @notice Burns a token.
    function burn(uint256 tokenId) external onlyOwner {
        _burn(tokenId);
    }

    /// @notice Moves a token from `from` to `to`, bypassing the soulbound lock.
    function forceTransfer(address from, address to, uint256 tokenId) external onlyOwner {
        if (ownerOf(tokenId) != from) revert WrongOwner();
        _transfer(from, to, tokenId);
    }

    /// @notice Sets the base URL of the metadata.
    function setBaseURL(string memory _newBaseURL) external onlyOwner {
        baseURL = _newBaseURL;
    }

    /// @notice Always reverts: the token is soulbound.
    function transferFrom(address, address, uint256) public pure override {
        revert Soulbound();
    }

    /// @notice Always reverts: the token is soulbound.
    function safeTransferFrom(address, address, uint256, bytes memory) public pure override {
        revert Soulbound();
    }

    /// @notice Always reverts: the token is soulbound.
    function approve(address, uint256) public pure override {
        revert Soulbound();
    }

    /// @notice Always reverts: the token is soulbound.
    function setApprovalForAll(address, bool) public pure override {
        revert Soulbound();
    }
}
