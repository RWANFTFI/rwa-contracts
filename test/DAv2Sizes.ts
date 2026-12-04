import { expect } from "chai";
import { artifacts } from "hardhat";
import { DA_LIBRARIES } from "./utils/daLibraries";
import { DA_READER } from "../scripts/helpers/daPool";

// The EVM size limit (EIP-170) for TokenReserveV2, its libraries, its reader and the node

const LIMIT = 24_576;

describe("DA v2: contract sizes", function () {
  for (const name of ["TokenReserveV2", ...DA_LIBRARIES, DA_READER, "DepositTRv2"])
    it(`${name} fits the EVM limit`, async function () {
      const size = ((await artifacts.readArtifact(name)).deployedBytecode.length - 2) / 2;
      console.log(`      ${name}: ${size} bytes, ${LIMIT - size} left`);
      expect(size).lte(LIMIT);
    });
});
