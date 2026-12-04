import { ethers, upgrades } from "hardhat";
import { DA_READER, poolAbi } from "../../scripts/helpers/daPool";

/// External libraries of TokenReserveV2: the contract and its test harness
/// are deployed linked with them; a proxy needs `unsafeAllowLinkedLibraries: true`
export const DA_LIBRARIES = ["LibDaSubscription", "LibDaBatch"];

/// The set of one implementation: the libraries it is linked with and the reader its fallback passes the views to.
/// The factory has the merged ABI, so the deployed contract answers the views of the reader too.
async function linkedSet(name: "TokenReserveV2" | "TokenReserveV2Harness") {
  const libraries: Record<string, string> = {};
  for (const lib of DA_LIBRARIES) libraries[lib] = await (await ethers.deployContract(lib)).getAddress();
  const linked = await ethers.getContractFactory(name, { libraries });
  const reader = await (await ethers.deployContract(DA_READER)).getAddress();
  const factory = new ethers.ContractFactory(await poolAbi(name), linked.bytecode, linked.runner);
  return { factory, reader };
}

/// TokenReserveV2 behind a proxy, not initialized yet
export async function deployPoolProxy(): Promise<any> {
  const { factory, reader } = await linkedSet("TokenReserveV2");
  return upgrades.deployProxy(factory, [], { initializer: false, unsafeAllowLinkedLibraries: true, constructorArgs: [reader] });
}

/// the test harness of TokenReserveV2 (contracts/test/TokenReserveV2Harness.sol), not behind a proxy
export async function deployHarness(): Promise<any> {
  const { factory, reader } = await linkedSet("TokenReserveV2Harness");
  return factory.deploy(reader);
}
