import {
  time,
  loadFixture,
  mine,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther, parseUnits } from 'ethers';
import { deployFixture } from "./utils/deployFixture";
import { NftField, ParameterField, ParameterUpdate, ProposeArgs, ProposeArgsHashed } from "./utils/testTypes";



describe("DAO", function () {
  it("Executes a proposal", async function () {
    const { users, service, dao, parameters, daoFacet, view } = await loadFixture(deployFixture)
    const timestamp = (await parameters.getRegular(1)).unlocksAfter
    await time.setNextBlockTimestamp(timestamp)
    await mine()
    const eventData = daoFacet.interface.encodeFunctionData("signatureVerifyStatus", [false])
    const propose: ProposeArgs = [[daoFacet.target], [0n], [eventData], "SignatureOff"]
    const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("SignatureOff")]

    await dao.propose(...propose)
    const proposalId = await dao.getProposalId(...proposeHashed)
    await time.increase(10)
    await mine()
    await dao.castVote(proposalId, 1)
    await dao.connect(users[0]).castVote(proposalId, 1)
    await dao.connect(users[1]).castVote(proposalId, 1)
    // await dao.connect(users[2]).castVote(proposalId, 2)
    // await dao.connect(users[3]).castVote(proposalId, 2)

    // await time.increaseTo(await dao.proposalDeadline(proposalId) + 10n)
    // await mine()
    await dao.connect(service).execute(...proposeHashed)
    expect(await view.getSignatureVerifyStatus()).eq(false)
  })

  it("Set voting period", async function () {
    const { users, service, dao, parameters, daoFacet, view } = await loadFixture(deployFixture)
    const timestamp = (await parameters.getRegular(1)).unlocksAfter
    await time.setNextBlockTimestamp(timestamp)
    await mine()
    const data = dao.interface.encodeFunctionData("setVotingPeriod", [60*60*24*7])
    // const propose: ProposeArgs = [[dao.target], [0n], [data], "setVotingPeriod"]
    const propose: ProposeArgs = [[dao.target], [0n], [data], "setVotingPeriod"]
    const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("setVotingPeriod")]
    
    // await dao.propose(...propose)
    // const proposalId = await dao.getProposalId(...proposeHashed)
    // await time.increase(10)
    // await mine()
    // await dao.castVote(proposalId, 1)
    // await dao.connect(users[0]).castVote(proposalId, 1)
    // await dao.connect(users[1]).castVote(proposalId, 1)
    // await dao.connect(users[2]).castVote(proposalId, 2)
    // await dao.connect(users[3]).castVote(proposalId, 2)

    // await time.increaseTo(await dao.proposalDeadline(proposalId) + 10n)
    // await mine()
    // await dao.connect(service).execute(...proposeHashed)
    // expect(await dao.votingPeriod()).eq(60*60*24*7)
  })

  it("Cast vote after deadline", async function () {
    const { users, service, dao, parameters, daoFacet, view } = await loadFixture(deployFixture)
    const timestamp = (await parameters.getRegular(1)).unlocksAfter
    await time.setNextBlockTimestamp(timestamp)
    await mine()
    const eventData = daoFacet.interface.encodeFunctionData("signatureVerifyStatus", [false])
    const propose: ProposeArgs = [[daoFacet.target], [0n], [eventData], "SignatureOff"]
    const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("SignatureOff")]

    await dao.propose(...propose)
    const proposalId = await dao.getProposalId(...proposeHashed)
    await time.increase(10)
    await mine()
    await dao.castVote(proposalId, 1)
    await dao.connect(users[0]).castVote(proposalId, 1)
    // await dao.connect(users[1]).castVote(proposalId, 1)
    await dao.connect(users[2]).castVote(proposalId, 2)
    // await dao.connect(users[3]).castVote(proposalId, 2)
    console.log(await dao.state(proposalId))

    await time.increaseTo(await dao.proposalDeadline(proposalId) + 10n)
    await mine()
    console.log(await dao.state(proposalId))
    await expect(dao.connect(users[2]).castVote(proposalId, 0)).revertedWithCustomError(dao, "ProposalExpired()")
  })

  it("Cast vote after 50% `for` before execute", async function () {
    // const { users, service, dao, parameters, adminFacet, view } = await loadFixture(deployFixture)
    // const timestamp = (await parameters.getRegular(1)).unlocksAfter
    // await time.setNextBlockTimestamp(timestamp)
    // await mine()
    // const eventData = adminFacet.interface.encodeFunctionData("startPriceImpactEvent", [timestamp])
    // const propose: ProposeArgs = [[adminFacet.target], [0n], [eventData], "StartEvent"]
    // const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("StartEvent")]

    // await dao.propose(...propose)
    // const proposalId = await dao.getProposalId(...proposeHashed)
    // await time.increase(10)
    // await mine()
    // await dao.castVote(proposalId, 1) //30%
    // await dao.connect(users[0]).castVote(proposalId, 1) //40%
    // await dao.connect(users[1]).castVote(proposalId, 1) //50%
    // // await dao.connect(users[2]).castVote(proposalId, 2)
    // // await dao.connect(users[3]).castVote(proposalId, 2)

    // await time.increaseTo(await dao.proposalDeadline(proposalId) + 10n)
    // await mine()
    // await expect(dao.connect(users[2]).castVote(proposalId, 0)).revertedWithCustomError(dao, "ProposalExpired()")
  })

  // it("Ban user", async function () {
  //   const { users, service, payment, dao, adminFacet, view } = await loadFixture(deployFixture)
  //   await payment.connect(users[0]).deposit(parseUnits("5000"), { value: await view.getTxFee() })
  //   const eventData = adminFacet.interface.encodeFunctionData("setBanStatus", [users[0].address, true])
  //   const propose: ProposeArgs = [[adminFacet.target], [0n], [eventData], "Ban"]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("Ban")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect((await view.getUser(users[0])).isBanned).eq(true)
  // })

  // it("Change wallet", async function () {
  //   const { deployer, users, service, dao, parameters, adminFacet, view } = await loadFixture(deployFixture)
  //   const timestamp = (await parameters.getRegular(1)).unlocksAfter
  //   await time.setNextBlockTimestamp(timestamp)
  //   await mine()
  //   const eventData = adminFacet.interface.encodeFunctionData("changeWallet", [users[0].address, deployer.address])
  //   const propose: ProposeArgs = [[adminFacet.target], [0n], [eventData], "Change wallet"]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("Change wallet")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect(await view.getUserAddressById(1)).eq(users[0].address)
  // })

  // it("Change disabled status", async function () {
  //   const { users, service, dao, parameters, adminFacet } = await loadFixture(deployFixture)
  //   const eventData = parameters.interface.encodeFunctionData("setDisabledStatus", [1n, true])
  //   const propose: ProposeArgs = [[adminFacet.target], [0n], [eventData], "Change token disabled status"]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("Change token disabled status")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect((await parameters.getRegular(1n)).isDisabled).eq(true)
  // })

  // it("Suspend token from mining", async function () {
  //   const { users, service, dao, adminFacet, view } = await loadFixture(deployFixture)
  //   const eventData = adminFacet.interface.encodeFunctionData("suspendToken", [1n, true])
  //   const propose: ProposeArgs = [[adminFacet.target], [0n], [eventData], "Suspend token from mining"]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("Suspend token from mining")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect(await view.getTokenDisabledStatus(1n)).eq(true)
  // })

  // it("Set farming periods", async function () {
  //   const { users, service, dao, adminFacet, view } = await loadFixture(deployFixture)
  //   const eventData = adminFacet.interface.encodeFunctionData("suspendToken", [1n, true])
  //   const propose: ProposeArgs = [[adminFacet.target], [0n], [eventData], "Set farming periods"]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("Set farming periods")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect(await view.getTokenDisabledStatus(1n)).eq(true)
  // })

  // it("Change NFT", async function () {
  //   const { users, service, dao, parameters, adminFacet } = await loadFixture(deployFixture)
  //   const newPrice = parseEther("75")
  //   const eventData = parameters.interface.encodeFunctionData("changeNFT", [2n, [
  //     {
  //       field: NftField.Price,
  //       value: newPrice
  //     }
  //   ]])
  //   const propose: ProposeArgs = [[adminFacet.target], [0n], [eventData], "Change wallet"]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("Change wallet")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect((await parameters.getRegularPrice(2n))).eq(newPrice)
  // })

  // it("Change TxFeeRanges", async function () {
  //   const { users, service, dao, parameters, view } = await loadFixture(deployFixture)
  //   const eventData = parameters.interface.encodeFunctionData("setTxFeeRanges", [0, parseEther("1")])
  //   const propose: ProposeArgs = [[parameters.target], [0n], [eventData], ""]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect(await view.getTxFeeRanges()).deep.eq([0n, parseEther("1")])
  // })

  // it("Change DAO", async function () {
  //   const { users, service, adminFacet, dao, parameters, view, govToken } = await loadFixture(deployFixture)
  //   const eventData = adminFacet.interface.encodeFunctionData("setDAO", [service.address])
  //   const propose: ProposeArgs = [[parameters.target], [0n], [eventData], ""]
  //   const proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)
  //   expect((await view.getContracts()).dao).eq(service.address)
  //   await expect(govToken.connect(service).forceTokenTransfer(users[0], users[1], 1)).not.reverted
  // })


  // it("Change all parameters", async function () {
  //   const { users, service, dao, parameters } = await loadFixture(deployFixture)
  //   const updates: ParameterUpdate[] = []

  //   updates.push({ field: ParameterField.AccumulativeTransferFee, index: 0n, value: 100n })
  //   updates.push({ field: ParameterField.AccumulativePercent, index: 0n, value: 150n })
  //   updates.push({ field: ParameterField.AccumulativeUseFee, index: 0n, value: 100n })
  //   updates.push({ field: ParameterField.SponsorPercentFirst, index: 0n, value: 250n })
  //   updates.push({ field: ParameterField.SponsorPercent, index: 0n, value: 100n })
  //   updates.push({ field: ParameterField.TokenReservePercentFirst, index: 0n, value: 100n })
  //   updates.push({ field: ParameterField.TokenReservePercent, index: 0n, value: 200n })
  //   updates.push({ field: ParameterField.ToDevsPercentFirst, index: 0n, value: 20n })
  //   updates.push({ field: ParameterField.ToDevsPercent, index: 0n, value: 30n })
  //   updates.push({ field: ParameterField.Fee, index: 0n, value: 150n })
  //   updates.push({ field: ParameterField.LoanFee, index: 0n, value: 20n })
  //   updates.push({ field: ParameterField.WithdrawalFee, index: 0n, value: 10n })
  //   updates.push({ field: ParameterField.GiftPrice, index: 0n, value: 5_000000n })
  //   updates.push({ field: ParameterField.ClaimFrozenSponsorPercent, index: 0n, value: 30n })
  //   updates.push({ field: ParameterField.BusinessSalePrice, index: 0n, value: 4_000000n })
  //   updates.push({ field: ParameterField.AccumulativeDecayTime, index: 0n, value: BigInt(90 * 24 * 60 * 60) })
  //   updates.push({ field: ParameterField.DecayTimeNFTM, index: 0n, value: BigInt(24 * 60 * 60) })
  //   updates.push({ field: ParameterField.TotalDistributePercent, index: 0n, value: 490n })
  //   updates.push({ field: ParameterField.GiftHoldLimit, index: 0n, value: 15n })
  //   updates.push({ field: ParameterField.BusinessSale, index: 0n, value: 1n })
  //   updates.push({ field: ParameterField.MatchingThreshold, index: 1n, value: 1_200_000000n })
  //   updates.push({ field: ParameterField.AccumulativeClaimDistributeSponsor, index: 0n, value: 10n })
  //   updates.push({ field: ParameterField.AccumulativeClaimDistributeCompany, index: 0n, value: 20n })
  //   updates.push({ field: ParameterField.AccumulativeClaimDistributeTokenReserve, index: 0n, value: 970n })
  //   updates.push({ field: ParameterField.AccumulativeClaimDistributeGiftCompany, index: 0n, value: 40n })
  //   updates.push({ field: ParameterField.AccumulativeClaimDistributeGiftSponsor, index: 0n, value: 50n })
  //   updates.push({ field: ParameterField.AccumulativeClaimDistributeGiftTokenReserve, index: 0n, value: 910n })
  //   updates.push({ field: ParameterField.Distribution, index: 1n, value: 15n })
  //   updates.push({ field: ParameterField.Distribution, index: 2n, value: 25n })
  //   updates.push({ field: ParameterField.AutoSellPeriods, index: 0n, value: BigInt(60 * 24 * 60 * 60) })

  //   const data = parameters.interface.encodeFunctionData("applyParameterUpdates", [updates])

  //   const propose: ProposeArgs = [[parameters], [0n], [data], "AllParameters"]
  //   const proposeHashed: ProposeArgsHashed = [[parameters], [0n], [data], ethers.id("AllParameters")]

  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)

  //   const params = await parameters.getParameters()

  //   expect(params.giftHoldLimit).eq(updates[ParameterField.GiftHoldLimit].value)
  //   expect(params.accumulativeDecayTime).eq(updates[ParameterField.AccumulativeDecayTime].value)
  //   expect(params.distribution[2]).eq(updates[ParameterField.Distribution + 1].value)
  //   expect(params.fee).eq(updates[ParameterField.Fee].value)
  // })
});
