import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import "@openzeppelin/hardhat-upgrades";
import "hardhat-contract-sizer";
import "hardhat-tracer";

const config: HardhatUserConfig = {
  // the compiler settings the contracts are deployed with
  solidity: {
    version: "0.8.28",
    settings: {
      viaIR: true,
      optimizer: {
        enabled: true,
        runs: 10,
      },
      metadata: {
        useLiteralContent: true,
      },
      outputSelection: {
        "*": {
          "*": [
            "abi",
            "evm.bytecode",
            "evm.deployedBytecode",
            "metadata",
            "devdoc",
            "userdoc",
            "storageLayout"
          ]
        }
      }
    },
  },
  contractSizer: {
    runOnCompile: true,
    // a contract over the EVM size limit fails the compile; the test harness of TokenReserveV2 (the pool plus the
    // reference model's world) is over it and is never deployed to a network
    strict: true,
    except: ["contracts/test/TokenReserveV2Harness.sol:"],
  },
  networks: {
    hardhat: {
      // only the test harness of TokenReserveV2 needs it: every other contract is held to the limit by the strict sizer
      allowUnlimitedContractSize: true,
      // forks of BSC need the hardfork history
      chains: {
        56: { hardforkHistory: { cancun: 0 } },
        97: { hardforkHistory: { cancun: 0 } },
      },
    },
    localhost: {
      url: "http://127.0.0.1:8545",
    },
  },
  mocha: {
    timeout: 100000000,
  },
};

export default config;
