import { artifacts, ethers } from "hardhat";

/// The views of TokenReserveV2 that live in a separate contract and are called on the address of TokenReserveV2
/// (contracts/TokenReserveV2Reader.sol)
export const DA_READER = "TokenReserveV2Reader";

/// One ABI for the address of TokenReserveV2: its own functions, events and errors and the views of the reader.
/// `name`: the contract behind the address, TokenReserveV2 or its test harness.
export async function poolAbi(name = "TokenReserveV2") {
  return [...(await artifacts.readArtifact(name)).abi, ...(await artifacts.readArtifact(DA_READER)).abi];
}

/// TokenReserveV2 at the address with the merged ABI: every function is called the same way, wherever it lives
export async function poolAt(address: string, signer?: any, name = "TokenReserveV2"): Promise<any> {
  return ethers.getContractAt(await poolAbi(name), address, signer);
}
