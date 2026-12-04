import {
  time,
  loadFixture,
  mine,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { parseEther, parseUnits} from 'ethers';
import { deployFixture } from "./utils/deployFixture";
import { signAccumulative, signWD, depositSigned, signatureDeadline } from "./utils/testHelpers";

describe("Payments", function () {
  it("Deposit / Withdraw", async function () {
    const { payment, users, signer, usdt, marketing, view, parameters, txFee } = await loadFixture(deployFixture)
    const params = await parameters.getParameters()
    const amount = parseEther("1000")
    const user = users[0]
    await usdt.connect(user).approve(marketing, amount)
    let tx1 = await depositSigned(payment, signer, user, amount, txFee)
    await expect(tx1).changeTokenBalance(usdt, user, -amount)
    expect((await view.getUser(user)).balance).eq(amount)

    const deadline = await signatureDeadline()
    const sign = await signWD(await payment.getAddress(), signer, user.address, amount, deadline)
    let tx2 = await payment.connect(user).withdraw(amount, deadline, sign, {value: txFee})
    await expect(tx2).changeTokenBalance(usdt, user, amount * (1000n - params.withdrawalFee) / 1000n)
    expect((await view.getUser(user)).balance).eq(0)
  })

  it("Transfer accumulative", async function () {
    const { testing, payment, users, deployer, signer, marketing, parameters, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const user1 = users[0]
    const user2 = users[1]
    const amount1 = parseEther("100")
    const amount2 = parseEther("50")
    const deposit = parseEther("1000")
    await depositSigned(payment, signer, user1, deposit, txFee)
    await depositSigned(payment, signer, user2, deposit, txFee)
    let tx = await marketing.connect(user1).buyNFT(3, deployer, [], {value: txFee})
    // let tx = await marketing.connect(user2).buyNFT(3, deployer, [], {value: txFee})
    await testing.addBalance(user1, 0, amount1 * 12n / 10n)

    let deadline = (await tx.getBlock())?.timestamp! + 100
    let sign1 = await signAccumulative(await payment.getAddress(), signer, user1.address, user2.address, amount1, BigInt(deadline))
    // let sign2 = await signAccumulative(await payment.getAddress(), signer, user2.address, user1.address, amount2, BigInt(deadline))
    await payment.connect(user1).transferAccumulative(user2, amount1, deadline, sign1, {value: txFee})
    // await payment.connect(user2).transferAccumulative(user1, amount2, deadline, sign2, {value: txFee})
  })

  it("Reduce limit", async function () {
    const { payment, users, deployer, admin, signer, usdt, marketing, view, parameters, txFee } = await loadFixture(deployFixture)
    const params = await parameters.getParameters()
    const user = users[0]
    await expect(payment.connect(user).reduceLimit(user, 1000n, false, "temp")).revertedWithCustomError(payment, "MissingRole")

    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()

    await usdt.connect(user).approve(payment, parseEther("2000"))
    await depositSigned(payment, signer, user, parseEther("2000"), txFee)
    await marketing.connect(user).buyNFT(4, deployer, [], {value: txFee})
    let bcUser = await view.getUser(user)
    await usdt.connect(signer).approve(payment, parseEther("650"))

    let tx = await payment.connect(admin).reduceLimit(user, parseEther("500"), true, "test")
    expect((await view.getUser(user)).balance).eq(bcUser.balance + parseEther("500") * (1000n - params.fee) / 1000n)
    expect((await view.getUser(user)).limit).eq(bcUser.limit - parseEther("500"))
    await expect(tx).changeTokenBalance(usdt, admin, -parseEther("500"))

    bcUser = await view.getUser(user)
    let tx2 = await payment.connect(admin).reduceLimit(user, parseEther("150"), false, "test")
    expect((await view.getUser(user)).balance).eq(bcUser.balance + bcUser.limit)
    expect((await view.getUser(user)).limit).eq(0)
    await expect(tx2).changeTokenBalance(usdt, admin, -bcUser.limit)

  })
})