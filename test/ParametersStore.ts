import { impersonateAccount, loadFixture, setBalance } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { ParameterField } from "./utils/testTypes";

// The diamond parameters stored by key "field, index": every key has a value inside its DAO
// range, one update path for every field, the getters keep the old shapes, the move from the old structure

// the array fields with their lengths, every other field is a single value at index 0
const LENGTHS: Partial<Record<ParameterField, number>> = {
  [ParameterField.MatchingThreshold]: 3,
  [ParameterField.Distribution]: 22,
  [ParameterField.AutoSellPeriods]: 4,
  [ParameterField.AutoSellPercents]: 3,
};
const FIELDS = Object.values(ParameterField).filter((v) => typeof v === "number") as ParameterField[];
const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

async function withDao() {
  const f = await loadFixture(deployFixture);
  await impersonateAccount(await f.dao.getAddress());
  await setBalance(await f.dao.getAddress(), parseEther("1"));
  const daoSigner = await ethers.getSigner(await f.dao.getAddress());
  return { ...f, daoSigner };
}

describe("Parameters stored by key", function () {
  it("The test enum is the contract enum", async function () {
    const { parameters } = await loadFixture(deployFixture);
    await parameters.getParameter(FIELDS.length - 1, 0);
    // a value past the enum does not decode
    await expect(parameters.getParameter(FIELDS.length, 0)).reverted;
  });

  it("Every key has a range and a value inside it", async function () {
    const { parameters } = await loadFixture(deployFixture);
    // keys whose range is 0..0 on purpose: the value is fixed at zero
    const zero = [`${ParameterField.MatchingThreshold}[0]`, `${ParameterField.Distribution}[0]`];
    for (const field of FIELDS) {
      for (let index = 0; index < (LENGTHS[field] ?? 1); index++) {
        const key = `${field}[${index}]`;
        const value = await parameters.getParameter(field, index);
        const [min, max] = await parameters.getParameterRange(field, index);
        expect(value >= min && value <= max, `${ParameterField[field]}[${index}] = ${value}, range ${min}..${max}`).eq(true);
        if (!zero.includes(key)) expect(max, `${ParameterField[field]}[${index}] has no range`).gt(0n);
      }
      // nothing past the length
      const past = LENGTHS[field] ?? 1;
      expect(await parameters.getParameter(field, past)).eq(0n);
      expect(await parameters.getParameterRange(field, past)).deep.eq([0n, 0n]);
    }
  });

  it("The getters give the values of the keys", async function () {
    const { parameters } = await loadFixture(deployFixture);
    const p = await parameters.getParameters();
    const get = (field: ParameterField, index = 0) => parameters.getParameter(field, index);
    expect(p.accumulativeTransferFee).eq(await get(ParameterField.AccumulativeTransferFee));
    expect(p.accumulativePercent).eq(await get(ParameterField.AccumulativePercent));
    expect(p.accumulativeUseFee).eq(await get(ParameterField.AccumulativeUseFee));
    expect(p.sponsorPercentFirst).eq(await get(ParameterField.SponsorPercentFirst));
    expect(p.sponsorPercent).eq(await get(ParameterField.SponsorPercent));
    expect(p.tokenReservePercentFirst).eq(await get(ParameterField.TokenReservePercentFirst));
    expect(p.tokenReservePercent).eq(await get(ParameterField.TokenReservePercent));
    expect(p.toDevsPercentFirst).eq(await get(ParameterField.ToDevsPercentFirst));
    expect(p.toDevsPercent).eq(await get(ParameterField.ToDevsPercent));
    expect(p.matchingPercent).eq(await get(ParameterField.MatchingPercent));
    expect(p.fee).eq(await get(ParameterField.Fee));
    expect(p.loanFee).eq(await get(ParameterField.LoanFee));
    expect(p.withdrawalFee).eq(await get(ParameterField.WithdrawalFee));
    expect(p.giftPrice).eq(await get(ParameterField.GiftPrice));
    expect(p.claimFrozenSponsorPercent).eq(await get(ParameterField.ClaimFrozenSponsorPercent));
    expect(p.businessSaleFee).eq(await get(ParameterField.BusinessSalePrice));
    expect(p.accumulativeDecayTime).eq(await get(ParameterField.AccumulativeDecayTime));
    expect(p.decayTimeNFTM).eq(await get(ParameterField.DecayTimeNFTM));
    expect(p.totalDistributePercent).eq(await get(ParameterField.TotalDistributePercent));
    expect(p.giftHoldLimit).eq(await get(ParameterField.GiftHoldLimit));
    expect(p.businessSale).eq((await get(ParameterField.BusinessSale)) !== 0n);
    for (let i = 0; i < 3; i++) expect(p.matchingThresholds[i]).eq(await get(ParameterField.MatchingThreshold, i));
    for (let i = 0; i < 22; i++) expect(p.distribution[i]).eq(await get(ParameterField.Distribution, i));
    for (let i = 0; i < 4; i++) expect(p.autoSellPeriods[i]).eq(await get(ParameterField.AutoSellPeriods, i));
    expect([...p.accumulativeClaimDistribute]).deep.eq([
      await get(ParameterField.AccumulativeClaimDistributeSponsor),
      await get(ParameterField.AccumulativeClaimDistributeCompany),
      await get(ParameterField.AccumulativeClaimDistributeTokenReserve),
    ]);
    expect([...p.accumulativeClaimDistributeGift]).deep.eq([
      await get(ParameterField.AccumulativeClaimDistributeGiftSponsor),
      await get(ParameterField.AccumulativeClaimDistributeGiftCompany),
      await get(ParameterField.AccumulativeClaimDistributeGiftTokenReserve),
    ]);
    expect(json(await parameters.matchingThresholds())).eq(json(p.matchingThresholds));
    expect(json(await parameters.distribution())).eq(json(p.distribution));
    expect(json(await parameters.autoSellPeriods())).eq(json(p.autoSellPeriods));
    expect(json(await parameters.accumulativeClaimDistribute())).eq(json(p.accumulativeClaimDistribute));
    expect(json(await parameters.accumulativeClaimDistributeGift())).eq(json(p.accumulativeClaimDistributeGift));
    expect(await parameters.getFee()).eq(p.fee);
    expect(await parameters.getLoanFee()).eq(p.loanFee);
  });

  it("DAO changes a single value, an array element and the tree shares together", async function () {
    const { parameters, daoSigner } = await withDao();
    const before = await parameters.getParameters();
    const updates = [
      { field: ParameterField.Fee, index: 0n, value: 150n },
      { field: ParameterField.MatchingThreshold, index: 2n, value: parseEther("7000") },
      // one tree level takes 10 more, the total follows it
      { field: ParameterField.Distribution, index: 1n, value: before.distribution[1] + 10n },
      { field: ParameterField.TotalDistributePercent, index: 0n, value: before.totalDistributePercent + 10n },
    ];
    await expect(parameters.connect(daoSigner).applyParameterUpdates(updates)).emit(parameters, "ParametersUpdated");
    const after = await parameters.getParameters();
    expect(after.fee).eq(150n);
    expect([...after.matchingThresholds]).deep.eq([before.matchingThresholds[0], before.matchingThresholds[1], parseEther("7000")]);
    expect(after.distribution[1]).eq(before.distribution[1] + 10n);
    expect(after.totalDistributePercent).eq(before.totalDistributePercent + 10n);
    // nothing else moved
    const rest = (p: any) => json({ ...p.toObject(true), fee: 0, matchingThresholds: 0, distribution: 0, totalDistributePercent: 0 });
    expect(rest(after)).eq(rest(before));
    expect([...after.distribution].filter((_, i) => i !== 1)).deep.eq([...before.distribution].filter((_, i) => i !== 1));
  });

  it("The sums are still checked", async function () {
    const { parameters, daoSigner } = await withDao();
    const p = await parameters.getParameters();
    // a tree level without the total
    await expect(parameters.connect(daoSigner).applyParameterUpdates([
      { field: ParameterField.Distribution, index: 1n, value: p.distribution[1] + 10n },
    ])).revertedWithCustomError(parameters, "WrongPercentageSum").withArgs(2);
    // the shares of the accumulative claim
    await expect(parameters.connect(daoSigner).applyParameterUpdates([
      { field: ParameterField.AccumulativeClaimDistributeSponsor, index: 0n, value: p.accumulativeClaimDistribute[0] - 1n },
    ])).revertedWithCustomError(parameters, "WrongPercentageSum").withArgs(0);
  });

  it("The matching percent and the auto sale periods cannot be changed, a key without a range is refused", async function () {
    const { parameters, daoSigner } = await withDao();
    const percent = await parameters.getParameter(ParameterField.MatchingPercent, 0);
    await expect(parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.MatchingPercent, index: 0n, value: percent + 1n }]))
      .revertedWithCustomError(parameters, "OutOfRange").withArgs(percent + 1n, percent, percent);
    // the stage days of DA v2 do not change: the periods of the old TokenReserve keep their values
    for (let index = 0; index < 4; index++) {
      const period = await parameters.getParameter(ParameterField.AutoSellPeriods, index);
      expect(await parameters.getParameterRange(ParameterField.AutoSellPeriods, index)).deep.eq([period, period]);
      await expect(parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.AutoSellPeriods, index: BigInt(index), value: period + 1n }]))
        .revertedWithCustomError(parameters, "OutOfRange").withArgs(period + 1n, period, period);
    }
    // past the length of an array field, and past the old cap of 22
    for (const index of [3n, 22n, 1000n]) {
      await expect(parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.MatchingThreshold, index, value: 0n }]))
        .revertedWithCustomError(parameters, "OutOfRange").withArgs(index, 0n, 0n);
    }
  });
});

describe("Parameters: the move from the old structure", function () {
  const legacy = {
    accumulativeTransferFee: 201n,
    accumulativePercent: 202n,
    accumulativeUseFee: 203n,
    sponsorPercentFirst: 301n,
    sponsorPercent: 204n,
    tokenReservePercentFirst: 11n,
    tokenReservePercent: 101n,
    toDevsPercentFirst: 71n,
    toDevsPercent: 72n,
    matchingPercent: 51n,
    fee: 52n,
    loanFee: 53n,
    withdrawalFee: 54n,
    giftPrice: 55n,
    claimFrozenSponsorPercent: 56n,
    businessSaleFee: parseEther("57"),
    accumulativeDecayTime: 58n,
    decayTimeNFTM: 59n,
    totalDistributePercent: 253n, // 1 + 2 + … + 22
    giftHoldLimit: 60n,
    businessSale: true,
    matchingThresholds: [1n, parseEther("2000"), parseEther("3000")],
    accumulativeClaimDistribute: [250n, 50n, 700n],
    accumulativeClaimDistributeGift: [150n, 40n, 810n],
    distribution: Array.from({ length: 22 }, (_, i) => BigInt(i + 1)),
    autoSellPeriods: [100n, 200n, 300n, 400n],
  };

  async function old() {
    const h = await ethers.deployContract("ParametersMigrationHarness");
    await h.fillLegacy(legacy as any);
    return h;
  }

  it("Before the move the keys are empty", async function () {
    const h = await old();
    expect(await h.get(ParameterField.Fee, 0)).eq(0n);
    expect((await h.parameters()).fee).eq(0n);
  });

  it("Every field of the old structure lands under its key", async function () {
    const h = await old();
    await expect(h.migrate()).emit(h, "ParametersMigrated");
    expect(json(((await h.parameters()) as any).toObject(true))).eq(json(legacy));
    // each value under its own key, not only the same structure back
    expect(await h.get(ParameterField.Fee, 0)).eq(52n);
    expect(await h.get(ParameterField.LoanFee, 0)).eq(53n);
    expect(await h.get(ParameterField.BusinessSale, 0)).eq(1n);
    expect(await h.get(ParameterField.AccumulativeClaimDistributeCompany, 0)).eq(50n);
    expect(await h.get(ParameterField.AccumulativeClaimDistributeGiftTokenReserve, 0)).eq(810n);
    expect(await h.get(ParameterField.Distribution, 21)).eq(22n);
    expect(await h.get(ParameterField.MatchingThreshold, 2)).eq(parseEther("3000"));
    expect(await h.get(ParameterField.AutoSellPeriods, 3)).eq(400n);
    expect(await h.range(ParameterField.MatchingPercent, 0)).deep.eq([51n, 51n]);
  });

  it("A second run does not bring the old values back", async function () {
    const h = await old();
    await h.migrate();
    await h.set(ParameterField.Fee, 0, 99n);
    await expect(h.migrate()).not.emit(h, "ParametersMigrated");
    expect(await h.get(ParameterField.Fee, 0)).eq(99n);
  });

  it("An empty old structure does not pass", async function () {
    const h = await ethers.deployContract("ParametersMigrationHarness");
    await expect(h.migrate()).revertedWithCustomError(h, "WrongPercentageSum");
  });
});
