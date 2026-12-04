import { loadFixture, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { ethers, upgrades } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { NodeSource } from "./utils/testTypes";

// DA v2 node, DepositTRv2: money counts only when it comes in through `deposit`, from
// the one caller of its source; regular pours by the backend within the percent, the interval and 20% of the pool
// money; the admin panel sets the percent and the interval; the holder pours any amount of the counted money; a plain
// transfer lies on the node, nothing spends it; no withdrawal

const DAY = 24 * 60 * 60;

describe("DA v2: node", function () {
  async function nodeFixture() {
    const f = await deployFixture();
    const { usdt, view, testing, holder } = f;
    const pool = await ethers.deployContract("PoolMock", [usdt, parseEther("1000000")]);
    // the diamond names the pool, the node follows it
    await testing.setContracts({ ...(await view.getContracts()).toObject(), tokenReserve: await pool.getAddress() });
    const node = f.daNode;
    /// the multisig tops the node up: counted money
    const fund = async (amount: bigint) => {
      await usdt.mint(holder, amount);
      await usdt.connect(holder).approve(node, amount);
      return node.connect(holder).deposit(amount, NodeSource.HOLDER);
    };
    return { ...f, pool, node, fund };
  }

  it("Behind a proxy: initialized once, the implementation cannot be initialized, an upgrade keeps the state", async function () {
    const { usdt, node, marketing, admin, fund } = await loadFixture(nodeFixture);
    expect([await node.percent(), await node.interval(), await node.payment(), await node.diamond()]).deep.eq([
      30n,
      BigInt(DAY),
      await usdt.getAddress(),
      await marketing.getAddress(),
    ]);
    await expect(node.initialize(marketing, usdt, 30, DAY)).revertedWithCustomError(node, "InvalidInitialization");
    const implementation = await ethers.getContractAt("DepositTRv2", await upgrades.erc1967.getImplementationAddress(await node.getAddress()));
    await expect(implementation.initialize(marketing, usdt, 30, DAY)).revertedWithCustomError(node, "InvalidInitialization");
    // the rules of the node are constants of the code: a new implementation is the way to change them
    await node.connect(admin).setPercent(500);
    await fund(parseEther("1000"));
    await usdt.mint(node, parseEther("200"));
    await upgrades.upgradeProxy(await node.getAddress(), await ethers.getContractFactory("DepositTRv2"), { redeployImplementation: "always" });
    expect([await node.percent(), await node.accounted(), await node.unaccounted(), await usdt.balanceOf(node)]).deep.eq([
      500n,
      parseEther("1000"),
      parseEther("200"),
      parseEther("1200"),
    ]);
  });

  it("A regular pour takes the percent of the counted money", async function () {
    const { usdt, pool, node, service, fund } = await loadFixture(nodeFixture);
    await fund(parseEther("1000"));
    const tx = await node.connect(service).pour();
    await expect(tx).emit(node, "Poured").withArgs(parseEther("30"), parseEther("1000"), parseEther("1000000"), false);
    await expect(tx).changeTokenBalances(usdt, [node, pool], [-parseEther("30"), parseEther("30")]);
    expect(await pool.liquidity()).eq(parseEther("1000030"));
    expect(await node.accounted()).eq(parseEther("970"));
  });

  it("A regular pour adds at most 20% of the pool money", async function () {
    const { usdt, node, admin, service, fund } = await loadFixture(nodeFixture);
    await node.connect(admin).setPercent(1000);
    await fund(parseEther("5000000"));
    await expect(node.connect(service).pour())
      .emit(node, "Poured")
      .withArgs(parseEther("200000"), parseEther("5000000"), parseEther("1000000"), true);
    expect([await usdt.balanceOf(node), await node.accounted()]).deep.eq([parseEther("4800000"), parseEther("4800000")]);
  });

  it("Once in the interval", async function () {
    const { node, admin, service, fund } = await loadFixture(nodeFixture);
    await fund(parseEther("1000"));
    await node.connect(admin).setInterval(7 * DAY);
    await node.connect(service).pour();
    const next = (await node.lastPour()) + BigInt(7 * DAY);
    await time.setNextBlockTimestamp(next - 1n);
    await expect(node.connect(service).pour()).revertedWithCustomError(node, "EarlyToPour").withArgs(next);
    await time.setNextBlockTimestamp(next);
    await node.connect(service).pour();
  });

  it("Nothing to pour: an empty node, a node with uncounted money only, an empty pool", async function () {
    const { usdt, view, testing, node, service, fund } = await loadFixture(nodeFixture);
    await expect(node.connect(service).pour()).revertedWithCustomError(node, "NothingToPour");
    await usdt.mint(node, parseEther("1000"));
    await expect(node.connect(service).pour()).revertedWithCustomError(node, "NothingToPour");
    await fund(parseEther("1000"));
    const empty = await ethers.deployContract("PoolMock", [usdt, 0]);
    await testing.setContracts({ ...(await view.getContracts()).toObject(), tokenReserve: await empty.getAddress() });
    await expect(node.connect(service).pour()).revertedWithCustomError(node, "NothingToPour");
  });

  it("The admin panel sets the percent 3-100% and the interval 1-30 days", async function () {
    const { node, admin, service } = await loadFixture(nodeFixture);
    await expect(node.connect(admin).setPercent(29)).revertedWithCustomError(node, "OutOfRange").withArgs(29, 30, 1000);
    await expect(node.connect(admin).setPercent(1001)).revertedWithCustomError(node, "OutOfRange").withArgs(1001, 30, 1000);
    await expect(node.connect(admin).setInterval(DAY - 1)).revertedWithCustomError(node, "OutOfRange").withArgs(DAY - 1, DAY, 30 * DAY);
    await expect(node.connect(admin).setInterval(30 * DAY + 1)).revertedWithCustomError(node, "OutOfRange").withArgs(30 * DAY + 1, DAY, 30 * DAY);
    await expect(node.connect(admin).setPercent(1000)).emit(node, "PercentSet").withArgs(1000);
    await expect(node.connect(admin).setInterval(30 * DAY)).emit(node, "IntervalSet").withArgs(30 * DAY);

    await expect(node.connect(service).setPercent(500)).revertedWithCustomError(node, "MissingRole");
    await expect(node.connect(admin).pour()).revertedWithCustomError(node, "MissingRole");
  });

  it("The holder pours any amount of the counted money, past the cap and the interval", async function () {
    const { pool, node, holder, service, admin, fund } = await loadFixture(nodeFixture);
    await fund(parseEther("5000000"));
    await node.connect(service).pour();
    await expect(node.connect(holder).pourByHolder(parseEther("3000000"))).emit(node, "PouredByHolder").withArgs(parseEther("3000000"));
    expect(await pool.liquidity()).eq(parseEther("1000000") + parseEther("150000") + parseEther("3000000"));
    const left = await node.accounted();
    expect(left).eq(parseEther("5000000") - parseEther("150000") - parseEther("3000000"));
    await expect(node.connect(holder).pourByHolder(left + 1n)).revertedWithCustomError(node, "OverAccounted").withArgs(left + 1n, left);
    await node.connect(holder).pourByHolder(left);
    await expect(node.connect(admin).pourByHolder(1)).revertedWithCustomError(node, "OnlyHolder");
    await expect(node.connect(holder).pourByHolder(0)).revertedWithCustomError(node, "NothingToPour");
  });

  it("A plain transfer lies on the node: no pour spends it, `unaccounted` shows it", async function () {
    const { usdt, pool, node, holder, service, fund } = await loadFixture(nodeFixture);
    await fund(parseEther("1000"));
    await usdt.mint(node, parseEther("500")); // somebody's plain transfer, dirty money for one
    expect([await node.accounted(), await node.unaccounted()]).deep.eq([parseEther("1000"), parseEther("500")]);

    // the percent counts from the counted money only
    await expect(node.connect(service).pour()).emit(node, "Poured").withArgs(parseEther("30"), parseEther("1000"), parseEther("1000000"), false);
    await node.connect(holder).pourByHolder(parseEther("970"));
    expect(await pool.liquidity()).eq(parseEther("1001000"));
    await expect(node.connect(holder).pourByHolder(1)).revertedWithCustomError(node, "OverAccounted").withArgs(1, 0);
    await time.increase(DAY);
    await expect(node.connect(service).pour()).revertedWithCustomError(node, "NothingToPour");
    expect([await usdt.balanceOf(node), await node.accounted(), await node.unaccounted()]).deep.eq([parseEther("500"), 0n, parseEther("500")]);
  });

  it("The way in: each source only from its caller, the money taken by transferFrom and counted", async function () {
    const { usdt, pool, node, holder, admin, fund } = await loadFixture(nodeFixture);
    const tx = await fund(parseEther("100"));
    await expect(tx).emit(node, "Deposited").withArgs(NodeSource.HOLDER, await holder.getAddress(), parseEther("100"), parseEther("100"));
    await expect(tx).changeTokenBalances(usdt, [holder, node], [-parseEther("100"), parseEther("100")]);

    await usdt.mint(holder, parseEther("100"));
    await usdt.connect(holder).approve(node, parseEther("100"));
    for (const source of [NodeSource.TRANCHE, NodeSource.REQUEST_PAYMENT, NodeSource.LOAN_FEE, NodeSource.SALE_OVER_LIMIT, NodeSource.UNCLAIMED])
      await expect(node.connect(holder).deposit(1, source)).revertedWithCustomError(node, "WrongSource").withArgs(await holder.getAddress(), source);
    await expect(node.connect(admin).deposit(1, NodeSource.HOLDER)).revertedWithCustomError(node, "WrongSource").withArgs(await admin.getAddress(), NodeSource.HOLDER);
    await expect(node.connect(holder).deposit(0, NodeSource.HOLDER)).revertedWithCustomError(node, "ZeroDeposit");

    // the pool the diamond names: its three sources only (the real pool sends them in test/DAv2TokenReserveDiamond.ts)
    const poolSigner = await ethers.getImpersonatedSigner(await pool.getAddress());
    await setBalance(await pool.getAddress(), parseEther("1"));
    await usdt.mint(pool, parseEther("30"));
    await usdt.connect(poolSigner).approve(node, parseEther("30"));
    for (const source of [NodeSource.LOAN_FEE, NodeSource.SALE_OVER_LIMIT, NodeSource.UNCLAIMED])
      await expect(node.connect(poolSigner).deposit(parseEther("10"), source)).emit(node, "Deposited").withArgs(source, await pool.getAddress(), parseEther("10"), anyValue);
    for (const source of [NodeSource.TRANCHE, NodeSource.REQUEST_PAYMENT, NodeSource.HOLDER])
      await expect(node.connect(poolSigner).deposit(1, source)).revertedWithCustomError(node, "WrongSource");
    expect([await node.accounted(), await node.unaccounted()]).deep.eq([parseEther("130"), 0n]);
  });

  it("No way out but the pool", async function () {
    const { node } = await loadFixture(nodeFixture);
    const writes = node.interface.fragments
      .filter((f: any) => f.type === "function" && !(f as any).constant && (f as any).stateMutability !== "view" && (f as any).stateMutability !== "pure")
      .map((f: any) => (f as any).name)
      .sort();
    // `initialize` runs once, at the deploy; `deposit` only takes money in. The node is behind a proxy: this list holds
    // for this implementation, a new one comes only by an upgrade (on mainnet through DAO)
    expect(writes).deep.eq(["deposit", "initialize", "pour", "pourByHolder", "setInterval", "setPercent"]);
  });
});

describe("DA v2: tranche of the pool accounting to the node", function () {
  it("The holder sends a tranche to the node only, at most the accounting; the node counts it", async function () {
    const { usdt, payment, adminFacet, view, daNode, holder, admin } = await loadFixture(deployFixture);
    expect(await view.getAdditionalContract("DA_NODE")).eq(await daNode.getAddress());
    await usdt.connect(admin).approve(payment, parseEther("1000"));
    await usdt.mint(admin, parseEther("1000"));
    await payment.connect(admin).depositToTokenReserve(parseEther("1000"));
    const accounting = await view.getTokenReserveBalance();

    const tx = await adminFacet.connect(holder).trancheToNode(parseEther("400"));
    await expect(tx).emit(adminFacet, "TokenReserveTranche").withArgs(await daNode.getAddress(), parseEther("400"));
    await expect(tx).emit(daNode, "Deposited").withArgs(NodeSource.TRANCHE, await view.getAddress(), parseEther("400"), parseEther("400"));
    await expect(tx).changeTokenBalances(usdt, [payment, daNode], [-parseEther("400"), parseEther("400")]);
    expect(await view.getTokenReserveBalance()).eq(accounting - parseEther("400"));
    expect(await daNode.accounted()).eq(parseEther("400"));
    expect(await usdt.allowance(payment, daNode)).eq(0);

    await expect(adminFacet.connect(holder).trancheToNode(accounting - parseEther("400") + 1n))
      .revertedWithCustomError(adminFacet, "NotEnoughBalance");
    await expect(adminFacet.connect(holder).trancheToNode(0)).revertedWithCustomError(adminFacet, "ZeroValue");
    await expect(adminFacet.connect(admin).trancheToNode(1)).revertedWithCustomError(adminFacet, "AccessRestricted");
  });
});
