import { impersonateAccount, loadFixture, mine, setBalance, takeSnapshot, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { ethers, upgrades } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { NodeSource, ParameterField } from "./utils/testTypes";
import { splitSale } from "../scripts/sim/dav2/model";
import { deployPoolProxy } from "./utils/daLibraries";
import { MAINNET_TIMING, contractTiming } from "../scripts/helpers/daTiming";

// The new TokenReserve (contracts/TokenReserveV2.sol) with the real diamond: the user's USDT from and to the diamond
// balance, the slot and the auto sale by the backend role, the sale through the diamond's income limit and the node,
// loans, the promo by DAO, the switches of the DA admin, and the calls of the diamond: a new limit at an upgrade and a
// rebuy, a mark at an auto rebuy, the wallet change. The logic itself is checked against the reference in
// test/DAv2TokenReserve.ts.

const DAY = 24 * 60 * 60;
const SLOT = 10 * 60;
const E18 = 10n ** 18n;
const [REPAY, DA_PURCHASE, DA_BUDGET] = [10, 13, 14]; // LibTypes.Action: labels of the balance changes in the diamond

describe("DA v2: TokenReserve with the diamond", function () {
  // the fixture names the new TokenReserve in the diamond and gives it its roles (test/utils/deployFixture.ts)
  async function poolFixture() {
    const f = await deployFixture();
    return { ...f, pool: f.tokenReserve, diamond: await f.marketing.getAddress() };
  }

  async function daoSigner(f: any) {
    const dao = await f.dao.getAddress();
    await impersonateAccount(dao);
    await setBalance(dao, parseEther("1"));
    return ethers.getSigner(dao);
  }

  async function open() {
    const f = await loadFixture(poolFixture);
    await f.pool.connect(f.admin).setSwitches(true, true);
    await time.setNextBlockTimestamp((await f.parameters.getRegular(1)).unlocksAfter);
    await mine();
    return f;
  }

  /// a user with a regular NFT of the level and USDT on the diamond balance
  async function holderOf(f: any, signer: any, level: number) {
    const { parameters, marketing, testing, view, deployer, txFee } = f;
    await testing.registerUser(signer, deployer);
    await testing.setBalance(signer, (await parameters.getRegular(level)).price, 0);
    await marketing.connect(signer).buyNFT(level, deployer, [], { value: txFee });
    await testing.setBalance(signer, parseEther("10000"), 0);
    await f.usdt.mint(await marketing.getAddress(), parseEther("10000")); // the USDT behind that balance
    return { id: await view.getUserIdByAddress(signer), nftPrice: (await parameters.getRegular(level)).price };
  }

  it("Deploys closed, the switches by DA_ADMIN_ROLE only, the multiplier at least 200%", async function () {
    const { pool, holder, admin, users, usdt, diamond, daNode, txFee } = await loadFixture(poolFixture);
    expect([await pool.buyOpen(), await pool.autobuyOpen()]).deep.eq([false, false]);
    await expect(pool.connect(users[0]).buy(1, false, { value: txFee })).revertedWithCustomError(pool, "Closed");
    const role = await pool.DA_ADMIN_ROLE();
    await expect(pool.connect(users[0]).setSwitches(true, true)).revertedWithCustomError(pool, "MissingRole").withArgs(role);
    // the multisig is not the switch any more: only the DA admin
    await expect(pool.connect(holder).setSwitches(true, true)).revertedWithCustomError(pool, "MissingRole").withArgs(role);
    await expect(pool.connect(admin).setSwitches(true, false)).emit(pool, "Switches").withArgs(true, false);
    expect([await pool.buyOpen(), await pool.autobuyOpen()]).deep.eq([true, false]);

    const other = await deployPoolProxy();
    await expect(other.initialize(usdt, diamond, daNode, 199, 10, parseEther("1"), contractTiming(MAINNET_TIMING)))
      .revertedWithCustomError(other, "OutOfRange")
      .withArgs(199, 200, ethers.MaxUint256);
    // the timing profile: whole slots in a day, the window before the stages, the stages in order
    const wrong = [{ day: 3601 }, { window: 1 }, { window: 210 }, { stage2: 210 }, { stage4: 390 }, { loanInterval: 0 }];
    for (const w of wrong)
      await expect(other.initialize(usdt, diamond, daNode, 300, 10, parseEther("1"), { ...contractTiming(MAINNET_TIMING), ...w }))
        .revertedWithCustomError(other, "WrongTiming");
    expect([...(await pool.timing())]).deep.eq(Object.values(contractTiming(MAINNET_TIMING)).map(BigInt));
  });

  it("A manual purchase takes the diamond balance, 90% in DA at the current rate", async function () {
    const f = await open();
    const { pool, view, usdt, diamond, users, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    const step = (nftPrice * 3n) / 90n;
    const [liquidity, supply] = [await pool.liquidity(), await pool.supply()];
    const balance = (await view.getUser(user)).balance;
    expect(await pool.availableOf(id)).deep.eq([step, step, false]); // before the first touch: the step of day 0

    const tx = await pool.connect(user).buy(step, false, { value: txFee });
    const da = (step * 9n * supply) / (10n * liquidity);
    await expect(tx).emit(pool, "Bought").withArgs(id, step, da, false);
    await expect(tx).emit(f.payment, "BalanceUpdated").withArgs(user.address, ethers.ZeroAddress, 0, step, 0, 0, false, DA_PURCHASE);
    await expect(tx).changeTokenBalances(usdt, [diamond, pool], [-step, step]);
    expect((await view.getUser(user)).balance).eq(balance - step);
    expect(await pool.balanceOf(user)).eq(da);
    expect(await pool.liquidity()).eq(liquidity + step);
    const v = await pool.userView(id);
    expect([v.bought, v.limit]).deep.eq([step, nftPrice * 3n]);
    await expect(pool.connect(user).buy(1, false, { value: txFee })).revertedWithCustomError(pool, "AboveAvailable");
    expect(await pool.availableOf(id)).deep.eq([0n, step, false]);
  });

  it("Autobuy: the budget from the balance, the backend slot, claim, the rest back to the balance", async function () {
    const f = await open();
    const { pool, view, users, service, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    const step = (nftPrice * 3n) / 90n;
    const balance = (await view.getUser(user)).balance;

    await expect(pool.connect(user).enable(parseEther("100"), { value: txFee }))
      .emit(f.payment, "BalanceUpdated")
      .withArgs(user.address, ethers.ZeroAddress, 0, parseEther("100"), 0, 0, false, DA_BUDGET);
    expect((await view.getUser(user)).balance).eq(balance - parseEther("100"));
    let v = await pool.userView(id);
    expect([v.bought, v.budget, v.subOn]).deep.eq([step, parseEther("100") - step, true]);
    expect(await pool.reserved()).eq(parseEther("100") - step);
    expect(await pool.availableOf(id)).deep.eq([0n, step, true]); // today is bought by enabling

    // the next day in the user's slot
    const day = BigInt(await time.latest()) / BigInt(DAY);
    await time.increaseTo((day + 1n) * BigInt(DAY) + v.slot * BigInt(SLOT));
    await expect(pool.connect(user).tick(v.slot)).revertedWithCustomError(pool, "MissingRole");
    expect(await pool.availableOf(id)).deep.eq([step, step * 2n, false]); // the slot has not bought day 1 yet
    await expect(pool.connect(service).tick(v.slot)).emit(pool, "SlotBought");
    expect(await pool.availableOf(id)).deep.eq([0n, step * 2n, true]); // bought by the slot, not settled yet
    const unsettled = await pool.unclaimedOf(user);
    expect(unsettled).gt(0);
    const da = await pool.balanceOf(user);
    await pool.connect(user).claim({ value: txFee });
    expect(await pool.balanceOf(user)).eq(da + unsettled);
    v = await pool.userView(id);
    expect([v.bought, v.budget]).deep.eq([step * 2n, parseEther("100") - step * 2n]);

    await pool.connect(user).withdraw(v.budget, { value: txFee });
    expect((await view.getUser(user)).balance).eq(balance - step * 2n);
    expect(await pool.reserved()).eq(0);
  });

  it("Withdraw and cancel buy nothing: after the slot time, before the backend, the budget comes out as the view shows it", async function () {
    const f = await open();
    const { pool, view, users, service, txFee } = f;
    const [a, b, c] = [users[3], users[4], users[5]];
    const ua = await holderOf(f, a, 4);
    const ub = await holderOf(f, b, 4);
    const uc = await holderOf(f, c, 4);
    const step = (ua.nftPrice * 3n) / 90n;
    const rest = parseEther("2.5");

    // a and b in one slot: today bought by enabling, a has 2.5 left for day 1, b four steps
    const day0 = BigInt(await time.latest()) / BigInt(DAY) + 1n;
    await time.setNextBlockTimestamp(day0 * BigInt(DAY) + 100n);
    await pool.connect(a).enable(step + rest, { value: txFee });
    await time.setNextBlockTimestamp(day0 * BigInt(DAY) + 101n);
    await pool.connect(b).enable(step * 5n, { value: txFee });
    const slot = (await pool.userView(ua.id)).slot;
    expect((await pool.userView(ub.id)).slot).eq(slot);

    // day 1 after the slot time, the backend has not called the slot yet
    await time.increaseTo((day0 + 1n) * BigInt(DAY) + slot * BigInt(SLOT) + 1n);
    expect((await pool.userView(ua.id)).budget).eq(rest);
    const balanceA = (await view.getUser(a)).balance;
    const c1 = await pool.connect(a).cancel({ value: txFee });
    await expect(c1).not.emit(pool, "SlotBought");
    await expect(c1).not.emit(pool, "Bought");
    expect((await view.getUser(a)).balance).eq(balanceA + rest);
    const w = await pool.connect(b).withdraw(step, { value: txFee });
    await expect(w).not.emit(pool, "SlotBought");

    // the slot buys day 1 for b only, from what is left in the budget
    await expect(pool.connect(service).tick(slot)).emit(pool, "SlotBought").withArgs(slot, day0 + 1n, step, anyValue, anyValue);
    const va = await pool.userView(ua.id);
    expect([va.bought, va.budget, va.subOn]).deep.eq([step, 0n, false]);
    const vb = await pool.userView(ub.id);
    expect([vb.bought, vb.budget]).deep.eq([step * 2n, step * 2n]);

    // a slot lagging past the catch-up limit: the actions that buy wait for the backend, taking money out does not
    await pool.connect(c).enable(step * 20n, { value: txFee });
    const vc = await pool.userView(uc.id);
    const days = (await pool.maxCatchUpDays()) + 2n;
    await time.increaseTo((day0 + 1n + days) * BigInt(DAY) + vc.slot * BigInt(SLOT) + 1n);
    await expect(pool.connect(c).topUp(step, { value: txFee })).revertedWithCustomError(pool, "SlotLagging");
    const balanceC = (await view.getUser(c)).balance;
    const c2 = await pool.connect(c).cancel({ value: txFee });
    await expect(c2).not.emit(pool, "SlotBought");
    expect((await view.getUser(c)).balance).eq(balanceC + vc.budget);
    expect(await pool.reserved()).eq(step * 2n); // b's budget only
  });

  it("A sale: the diamond pays the covered part to the balance, the rest goes to the node", async function () {
    const f = await open();
    const { pool, view, testing, usdt, daNode, users, txFee } = f;
    const user = users[3];
    const { nftPrice } = await holderOf(f, user, 4);
    await pool.connect(user).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    const amount = await pool.balanceOf(user);
    await testing.setLimit(user, parseEther("0.3"));
    const value = (amount * (await pool.price())) / 10n ** 18n;
    const want = splitSale(value, parseEther("0.3"), 100);
    const balance = (await view.getUser(user)).balance;

    const tx = await pool.connect(user).sell(amount, 0, { value: txFee });
    await expect(tx).emit(pool, "Sold").withArgs(await view.getUserIdByAddress(user), amount, value, want.payout);
    await expect(tx).changeTokenBalances(usdt, [pool, daNode], [-want.payout, want.toNode]);
    // counted by the node, as the pool's
    await expect(tx).emit(daNode, "Deposited").withArgs(NodeSource.SALE_OVER_LIMIT, await pool.getAddress(), want.toNode, want.toNode);
    expect((await view.getUser(user)).balance).eq(balance + want.toBalance);
    expect((await view.getUser(user)).limit).eq(parseEther("0.3") - want.cut);
    expect(await pool.balanceOf(user)).eq(0);
  });

  it("TestingFacet: the user lowers the own income limit with the event of a FinPro batch, a sale over it goes to the node", async function () {
    const f = await open();
    const { pool, view, testing, usdt, daNode, users, txFee } = f;
    const finPro = await ethers.getContractAt("FinProFacet", f.diamond);
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    await pool.connect(user).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    const { limit, balance } = await view.getUser(user);

    // only down, only a registered account
    await expect(testing.connect(user).lowerOwnLimit(limit)).revertedWithCustomError(testing, "LimitNotLower").withArgs(limit, limit);
    await expect(testing.connect(user).lowerOwnLimit(limit + 1n)).revertedWithCustomError(testing, "LimitNotLower").withArgs(limit, limit + 1n);
    expect(await view.getUserIdByAddress(users[9])).eq(0);
    await expect(testing.connect(users[9]).lowerOwnLimit(0)).revertedWithCustomError(finPro, "UserNotExists");

    // the event of a FinPro batch, batch id 0: payed is the exact decrease, the backend adds it to the used limit; the
    // balance stays
    const rest = parseEther("0.3");
    await expect(testing.connect(user).lowerOwnLimit(rest))
      .emit(finPro, "FinProLimitConsumed")
      .withArgs(id, limit - rest, limit - rest, rest, ethers.ZeroHash);
    const after = await view.getUser(user);
    expect([after.limit, after.balance]).deep.eq([rest, balance]);

    const amount = await pool.balanceOf(user);
    const value = (amount * (await pool.price())) / E18;
    const want = splitSale(value, rest, 100);
    expect(want.toNode).gt(0);
    const tx = await pool.connect(user).sell(amount, 0, { value: txFee });
    await expect(tx).changeTokenBalances(usdt, [pool, daNode], [-want.payout, want.toNode]);
    await expect(tx).emit(daNode, "Deposited").withArgs(NodeSource.SALE_OVER_LIMIT, await pool.getAddress(), want.toNode, anyValue);
    expect((await view.getUser(user)).balance).eq(balance + want.toBalance);
  });

  it("Auto sale by the backend: stage 1 sells a quarter for the balance, the unclaimed past the deadline burn for the node", async function () {
    const f = await open();
    const { pool, view, usdt, daNode, users, service, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    const step = (nftPrice * 3n) / 90n;
    await pool.connect(user).enable(step * 2n, { value: txFee }); // today's step at once, tomorrow's by the slot
    const slot = (await pool.userView(id)).slot;
    expect(await pool.batchCount(id)).eq(1);
    const b = await pool.batchOf(id, 0);
    expect([b.deadline - b.day0, b.percent1, b.percent2, b.percent3, b.stagesDone]).deep.eq([210n, 250n, 400n, 500n, 0n]);

    await time.increaseTo((b.day0 + 1n) * BigInt(DAY) + slot * BigInt(SLOT));
    await pool.connect(service).tick(slot);
    const unclaimed = await pool.unclaimedOf(user);
    const free = await pool.balanceOf(user);
    expect(unclaimed).gt(0);

    // day 210 of the batch: stage 1, the claim deadline is the same day
    await time.increaseTo((b.day0 + 210n) * BigInt(DAY));
    await expect(pool.connect(user).autosell([id])).revertedWithCustomError(pool, "MissingRole");
    const [liquidity, supply] = [await pool.liquidity(), await pool.supply()];
    const burned = unclaimed / 4n; // first the unclaimed share, for the node
    // the auto sale fee 20%: 80% to the node and to the user
    const toNode = (((burned * ((liquidity * E18) / supply)) / E18) * 80n) / 100n;
    const sold = free / 4n; // then the free share, for the user, at the rate the burn raised
    const value = (sold * (((liquidity - toNode) * E18) / (supply - burned))) / E18;
    const payout = (value * 80n) / 100n;
    const balance = (await view.getUser(user)).balance;

    const tx = await pool.connect(service).autosell([id]);
    await expect(tx).emit(pool, "AutoSale").withArgs(id, 0, 1, sold, payout, burned, 0);
    await expect(tx).changeTokenBalances(usdt, [pool, daNode], [-(toNode + payout), toNode]);
    await expect(tx).emit(daNode, "Deposited").withArgs(NodeSource.UNCLAIMED, await pool.getAddress(), toNode, anyValue);
    expect((await view.getUser(user)).balance).eq(balance + payout); // the income limit covers it
    expect(await pool.balanceOf(user)).eq(free - sold);
    expect(await pool.unclaimedOf(user)).eq(unclaimed - burned); // the backend row does not claim
    expect((await pool.batchOf(id, 0)).stagesDone).eq(1);
    await expect(pool.connect(service).autosell([id])).not.emit(pool, "AutoSale"); // nothing due

    // the user claims the rest into the batch
    await pool.connect(user).claim({ value: txFee });
    expect(await pool.balanceOf(user)).eq(free - sold + unclaimed - burned);
    expect((await pool.batchOf(id, 0)).free).eq(free - sold + unclaimed - burned);

    // the limit is not bought out, yet from the day of the last stage the batch takes no purchases and no promo
    await pool.connect(user).buy(step, false, { value: txFee });
    await time.increaseTo((b.day0 + 455n) * BigInt(DAY));
    await expect(pool.connect(user).buy(step, false, { value: txFee })).revertedWithCustomError(pool, "BatchClosed");
    const dao = await f.dao.getAddress();
    await impersonateAccount(dao);
    await setBalance(dao, parseEther("1"));
    const now = await time.latest();
    await pool.connect(await ethers.getSigner(dao)).setPromo(4, parseEther("50"), now, now + 10 * DAY);
    await expect(pool.connect(user).claimPromo({ value: txFee })).revertedWithCustomError(pool, "BatchClosed");
  });

  it("DAO fees: a purchase, the slot, a sale and a stage go at the fee of the moment, a batch opened before the change too", async function () {
    const f = await open();
    const { pool, view, parameters, usdt, daNode, users, service, txFee } = f;
    const dao = await daoSigner(f);
    const [BUY_FEE, SELL_FEE, AUTO_SELL_FEE] = [37, 38, 39]; // LibTypes.ParameterField
    const set = (field: number, value: bigint) => parameters.connect(dao).applyParameterUpdates([{ field, index: 0n, value }]);
    // the purchase fee at its top, 20%
    await expect(set(BUY_FEE, 200n)).emit(parameters, "ParametersUpdated");
    await set(SELL_FEE, 200n);
    await expect(set(BUY_FEE, 201n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(201n, 100n, 200n);
    await expect(set(SELL_FEE, 99n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(99n, 100n, 200n);
    await expect(set(AUTO_SELL_FEE, 199n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(199n, 200n, 250n);
    await expect(set(AUTO_SELL_FEE, 251n)).revertedWithCustomError(parameters, "OutOfRange").withArgs(251n, 200n, 250n);

    // a manual purchase: 80% of the amount in DA
    const seller = users[4];
    const first = await holderOf(f, seller, 4);
    const step = (first.nftPrice * 3n) / 90n;
    let [liquidity, supply] = [await pool.liquidity(), await pool.supply()];
    const bought = (step * 800n * supply) / (1000n * liquidity);
    await expect(pool.connect(seller).buy(step, false, { value: txFee })).emit(pool, "Bought").withArgs(first.id, step, bought, false);
    expect(await pool.liquidity()).eq(liquidity + step); // the whole amount is in the pool, the fee with it

    // a manual sale: 80% of the value
    const half = bought / 2n;
    const value = (half * (await pool.price())) / E18;
    const want = splitSale(value, (await view.getUser(seller)).limit, 100, 200);
    expect(want.payout).eq((value * 800n) / 1000n);
    const sale = await pool.connect(seller).sell(half, 0, { value: txFee });
    await expect(sale).emit(pool, "Sold").withArgs(first.id, half, value, want.payout);
    await expect(sale).changeTokenBalances(usdt, [pool, daNode], [-want.payout, want.toNode]);

    // the slot: the average rate with the power 0.8; the batch of this user opens at the auto sale fee of 20%
    const user = users[3];
    const { id } = await holderOf(f, user, 4);
    await pool.connect(user).enable(step * 2n, { value: txFee });
    const slot = (await pool.userView(id)).slot;
    const b = await pool.batchOf(id, 0);
    await time.increaseTo((b.day0 + 1n) * BigInt(DAY) + slot * BigInt(SLOT));
    [liquidity, supply] = [await pool.liquidity(), await pool.supply()];
    const receipt = await (await pool.connect(service).tick(slot)).wait();
    const slotBought = receipt!.logs.map((l: any) => pool.interface.parseLog(l)).find((l: any) => l?.name === "SlotBought")!;
    const minted: bigint = slotBought.args[4];
    const power = (x: number) => Number(supply) * Math.expm1(x * Math.log1p(Number(step) / Number(liquidity)));
    const near = (a: number, b: number) => Math.abs(a - b) <= Math.abs(b) * 1e-9;
    expect(near(Number(minted), power(0.8)), `minted ${minted}, at 0.8 ${power(0.8)}, at 0.9 ${power(0.9)}`).eq(true);
    expect(near(Number(minted), power(0.9))).eq(false);
    const unclaimed = await pool.unclaimedOf(user);
    const free = await pool.balanceOf(user);

    // the auto sale fee changes after the batch opened: stage 1 pays 75%, to the node for the burned unclaimed too
    await set(AUTO_SELL_FEE, 250n);
    await time.increaseTo((b.day0 + 210n) * BigInt(DAY));
    [liquidity, supply] = [await pool.liquidity(), await pool.supply()];
    const burned = unclaimed / 4n;
    const toNode = (((burned * ((liquidity * E18) / supply)) / E18) * 750n) / 1000n;
    const sold = free / 4n;
    const stageValue = (sold * (((liquidity - toNode) * E18) / (supply - burned))) / E18;
    const payout = (stageValue * 750n) / 1000n;
    const balance = (await view.getUser(user)).balance;
    const tx = await pool.connect(service).autosell([id]);
    await expect(tx).emit(pool, "AutoSale").withArgs(id, 0, 1, sold, payout, burned, 0);
    await expect(tx).changeTokenBalances(usdt, [pool, daNode], [-(toNode + payout), toNode]);
    expect((await view.getUser(user)).balance).eq(balance + payout);

    // back to the defaults: the next purchase is at 90% again
    await set(BUY_FEE, 100n);
    const other = users[5];
    const third = await holderOf(f, other, 4);
    [liquidity, supply] = [await pool.liquidity(), await pool.supply()];
    await expect(pool.connect(other).buy(step, false, { value: txFee }))
      .emit(pool, "Bought")
      .withArgs(third.id, step, (step * 900n * supply) / (1000n * liquidity), false);
  });

  it("A loan: the collateral to the pool address, the fee to the node, the rest to the balance; repay; a stage burns the pledged share with the debt", async function () {
    const f = await open();
    const { pool, view, parameters, usdt, diamond, daNode, users, service, admin, holder, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 9); // half the DA of a step is worth over 100 USDT
    await pool.connect(user).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    const day0 = (await pool.batchOf(id, 0)).day0;
    const da = await pool.balanceOf(user);
    const [ltv, feePermille] = [(await parameters.getDaParameters()).loanLtv, await parameters.getLoanFee()];
    expect([ltv, feePermille]).deep.eq([800n, 150n]); // the loan fee: 15% of the loan

    // the switches stop the way in only: loans and repayments go on
    await pool.connect(admin).setSwitches(false, false);
    const collateral = da / 2n;
    // DAO has its own switch for new loans
    const dao = await daoSigner(f);
    expect(await pool.loansOpen()).eq(true);
    await expect(pool.connect(holder).setLoans(false)).revertedWithCustomError(pool, "OnlyDao");
    await expect(pool.connect(dao).setLoans(false)).emit(pool, "LoanSwitch").withArgs(false);
    expect(await pool.loansOpen()).eq(false);
    await expect(pool.connect(user).loan(0, collateral, { value: txFee })).revertedWithCustomError(pool, "Closed");
    await expect(pool.connect(dao).setLoans(true)).emit(pool, "LoanSwitch").withArgs(true);
    const [liquidity, price] = [await pool.liquidity(), await pool.price()];
    const debt = (((collateral * price) / E18) * ltv) / 1000n;
    const fee = (debt * feePermille) / 1000n;
    const balance = (await view.getUser(user)).balance;
    const tx = await pool.connect(user).loan(0, collateral, { value: txFee });
    console.log(`      gas: loan ${(await tx.wait())!.gasUsed}`);
    await expect(tx).emit(pool, "Loan").withArgs(id, 0, collateral, debt, fee);
    await expect(tx).changeTokenBalances(usdt, [pool, daNode, diamond], [-debt, fee, debt - fee]);
    await expect(tx).emit(daNode, "Deposited").withArgs(NodeSource.LOAN_FEE, await pool.getAddress(), fee, fee);
    await expect(tx).changeTokenBalances(pool, [user, pool], [-collateral, collateral]);
    expect((await view.getUser(user)).balance).eq(balance + debt - fee);
    expect([await pool.liquidity(), await pool.price(), await pool.debt()]).deep.eq([liquidity, price, debt]); // the debt stays in the pool money
    let b = await pool.batchOf(id, 0);
    expect([b.free, b.collateral, b.debt]).deep.eq([da - collateral, collateral, debt]);
    expect(await pool.loanAfter(id)).eq(BigInt(await time.latest()) + BigInt(7 * DAY));

    // one new loan in 7 days; the collateral worth at least 100 USDT; free DA only; the batch must exist
    await expect(pool.connect(user).loan(0, da / 4n, { value: txFee })).revertedWithCustomError(pool, "LoanTooEarly");
    await time.increase(7 * DAY);
    await expect(pool.connect(user).loan(0, parseEther("1"), { value: txFee })).revertedWithCustomError(pool, "CollateralTooSmall");
    await expect(pool.connect(user).loan(0, da - collateral + 1n, { value: txFee })).revertedWithCustomError(pool, "AboveBalance");
    await expect(pool.connect(user).loan(1, 1, { value: txFee })).revertedWithCustomError(pool, "AboveBalance");
    // not on the pledged DA either: they are on the pool address
    await expect(pool.connect(user).sell(da - collateral + 1n, 0, { value: txFee })).revertedWithCustomError(pool, "AboveBalance");

    // the fee is taken at the issue: a DAO change of it does not touch the loan out
    await parameters.connect(dao).applyParameterUpdates([{ field: 10, index: 0n, value: 250n }]); // LibTypes.ParameterField.LoanFee
    b = await pool.batchOf(id, 0);
    expect([b.collateral, b.debt, await pool.debt()]).deep.eq([collateral, debt, debt]);

    // new loans closed by DAO: the loan out is repaid as usual
    await pool.connect(dao).setLoans(false);
    // a quarter of the debt back: a quarter of the collateral comes back
    const part = debt / 4n;
    const released = (collateral * part) / debt;
    const r = await pool.connect(user).repay(0, part, { value: txFee });
    console.log(`      gas: repay ${(await r.wait())!.gasUsed}`);
    await expect(r).emit(pool, "Repaid").withArgs(id, 0, part, released, debt - part);
    await expect(r).changeTokenBalances(usdt, [diamond, pool], [-part, part]);
    await expect(r).emit(f.payment, "BalanceUpdated").withArgs(user.address, ethers.ZeroAddress, 0, part, 0, 0, false, REPAY);
    await expect(r).changeTokenBalances(pool, [user, pool], [released, -released]);
    expect((await view.getUser(user)).balance).eq(balance + debt - fee - part);
    await expect(pool.connect(user).repay(0, debt - part + 1n, { value: txFee })).revertedWithCustomError(pool, "LoanOverpayment");
    await expect(pool.connect(user).repay(0, 0, { value: txFee })).revertedWithCustomError(pool, "LoanOverpayment");
    await pool.connect(admin).setSwitches(true, true);
    await pool.connect(dao).setLoans(true);

    // 30 days before stage 1 no new loan against the batch
    await time.increaseTo((day0 + 181n) * BigInt(DAY));
    await expect(pool.connect(user).loan(0, da / 4n, { value: txFee })).revertedWithCustomError(pool, "AutoSaleSoon");
    await pool.connect(dao).setLoans(false); // the stage burns the collateral with new loans closed too

    // stage 1 by the backend: a quarter of the free DA sold, then a quarter of the collateral burns with a quarter of the debt
    await time.increaseTo((day0 + 210n) * BigInt(DAY));
    b = await pool.batchOf(id, 0);
    const [l1, s1] = [await pool.liquidity(), await pool.supply()];
    const sold = b.free / 4n;
    const value = (sold * ((l1 * E18) / s1)) / E18;
    const payout = (value * 80n) / 100n; // the auto sale fee 20%
    const [pledged, writtenOff] = [b.collateral / 4n, b.debt / 4n];
    const pooled = await pool.balanceOf(pool);
    const s = await pool.connect(service).autosell([id]);
    console.log(`      gas: auto sale stage 1 with collateral ${(await s.wait())!.gasUsed}`);
    await expect(s).emit(pool, "AutoSale").withArgs(id, 0, 1, sold, payout, 0, pledged);
    expect(await pool.balanceOf(pool)).eq(pooled - pledged);
    expect([await pool.liquidity(), await pool.supply(), await pool.debt()]).deep.eq([l1 - payout - writtenOff, s1 - sold - pledged, b.debt - writtenOff]);
    const after = await pool.batchOf(id, 0);
    expect([after.free, after.collateral, after.debt]).deep.eq([b.free - sold, b.collateral - pledged, b.debt - writtenOff]);

    // the whole debt left back: all the collateral comes back, only the starting DA stay on the pool
    await pool.connect(user).repay(0, after.debt, { value: txFee });
    expect(await pool.balanceOf(pool)).eq(parseEther("1"));
    expect(await pool.balanceOf(user)).eq(after.free + after.collateral);
    expect(await pool.debt()).eq(0);
  });

  it("An upgrade and a manual rebuy start a new DA cycle at once, the step of day 0 from the budget; no DA, nothing to renew", async function () {
    const f = await open();
    const { pool, marketing, parameters, testing, users, txFee } = f;
    const user = users[3];
    const { id } = await holderOf(f, user, 4);
    await pool.connect(user).enable(parseEther("300"), { value: txFee });
    const price5 = (await parameters.getRegular(5)).price;
    const step5 = (price5 * 3n) / 90n;
    const budget = (await pool.userView(id)).budget;

    const up = await marketing.connect(user).upgradeRegular(5, [], { value: txFee });
    console.log(`      gas: upgrade with the new DA cycle and its first purchase ${(await up.wait())!.gasUsed}`);
    await expect(up).emit(pool, "NewCycle").withArgs(id, price5 * 3n);
    await expect(up).emit(pool, "Bought");
    let v = await pool.userView(id);
    expect([v.limit, v.bought, v.budget]).deep.eq([price5 * 3n, step5, budget - step5]);
    expect(await pool.batchCount(id)).eq(2);

    // a rebuy of the same level once the income limit is low: a new cycle again, the rest of this one burns
    await testing.setLimit(user, 0);
    const rb = await marketing.connect(user).reBuy([], { value: txFee });
    await expect(rb).emit(pool, "NewCycle").withArgs(id, price5 * 3n);
    v = await pool.userView(id);
    expect([v.limit, v.bought, v.budget]).deep.eq([price5 * 3n, step5, budget - 2n * step5]);
    expect(await pool.batchCount(id)).eq(3);

    // the NFT of a user without DA: nothing to renew, the first touch reads the new price
    const other = users[4];
    const o = await holderOf(f, other, 4);
    const quiet = await marketing.connect(other).upgradeRegular(5, [], { value: txFee });
    console.log(`      gas: upgrade of a user without DA ${(await quiet.wait())!.gasUsed}`);
    await expect(quiet).not.emit(pool, "NewCycle");
    await pool.connect(other).buy(step5, false, { value: txFee });
    expect((await pool.userView(o.id)).limit).eq(price5 * 3n);
  });

  it("An auto rebuy in somebody else's purchase only marks the new limit; the sale leaves it, the button starts it", async function () {
    const f = await open();
    const { pool, marketing, account, testing, users, txFee } = f;
    const sponsor = users[3];
    const { id, nftPrice } = await holderOf(f, sponsor, 4);
    await pool.connect(sponsor).enable(parseEther("300"), { value: txFee });
    await account.connect(sponsor).toggleAutoBuy({ value: txFee });
    await testing.setLimit(sponsor, 0); // the income limit is out: the next earning rebuys the NFT
    const before = await pool.userView(id);

    // a referral buys an NFT, the sponsor's NFT is auto rebought inside that transaction
    const buyer = users[4];
    await testing.registerUser(buyer, sponsor);
    await testing.setBalance(buyer, nftPrice, 0);
    const tx = await marketing.connect(buyer).buyNFT(4, sponsor, [], { value: txFee });
    console.log(`      gas: NFT purchase with the sponsor's auto rebuy and the mark ${(await tx.wait())!.gasUsed}`);
    await expect(tx).emit(pool, "NewLimitPending").withArgs(id);
    await expect(tx).not.emit(pool, "NewCycle");
    expect(await pool.limitPending(id)).eq(true);
    let v = await pool.userView(id);
    expect([v.limit, v.bought, v.budget]).deep.eq([before.limit, before.bought, before.budget]); // the old cycle goes on
    expect(await pool.batchCount(id)).eq(1);

    // the sale does not start the new limit: it works at any slot lag
    await pool.connect(sponsor).sell((await pool.balanceOf(sponsor)) / 2n, 0, { value: txFee });
    expect(await pool.limitPending(id)).eq(true);
    // nor does taking money out of the budget: the new limit would buy its first day from it
    const w = await pool.connect(sponsor).withdraw(parseEther("1"), { value: txFee });
    await expect(w).not.emit(pool, "NewCycle");
    await expect(w).not.emit(pool, "Bought");
    expect(await pool.limitPending(id)).eq(true);

    // the button: the new cycle from the price of the auto rebuy, the step of day 0 from the budget
    const r = await pool.connect(sponsor).refreshLimit({ value: txFee });
    await expect(r).emit(pool, "NewCycle").withArgs(id, nftPrice * 3n);
    await expect(r).emit(pool, "Bought");
    expect(await pool.limitPending(id)).eq(false);
    expect(await pool.batchCount(id)).eq(2);
    v = await pool.userView(id);
    expect([v.limit, v.bought, v.budget]).deep.eq([nftPrice * 3n, (nftPrice * 3n) / 90n, before.budget - parseEther("1") - (nftPrice * 3n) / 90n]);
    await expect(pool.connect(sponsor).refreshLimit({ value: txFee })).revertedWithCustomError(pool, "NoNewLimit");
  });

  it("A wallet change moves the free DA, the pledged stay on the pool; the new wallet acts for the user", async function () {
    const f = await open();
    const { pool, daoFacet, users, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 9);
    await pool.connect(user).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    const da = await pool.balanceOf(user);
    const pledged = da / 2n;
    await pool.connect(user).loan(0, pledged, { value: txFee });

    const fresh = users[9];
    await daoFacet.connect(await daoSigner(f)).changeWallet(fresh, user);
    expect([await pool.balanceOf(user), await pool.balanceOf(fresh)]).deep.eq([0n, da - pledged]);
    expect(await pool.balanceOf(pool)).eq(parseEther("1") + pledged);

    // the collateral comes back to the new wallet, which sells everything
    await pool.connect(fresh).repay(0, (await pool.batchOf(id, 0)).debt, { value: txFee });
    expect(await pool.balanceOf(fresh)).eq(da);
    await pool.connect(fresh).sell(da, 0, { value: txFee });
    expect(await pool.balanceOf(fresh)).eq(0);
    await expect(pool.connect(user).sell(1, 0, { value: txFee })).revertedWithCustomError(pool, "UnknownUser");
  });

  it("Levels: manual from 3, autobuy from 4; unknown users", async function () {
    const f = await open();
    const { pool, users, txFee } = f;
    const { nftPrice } = await holderOf(f, users[3], 3);
    await pool.connect(users[3]).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    await expect(pool.connect(users[3]).enable(parseEther("10"), { value: txFee })).revertedWithCustomError(pool, "LevelTooLow");
    await holderOf(f, users[4], 2);
    await expect(pool.connect(users[4]).buy(1, false, { value: txFee })).revertedWithCustomError(pool, "LevelTooLow");
    await expect(pool.connect(users[9]).buy(1, false, { value: txFee })).revertedWithCustomError(pool, "UnknownUser");
  });

  it("A promo of DAO adds to the limit once a cycle", async function () {
    const f = await open();
    const { pool, dao, users, txFee } = f;
    await impersonateAccount(await dao.getAddress());
    await setBalance(await dao.getAddress(), parseEther("1"));
    const daoSigner = await ethers.getSigner(await dao.getAddress());
    const now = await time.latest();
    await expect(pool.connect(users[0]).setPromo(4, parseEther("50"), now, now + 10 * DAY)).revertedWithCustomError(pool, "OnlyDao");
    await pool.connect(daoSigner).setPromo(4, parseEther("50"), now, now + 10 * DAY);
    await expect(pool.connect(daoSigner).setPromo(4, parseEther("50"), now + 5 * DAY, now + 20 * DAY)).revertedWithCustomError(pool, "PromoOverlap");

    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    await pool.connect(user).claimPromo({ value: txFee });
    expect((await pool.userView(id)).limit).eq(nftPrice * 3n + parseEther("50"));
    await expect(pool.connect(user).claimPromo({ value: txFee })).revertedWithCustomError(pool, "PromoClaimed");
  });

  it("The node pours without minting DA; DA do not move between wallets", async function () {
    const f = await open();
    const { pool, usdt, daNode, users, service, holder, txFee } = f;
    const { nftPrice } = await holderOf(f, users[3], 4);
    await pool.connect(users[3]).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    // the multisig tops the node up through its counted way in
    await usdt.mint(holder, parseEther("100"));
    await usdt.connect(holder).approve(daNode, parseEther("100"));
    await daNode.connect(holder).deposit(parseEther("100"), NodeSource.HOLDER);
    const [liquidity, supply, price] = [await pool.liquidity(), await pool.supply(), await pool.price()];
    await daNode.connect(service).pour();
    expect(await pool.liquidity()).gt(liquidity);
    expect(await pool.supply()).eq(supply);
    expect(await pool.price()).gt(price);
    await expect(pool.connect(users[0]).addLiquidity(1)).revertedWithCustomError(pool, "OnlyNode");

    await expect(pool.connect(users[3]).transfer(users[4], 1)).revertedWithCustomError(pool, "NonTransferable");
    await expect(pool.connect(users[3]).transferFrom(users[3], users[4], 1)).revertedWithCustomError(pool, "NonTransferable");
  });
  it("Initialization takes at least one catch-up day", async function () {
    const { usdt, diamond, daNode } = await loadFixture(poolFixture);
    const other = await deployPoolProxy();
    await expect(other.initialize(usdt, diamond, daNode, 300, 0, parseEther("1"), contractTiming(MAINNET_TIMING)))
      .revertedWithCustomError(other, "OutOfRange")
      .withArgs(0, 1, ethers.MaxUint256);
  });

  it("The node pours nothing while the predeposit DA are the only DA: before the first purchase and after the last sale", async function () {
    const f = await open();
    const { pool, usdt, daNode, users, service, holder, txFee } = f;
    await usdt.mint(holder, parseEther("100"));
    await usdt.connect(holder).approve(daNode, parseEther("100"));
    await daNode.connect(holder).deposit(parseEther("100"), NodeSource.HOLDER);
    await expect(daNode.connect(service).pour()).revertedWithCustomError(pool, "NoHolders");
    await expect(daNode.connect(holder).pourByHolder(parseEther("10"))).revertedWithCustomError(pool, "NoHolders");

    const user = users[3];
    const { nftPrice } = await holderOf(f, user, 4);
    await pool.connect(user).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    await expect(daNode.connect(holder).pourByHolder(parseEther("1"))).emit(pool, "LiquidityAdded").withArgs(parseEther("1"));

    // every DA of the users sold: the predeposit DA alone again
    await pool.connect(user).sell(await pool.balanceOf(user), 0, { value: txFee });
    expect(await pool.supply()).eq(parseEther("1"));
    await expect(daNode.connect(holder).pourByHolder(parseEther("1"))).revertedWithCustomError(pool, "NoHolders");
  });

  it("A sale with a minimum to the balance: a lower income limit reverts it with nothing changed, the minimum seen passes, 0 is no minimum", async function () {
    const f = await open();
    const { pool, view, testing, daNode, users, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    await pool.connect(user).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    const amount = await pool.balanceOf(user);
    const half = amount / 2n;
    await testing.setLimit(user, parseEther("0.3"));
    const value = (half * (await pool.price())) / E18;
    const seen = splitSale(value, parseEther("0.3"), 100);
    expect(seen.toNode).gt(0n);

    // the income limit drops between the screen and the sale: the minimum stops the sale
    await testing.setLimit(user, parseEther("0.2"));
    const lower = splitSale(value, parseEther("0.2"), 100);
    await expect(pool.connect(user).sell(half, seen.toBalance, { value: txFee }))
      .revertedWithCustomError(pool, "ToBalanceBelowMin")
      .withArgs(lower.toBalance, seen.toBalance);
    expect(await pool.balanceOf(user)).eq(amount);
    expect((await view.getUser(user)).limit).eq(parseEther("0.2"));

    // the limit as it was: the minimum seen passes
    await testing.setLimit(user, parseEther("0.3"));
    await expect(pool.connect(user).sell(half, seen.toBalance, { value: txFee })).emit(pool, "Sold").withArgs(id, half, value, seen.payout);

    // no minimum: the part over the limit goes to the node as before
    const rest = await pool.balanceOf(user);
    const value2 = (rest * (await pool.price())) / E18;
    const want = splitSale(value2, (await view.getUser(user)).limit, 100);
    const tx = await pool.connect(user).sell(rest, 0, { value: txFee });
    await expect(tx).emit(daNode, "Deposited").withArgs(NodeSource.SALE_OVER_LIMIT, await pool.getAddress(), want.toNode, anyValue);
  });

  it("A sale minimum counts the manual sale only, not the stage the same transaction runs first", async function () {
    const f = await open();
    const { pool, users, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    await pool.connect(user).buy((nftPrice * 3n) / 90n, false, { value: txFee });
    const b = await pool.batchOf(id, 0);
    await time.increaseTo((b.day0 + 210n) * BigInt(DAY) + 60n); // stage 1 of the batch is due
    const part = (await pool.balanceOf(user)) / 4n;

    // what the sale pays: a dry run, then back
    const snapshot = await takeSnapshot();
    const receipt = (await (await pool.connect(user).sell(part, 0, { value: txFee })).wait())!;
    const logs = receipt.logs.filter((l: any) => l.address === pool.target).map((l: any) => pool.interface.parseLog(l)!);
    const stage = logs.find((e: any) => e.name === "AutoSale")!;
    const sold = logs.find((e: any) => e.name === "Sold")!;
    expect(stage.args.payout).gt(0n);
    const manual = sold.args.payout; // the income limit covers it all
    await snapshot.restore();

    await expect(pool.connect(user).sell(part, manual + 1n, { value: txFee }))
      .revertedWithCustomError(pool, "ToBalanceBelowMin")
      .withArgs(manual, manual + 1n);
    const tx = pool.connect(user).sell(part, manual, { value: txFee });
    await expect(tx).emit(pool, "AutoSale");
    await expect(tx).emit(pool, "Sold").withArgs(id, part, anyValue, manual);
  });

  it("A banned account takes no action in the pool; its slot still buys; the unban gives the actions back", async function () {
    const f = await open();
    const { pool, view, daoFacet, users, service, txFee } = f;
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 4);
    const step = (nftPrice * 3n) / 90n;
    await pool.connect(user).enable(step * 5n, { value: txFee });
    const dao = await daoSigner(f);
    await daoFacet.connect(dao).setBanStatus(user, true);
    expect(await view.getUserIdAndBan(user)).deep.eq([id, true]);
    expect(await view.getUserIdAndBan(users[9])).deep.eq([0n, false]);

    const calls = [
      () => pool.connect(user).buy(1, false, { value: txFee }),
      () => pool.connect(user).enable(1, { value: txFee }),
      () => pool.connect(user).topUp(1, { value: txFee }),
      () => pool.connect(user).withdraw(1, { value: txFee }),
      () => pool.connect(user).cancel({ value: txFee }),
      () => pool.connect(user).claimPromo({ value: txFee }),
      () => pool.connect(user).refreshLimit({ value: txFee }),
      () => pool.connect(user).claim({ value: txFee }),
      () => pool.connect(user).sell(1, 0, { value: txFee }),
      () => pool.connect(user).loan(0, 1, { value: txFee }),
      () => pool.connect(user).repay(0, 1, { value: txFee }),
    ];
    for (const call of calls) await expect(call()).revertedWithCustomError(pool, "UserBanned");

    // the slot buys the scheduled day of the banned subscriber, as of everybody
    const slot = (await pool.userView(id)).slot;
    const day0 = (await pool.batchOf(id, 0)).day0;
    await time.increaseTo((day0 + 1n) * BigInt(DAY) + slot * BigInt(SLOT));
    await pool.connect(service).tick(slot);
    expect(await pool.unclaimedOf(user)).gt(0n);

    await daoFacet.connect(dao).setBanStatus(user, false);
    await pool.connect(user).cancel({ value: txFee });
    expect((await pool.userView(id)).budget).eq(0n);
  });

  it("An expired NFT moved below the autobuy level stops the autobuy, the budget stays for cancel; a raised minimum stops nobody", async function () {
    const f = await open();
    const { pool, marketing, parameters, testing, view, users, txFee } = f;
    const dao = await daoSigner(f);
    expect(await parameters.getParameter(ParameterField.AutoMinLevel, 0)).eq(4n);

    // level 5 down to 3, below the minimum
    const a = users[3];
    const ua = await holderOf(f, a, 5);
    await pool.connect(a).enable(parseEther("300"), { value: txFee });
    const budget = (await pool.userView(ua.id)).budget;
    await testing.setExpiry(a, await time.latest());
    const down = await marketing.connect(a).upgradeRegular(3, [], { value: txFee });
    await expect(down).emit(pool, "BudgetChanged").withArgs(ua.id, budget, false);
    await expect(down).emit(pool, "NewCycle");
    await expect(down).not.emit(pool, "Bought");
    const v = await pool.userView(ua.id);
    expect([v.subOn, v.budget, v.bought]).deep.eq([false, budget, 0n]);
    await expect(pool.connect(a).topUp(parseEther("1"), { value: txFee })).revertedWithCustomError(pool, "LevelTooLow");
    const balance = (await view.getUser(a)).balance;
    await pool.connect(a).cancel({ value: txFee });
    expect((await view.getUser(a)).balance).eq(balance + budget);

    // level 6 down to 5, still at the minimum: the autobuy goes on
    const b = users[4];
    const ub = await holderOf(f, b, 6);
    await pool.connect(b).enable(parseEther("300"), { value: txFee });
    await testing.setExpiry(b, await time.latest());
    await expect(marketing.connect(b).upgradeRegular(5, [], { value: txFee })).emit(pool, "Bought");
    expect((await pool.userView(ub.id)).subOn).eq(true);

    // DAO raises the minimum over the level: a rebuy of the same level keeps the autobuy
    const c = users[5];
    const uc = await holderOf(f, c, 4);
    await pool.connect(c).enable(parseEther("300"), { value: txFee });
    await parameters.connect(dao).applyParameterUpdates([{ field: ParameterField.AutoMinLevel, index: 0, value: 7 }]);
    await testing.setExpiry(c, await time.latest());
    await expect(marketing.connect(c).reBuy([], { value: txFee })).emit(pool, "Bought");
    expect((await pool.userView(uc.id)).subOn).eq(true);
  });
});
