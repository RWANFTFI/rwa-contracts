import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { artifacts, ethers } from "hardhat";
import { deployFixture } from "./utils/deployFixture";
import { DA_READER } from "../scripts/helpers/daPool";

// The reader of TokenReserveV2 (contracts/TokenReserveV2Reader.sol): the views that
// need nothing from the diamond live there and are called on the address of TokenReserveV2 through its fallback. The
// rules of the reader are checked on its artifact, the behaviour on the proxy of the fixture.

describe("DA v2: the reader of TokenReserveV2", function () {
  it("The reader has view functions only, no events, no errors, no storage", async function () {
    const artifact = await artifacts.readArtifact(DA_READER);
    const notViews = artifact.abi.filter((f: any) => f.type !== "function" || !["view", "pure"].includes(f.stateMutability));
    expect(notViews.map((f: any) => `${f.type} ${f.name ?? ""}`), "a function that may write, or not a function").deep.eq([]);
    const buildInfo = await artifacts.getBuildInfo(`${artifact.sourceName}:${DA_READER}`);
    const layout = (buildInfo!.output.contracts as any)[artifact.sourceName][DA_READER].storageLayout;
    expect(layout.storage, "state variables of the reader would lie over the storage of TokenReserveV2").deep.eq([]);
  });

  it("No function of the reader is hidden by a function of TokenReserveV2", async function () {
    const selectors = async (name: string) => {
      const out = new Map<string, string>();
      new ethers.Interface((await artifacts.readArtifact(name)).abi).forEachFunction((f) => out.set(f.selector, f.format()));
      return out;
    };
    const reader = await selectors(DA_READER);
    for (const name of ["TokenReserveV2", "TokenReserveV2Harness"]) {
      const own = await selectors(name);
      const hidden = [...reader].filter(([selector]) => own.has(selector)).map(([selector, f]) => `${f} / ${own.get(selector)}`);
      expect(hidden, `${name} answers these itself, the reader is never asked`).deep.eq([]);
    }
  });

  it("Every view of the reader answers on the address of TokenReserveV2", async function () {
    const { tokenReserve: pool, users } = await loadFixture(deployFixture);
    const reader = new ethers.Interface((await artifacts.readArtifact(DA_READER)).abi);
    const sample: Record<string, unknown> = { uint64: 1, uint256: 0, address: users[0].address };
    const called: string[] = [];
    for (const f of reader.fragments.filter((x): x is any => x.type === "function")) {
      await pool[f.format()](...f.inputs.map((i: any) => sample[i.type]));
      called.push(f.name);
    }
    expect(called.length).eq(reader.fragments.length);
    // the values are the pool's: the fixture started it with 1 USDT behind 1 DA
    expect([await pool.supply(), await pool.minted(), await pool.multiplier()]).deep.eq([10n ** 18n, 10n ** 18n, 300n]);
    expect((await pool.timing()).window).eq(90n);
    expect(await pool.loansOpen()).eq(true);
    // on its own address the reader reads its own empty storage
    const lone = await ethers.getContractAt(DA_READER, await pool.reader());
    expect([await lone.supply(), await lone.multiplier()]).deep.eq([0n, 0n]);
  });

  it("An unknown function, a call with money and a view sent as a transaction change nothing", async function () {
    const { tokenReserve: pool, users } = await loadFixture(deployFixture);
    const user = users[0];
    const address = await pool.getAddress();
    const state = async () => [await pool.liquidity(), await pool.supply(), await pool.minted(), await pool.held(), await pool.reserved(), await pool.debt()];
    const before = await state();
    await expect(user.sendTransaction({ to: address, data: "0xdeadbeef" })).reverted;
    await expect(user.sendTransaction({ to: address, value: 1n })).reverted;
    await expect(user.sendTransaction({ to: address, data: pool.interface.encodeFunctionData("supply"), value: 1n })).reverted;
    await (await user.sendTransaction({ to: address, data: pool.interface.encodeFunctionData("supply") })).wait();
    await (await user.sendTransaction({ to: address, data: pool.interface.encodeFunctionData("batchOf", [1, 0]) })).wait();
    expect(await state()).deep.eq(before);
  });
});
