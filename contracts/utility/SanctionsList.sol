// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

 
/// @title SanctionsList
/// @notice Mock sanctions list that anyone may edit; test networks only.
contract SanctionsList {

  constructor(address[] memory users) {
    addToSanctionsList(users);
  }

  mapping(address => bool) private sanctionedAddresses;

  /// @notice Marks addresses as sanctioned.
  function addToSanctionsList(address[] memory newSanctions) public {
    for (uint256 i = 0; i < newSanctions.length; i++) {
      sanctionedAddresses[newSanctions[i]] = true;  
    }
  }

  /// @notice Clears the sanctioned mark of addresses.
  function removeFromSanctionsList(address[] memory removeSanctions) public {
    for (uint256 i = 0; i < removeSanctions.length; i++) {
      sanctionedAddresses[removeSanctions[i]] = false;  
    }
  }

  /// @notice Returns true if the address is sanctioned.
  function isSanctioned(address addr) public view returns (bool) {
    return sanctionedAddresses[addr] == true ;
  }

}