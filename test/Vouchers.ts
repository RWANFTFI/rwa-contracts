import {
  time,
  loadFixture,
  mine,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { depositSigned } from "./utils/testHelpers";
import { deployFixture } from "./utils/deployFixture";
import { VoucherAction } from "./utils/testTypes";

describe("Vouchers", function () {
  it("Buy voucher", async function () {
    const { signer, users, payment, view, txFee } = await loadFixture(deployFixture)
    const user = users[0]
    const value = ethers.parseEther("500")
    await depositSigned(payment, signer, user, value, txFee)
    let tx = await payment.connect(user).buyVoucher(value, {value: txFee})
    const voucher = await view.getVoucher(1)
    expect(voucher.value).eq(value)
    expect(voucher.timestamp).eq((await tx.getBlock())?.timestamp!)
  })

  it("Use one voucher partially", async function () {
    const { signer, deployer, users, payment, marketing, view, parameters, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const user = users[0]
    const price = (await parameters.getRegular(4)).price
    const remainder = ethers.parseEther("100")
    const value = price + remainder
    await depositSigned(payment, signer, user, value + remainder, txFee)
    await payment.connect(user).buyVoucher(value, {value: txFee})
    await marketing.connect(user).buyNFT(4, deployer, [1], {value: txFee})
    const voucher = await view.getVoucher(1)
    expect((await view.getUser(user)).balance).eq(remainder)
    expect(voucher.value).eq(remainder)
  })

  it("Use one voucher fully", async function () {
    const { signer, deployer, users, payment, marketing, view, parameters, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const user = users[0]
    const price = (await parameters.getRegular(4)).price
    await depositSigned(payment, signer, user, price, txFee)
    await payment.connect(user).buyVoucher(price, {value: txFee})
    await marketing.connect(user).buyNFT(4, deployer, [1], {value: txFee})
    const voucher = await view.getVoucher(1)
    expect((await view.getUser(user)).balance).eq(0)
    expect(voucher.value).eq(0)
  })

  it("Use vouchers", async function () {
    const { signer, deployer, users, payment, marketing, view, parameters, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const user = users[0]
    const price = (await parameters.getRegular(4)).price
    const remainder = ethers.parseEther("100")

    await depositSigned(payment, signer, user, price + remainder, txFee)
    await payment.connect(user).buyVoucher(price / 2n + remainder, {value: txFee})
    await payment.connect(user).buyVoucher(price / 2n, {value: txFee})
    await marketing.connect(user).buyNFT(4, deployer, [1, 2], {value: txFee})
    const voucher1 = await view.getVoucher(1)
    const voucher2 = await view.getVoucher(2)
    expect((await view.getUser(user)).balance).eq(0)
    expect(voucher1.value).eq(0)
    expect(voucher2.value).eq(remainder)
  })

  it("Can't burn not expired voucher", async function () {
    const { signer, service, users, payment, serviceFacet, parameters, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const user = users[0]
    const price = ethers.parseEther("100")

    await depositSigned(payment, signer, user, price, txFee)
    await payment.connect(user).buyVoucher(price, {value: txFee})
    await expect(serviceFacet.connect(service).burnVoucher(1)).revertedWithCustomError(serviceFacet, "VoucherActive")
  })

  it("Can burn expired voucher", async function () {
    const { signer, service, users, payment, serviceFacet, parameters, view, txFee } = await loadFixture(deployFixture)
    await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter)
    await mine()
    const user = users[0]
    const price = ethers.parseEther("100")
  
    await depositSigned(payment, signer, user, price, txFee)
    await payment.connect(user).buyVoucher(price, {value: txFee})
    await time.setNextBlockTimestamp((await view.getVoucher(1)).timestamp + 60n * 60n * 24n * 365n)
    await mine()
    const pool = await view.getTokenReserveBalance()
    await serviceFacet.connect(service).burnVoucher(1)
    expect((await view.getVoucher(1)).value).eq(0)
    // DA v2: the money of an expired voucher goes to the pool accounting of the diamond
    expect(await view.getTokenReserveBalance()).eq(pool + price)
  })

  // several vouchers in one purchase: `count` of `value` for each kind, the total from the main balance at once,
  // txFee once, every voucher at least 5 USDT
  it("Buy vouchers of several values in one transaction", async function () {
    const { signer, holder, users, payment, view, voucher, txFee } = await loadFixture(deployFixture)
    const user = users[0]
    await depositSigned(payment, signer, user, ethers.parseEther("4000"), txFee)
    const batches = [
      { value: ethers.parseEther("100"), count: 10 },
      { value: ethers.parseEther("500"), count: 5 },
    ]
    const ids = await payment.connect(user).buyVouchers.staticCall(batches, { value: txFee })
    expect(ids).deep.eq(Array.from({ length: 15 }, (_, i) => BigInt(i + 1)))
    const tx = payment.connect(user).buyVouchers(batches, { value: txFee })
    await expect(tx).changeEtherBalances([user, holder], [-txFee, txFee])
    const receipt = await (await tx).wait()
    const created = receipt!.logs.filter((l: any) => payment.interface.parseLog(l)?.name === "NewVoucher")
    expect(created.length).eq(15)
    expect((await view.getUser(user)).balance).eq(ethers.parseEther("4000") - ethers.parseEther("3500"))
    const block = await receipt!.getBlock()
    for (let id = 1; id <= 15; id++) {
      const v = await view.getVoucher(id)
      expect(v.value).eq(ethers.parseEther(id <= 10 ? "100" : "500"))
      expect(v.timestamp).eq(block.timestamp)
      expect(await voucher.ownerOf(id)).eq(user.address)
    }
  })

  it("Several vouchers: each at least 5 USDT, no empty kinds, the whole total on the balance", async function () {
    const { signer, users, payment, view, txFee } = await loadFixture(deployFixture)
    const user = users[0]
    await depositSigned(payment, signer, user, ethers.parseEther("100"), txFee)
    const five = ethers.parseEther("5")
    await expect(payment.connect(user).buyVouchers([], { value: txFee })).revertedWithCustomError(payment, "ZeroValue")
    await expect(payment.connect(user).buyVouchers([{ value: five, count: 0 }], { value: txFee }))
      .revertedWithCustomError(payment, "ZeroValue")
    await expect(payment.connect(user).buyVouchers([{ value: five, count: 2 }, { value: five - 1n, count: 1 }], { value: txFee }))
      .revertedWithCustomError(payment, "VoucherTooSmall")
    await expect(payment.connect(user).buyVouchers([{ value: ethers.parseEther("50"), count: 2 }, { value: five, count: 1 }], { value: txFee }))
      .revertedWithCustomError(payment, "NotEnoughBalance")
    await expect(payment.connect(user).buyVouchers([{ value: five, count: 1 }], { value: 0 }))
      .revertedWithCustomError(payment, "WrongValue")
    await payment.connect(user).buyVouchers([{ value: ethers.parseEther("50"), count: 1 }, { value: five, count: 10 }], { value: txFee })
    expect((await view.getUser(user)).balance).eq(0)
    expect((await view.getVoucher(11)).value).eq(five)
  })

  // VoucherSpent: the kind of the purchase, the NFT level, what was taken and what is
  // left; a used-up voucher gets it before its Transfer to the zero address; an expired one when the backend burns it
  it("VoucherSpent: a purchase, an upgrade, a rebuy, a gift upgrade and the expiry", async function () {
    const f = await loadFixture(deployFixture)
    const { signer, deployer, service, admin, users, payment, marketing, resolver, adminFacet, serviceFacet, gift, testing, view, parameters, voucher, txFee } = f
    await time.increase(23 * 24 * 60 * 60) // levels 1-5 open 10-22 days after the deploy
    const [a, b, c] = [users[0], users[1], users[2]]
    const e = (v: string) => ethers.parseEther(v)
    const price2 = (await parameters.getRegular(2)).price
    const price3 = (await parameters.getRegular(3)).price

    /// the VoucherSpent of `tokenId` in the receipt, and for a used-up voucher its burn comes after it
    async function spent(tx: any, tokenId: bigint, burned: boolean, facet: any = marketing) {
      const logs = (await tx.wait()).logs
      const at = logs.findIndex((l: any) => facet.interface.parseLog(l)?.name === "VoucherSpent" && facet.interface.parseLog(l)!.args.tokenId === tokenId)
      expect(at).gte(0)
      const burnAt = logs.findIndex((l: any) => {
        if (l.address !== voucher.target) return false
        const ev = voucher.interface.parseLog(l)
        return ev?.name === "Transfer" && ev.args.to === ethers.ZeroAddress && ev.args.tokenId === tokenId
      })
      if (burned) expect(burnAt).gt(at)
      else expect(burnAt).eq(-1)
    }

    // a: two vouchers for a purchase — the first used up, the second in part, the rest of it stays; a third one
    // after the price is covered is not touched
    // the vouchers (price2 + 60), the upgrade (price3 - 10) and the rebuy (price3 - 50) from the balance
    await depositSigned(payment, signer, a, price2 + e("60") + 2n * price3, txFee)
    const half = price2 / 2n
    await payment.connect(a).buyVoucher(half, { value: txFee }) // 1
    await payment.connect(a).buyVoucher(price2 - half + e("10"), { value: txFee }) // 2
    await payment.connect(a).buyVoucher(e("50"), { value: txFee }) // 3
    let tx = await marketing.connect(a).buyNFT(2, deployer, [1, 2, 3], { value: txFee })
    await expect(tx).emit(marketing, "VoucherSpent").withArgs(1n, VoucherAction.PURCHASE, a.address, half, 0n, 2)
    await expect(tx).emit(marketing, "VoucherSpent").withArgs(2n, VoucherAction.PURCHASE, a.address, price2 - half, e("10"), 2)
    await spent(tx, 1n, true)
    await spent(tx, 2n, false)
    expect((await view.getVoucher(3)).value).eq(e("50"))
    expect((await tx.wait()).logs.filter((l: any) => marketing.interface.parseLog(l)?.name === "VoucherSpent").length).eq(2)

    // the rest of voucher 2 pays a part of an upgrade, the balance the rest
    tx = await marketing.connect(a).upgradeRegular(3, [2], { value: txFee })
    await expect(tx).emit(marketing, "VoucherSpent").withArgs(2n, VoucherAction.UPGRADE, a.address, e("10"), 0n, 3)
    await spent(tx, 2n, true)

    // a rebuy of the same level with voucher 3
    await testing.setLimit(a, 0)
    tx = await marketing.connect(a).reBuy([3], { value: txFee })
    await expect(tx).emit(marketing, "VoucherSpent").withArgs(3n, VoucherAction.REBUY, a.address, e("50"), 0n, 3)
    await spent(tx, 3n, true)

    // b: an activated gift upgraded to a regular NFT of level 2, partly by a voucher
    const giftId = await gift.getNextTokenId()
    await adminFacet.connect(admin).mintGiftNFT([{ level: 1, recipients: [{ recipient: b, amount: 1 }] }])
    await resolver.connect(b).activateGift(giftId, deployer, { value: txFee })
    await depositSigned(payment, signer, b, price2, txFee)
    await payment.connect(b).buyVoucher(e("30"), { value: txFee }) // 4
    tx = await marketing.connect(b).upgradeGift(2, [4], { value: txFee })
    await expect(tx).emit(marketing, "VoucherSpent").withArgs(4n, VoucherAction.GIFT_UPGRADE, b.address, e("30"), 0n, 2)
    await spent(tx, 4n, true)

    // c: a voucher expires, the backend burns it, its value goes to the Token Reserve
    await depositSigned(payment, signer, c, e("20"), txFee)
    await payment.connect(c).buyVoucher(e("20"), { value: txFee }) // 5
    await time.increaseTo((await view.getVoucher(5)).timestamp + 60n * 60n * 24n * 365n)
    tx = await serviceFacet.connect(service).burnVoucher(5)
    await expect(tx).emit(serviceFacet, "VoucherSpent").withArgs(5n, VoucherAction.EXPIRED, c.address, e("20"), 0n, 0)
    await spent(tx, 5n, true, serviceFacet)
  })
})
