// SPDX-License-Identifier: MIT
// Compatible with OpenZeppelin Contracts ^5.0.0
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title USDT
/// @notice Freely mintable ERC-20 standing in for USDT; test networks only.
contract USDT is ERC20, ERC20Burnable, AccessControl {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");

    constructor(address defaultAdmin, address minter)
        ERC20("$USDT", "Tether USD")
    {
        _grantRole(DEFAULT_ADMIN_ROLE, defaultAdmin);
        _grantRole(MINTER_ROLE, minter);
    }

    /// @notice Mints `amount` to `to`; open to anyone.
    function mint(address to, uint256 amount) public {
        _mint(to, amount);
    }

    /// @notice Mints `amounts[i]` to `users[i]`; open to anyone.
    function massMint(address[] calldata users, uint256[] calldata amounts) public {
        for (uint256 i; i<users.length; i++) {
            _mint(users[i], amounts[i]);
        }
    }

    /// @notice Returns 18.
    function decimals() public view override returns (uint8) {
        return 18;
    }
}