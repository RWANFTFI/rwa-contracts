import {
  time,
  loadFixture,
  mine,
  impersonateAccount,
  setBalance,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { MaxUint256, parseEther, parseUnits } from 'ethers';
import { depositSigned } from "./utils/testHelpers";
import { deployFixture } from "./utils/deployFixture";
import { AddressKind } from "./utils/testTypes";
import { DAO } from '../typechain-types/contracts/DAO';

type ProposeArgs = Parameters<DAO['propose']>;
type ProposeArgsHashed = Parameters<DAO['getProposalId']>;
type ParameterUpdate = { field: number, index: bigint, value: bigint }

enum GiftField {
  Price,
  Limit,
  Supply
}

enum NftField {
  Price,
  Limit,
  AutoBuys,
  FarmingTime,
  MiningTime,
  EarnLevels
}

describe("Admin", function () {
  it("Change gift NFT", async function () {
    const { parameters, admin } = await loadFixture(deployFixture)
    const newPrice = parseEther("101")
    const newLimit = parseEther("150")
    const newSupply = 10000

    await parameters.connect(admin).changeGiftNFT(1n, [
      {
        field: GiftField.Price,
        value: newPrice
      },
      {
        field: GiftField.Limit,
        value: newLimit
      },
      {
        field: GiftField.Supply,
        value: newSupply
      }
    ])
    const gift = await parameters.getGift(1)
    expect(gift.price).eq(newPrice)
    expect(gift.limit).eq(newLimit)
    expect(gift.supply).eq(newSupply)
  })

  it("Gift NFT limit has no upper bound, other fields keep the range", async function () {
    const { parameters, admin } = await loadFixture(deployFixture)
    // gift level 1: limit 100..300, price 100..200
    const limit = parseEther("1000000")
    await parameters.connect(admin).changeGiftNFT(1n, [{ field: GiftField.Limit, value: limit }])
    expect((await parameters.getGift(1)).limit).eq(limit)

    await expect(parameters.connect(admin).changeGiftNFT(1n, [{ field: GiftField.Limit, value: parseEther("99") }]))
      .revertedWithCustomError(parameters, "OutOfRange")
      .withArgs(parseEther("99"), parseEther("100"), MaxUint256)
    await expect(parameters.connect(admin).changeGiftNFT(1n, [{ field: GiftField.Price, value: parseEther("201") }]))
      .revertedWithCustomError(parameters, "OutOfRange")
      .withArgs(parseEther("201"), parseEther("100"), parseEther("200"))
  })

  it("Regular NFT limit and price keep their ranges, the upper bounds from the DA v2 init", async function () {
    const { parameters, dao } = await loadFixture(deployFixture)
    await impersonateAccount(await dao.getAddress())
    await setBalance(await dao.getAddress(), parseEther("1"))
    const daoSigner = await ethers.getSigner(await dao.getAddress())
    // regular level 1: limit 50..750 (x10 of 75), price 28..105 (x3 of 35)
    await parameters.connect(daoSigner).changeNFT(1n, [{ field: NftField.Limit, value: parseEther("750") }])
    expect((await parameters.getRegular(1)).limit).eq(parseEther("750"))

    await expect(parameters.connect(daoSigner).changeNFT(1n, [{ field: NftField.Limit, value: parseEther("751") }]))
      .revertedWithCustomError(parameters, "OutOfRange")
      .withArgs(parseEther("751"), parseEther("50"), parseEther("750"))
    await expect(parameters.connect(daoSigner).changeNFT(1n, [{ field: NftField.Limit, value: parseEther("49") }]))
      .revertedWithCustomError(parameters, "OutOfRange")
      .withArgs(parseEther("49"), parseEther("50"), parseEther("750"))
    await expect(parameters.connect(daoSigner).changeNFT(1n, [{ field: NftField.Price, value: parseEther("106") }]))
      .revertedWithCustomError(parameters, "OutOfRange")
      .withArgs(parseEther("106"), parseEther("28"), parseEther("105"))
  })

  it("The diamond ignores the sanctions list, the entry stays in storage", async function () {
    const { deployer, signer, users, parameters, marketing, payment, view, txFee } = await loadFixture(deployFixture)
    const sanctions = await ethers.getContractAt("SanctionsList", await view.getAdditionalContract("SANCTIONS_CONTRACT"))
    await sanctions.addToSanctionsList([users[0]])
    expect(await sanctions.isSanctioned(users[0])).eq(true)

    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const nft = await parameters.getRegular(1)
    await depositSigned(payment, signer, users[0], nft.price, txFee)
    await expect(marketing.connect(users[0]).buyNFT(1, deployer, [], { value: txFee })).not.reverted
    expect((await view.getUser(users[0])).tokenId).not.eq(0)
  })

  // bug bounty #6
  it("Holder change emits AddressUpdated (HOLDER)", async function () {
    const { holder, users, adminFacet, view } = await loadFixture(deployFixture)
    await expect(adminFacet.connect(holder).changeHolder(users[0]))
      .emit(adminFacet, "AddressUpdated").withArgs(AddressKind.HOLDER, 0, users[0].address)
    expect(await view.getHolderAddress()).eq(users[0].address)
  })

  it("Reduce limit", async function () {
    const { deployer, signer, holder, users, admin, usdt, dao, parameters, marketing, resolver, payment, tree, gift, regular, view, tokenReserve, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const nft = await parameters.getRegular(9)
    const params = await parameters.getParameters()
    await depositSigned(payment, signer, users[0], nft.price, txFee)
    await marketing.connect(users[0]).buyNFT(9, deployer, [], { value: txFee })

    await usdt.connect(admin).approve(payment, MaxUint256)

    const amount = parseEther("1500")

    const userBefore1 = await view.getUser(users[0])
    let tx = await payment.connect(admin).reduceLimit(users[0], amount, false, "without fee")
    const userBefore2 = await view.getUser(users[0])
    let tx2 = await payment.connect(admin).reduceLimit(users[0], amount, true, "with fee")
    const userAfter = await view.getUser(users[0])

    await expect(tx).changeTokenBalances(usdt, [admin, payment], [-amount, amount])
    await expect(tx2).changeTokenBalances(usdt, [admin, payment], [-amount, amount])

    expect(userBefore2.limit).eq(userBefore1.limit - amount)
    expect(userAfter.limit).eq(userBefore2.limit - amount)

    expect(userBefore2.balance).eq(userBefore1.balance + amount)
    expect(userAfter.balance).eq(userBefore2.balance + amount * (1000n - params.fee) / 1000n)
  })

  it("Claim inactive votes", async function () {
    const { deployer, service, holder, users, admin, govToken, usdt, dao, parameters, daoFacet, marketing, resolver, payment, tree, gift, regular, view, tokenReserve, txFee } = await loadFixture(deployFixture)
    const timestamp = (await parameters.getRegular(1)).unlocksAfter
    await time.setNextBlockTimestamp(timestamp)
    await mine()
    let eventData = daoFacet.interface.encodeFunctionData("signatureVerifyStatus", [false])
    let propose: ProposeArgs = [[daoFacet.target], [0n], [eventData], "SignatureOff"]
    let proposeHashed: ProposeArgsHashed = [propose[0], propose[1], propose[2], ethers.id("SignatureOff")]
    await dao.propose(...propose)
    let proposalId = await dao.getProposalId(...proposeHashed)
    await time.increase(10)
    await mine()
    await dao.castVote(proposalId, 1)
    await dao.connect(users[0]).castVote(proposalId, 1)
    await dao.connect(users[1]).castVote(proposalId, 1)
    await dao.connect(service).execute(...proposeHashed)
    expect(await view.getSignatureVerifyStatus()).eq(false)

    await time.increase(60 * 60 * 24 * 31)
    await mine()

    await expect(dao.claimInactive(users[1], users[2])).revertedWithCustomError(dao, "NoRecentGovernanceActivity")

    eventData = daoFacet.interface.encodeFunctionData("signatureVerifyStatus", [true])
    propose = [[daoFacet.target], [0n], [eventData], "SignatureOn"]
    proposeHashed = [propose[0], propose[1], propose[2], ethers.id("SignatureOn")]

    await dao.propose(...propose)
    proposalId = await dao.getProposalId(...proposeHashed)
    await time.increase(10)
    await mine()
    await dao.castVote(proposalId, 1)
    await dao.connect(users[0]).castVote(proposalId, 1)

    await expect(dao.claimInactive(users[1], users[2])).revertedWithCustomError(dao, "GracePeriod")


    await time.increase(60 * 60 * 24 * 7)
    await mine()

    const balance = await govToken.balanceOf(users[1])

    await expect(dao.claimInactive(users[0], users[2])).revertedWithCustomError(dao, "UserIsActive")
    let tx = await dao.claimInactive(users[1], users[2])
    expect(tx).changeTokenBalances(govToken, [users[1], users[2]], [-balance, balance])
  })

  it("Default admin transfer", async function () {
    const { deployer, service, holder, users, adminContract} = await loadFixture(deployFixture)
    await adminContract.grantRole(await adminContract.DEFAULT_ADMIN_ROLE(), users[1])
    await adminContract.renounceRole(await adminContract.DEFAULT_ADMIN_ROLE(), deployer)
    expect(await adminContract.hasRole(await adminContract.DEFAULT_ADMIN_ROLE(), users[1])).eq(true)
    expect(await adminContract.hasRole(await adminContract.DEFAULT_ADMIN_ROLE(), deployer)).eq(false)
  })
});
