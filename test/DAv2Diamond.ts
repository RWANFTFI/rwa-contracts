import { impersonateAccount, loadFixture, mine, setBalance, setStorageAt, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { NftField, ParameterField } from "./utils/testTypes";
import { splitSale } from "../scripts/sim/dav2/model";

// DA v2 on the diamond: the DA parameters with their DAO ranges, the rebuy threshold,
// the NFT price of the DA limit and the income limit on a DA sale

const DAY = 24 * 60 * 60;

async function withDao() {
  const f = await loadFixture(deployFixture);
  await impersonateAccount(await f.dao.getAddress());
  await setBalance(await f.dao.getAddress(), parseEther("1"));
  const daoSigner = await ethers.getSigner(await f.dao.getAddress());
  return { ...f, daoSigner };
}

describe("DA v2: diamond parameters", function () {
  it("DA parameters and the loan fee after the deploy", async function () {
    const { parameters } = await loadFixture(deployFixture);
    const da = await parameters.getDaParameters();
    expect(da.rebuyThreshold).eq(900);
    expect(da.saleLimitPercent).eq(100);
    expect(da.loanLtv).eq(800);
    expect(da.autoSellPercents).deep.eq([250n, 400n, 500n]);
    expect(da.claimDeadline).eq(120 * DAY);
    expect(da.manualMinLevel).eq(3);
    expect(da.autoMinLevel).eq(4);
    // the purchase 10% (DAO 10-20%); the sale fees: a manual sale 15%, the auto sale 20%
    expect([da.buyFee, da.sellFee, da.autoSellFee]).deep.eq([100n, 150n, 200n]);
    expect([...(await parameters.getParameterRange(ParameterField.BuyFee, 0))]).deep.eq([100n, 200n]);
    // the backend reads events only: the range comes with the DA v2 init
    const diamond = (await loadFixture(deployFixture)).dav2Init.attach(await parameters.getAddress()) as any;
    const [init] = await diamond.queryFilter(diamond.filters.DaParametersInitialized());
    expect(init.args.ranges.map((r: any) => [Number(r.field), r.index, r.min, r.max])).deep.include([ParameterField.BuyFee, 0n, 100n, 200n]);
    // the loan fee: 15% of the loan (DAO 5-25%), in the same event
    expect(await parameters.getLoanFee()).eq(150);
    expect([...(await parameters.getParameterRange(ParameterField.LoanFee, 0))]).deep.eq([50n, 250n]);
    expect(init.args.loanFee).eq(150n);
    expect(init.args.ranges.map((r: any) => [Number(r.field), r.index, r.min, r.max])).deep.include([ParameterField.LoanFee, 0n, 50n, 250n]);
  });

  it("DAO changes every DA parameter within its range only", async function () {
    const { parameters, daoSigner } = await withDao();
    const cases: [ParameterField, number, bigint, bigint][] = [
      [ParameterField.RebuyThreshold, 0, 300n, 1000n],
      [ParameterField.SaleLimitPercent, 0, 100n, 500n],
      [ParameterField.LoanLtv, 0, 700n, 800n],
      [ParameterField.LoanFee, 0, 50n, 250n],
      [ParameterField.AutoSellPercents, 0, 250n, 400n],
      [ParameterField.AutoSellPercents, 1, 400n, 600n],
      [ParameterField.AutoSellPercents, 2, 500n, 700n],
      [ParameterField.ClaimDeadline, 0, BigInt(120 * DAY), BigInt(365 * DAY)],
      [ParameterField.ManualMinLevel, 0, 1n, 10n],
      [ParameterField.AutoMinLevel, 0, 1n, 10n],
      [ParameterField.BuyFee, 0, 100n, 200n],
      [ParameterField.SellFee, 0, 100n, 200n],
      [ParameterField.AutoSellFee, 0, 200n, 250n],
    ];
    for (const [field, index, min, max] of cases) {
      const update = (value: bigint) => parameters.connect(daoSigner).applyParameterUpdates([{ field, index: BigInt(index), value }]);
      await update(min);
      await update(max);
      await expect(update(min - 1n), `field ${field} index ${index} below`)
        .revertedWithCustomError(parameters, "OutOfRange")
        .withArgs(min - 1n, min, max);
      await expect(update(max + 1n), `field ${field} index ${index} above`)
        .revertedWithCustomError(parameters, "OutOfRange")
        .withArgs(max + 1n, min, max);
    }
    const da = await parameters.getDaParameters();
    expect([da.rebuyThreshold, da.saleLimitPercent, da.loanLtv, da.claimDeadline, da.manualMinLevel, da.autoMinLevel])
      .deep.eq([1000n, 500n, 800n, BigInt(365 * DAY), 10n, 10n]);
    expect(da.autoSellPercents).deep.eq([400n, 600n, 700n]);
    expect([da.buyFee, da.sellFee, da.autoSellFee]).deep.eq([200n, 200n, 250n]);
    expect(await parameters.getLoanFee()).eq(250);
  });

  it("A single value cannot be written through another index", async function () {
    const { parameters, daoSigner } = await withDao();
    // the range of index 1 is 0..0: before the check this zeroed the fee past its range 50..150
    await expect(parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.Fee, index: 1n, value: 0n }]))
      .revertedWithCustomError(parameters, "OutOfRange")
      .withArgs(1n, 0n, 0n);
    await expect(parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.RebuyThreshold, index: 1n, value: 0n }]))
      .revertedWithCustomError(parameters, "OutOfRange")
      .withArgs(1n, 0n, 0n);
    expect((await parameters.getParameters()).fee).eq(50);
    expect((await parameters.getDaParameters()).rebuyThreshold).eq(900);
    // indexed values keep their indices
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.AutoSellPercents, index: 2n, value: 600n }]);
    expect((await parameters.getDaParameters()).autoSellPercents[2]).eq(600);
  });

  it("Only DAO changes the parameters", async function () {
    const { parameters, users } = await loadFixture(deployFixture);
    await expect(parameters.connect(users[0]).applyParameterUpdates([{ field: ParameterField.RebuyThreshold, index: 0n, value: 1000n }]))
      .revertedWithCustomError(parameters, "OnlyDAO");
  });
});

describe("DA v2: rebuy threshold", function () {
  async function bought() {
    const f = await withDao();
    const { parameters, marketing, testing, view, deployer, users, txFee } = f;
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter);
    await mine();
    const user = users[0];
    const price = (await parameters.getRegular(3)).price;
    await testing.registerUser(user, deployer);
    await testing.setBalance(user, price * 3n, 0);
    await marketing.connect(user).buyNFT(3, deployer, [], { value: txFee });
    const limit = (await parameters.getRegular(3)).limit;
    expect((await view.getUser(user)).limit).eq(limit);
    return { ...f, user, limit };
  }

  it("Rebuy while at most 90% of the income limit is left", async function () {
    const { marketing, testing, view, user, limit, txFee } = await bought();
    const threshold = (limit * 900n) / 1000n;
    await expect(marketing.connect(user).reBuy([], { value: txFee })).revertedWithCustomError(marketing, "TooHighLimitToRebought");
    await testing.setLimit(user, threshold + 1n);
    await expect(marketing.connect(user).reBuy([], { value: txFee })).revertedWithCustomError(marketing, "TooHighLimitToRebought");
    await testing.setLimit(user, threshold);
    await marketing.connect(user).reBuy([], { value: txFee });
    // the rebuy writes the full limit of the level
    expect((await view.getUser(user)).limit).eq(limit);
  });

  it("At 100% rebuy is always open, at 30% it takes what the old constant took", async function () {
    const { parameters, marketing, testing, user, limit, txFee, daoSigner } = await bought();
    const setThreshold = (value: bigint) =>
      parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.RebuyThreshold, index: 0n, value }]);

    await setThreshold(1000n);
    await marketing.connect(user).reBuy([], { value: txFee });

    await setThreshold(300n);
    await testing.setLimit(user, (limit * 300n) / 1000n + 1n);
    await expect(marketing.connect(user).reBuy([], { value: txFee })).revertedWithCustomError(marketing, "TooHighLimitToRebought");
    await testing.setLimit(user, (limit * 300n) / 1000n);
    await marketing.connect(user).reBuy([], { value: txFee });
  });
});

describe("DA v2: NFT price of the DA limit", function () {
  async function registered() {
    const f = await withDao();
    const { parameters, testing, deployer, users } = f;
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter);
    await mine();
    const user = users[0];
    await testing.registerUser(user, deployer);
    await testing.setBalance(user, parseEther("10000"), 0);
    const userId = await f.view.getUserIdByAddress(user);
    return { ...f, user, userId };
  }

  it("Written at the purchase, the upgrade and the rebuy; a later level price change does not touch it", async function () {
    const { parameters, marketing, resolver, testing, deployer, user, userId, txFee, daoSigner } = await registered();
    expect((await resolver.getDaNftInfo(userId)).price).eq(0);
    const old = (await parameters.getRegular(3)).price;
    await marketing.connect(user).buyNFT(3, deployer, [], { value: txFee });
    expect((await resolver.getDaNftInfo(userId)).price).eq(old);

    const raised = old + parseEther("10");
    await parameters.connect(daoSigner).changeNFT(3n, [{ field: NftField.Price, value: raised }]);
    expect((await resolver.getDaNftInfo(userId)).price).eq(old);

    await testing.setLimit(user, 0);
    await marketing.connect(user).reBuy([], { value: txFee });
    expect((await resolver.getDaNftInfo(userId)).price).eq(raised);

    await marketing.connect(user).upgradeRegular(4, [], { value: txFee });
    expect((await resolver.getDaNftInfo(userId)).price).eq((await parameters.getRegular(4)).price);
  });

  it("An NFT bought before the update takes the level price at the update", async function () {
    const { parameters, marketing, resolver, view, deployer, user, userId, txFee, daoSigner } = await registered();
    const atUpdate = (await parameters.getRegular(3)).price;
    await marketing.connect(user).buyNFT(3, deployer, [], { value: txFee });
    // an NFT from before the update: no price of its own
    const base = BigInt(ethers.keccak256(ethers.toUtf8Bytes("diamond.standard.resolver.storage")));
    const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [(await view.getUser(user)).tokenId, base + 5n]));
    await setStorageAt(await marketing.getAddress(), slot, 0); // the diamond

    await parameters.connect(daoSigner).changeNFT(3n, [{ field: NftField.Price, value: atUpdate + parseEther("10") }]);
    expect((await resolver.getDaNftInfo(userId)).price).eq(atUpdate);
  });
});

describe("DA v2: income limit on a DA sale", function () {
  async function seller() {
    const f = await withDao();
    const { parameters, marketing, testing, usdt, admin, deployer, users, view } = f;
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter);
    await mine();
    const user = users[0];
    await testing.registerUser(user, deployer);
    const userId = await view.getUserIdByAddress(user);
    await usdt.transfer(admin, parseEther("100000"));
    await usdt.connect(admin).approve(await marketing.getAddress(), ethers.MaxUint256);
    return { ...f, user, userId };
  }

  const cases: [string, bigint, bigint][] = [
    ["the limit covers the cut", parseEther("375"), parseEther("1000")],
    ["the limit covers exactly the cut", parseEther("100"), parseEther("1000")],
    ["the limit covers a part", parseEther("50"), parseEther("1000")],
    ["no limit left", 0n, parseEther("1000")],
    ["a value too small for a cut", parseEther("1"), 7n],
  ];
  for (const [name, limit, value] of cases)
    it(`As the reference: ${name}`, async function () {
      const { payment, testing, usdt, view, admin, user, userId } = await seller();
      await testing.setLimit(user, limit);
      const payout = (value * 85n) / 100n;
      const want = splitSale(value, limit, 100);
      const before = await view.getUser(user);
      const tx = await payment.connect(admin).chargeSaleLimit(userId, value, payout);
      await expect(tx).emit(payment, "SaleLimitCharged").withArgs(user.address, value, payout, want.toBalance, want.cut);
      await expect(tx).changeTokenBalances(usdt, [admin, payment], [-want.toBalance, want.toBalance]);
      const after = await view.getUser(user);
      expect(after.limit).eq(limit - want.cut);
      expect(after.balance).eq(before.balance + want.toBalance);
    });

  it("DAO percent of the cut", async function () {
    const { parameters, payment, testing, admin, user, userId, daoSigner } = await seller();
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.SaleLimitPercent, index: 0n, value: 500n }]);
    await testing.setLimit(user, parseEther("1000"));
    const value = parseEther("100");
    const want = splitSale(value, parseEther("1000"), 500);
    expect(want.cut).eq(parseEther("50"));
    await expect(payment.connect(admin).chargeSaleLimit(userId, value, want.payout))
      .emit(payment, "SaleLimitCharged").withArgs(user.address, value, want.payout, want.toBalance, want.cut);
  });

  it("Only the role, only a known user", async function () {
    const { payment, admin, users, userId } = await seller();
    // users[1] is the admin signer: getWallets starts at the mnemonic index 3
    await expect(payment.connect(users[9]).chargeSaleLimit(userId, parseEther("1"), parseEther("0.85")))
      .revertedWithCustomError(payment, "MissingRole");
    await expect(payment.connect(admin).chargeSaleLimit(9999n, parseEther("1"), parseEther("0.85")))
      .revertedWithCustomError(payment, "UserNotExists");
  });
});

describe("DA v2: upgrade init", function () {
  it("Checks the layout, refuses a bound below the level value, names the new TokenReserve, runs once", async function () {
    const { parameters, marketing, view, dav2Init, dav2Bounds, daNode, tokenReserve, deployer, dao } = await loadFixture(deployFixture);
    const diamondCut = await ethers.getContractAt("IDiamondCut", await marketing.getAddress());
    const run = (expectedDao: string, bounds: bigint[][], pool = tokenReserve.target) =>
      diamondCut.diamondCut([], dav2Init, dav2Init.interface.encodeFunctionData("init", [deployer.address, expectedDao, bounds[0], bounds[1], daNode.target, pool]));
    const daoAddress = await dao.getAddress();

    await expect(run(deployer.address, dav2Bounds)).revertedWith("Layout error");
    await expect(run(daoAddress, dav2Bounds, ethers.ZeroAddress)).revertedWith("No TokenReserve");
    expect((await view.getContracts()).tokenReserve).eq(tokenReserve.target);

    const price3 = (await parameters.getRegular(3)).price;
    const lowPrice = [dav2Bounds[0].map((x: bigint, i: number) => (i === 2 ? price3 - 1n : x)), dav2Bounds[1]];
    await expect(run(daoAddress, lowPrice)).revertedWithCustomError(parameters, "OutOfRange").withArgs(price3 - 1n, price3, ethers.MaxUint256);
    const limit10 = (await parameters.getRegular(10)).limit;
    const lowLimit = [dav2Bounds[0], dav2Bounds[1].map((x: bigint, i: number) => (i === 9 ? limit10 - 1n : x))];
    await expect(run(daoAddress, lowLimit)).revertedWithCustomError(parameters, "OutOfRange").withArgs(limit10 - 1n, limit10, ethers.MaxUint256);

    // the fixture ran it already: the level prices at the update are written once
    await expect(run(daoAddress, dav2Bounds)).revertedWithCustomError(dav2Init, "DaLegacyPricesSet");
  });

  it("Sale fees upgrade on a diamond with the earlier ones: 15% (DAO 10-20%) and 20% (DAO 20-25%)", async function () {
    const { parameters, marketing, daoSigner, users } = await withDao();
    const diamond = await marketing.getAddress();
    // the state of a diamond after an earlier DA v2 init: both fees 15%, DAO 15-20% both
    const base = BigInt(ethers.keccak256(ethers.toUtf8Bytes("diamond.standard.parameters.storage")));
    const rangeSlot = (member: bigint, field: number) => ethers.solidityPackedKeccak256(["uint256", "uint256"], [field, base + member]);
    const [MIN, MAX] = [22n, 23n]; // ParametersStorage.minParamValues, maxParamValues (storage-layout/ParametersStorage.json)
    const word = (v: bigint) => ethers.toBeHex(v, 32);
    for (const field of [ParameterField.SellFee, ParameterField.AutoSellFee]) {
      await setStorageAt(diamond, rangeSlot(MIN, field), word(150n));
      await setStorageAt(diamond, rangeSlot(MAX, field), word(200n));
    }
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.AutoSellFee, index: 0n, value: 150n }]);
    expect([...(await parameters.getParameterRange(ParameterField.AutoSellFee, 0))]).deep.eq([150n, 200n]);

    const init = await ethers.deployContract("UpgradeInit_DaSaleFees");
    const cut = await ethers.getContractAt("IDiamondCut", diamond);
    const run = () => cut.diamondCut([], init, init.interface.encodeFunctionData("init"));
    await expect(cut.connect(users[1]).diamondCut([], init, init.interface.encodeFunctionData("init"))).reverted;
    const tx = await run();
    const updated = (await tx.wait())!.logs.map((l: any) => parameters.interface.parseLog(l)).find((e: any) => e?.name === "ParametersUpdated")!;
    expect(updated.args.updates.map((u: any) => [Number(u.field), u.index, u.value])).deep.eq([
      [ParameterField.SellFee, 0n, 150n],
      [ParameterField.AutoSellFee, 0n, 200n],
    ]);
    const da = await parameters.getDaParameters();
    expect([da.buyFee, da.sellFee, da.autoSellFee]).deep.eq([100n, 150n, 200n]);
    expect([...(await parameters.getParameterRange(ParameterField.SellFee, 0))]).deep.eq([100n, 200n]);
    expect([...(await parameters.getParameterRange(ParameterField.AutoSellFee, 0))]).deep.eq([200n, 250n]);
    const set = (field: ParameterField, value: bigint) => parameters.connect(daoSigner).applyParameterUpdates([{ field, index: 0n, value }]);
    await set(ParameterField.SellFee, 100n);
    await expect(set(ParameterField.AutoSellFee, 199n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(199n, 200n, 250n);
    await set(ParameterField.AutoSellFee, 250n);
    // a second run writes the same values and ranges
    await run();
    expect([(await parameters.getDaParameters()).sellFee, (await parameters.getDaParameters()).autoSellFee]).deep.eq([150n, 200n]);
    // a diamond without the DA v2 init: refused
    await setStorageAt(diamond, rangeSlot(MAX, ParameterField.SellFee), word(0n));
    await expect(run()).revertedWith("DA v2 not initialized");
  });

  it("Purchase fee range upgrade on a diamond with the earlier one: DAO 10-20%, the value stays", async function () {
    const { parameters, marketing, daoSigner, users } = await withDao();
    const diamond = await marketing.getAddress();
    // the state of a diamond after an earlier DA v2 init: 10%, DAO 10-15%
    const base = BigInt(ethers.keccak256(ethers.toUtf8Bytes("diamond.standard.parameters.storage")));
    const rangeSlot = (member: bigint, field: number) => ethers.solidityPackedKeccak256(["uint256", "uint256"], [field, base + member]);
    const [MIN, MAX] = [22n, 23n]; // ParametersStorage.minParamValues, maxParamValues (storage-layout/ParametersStorage.json)
    const word = (v: bigint) => ethers.toBeHex(v, 32);
    await setStorageAt(diamond, rangeSlot(MAX, ParameterField.BuyFee), word(150n));
    const set = (value: bigint) => parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.BuyFee, index: 0n, value }]);
    await expect(set(151n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(151n, 100n, 150n);
    // the DAO value stays through the init
    await set(120n);

    const init = await ethers.deployContract("UpgradeInit_DaBuyFeeRange");
    const cut = await ethers.getContractAt("IDiamondCut", diamond);
    const run = () => cut.diamondCut([], init, init.interface.encodeFunctionData("init"));
    await expect(cut.connect(users[1]).diamondCut([], init, init.interface.encodeFunctionData("init"))).reverted;
    await run();
    expect([...(await parameters.getParameterRange(ParameterField.BuyFee, 0))]).deep.eq([100n, 200n]);
    const da = await parameters.getDaParameters();
    expect([da.buyFee, da.sellFee, da.autoSellFee]).deep.eq([120n, 150n, 200n]);
    await set(200n);
    await expect(set(201n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(201n, 100n, 200n);
    await expect(set(99n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(99n, 100n, 200n);
    // a second run writes the same range and keeps the value
    await run();
    expect([...(await parameters.getParameterRange(ParameterField.BuyFee, 0))]).deep.eq([100n, 200n]);
    expect((await parameters.getDaParameters()).buyFee).eq(200n);
    // a diamond without the DA v2 init: refused
    await setStorageAt(diamond, rangeSlot(MAX, ParameterField.SellFee), word(0n));
    await expect(run()).revertedWith("DA v2 not initialized");
  });

  it("Loan fee upgrade on a diamond with the earlier one: 15% (DAO 5-25%), the event of a DAO change", async function () {
    const { parameters, marketing, daoSigner, users } = await withDao();
    const diamond = await marketing.getAddress();
    // the state of a diamond after an earlier DA v2 init: 10%, DAO 5-25%
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.LoanFee, index: 0n, value: 100n }]);
    expect(await parameters.getLoanFee()).eq(100);

    const init = await ethers.deployContract("UpgradeInit_DaLoanFee");
    const cut = await ethers.getContractAt("IDiamondCut", diamond);
    const run = () => cut.diamondCut([], init, init.interface.encodeFunctionData("init"));
    await expect(cut.connect(users[1]).diamondCut([], init, init.interface.encodeFunctionData("init"))).reverted;
    const tx = await run();
    // the backend reads events only: the value comes as a DAO change does
    const updated = (await tx.wait())!.logs.map((l: any) => parameters.interface.parseLog(l)).find((e: any) => e?.name === "ParametersUpdated")!;
    expect(updated.args.updates.map((u: any) => [Number(u.field), u.index, u.value])).deep.eq([[ParameterField.LoanFee, 0n, 150n]]);
    expect(await parameters.getLoanFee()).eq(150);
    expect([...(await parameters.getParameterRange(ParameterField.LoanFee, 0))]).deep.eq([50n, 250n]);
    // the other fees stay
    const da = await parameters.getDaParameters();
    expect([da.buyFee, da.sellFee, da.autoSellFee]).deep.eq([100n, 150n, 200n]);
    const set = (value: bigint) => parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.LoanFee, index: 0n, value }]);
    await set(50n);
    await set(250n);
    await expect(set(49n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(49n, 50n, 250n);
    await expect(set(251n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(251n, 50n, 250n);
    // a second run writes the same
    await run();
    expect(await parameters.getLoanFee()).eq(150);
    // a diamond without the DA v2 init: refused
    const base = BigInt(ethers.keccak256(ethers.toUtf8Bytes("diamond.standard.parameters.storage")));
    const maxSlot = ethers.solidityPackedKeccak256(["uint256", "uint256"], [ParameterField.SellFee, base + 23n]); // maxParamValues
    await setStorageAt(diamond, maxSlot, ethers.toBeHex(0n, 32));
    await expect(run()).revertedWith("DA v2 not initialized");
  });
});
