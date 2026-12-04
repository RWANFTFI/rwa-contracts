import { loadFixture, mine, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { upgrades } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { deployPoolProxy } from "./utils/daLibraries";
import { DEMO_TIMING, contractTiming } from "../scripts/helpers/daTiming";

// The testnet demo profile (scripts/helpers/daTiming.ts) with the real diamond: the same TokenReserveV2, a short DA day.
// The checks follow the profile, not its numbers: the limit opens by the window steps and is whole on the last window
// day, the slot of the next day comes within a DA day, the claim deadline is stage 1, loans `loanInterval` apart and
// none `loanCutoff` days before a stage, the batch closed from stage 4. The logic of the profile is checked against the
// reference in test/DAv2TokenReserve.ts (demo seeds).

const DAY = BigInt(DEMO_TIMING.day);
const SLOT = DAY / 144n;
const WINDOW = BigInt(DEMO_TIMING.window);
const LAST = WINDOW - 1n; // the window day that opens the rest of the limit
const [STAGE1, , , STAGE4] = DEMO_TIMING.stages.map(BigInt);
const CUTOFF = BigInt(DEMO_TIMING.loanCutoff);

describe("DA v2: the demo timing profile", function () {
  async function demoFixture() {
    const f = await deployFixture();
    const { usdt, view, testing, adminContract, daNode, marketing, holder } = f;
    const pool = await deployPoolProxy();
    await usdt.approve(pool, parseEther("1"));
    await pool.initialize(usdt, marketing, daNode, 300, 10, parseEther("1"), contractTiming(DEMO_TIMING));
    await testing.setContracts({ ...(await view.getContracts()).toObject(), tokenReserve: await pool.getAddress() });
    await adminContract.grantRole(await adminContract.SERVICE_ROLE(), pool);
    await adminContract.grantRole(await adminContract.ADMIN_ROLE(), pool);
    await pool.connect(f.admin).setSwitches(true, true);
    return { ...f, pool };
  }

  async function holderOf(f: any, signer: any, level: number) {
    const { parameters, marketing, testing, view, deployer, txFee } = f;
    await testing.registerUser(signer, deployer);
    await testing.setBalance(signer, (await parameters.getRegular(level)).price, 0);
    await marketing.connect(signer).buyNFT(level, deployer, [], { value: txFee });
    await testing.setBalance(signer, parseEther("10000"), 0);
    await f.usdt.mint(await marketing.getAddress(), parseEther("10000"));
    return { id: await view.getUserIdByAddress(signer), nftPrice: (await parameters.getRegular(level)).price };
  }

  it("Keeps the bounds of the demo: stage 1 within 30 minutes of the whole limit, the cycle within 5 hours", async function () {
    expect((STAGE1 - LAST) * DAY).lt(30n * 60n);
    expect(STAGE4 * DAY).lte(5n * 3600n);
  });

  it("The limit opens over the window, the slot of the next day within a DA day, stage 1 on its day, loans by the profile", async function () {
    const f = await loadFixture(demoFixture);
    const { pool, service, users, txFee } = f;
    expect([...(await pool.timing())]).deep.eq(Object.values(contractTiming(DEMO_TIMING)).map(BigInt));
    const user = users[3];
    const { id, nftPrice } = await holderOf(f, user, 8);
    const limit = nftPrice * 3n;
    const step = limit / WINDOW;
    await pool.connect(user).enable(step * 3n, { value: txFee });
    const { slot } = await pool.userView(id);
    const b = await pool.batchOf(id, 0);
    const day0 = b.day0;
    expect(b.deadline - day0).eq(STAGE1); // 120 days of the mainnet profile after the window: stage 1, as on mainnet

    // the slot of DA day 1: not before its time, at most a DA day away
    const slotDue = (day0 + 1n) * DAY + slot * SLOT;
    expect(slotDue - BigInt(await time.latest())).lte(DAY);
    await time.setNextBlockTimestamp(slotDue - 1n);
    await expect(pool.connect(service).tick(slot)).not.emit(pool, "SlotBought");
    await time.setNextBlockTimestamp(slotDue);
    await expect(pool.connect(service).tick(slot)).emit(pool, "SlotBought");
    await pool.connect(user).claim({ value: txFee });

    // a loan, the next one `loanInterval` later
    const da = await pool.balanceOf(user);
    await pool.connect(user).loan(0, da / 4n, { value: txFee });
    const next = await pool.loanAfter(id);
    expect(next - BigInt(await time.latest())).eq(BigInt(DEMO_TIMING.loanInterval));
    await time.setNextBlockTimestamp(next - 1n);
    await expect(pool.connect(user).loan(0, da / 4n, { value: txFee })).revertedWithCustomError(pool, "LoanTooEarly");

    // the window opens by a step a day, the whole limit on its last day
    await time.increaseTo((day0 + LAST - 1n) * DAY);
    await mine();
    expect((await pool.availableOf(id)).opened).eq(step * LAST);
    await time.increaseTo((day0 + LAST) * DAY);
    await mine();
    expect((await pool.availableOf(id)).opened).eq(limit);

    // no new loan against the batch `loanCutoff` days before stage 1: day stage1 - cutoff still can, the next one
    // cannot (mainnet: 180 and 181)
    await time.increaseTo((day0 + STAGE1 - CUTOFF) * DAY);
    await mine();
    await pool.connect(user).loan.staticCall(0, da / 4n, { value: txFee });
    await time.increaseTo((day0 + STAGE1 - CUTOFF + 1n) * DAY);
    await expect(pool.connect(user).loan(0, da / 4n, { value: txFee })).revertedWithCustomError(pool, "AutoSaleSoon");

    // stage 1 on its day of the batch
    await time.setNextBlockTimestamp((day0 + STAGE1) * DAY - 1n);
    await expect(pool.connect(service).autosell([id])).not.emit(pool, "AutoSale");
    await time.setNextBlockTimestamp((day0 + STAGE1) * DAY);
    await expect(pool.connect(service).autosell([id])).emit(pool, "AutoSale");
    expect((await pool.batchOf(id, 0)).stagesDone).eq(1n);

    // from stage 4 the batch takes no purchases
    await time.increaseTo((day0 + STAGE4) * DAY);
    await mine();
    await expect(pool.connect(user).buy(1, false, { value: txFee })).revertedWithCustomError(pool, "BatchClosed");
    expect((await pool.batchOf(id, 0)).stagesDone).eq(1n); // the stages run with the next action or row
    await pool.connect(service).autosell([id]);
    expect((await pool.batchOf(id, 0)).stagesDone).eq(4n);
  });
});
