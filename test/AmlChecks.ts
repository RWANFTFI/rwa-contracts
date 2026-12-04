import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers, network } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { signatureDeadline } from "./utils/testHelpers";
import { AddressKind, PaymentKind } from "./utils/testTypes";

// Checks of the tools (AML Checker, Revoke) from the balance: a package bought by a backend
// signature over the purchase number, the package, the checks and the price; the price leaves the balance whole and
// goes to the revenue wallet of CheckerAML; no fee, no marketing, the income limit stays; a purchase number is paid once

const USDT = (v: string) => parseEther(v);

describe("Checks from the balance", function () {
  async function fixture() {
    const f = await deployFixture();
    await time.increase(23 * 24 * 60 * 60); // levels 1-5 open 10-22 days after the deploy
    // revenue wallets outside the platform
    const revenue = ethers.Wallet.createRandom();
    const otherRevenue = ethers.Wallet.createRandom();
    const checker = await ethers.deployContract("CheckerAML", [f.adminContract, f.usdt, revenue]);
    await f.payment.setAmlChecker(checker);
    // the user: a regular NFT (an income limit), then 100 USDT on the balance, the diamond holding them
    const user = f.users[0];
    await f.testing.registerUser(user, f.deployer);
    await f.testing.setBalance(user, (await f.parameters.getRegular(3)).price, 0);
    await f.marketing.connect(user).buyNFT(3, f.deployer, [], { value: f.txFee });
    await f.testing.setBalance(user, USDT("100"), USDT("7"));
    await f.usdt.mint(f.payment, USDT("1000"));
    const userId = await f.view.getUserIdByAddress(user);
    return { ...f, checker, revenue, otherRevenue, user, userId };
  }

  async function sign(f: any, sender: string, purchaseId: bigint, packageId: bigint, checks: bigint, amount: bigint, deadline: bigint) {
    const domain = { name: "Marketing", version: "1", chainId: network.config.chainId, verifyingContract: await f.payment.getAddress() };
    const types = {
      ChecksPurchase: [
        { name: "sender", type: "address" },
        { name: "purchaseId", type: "uint256" },
        { name: "packageId", type: "uint256" },
        { name: "checks", type: "uint256" },
        { name: "amount", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    };
    return f.signer.signTypedData(domain, types, { sender, purchaseId, packageId, checks, amount, deadline });
  }

  async function buy(f: any, buyer: any, purchaseId: bigint, packageId: bigint, checks: bigint, amount: bigint) {
    const deadline = await signatureDeadline();
    const signature = await sign(f, await buyer.getAddress(), purchaseId, packageId, checks, amount, deadline);
    return f.payment.connect(buyer).buyChecks(purchaseId, packageId, checks, amount, deadline, signature, { value: f.txFee });
  }

  it("The price leaves the balance whole, the revenue wallet of CheckerAML takes it, the event carries the purchase", async function () {
    const f = await loadFixture(fixture);
    const { payment, view, usdt, revenue, user, userId, checker } = f;
    expect(await payment.amlChecker()).eq(await checker.getAddress());
    const before = await view.getUser(user);
    const devBefore = await view.getDevBalance();

    const tx = await buy(f, user, 501n, 3n, 50n, USDT("30"));
    console.log(`      gas: buyChecks ${(await tx.wait())!.gasUsed}`);
    await expect(tx).emit(payment, "Payment").withArgs(userId, PaymentKind.CHECKS, 501n, 3n, USDT("30"), 0n, 50n, revenue.address);
    await expect(tx).changeTokenBalances(usdt, [payment, revenue], [-USDT("30"), USDT("30")]);
    // no marketing, no balance labels, no fee: the whole transaction is the USDT transfer and the purchase
    const logs = (await tx.wait())!.logs;
    expect(logs.map((l: any) => [l.address, l.topics[0]])).deep.eq([
      [await usdt.getAddress(), usdt.interface.getEvent("Transfer")!.topicHash],
      [await payment.getAddress(), payment.interface.getEvent("Payment")!.topicHash],
    ]);

    const after = await view.getUser(user);
    expect(after.balance).eq(before.balance - USDT("30"));
    expect(after.accumulativeBalance).eq(before.accumulativeBalance);
    expect(after.limit).eq(before.limit);
    expect(before.limit).gt(0);
    expect(await view.getDevBalance()).eq(devBefore);
    expect(await payment.checksPurchasePaid(501n)).eq(true);
  });

  it("The wallet is the one CheckerAML has at the purchase: SECURED_ROLE changes it there", async function () {
    const f = await loadFixture(fixture);
    const { payment, usdt, checker, otherRevenue, user, userId } = f;
    await checker.setRecipient(otherRevenue);
    const tx = await buy(f, user, 1n, 1n, 10n, USDT("5"));
    await expect(tx).emit(payment, "Payment").withArgs(userId, PaymentKind.CHECKS, 1n, 1n, USDT("5"), 0n, 10n, otherRevenue.address);
    await expect(tx).changeTokenBalance(usdt, otherRevenue, USDT("5"));
  });

  it("Not enough balance reverts; the whole balance buys", async function () {
    const f = await loadFixture(fixture);
    const { payment, view, user } = f;
    await expect(buy(f, user, 1n, 1n, 10n, USDT("100.000001"))).revertedWithCustomError(payment, "NotEnoughBalance");
    await buy(f, user, 2n, 1n, 10n, USDT("100"));
    expect((await view.getUser(user)).balance).eq(0);
    // the accumulative balance does not pay
    await expect(buy(f, user, 3n, 1n, 10n, USDT("1"))).revertedWithCustomError(payment, "NotEnoughBalance");
  });

  it("The signature binds the buyer, the purchase, the package, the checks and the price; until the deadline", async function () {
    const f = await loadFixture(fixture);
    const { payment, user, users, testing, deployer } = f;
    await testing.registerUser(users[1], deployer);
    await testing.setBalance(users[1], USDT("100"), 0);
    const deadline = await signatureDeadline();
    const s = await sign(f, user.address, 7n, 2n, 20n, USDT("10"), deadline);
    const call = (who: any, purchaseId: bigint, packageId: bigint, checks: bigint, amount: bigint, d = deadline) =>
      payment.connect(who).buyChecks(purchaseId, packageId, checks, amount, d, s, { value: f.txFee });

    await expect(call(users[1], 7n, 2n, 20n, USDT("10"))).revertedWithCustomError(payment, "WrongSignature");
    await expect(call(user, 8n, 2n, 20n, USDT("10"))).revertedWithCustomError(payment, "WrongSignature");
    await expect(call(user, 7n, 3n, 20n, USDT("10"))).revertedWithCustomError(payment, "WrongSignature");
    await expect(call(user, 7n, 2n, 200n, USDT("10"))).revertedWithCustomError(payment, "WrongSignature");
    await expect(call(user, 7n, 2n, 20n, USDT("1"))).revertedWithCustomError(payment, "WrongSignature");
    await expect(call(user, 7n, 2n, 20n, USDT("10"), deadline + 1n)).revertedWithCustomError(payment, "WrongSignature");

    const late = await signatureDeadline();
    const lateSig = await sign(f, user.address, 9n, 2n, 20n, USDT("10"), late);
    await time.increaseTo(late + 1n);
    await expect(
      payment.connect(user).buyChecks(9n, 2n, 20n, USDT("10"), late, lateSig, { value: f.txFee }),
    ).revertedWithCustomError(payment, "DeadlineExpired");
  });

  it("A purchase is paid once: the same signature and a new signature of the same number both revert", async function () {
    const f = await loadFixture(fixture);
    const { payment, view, user } = f;
    const deadline = await signatureDeadline();
    const s = await sign(f, user.address, 42n, 1n, 10n, USDT("10"), deadline);
    await payment.connect(user).buyChecks(42n, 1n, 10n, USDT("10"), deadline, s, { value: f.txFee });
    await expect(
      payment.connect(user).buyChecks(42n, 1n, 10n, USDT("10"), deadline, s, { value: f.txFee }),
    ).revertedWithCustomError(payment, "SignatureReplay");
    // the backend signs the same number again (a retry with a new deadline): the diamond pays it once
    await expect(buy(f, user, 42n, 1n, 10n, USDT("10")))
      .revertedWithCustomError(payment, "ChecksPurchasePaid")
      .withArgs(42n);
    expect((await view.getUser(user)).balance).eq(USDT("90"));
  });

  it("Closed without CheckerAML; only SECURED_ROLE sets it; zero values, strangers, the banned and no txFee revert", async function () {
    const f = await loadFixture(fixture);
    const { payment, user, users, checker, daoFacet, dao } = f;
    await expect(payment.connect(user).setAmlChecker(user)).revertedWithCustomError(payment, "MissingRole");
    await expect(payment.setAmlChecker(ethers.ZeroAddress)).emit(payment, "AddressUpdated").withArgs(AddressKind.AML_CHECKER, 0, ethers.ZeroAddress);
    await expect(buy(f, user, 1n, 1n, 10n, USDT("10"))).revertedWithCustomError(payment, "AmlCheckerNotSet");
    await expect(payment.setAmlChecker(checker)).emit(payment, "AddressUpdated").withArgs(AddressKind.AML_CHECKER, 0, await checker.getAddress());

    await expect(buy(f, user, 2n, 1n, 10n, 0n)).revertedWithCustomError(payment, "ZeroValue");
    await expect(buy(f, user, 3n, 1n, 0n, USDT("10"))).revertedWithCustomError(payment, "ZeroValue");
    await expect(buy(f, users[5], 4n, 1n, 10n, USDT("10"))).revertedWithCustomError(payment, "UserNotExists");

    const deadline = await signatureDeadline();
    const s = await sign(f, user.address, 5n, 1n, 10n, USDT("10"), deadline);
    await expect(payment.connect(user).buyChecks(5n, 1n, 10n, USDT("10"), deadline, s)).revertedWithCustomError(payment, "WrongValue");

    await network.provider.request({ method: "hardhat_impersonateAccount", params: [await dao.getAddress()] });
    await network.provider.send("hardhat_setBalance", [await dao.getAddress(), "0xDE0B6B3A7640000"]);
    await daoFacet.connect(await ethers.getSigner(await dao.getAddress())).setBanStatus(user, true);
    await expect(buy(f, user, 6n, 1n, 10n, USDT("10"))).revertedWithCustomError(payment, "UserBanned");
  });
});
