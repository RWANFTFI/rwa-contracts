import { expect } from "chai";
import fs from "fs";
import path from "path";
import { artifacts } from "hardhat";
import { ROLE_NAMES } from "../utils/roles";

// utils/roles.ts against the contracts: every *_ROLE getter of a contract that reads roles from AdminContract is on
// the list, every role of the list is a getter of some contract, every role constant is keccak256 of its own name

// contracts whose roles are not those of AdminContract
const NOT_ADMIN_CONTRACT: Record<string, string> = {
  "contracts/USDT.sol:USDT": "own AccessControl, the mock USDT",
  "contracts/Staking.sol:Staking": "own AccessControl",
  "contracts/utility/DepositOracle.sol:DepositOracle": "not used, no contract reads it",
};

async function roleGetters(): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(); // role -> contracts with its getter
  for (const fqn of await artifacts.getAllFullyQualifiedNames()) {
    if (!fqn.startsWith("contracts/") || fqn.startsWith("contracts/test/") || fqn in NOT_ADMIN_CONTRACT) continue;
    const { abi, contractName } = await artifacts.readArtifact(fqn);
    for (const f of abi) {
      if (f.type !== "function" || !f.name?.endsWith("_ROLE") || f.inputs.length !== 0) continue;
      found.set(f.name, [...(found.get(f.name) ?? []), contractName]);
    }
  }
  return found;
}

function solidityFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? solidityFiles(p) : e.name.endsWith(".sol") ? [p] : [];
  });
}

describe("Roles: utils/roles.ts", function () {
  it("lists every role of the contracts", async function () {
    const missing = [...(await roleGetters())].filter(([name]) => !(ROLE_NAMES as string[]).includes(name));
    expect(missing.map(([name, where]) => `${name} (${where.join(", ")})`)).to.deep.equal([]);
  });

  it("lists no role the contracts lack", async function () {
    const found = await roleGetters();
    expect(ROLE_NAMES.filter((name) => !found.has(name))).to.deep.equal([]);
  });

  it("every role constant is keccak256 of its name", function () {
    const wrong: string[] = [];
    const root = path.join(__dirname, "..", "contracts");
    for (const file of solidityFiles(root)) {
      const source = fs.readFileSync(file, "utf8");
      for (const m of source.matchAll(/bytes32\s+(?:public\s+|internal\s+|private\s+)?constant\s+([A-Z0-9_]+_ROLE)\s*=\s*([^;]+);/g)) {
        if (m[2].replace(/\s+/g, "") !== `keccak256("${m[1]}")`) wrong.push(`${path.relative(root, file)}: ${m[1]} = ${m[2]}`);
      }
    }
    expect(wrong).to.deep.equal([]);
  });
});
