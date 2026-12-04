import {
  time,
  loadFixture,
  mine,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { deployFixture } from "./utils/deployFixture";
import { signDP, signGift, signSell, signVoucher, signWD, signatureDeadline } from "./utils/testHelpers";
import { parseEther, parseUnits } from 'ethers';
import { ParameterField, ProposeArgs, ProposeArgsHashed } from "./utils/testTypes";

describe("Signatures", function () {
  it("Transfer Voucher", async function () {
    const { users, payment, resolver, signer, voucher, txFee } = await loadFixture(deployFixture)
    const user = users[0]
    const recipient = users[1]
    const value = ethers.parseEther("500")
    let deadline = await signatureDeadline()
    const dpSign = await signDP(await resolver.getAddress(), signer, user.address, value, deadline)
    await payment.connect(user).deposit(value, deadline, dpSign, { value: txFee })
    await payment.connect(user).buyVoucher(value, { value: txFee })
    deadline = await signatureDeadline()
    let sign = await signVoucher(await resolver.getAddress(), signer, user.address, recipient.address, 1n, deadline)
    await resolver.connect(user).transferVoucher(recipient, 1, deadline, sign, { value: txFee })
    expect(await voucher.ownerOf(1)).eq(recipient)
  })

  it("Deadline instead of nonce: expiry, one-time use, the deadline is signed", async function () {
    const { users, payment, signer, txFee } = await loadFixture(deployFixture)
    const user = users[0]
    const diamond = await payment.getAddress()
    const amount = ethers.parseEther("100")

    // expired one second after the deadline, valid in the deadline second itself
    let deadline = await signatureDeadline()
    let sign = await signDP(diamond, signer, user.address, amount, deadline)
    await time.setNextBlockTimestamp(deadline + 1n)
    await expect(payment.connect(user).deposit(amount, deadline, sign, { value: txFee })).revertedWithCustomError(payment, "DeadlineExpired")
    deadline = await signatureDeadline()
    sign = await signDP(diamond, signer, user.address, amount, deadline)
    await time.setNextBlockTimestamp(deadline)
    await payment.connect(user).deposit(amount, deadline, sign, { value: txFee })

    // one-time: the same operation once more needs a different deadline
    deadline = await signatureDeadline()
    sign = await signDP(diamond, signer, user.address, amount, deadline)
    await payment.connect(user).deposit(amount, deadline, sign, { value: txFee })
    await expect(payment.connect(user).deposit(amount, deadline, sign, { value: txFee })).revertedWithCustomError(payment, "SignatureReplay")
    sign = await signDP(diamond, signer, user.address, amount, deadline + 1n)
    await payment.connect(user).deposit(amount, deadline + 1n, sign, { value: txFee })

    // the deadline is signed: moving it breaks the signature
    deadline = await signatureDeadline()
    sign = await signWD(diamond, signer, user.address, amount, deadline)
    await expect(payment.connect(user).withdraw(amount, deadline + 1n, sign, { value: txFee })).revertedWithCustomError(payment, "WrongSignature")
    await payment.connect(user).withdraw(amount, deadline, sign, { value: txFee })
  })

  // it("TransferGift", async function () {
  //   const { deployer, signer, holder, users, admin, usdt, dao, parameters, marketing, resolver, payment, adminFacet, txFee } = await loadFixture(deployFixture)
  //   await adminFacet.connect(admin).mintGiftNFT([{ level: 2, recipients: [{ recipient: users[0], amount: 1 }] }])
  //   await payment.connect(users[0]).deposit(parseEther("5"), { value: txFee })
  //   let sign = await signGift(resolver.target.toString(), signer, users[0].address, users[1].address, 2n, 1n)
  //   await resolver.connect(users[0]).giftNFT(users[1], 2, 1, sign, { value: txFee })
  // })

  // it("Sell Business", async function () {
  //   const { deployer, signer, service, users, admin, usdt, dao, parameters, marketing, resolver, payment, adminFacet, txFee } = await loadFixture(deployFixture)

  //   await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
  //   await mine()

  //   await payment.connect(users[0]).deposit(parseEther("10000"), { value: txFee })
  //   await marketing.connect(users[0]).buyNFT(6, deployer, [], { value: txFee })

  //   const data = parameters.interface.encodeFunctionData("applyParameterUpdates", [[{ field: ParameterField.BusinessSale, index: 0n, value: 1n }]])
  //   const propose: ProposeArgs = [[parameters], [0n], [data], ""]
  //   const proposeHashed: ProposeArgsHashed = [[parameters], [0n], [data], ethers.id("")]
  //   await dao.propose(...propose)
  //   const proposalId = await dao.getProposalId(...proposeHashed)
  //   await time.increase(10)
  //   await mine()
  //   await dao.castVote(proposalId, 1)
  //   await dao.connect(users[0]).castVote(proposalId, 1)
  //   await dao.connect(users[1]).castVote(proposalId, 1)
  //   await dao.connect(users[2]).castVote(proposalId, 1)
  //   await dao.connect(service).execute(...proposeHashed)

  //   let sign = await signSell(await marketing.getAddress(), signer, users[0].address, users[5].address, 0n)
  //   await marketing.connect(users[0]).sellBusiness(users[5], 0, sign, { value: txFee })

  //   await payment.connect(users[0]).deposit(parseEther("1000"), { value: txFee })
  //   await marketing.connect(users[0]).buyNFT(4, deployer, [], { value: txFee })
  // })
});
