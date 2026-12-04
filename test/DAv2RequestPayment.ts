import { impersonateAccount, loadFixture, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers, network } from "hardhat";
import { parseEther } from "ethers";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { deployFixture } from "./utils/deployFixture";
import { signatureDeadline } from "./utils/testHelpers";
import { NodeSource, ParameterField, PaymentKind } from "./utils/testTypes";

// DAO request payment: any wallet pays for the request of an account by a backend signature
// bound to the request, the account, the payer and the amount; the backend counts the amount (from the main NFT, the
// deposit or the DA tokens), the diamond counts nothing; the money goes straight to the DA node,
// counted there; no refund. The DAO parameters of the amount stay in the diamond for the backend

const USDT = (v: string) => parseEther(v);

describe("DA v2: DAO request payment", function () {
  async function fixture() {
    const f = await deployFixture();
    const dao = await f.dao.getAddress();
    await impersonateAccount(dao);
    await setBalance(dao, parseEther("1"));
    await time.increase(23 * 24 * 60 * 60); // levels 1-5 open 10-22 days after the deploy
    return { ...f, daoSigner: await ethers.getSigner(dao) };
  }

  /// an account with a regular NFT of `level` bought at its price now
  async function holderOf(f: any, user: any, level: number) {
    const { parameters, marketing, testing, view, deployer, txFee } = f;
    await testing.registerUser(user, deployer);
    await testing.setBalance(user, (await parameters.getRegular(level)).price, 0);
    await marketing.connect(user).buyNFT(level, deployer, [], { value: txFee });
    return view.getUserIdByAddress(user);
  }

  /// the backend signature of a payment: the request, the account, the payer, the amount
  async function sign(f: any, payer: string, requestId: bigint, userId: bigint, amount: bigint, deadline: bigint) {
    const domain = { name: "Marketing", version: "1", chainId: network.config.chainId, verifyingContract: await f.payment.getAddress() };
    const types = {
      RequestPayment: [
        { name: "sender", type: "address" },
        { name: "requestId", type: "uint256" },
        { name: "userId", type: "uint64" },
        { name: "amount", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    };
    return f.signer.signTypedData(domain, types, { sender: payer, requestId, userId, amount, deadline });
  }

  /// a wallet outside the platform with USDT, the diamond approved for `amount`
  async function payerWith(f: any, amount: bigint) {
    const payer = ethers.Wallet.createRandom().connect(ethers.provider);
    await setBalance(payer.address, parseEther("1"));
    await f.usdt.mint(payer, amount);
    await f.usdt.connect(payer).approve(f.payment, amount);
    return payer;
  }

  async function pay(f: any, payer: any, requestId: bigint, userId: bigint, amount: bigint) {
    const deadline = await signatureDeadline();
    const signature = await sign(f, payer.address ?? (await payer.getAddress()), requestId, userId, amount, deadline);
    return f.payment.connect(payer).payRequest(requestId, userId, amount, deadline, signature);
  }

  it("The parameters: 5% and 10 USDT, DAO changes them within 1-20% and 5-1000 USDT", async function () {
    const { parameters, daoSigner, admin } = await loadFixture(fixture);
    expect(await parameters.getParameter(ParameterField.RequestFeePercent, 0)).eq(50);
    expect(await parameters.getParameter(ParameterField.RequestFeeMin, 0)).eq(USDT("10"));
    expect((await parameters.getParameterRange(ParameterField.RequestFeePercent, 0)).slice(0, 2)).deep.eq([10n, 200n]);
    expect((await parameters.getParameterRange(ParameterField.RequestFeeMin, 0)).slice(0, 2)).deep.eq([USDT("5"), USDT("1000")]);

    const update = (field: ParameterField, value: bigint) => [{ field, index: 0, value }];
    for (const [field, low, high] of [
      [ParameterField.RequestFeePercent, 10n, 200n],
      [ParameterField.RequestFeeMin, USDT("5"), USDT("1000")],
    ] as [ParameterField, bigint, bigint][]) {
      await expect(parameters.connect(daoSigner).applyParameterUpdates(update(field, low - 1n))).revertedWithCustomError(parameters, "OutOfRange");
      await expect(parameters.connect(daoSigner).applyParameterUpdates(update(field, high + 1n))).revertedWithCustomError(parameters, "OutOfRange");
      await parameters.connect(daoSigner).applyParameterUpdates(update(field, low));
      await parameters.connect(daoSigner).applyParameterUpdates(update(field, high));
      expect(await parameters.getParameter(field, 0)).eq(high);
      await expect(parameters.connect(admin).applyParameterUpdates(update(field, low))).reverted;
    }
  });

  it("The DA v2 init gives the request fee values in ParametersUpdated: the backend reads no views", async function () {
    const { parameters, dav2Init } = await loadFixture(fixture);
    const diamond = dav2Init.attach(await parameters.getAddress()) as any; // the init events come from the diamond
    const [init] = await diamond.queryFilter(diamond.filters.DaParametersInitialized());
    const receipt = (await init.getTransactionReceipt())!;
    const updates = receipt.logs
      .map((l: any) => diamond.interface.parseLog(l))
      .filter((e: any) => e?.name === "ParametersUpdated")
      .flatMap((e: any) => e.args.updates.map((u: any) => [u.field, u.index, u.value]));
    expect(updates).deep.include.members([
      [BigInt(ParameterField.RequestFeePercent), 0n, 50n],
      [BigInt(ParameterField.RequestFeeMin), 0n, USDT("10")],
    ]);
  });

  it("Any wallet pays: the money straight to the node, counted there; the event for the voting card", async function () {
    const f = await loadFixture(fixture);
    const { payment, usdt, daNode, users } = f;
    const id = await holderOf(f, users[10], 9);
    const payer = await payerWith(f, USDT("550"));
    const accounted = await daNode.accounted();

    const tx = await pay(f, payer, 77n, id, USDT("550"));
    console.log(`      gas: payRequest ${(await tx.wait())!.gasUsed}`);
    await expect(tx).emit(payment, "Payment").withArgs(id, PaymentKind.DAO_REQUEST, 77n, 0, USDT("550"), 0, 0, payer.address);
    await expect(tx).emit(daNode, "Deposited").withArgs(NodeSource.REQUEST_PAYMENT, await payment.getAddress(), USDT("550"), anyValue);
    await expect(tx).changeTokenBalances(usdt, [payer, daNode, payment], [-USDT("550"), USDT("550"), 0n]);
    expect(await daNode.accounted()).eq(accounted + USDT("550"));
    expect(await usdt.allowance(payment, daNode)).eq(0);
    // the account itself is untouched: the request is paid, not charged to its balance
    expect((await f.view.getUser(users[10])).balance).eq(0);
  });

  it("The amount is the backend's: neither the NFT nor the DAO parameters change it", async function () {
    const f = await loadFixture(fixture);
    const { payment, parameters, testing, view, daNode, usdt, daoSigner, deployer, users } = f;
    // a level 1 NFT (28 USDT) and an account with no NFT, e.g. the base is a deposit or DA tokens: any amount signed
    const holder = await holderOf(f, users[10], 1);
    await testing.registerUser(users[11], deployer);
    const noNft = await view.getUserIdByAddress(users[11]);
    await parameters.connect(daoSigner).applyParameterUpdates([{ field: ParameterField.RequestFeeMin, index: 0, value: USDT("1000") }]);
    for (const [requestId, id, amount] of [
      [1n, holder, USDT("1.5")],
      [2n, noNft, USDT("3000")],
    ] as [bigint, bigint, bigint][]) {
      const payer = await payerWith(f, amount);
      await expect(pay(f, payer, requestId, id, amount)).changeTokenBalances(usdt, [payer, daNode], [-amount, amount]);
    }
  });

  it("The signature binds the payer, the request, the account and the amount; once; until the deadline", async function () {
    const f = await loadFixture(fixture);
    const { payment, users } = f;
    const id = await holderOf(f, users[10], 1);
    const other = await holderOf(f, users[11], 9);
    const payer = await payerWith(f, USDT("100"));
    const stranger = await payerWith(f, USDT("100"));
    const deadline = await signatureDeadline();
    const amount = USDT("10");
    const signature = await sign(f, payer.address, 1n, id, amount, deadline);

    await expect(payment.connect(stranger).payRequest(1n, id, amount, deadline, signature)).revertedWithCustomError(payment, "WrongSignature");
    await expect(payment.connect(payer).payRequest(2n, id, amount, deadline, signature)).revertedWithCustomError(payment, "WrongSignature");
    // the payer cannot point the request at another account or pay less
    await expect(payment.connect(payer).payRequest(1n, other, amount, deadline, signature)).revertedWithCustomError(payment, "WrongSignature");
    await expect(payment.connect(payer).payRequest(1n, id, USDT("1"), deadline, signature)).revertedWithCustomError(payment, "WrongSignature");
    await payment.connect(payer).payRequest(1n, id, amount, deadline, signature);
    await expect(payment.connect(payer).payRequest(1n, id, amount, deadline, signature)).revertedWithCustomError(payment, "SignatureReplay");

    const late = await signatureDeadline();
    const lateSignature = await sign(f, payer.address, 3n, id, amount, late);
    await time.increaseTo(late + 1n);
    await expect(payment.connect(payer).payRequest(3n, id, amount, late, lateSignature)).revertedWithCustomError(payment, "DeadlineExpired");

    const unknown = await signatureDeadline();
    await expect(
      payment.connect(payer).payRequest(4n, 9999n, amount, unknown, await sign(f, payer.address, 4n, 9999n, amount, unknown)),
    ).revertedWithCustomError(payment, "UserNotExists");
    const zero = await signatureDeadline();
    await expect(payment.connect(payer).payRequest(5n, id, 0n, zero, await sign(f, payer.address, 5n, id, 0n, zero))).revertedWithCustomError(
      payment,
      "ZeroValue",
    );
  });

  it("A request is paid once: a second live signature of the same request, from any payer, reverts", async function () {
    const f = await loadFixture(fixture);
    const { payment, usdt, daNode, users } = f;
    const id = await holderOf(f, users[10], 9);
    const payer = await payerWith(f, USDT("1100"));
    const other = await payerWith(f, USDT("550"));
    // the backend gave a second signature while the first was live (a retry of the frontend): the same payer and
    // another wallet; the second payment would go to the node with no refund
    const deadline = await signatureDeadline();
    const first = await sign(f, payer.address, 77n, id, USDT("550"), deadline);
    const second = await sign(f, payer.address, 77n, id, USDT("550"), deadline + 1n);
    const third = await sign(f, other.address, 77n, id, USDT("550"), deadline);

    expect(await payment.requestPaid(77n)).eq(false);
    await payment.connect(payer).payRequest(77n, id, USDT("550"), deadline, first);
    expect(await payment.requestPaid(77n)).eq(true);
    await expect(payment.connect(payer).payRequest(77n, id, USDT("550"), deadline + 1n, second))
      .revertedWithCustomError(payment, "RequestAlreadyPaid")
      .withArgs(77n);
    await expect(payment.connect(other).payRequest(77n, id, USDT("550"), deadline, third))
      .revertedWithCustomError(payment, "RequestAlreadyPaid")
      .withArgs(77n);
    expect(await usdt.balanceOf(payer)).eq(USDT("550"));
    expect(await usdt.balanceOf(other)).eq(USDT("550"));
    expect(await daNode.accounted()).gte(USDT("550"));
    // another request of the same account is paid as usual
    await expect(pay(f, other, 78n, id, USDT("550"))).changeTokenBalances(usdt, [other, daNode], [-USDT("550"), USDT("550")]);
  });

  it("A banned account pays for its unban; an approve below the amount reverts in USDT", async function () {
    const f = await loadFixture(fixture);
    const { payment, daoFacet, usdt, daNode, daoSigner, users } = f;
    const id = await holderOf(f, users[10], 5);
    await daoFacet.connect(daoSigner).setBanStatus(users[10], true);
    await usdt.mint(users[10], USDT("100"));
    await usdt.connect(users[10]).approve(payment, USDT("27"));
    await expect(pay(f, users[10], 5n, id, USDT("27.5"))).revertedWithCustomError(usdt, "ERC20InsufficientAllowance");
    await usdt.connect(users[10]).approve(payment, USDT("27.5"));
    await expect(pay(f, users[10], 5n, id, USDT("27.5"))).changeTokenBalances(usdt, [users[10], daNode], [-USDT("27.5"), USDT("27.5")]);
  });
});
