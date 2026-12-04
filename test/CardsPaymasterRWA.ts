import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { signCardsClaim } from "./utils/testHelpers";

async function cardsFixture() {
  const [deployer, signer, funder, user, other] = await ethers.getSigners();

  const adminContract = await ethers.deployContract("AdminContract");
  const usdt = await ethers.deployContract("USDT", [deployer, deployer]);
  const cards = await ethers.deployContract("CardsPaymasterRWA", [adminContract.target, usdt.target]);

  // SECURED_ROLE is the admin of SIGNER_ROLE in AdminContract, the paymaster itself checks SECURED_CARDS_ROLE.
  await adminContract.grantRole(await adminContract.SECURED_ROLE(), deployer);
  await adminContract.grantRole(await cards.SECURED_CARDS_ROLE(), deployer);
  await adminContract.grantRole(await cards.CARDS_ADMIN_ROLE(), funder);
  await adminContract.grantRole(await adminContract.SIGNER_ROLE(), signer);

  for (const u of [deployer, funder, user, other]) {
    await usdt.mint(u, parseEther("1000000"));
    await usdt.connect(u).approve(cards.target, ethers.MaxUint256);
  }

  const verifyingContract = await cards.getAddress();

  return { deployer, signer, funder, user, other, adminContract, usdt, cards, verifyingContract };
}

async function deadlineFromNow(seconds = 3600) {
  return BigInt((await time.latest()) + seconds);
}

describe("CardsPaymasterRWA", function () {
  describe("Deploy", function () {
    it("stores constructor params", async function () {
      const { cards, adminContract, usdt } = await loadFixture(cardsFixture);
      expect(await cards.adminContract()).eq(adminContract.target);
      expect(await cards.paymentToken()).eq(usdt.target);
      expect(await cards.claimReserve()).eq(0n);
    });

    it("reverts on zero address in constructor args", async function () {
      const [deployer] = await ethers.getSigners();
      const adminContract = await ethers.deployContract("AdminContract");
      const usdt = await ethers.deployContract("USDT", [deployer, deployer]);
      const factory = await ethers.getContractFactory("CardsPaymasterRWA");

      const argSets = [
        [ethers.ZeroAddress, usdt.target],
        [adminContract.target, ethers.ZeroAddress],
      ];
      for (const args of argSets) {
        await expect(factory.deploy(args[0], args[1]))
          .revertedWithCustomError(factory, "ZeroAddress");
      }
    });
  });

  describe("deposit", function () {
    it("pulls USDT from the role and increments the reserve", async function () {
      const { cards, funder, usdt } = await loadFixture(cardsFixture);
      const amount = parseEther("500");
      const before = await usdt.balanceOf(funder.address);

      await expect(cards.connect(funder).deposit(amount))
        .emit(cards, "Deposited").withArgs(funder.address, amount);

      expect(await cards.claimReserve()).eq(amount);
      expect(await usdt.balanceOf(cards.target)).eq(amount);
      expect(await usdt.balanceOf(funder.address)).eq(before - amount);
    });

    it("accumulates across deposits", async function () {
      const { cards, funder } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));
      await cards.connect(funder).deposit(parseEther("250"));
      expect(await cards.claimReserve()).eq(parseEther("350"));
    });

    it("reverts on zero amount", async function () {
      const { cards, funder } = await loadFixture(cardsFixture);
      await expect(cards.connect(funder).deposit(0n))
        .revertedWithCustomError(cards, "NothingRequested");
    });

    it("reverts for a caller without CARDS_ADMIN_ROLE", async function () {
      const { cards, user } = await loadFixture(cardsFixture);
      await expect(cards.connect(user).deposit(parseEther("1")))
        .revertedWithCustomError(cards, "MissingRole").withArgs(await cards.CARDS_ADMIN_ROLE());
    });

    it("reverts when the role holder has not approved enough", async function () {
      const { cards, funder, usdt } = await loadFixture(cardsFixture);
      await usdt.connect(funder).approve(cards.target, 0n);
      await expect(cards.connect(funder).deposit(parseEther("1")))
        .revertedWithCustomError(usdt, "ERC20InsufficientAllowance");
    });
  });

  describe("claim", function () {
    it("pays the user by signature and decrements the reserve", async function () {
      const { cards, signer, funder, user, usdt, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("500"));

      const amount = parseEther("120");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 0n);

      const before = await usdt.balanceOf(user.address);
      await expect(cards.connect(user).claim(amount, deadline, 0n, sig))
        .emit(cards, "Claimed").withArgs(user.address, 0n, amount);

      expect(await usdt.balanceOf(user.address)).eq(before + amount);
      expect(await cards.claimReserve()).eq(parseEther("380"));
      expect(await usdt.balanceOf(cards.target)).eq(parseEther("380"));
    });

    it("allows repeated claims with different nonces until the reserve is drained", async function () {
      const { cards, signer, funder, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const amount = parseEther("40");
      for (const nonce of [0n, 1n]) {
        const deadline = await deadlineFromNow();
        const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, nonce);
        await expect(cards.connect(user).claim(amount, deadline, nonce, sig))
          .emit(cards, "Claimed").withArgs(user.address, nonce, amount);
      }
      expect(await cards.claimReserve()).eq(parseEther("20"));

      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 2n);
      await expect(cards.connect(user).claim(amount, deadline, 2n, sig))
        .revertedWithCustomError(cards, "InsufficientClaimReserve").withArgs(parseEther("20"), amount);
    });

    it("indexes user and nonce so a payout can be looked up by log filter", async function () {
      const { cards, signer, funder, user, other, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("300"));

      const payouts: [any, bigint, bigint][] = [
        [user, 0n, parseEther("10")],
        [user, 7n, parseEther("25")],
        [other, 8n, parseEther("50")],
      ];
      for (const [who, nonce, amount] of payouts) {
        const deadline = await deadlineFromNow();
        const sig = await signCardsClaim(verifyingContract, signer, who.address, amount, deadline, nonce);
        await cards.connect(who).claim(amount, deadline, nonce, sig);
      }

      const byUserAndNonce = await cards.queryFilter(cards.filters.Claimed(user.address, 7n));
      expect(byUserAndNonce.length).eq(1);
      expect(byUserAndNonce[0].args.amount).eq(parseEther("25"));

      // a nonce is single-use globally, so a filter by it gives exactly one payment
      const byNonce = await cards.queryFilter(cards.filters.Claimed(undefined, 8n));
      expect(byNonce.length).eq(1);
      expect(byNonce[0].args.user).eq(other.address);

      const byUser = await cards.queryFilter(cards.filters.Claimed(user.address));
      expect(byUser.map(e => e.args.nonce)).to.have.members([0n, 7n]);
    });

    it("reverts when the reserve is empty", async function () {
      const { cards, signer, user, verifyingContract } = await loadFixture(cardsFixture);
      const amount = parseEther("1");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 0n);

      await expect(cards.connect(user).claim(amount, deadline, 0n, sig))
        .revertedWithCustomError(cards, "InsufficientClaimReserve").withArgs(0n, amount);
    });

    it("reverts on zero amount", async function () {
      const { cards, signer, funder, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("10"));

      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, 0n, deadline, 0n);
      await expect(cards.connect(user).claim(0n, deadline, 0n, sig))
        .revertedWithCustomError(cards, "NothingRequested");
    });

    it("reverts when the signature deadline has passed", async function () {
      const { cards, signer, funder, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const amount = parseEther("10");
      const deadline = BigInt(await time.latest()) - 1n;
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 0n);

      await expect(cards.connect(user).claim(amount, deadline, 0n, sig))
        .revertedWithCustomError(cards, "DeadlineExpired");
    });

    it("reverts on a signature from a non-signer", async function () {
      const { cards, funder, other, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const amount = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, other, user.address, amount, deadline, 0n);

      await expect(cards.connect(user).claim(amount, deadline, 0n, sig))
        .revertedWithCustomError(cards, "WrongSignature");
    });

    it("reverts when the signature is reused (replay)", async function () {
      const { cards, signer, funder, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const amount = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 0n);

      await cards.connect(user).claim(amount, deadline, 0n, sig);
      await expect(cards.connect(user).claim(amount, deadline, 0n, sig))
        .revertedWithCustomError(cards, "SignatureReplay");
    });

    it("binds the signature to the sender", async function () {
      const { cards, signer, funder, user, other, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const amount = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 0n);

      await expect(cards.connect(other).claim(amount, deadline, 0n, sig))
        .revertedWithCustomError(cards, "WrongSignature");
    });

    it("binds the signature to the amount", async function () {
      const { cards, signer, funder, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, parseEther("10"), deadline, 0n);

      await expect(cards.connect(user).claim(parseEther("20"), deadline, 0n, sig))
        .revertedWithCustomError(cards, "WrongSignature");
    });

    it("stops honouring signatures after SIGNER_ROLE is revoked", async function () {
      const { cards, adminContract, signer, funder, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const amount = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 0n);

      await adminContract.revokeRole(await adminContract.SIGNER_ROLE(), signer.address);

      await expect(cards.connect(user).claim(amount, deadline, 0n, sig))
        .revertedWithCustomError(cards, "WrongSignature");
    });

    it("leaves the reserve untouched on a failed claim", async function () {
      const { cards, funder, other, user, verifyingContract } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      const amount = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, other, user.address, amount, deadline, 0n);

      await expect(cards.connect(user).claim(amount, deadline, 0n, sig)).reverted;
      expect(await cards.claimReserve()).eq(parseEther("100"));
    });
  });

  describe("funds", function () {
    it("exposes only claim and the secured withdrawal path", async function () {
      const { cards } = await loadFixture(cardsFixture);
      const names = cards.interface.fragments
        .filter((f: any) => f.type === "function")
        .map((f: any) => f.name);
      expect(names).to.have.members([
        "adminContract", "paymentToken", "claimReserve", "eip712Domain",
        "SECURED_CARDS_ROLE", "CARDS_ADMIN_ROLE", "SIGNER_ROLE", "WITHDRAW_WINDOW",
        "deposit", "claim", "withdrawToken", "usedNonces",
        "withdrawPayment", "withdrawAllowance",
        "withdrawPerTxLimit", "withdrawDailyLimit", "withdrawWindowStart", "withdrawnInWindow",
        "setWithdrawLimits",
      ]);
    });
  });

  describe("withdrawToken", function () {
    it("sends an arbitrary ERC20 to the recipient", async function () {
      const { cards, deployer, other } = await loadFixture(cardsFixture);
      const foreign = await ethers.deployContract("USDT", [deployer, deployer]);
      const amount = parseEther("300");
      await foreign.mint(cards.target, amount);

      await expect(cards.connect(deployer).withdrawToken(foreign.target, other.address, amount))
        .emit(cards, "TokenWithdrawn").withArgs(foreign.target, other.address, amount);

      expect(await foreign.balanceOf(other.address)).eq(amount);
      expect(await foreign.balanceOf(cards.target)).eq(0n);
    });

    it("takes stray paymentToken from the surplus and keeps the reserve intact", async function () {
      const { cards, deployer, funder, other, usdt } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));
      await usdt.connect(other).transfer(cards.target, parseEther("40"));

      await cards.connect(deployer).withdrawToken(usdt.target, other.address, parseEther("40"));

      expect(await cards.claimReserve()).eq(parseEther("100"));
      expect(await usdt.balanceOf(cards.target)).eq(parseEther("100"));
    });

    it("eats into the reserve once the surplus runs out", async function () {
      const { cards, deployer, funder, other, usdt } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));
      await usdt.connect(other).transfer(cards.target, parseEther("40"));

      await cards.connect(deployer).withdrawToken(usdt.target, other.address, parseEther("60"));

      expect(await cards.claimReserve()).eq(parseEther("80"));
      expect(await usdt.balanceOf(cards.target)).eq(parseEther("80"));
    });

    it("drains the reserve to zero and blocks further claims", async function () {
      const { cards, deployer, funder, other, user, usdt, verifyingContract, signer } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      await cards.connect(deployer).withdrawToken(usdt.target, other.address, parseEther("100"));
      expect(await cards.claimReserve()).eq(0n);
      expect(await usdt.balanceOf(cards.target)).eq(0n);

      const amount = parseEther("1");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 0n);
      await expect(cards.connect(user).claim(amount, deadline, 0n, sig))
        .revertedWithCustomError(cards, "InsufficientClaimReserve").withArgs(0n, amount);
    });

    it("reverts when the amount exceeds the balance", async function () {
      const { cards, deployer, funder, other, usdt } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));

      await expect(cards.connect(deployer).withdrawToken(usdt.target, other.address, parseEther("101"))).reverted;
      expect(await cards.claimReserve()).eq(parseEther("100"));
    });

    it("reverts for a caller without SECURED_CARDS_ROLE", async function () {
      const { cards, funder, other, usdt } = await loadFixture(cardsFixture);
      await expect(cards.connect(funder).withdrawToken(usdt.target, other.address, parseEther("1")))
        .revertedWithCustomError(cards, "MissingRole").withArgs(await cards.SECURED_CARDS_ROLE());
    });

    it("does not accept the global SECURED_ROLE", async function () {
      const { cards, adminContract, funder, other, usdt } = await loadFixture(cardsFixture);
      await adminContract.grantRole(await adminContract.SECURED_ROLE(), other.address);
      await cards.connect(funder).deposit(parseEther("100"));

      await expect(cards.connect(other).withdrawToken(usdt.target, other.address, parseEther("1")))
        .revertedWithCustomError(cards, "MissingRole").withArgs(await cards.SECURED_CARDS_ROLE());
      await expect(cards.connect(other).setWithdrawLimits(parseEther("1"), parseEther("1")))
        .revertedWithCustomError(cards, "MissingRole").withArgs(await cards.SECURED_CARDS_ROLE());
    });

    it("reverts on zero token, zero recipient or zero amount", async function () {
      const { cards, deployer, other, usdt } = await loadFixture(cardsFixture);
      await expect(cards.connect(deployer).withdrawToken(ethers.ZeroAddress, other.address, parseEther("1")))
        .revertedWithCustomError(cards, "ZeroAddress");
      await expect(cards.connect(deployer).withdrawToken(usdt.target, ethers.ZeroAddress, parseEther("1")))
        .revertedWithCustomError(cards, "ZeroAddress");
      await expect(cards.connect(deployer).withdrawToken(usdt.target, other.address, 0n))
        .revertedWithCustomError(cards, "NothingRequested");
    });
  });

  describe("withdrawPayment", function () {
    const PER_TX = parseEther("10000");
    const DAILY = parseEther("100000");

    async function fundedFixture() {
      const ctx = await loadFixture(cardsFixture);
      await ctx.cards.connect(ctx.funder).deposit(parseEther("250000"));
      return ctx;
    }

    it("ships with a 10k per-tx and 100k daily cap scaled by token decimals", async function () {
      const { cards } = await loadFixture(cardsFixture);
      expect(await cards.withdrawPerTxLimit()).eq(PER_TX);
      expect(await cards.withdrawDailyLimit()).eq(DAILY);
      expect(await cards.WITHDRAW_WINDOW()).eq(86400n);
    });

    it("pays the recipient and spends the reserve", async function () {
      const { cards, funder, other, usdt } = await fundedFixture();
      const amount = parseEther("5000");
      const before = await usdt.balanceOf(other.address);

      await expect(cards.connect(funder).withdrawPayment(other.address, amount))
        .emit(cards, "PaymentWithdrawn").withArgs(funder.address, other.address, amount);

      expect(await usdt.balanceOf(other.address)).eq(before + amount);
      expect(await cards.claimReserve()).eq(parseEther("245000"));
      expect(await cards.withdrawnInWindow()).eq(amount);
    });

    it("takes the surplus before the reserve", async function () {
      const { cards, funder, other, usdt } = await fundedFixture();
      await usdt.connect(other).transfer(cards.target, parseEther("1000"));

      await cards.connect(funder).withdrawPayment(other.address, parseEther("1000"));

      expect(await cards.claimReserve()).eq(parseEther("250000"));
      expect(await usdt.balanceOf(cards.target)).eq(parseEther("250000"));
    });

    it("reverts above the per-tx limit", async function () {
      const { cards, funder, other } = await fundedFixture();
      const over = PER_TX + 1n;
      await expect(cards.connect(funder).withdrawPayment(other.address, over))
        .revertedWithCustomError(cards, "PerTxLimitExceeded").withArgs(PER_TX, over);
    });

    it("reverts once the daily limit is used up", async function () {
      const { cards, funder, other } = await fundedFixture();
      for (let i = 0; i < 10; i++) {
        await cards.connect(funder).withdrawPayment(other.address, PER_TX);
      }
      expect(await cards.withdrawnInWindow()).eq(DAILY);

      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("1")))
        .revertedWithCustomError(cards, "DailyLimitExceeded").withArgs(0n, parseEther("1"));
    });

    it("counts partial amounts against the daily limit", async function () {
      const { cards, deployer, funder, other } = await fundedFixture();
      await cards.connect(deployer).setWithdrawLimits(parseEther("5000"), parseEther("12000"));

      await cards.connect(funder).withdrawPayment(other.address, parseEther("5000"));
      await cards.connect(funder).withdrawPayment(other.address, parseEther("5000"));

      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("5000")))
        .revertedWithCustomError(cards, "DailyLimitExceeded").withArgs(parseEther("2000"), parseEther("5000"));

      await cards.connect(funder).withdrawPayment(other.address, parseEther("2000"));
      expect(await cards.withdrawnInWindow()).eq(parseEther("12000"));
    });

    it("frees the daily budget once the 24h window rolls over", async function () {
      const { cards, deployer, funder, other } = await fundedFixture();
      await cards.connect(deployer).setWithdrawLimits(parseEther("5000"), parseEther("5000"));

      await cards.connect(funder).withdrawPayment(other.address, parseEther("5000"));
      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("1")))
        .revertedWithCustomError(cards, "DailyLimitExceeded").withArgs(0n, parseEther("1"));

      await time.increase(86400);

      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("5000")))
        .emit(cards, "PaymentWithdrawn");
      expect(await cards.withdrawnInWindow()).eq(parseEther("5000"));
    });

    it("does not roll the window over early", async function () {
      const { cards, deployer, funder, other } = await fundedFixture();
      await cards.connect(deployer).setWithdrawLimits(parseEther("5000"), parseEther("5000"));
      await cards.connect(funder).withdrawPayment(other.address, parseEther("5000"));

      await time.increase(86400 - 60);

      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("1")))
        .revertedWithCustomError(cards, "DailyLimitExceeded").withArgs(0n, parseEther("1"));
    });

    it("rolls over exactly at windowStart + WITHDRAW_WINDOW", async function () {
      const { cards, deployer, funder, other } = await fundedFixture();
      await cards.connect(deployer).setWithdrawLimits(parseEther("5000"), parseEther("5000"));
      await cards.connect(funder).withdrawPayment(other.address, parseEther("5000"));
      const windowStart = await cards.withdrawWindowStart();

      await time.setNextBlockTimestamp(windowStart + 86400n - 1n);
      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("1")))
        .revertedWithCustomError(cards, "DailyLimitExceeded").withArgs(0n, parseEther("1"));

      await time.setNextBlockTimestamp(windowStart + 86400n);
      await cards.connect(funder).withdrawPayment(other.address, parseEther("1"));
      expect(await cards.withdrawWindowStart()).eq(windowStart + 86400n);
      expect(await cards.withdrawnInWindow()).eq(parseEther("1"));
    });

    // Fixed window: the budget is not smoothed, so up to 2x dailyLimit can leave around a boundary.
    it("lets almost two daily limits out across a window boundary", async function () {
      const { cards, deployer, funder, other, usdt } = await fundedFixture();
      const limit = parseEther("5000");
      await cards.connect(deployer).setWithdrawLimits(limit, limit);

      await cards.connect(funder).withdrawPayment(other.address, 1n);
      const windowStart = await cards.withdrawWindowStart();
      const before = await usdt.balanceOf(other.address);

      await time.setNextBlockTimestamp(windowStart + 86400n - 1n);
      await cards.connect(funder).withdrawPayment(other.address, limit - 1n);
      await time.setNextBlockTimestamp(windowStart + 86400n);
      await cards.connect(funder).withdrawPayment(other.address, limit);

      expect((await usdt.balanceOf(other.address)) - before).eq(limit * 2n - 1n);
    });

    it("reports the remaining allowance and when the window resets", async function () {
      const { cards, funder, other } = await fundedFixture();

      let [perTx, remaining, resetsAt] = await cards.withdrawAllowance();
      expect(perTx).eq(PER_TX);
      expect(remaining).eq(DAILY);

      await cards.connect(funder).withdrawPayment(other.address, parseEther("4000"));
      const windowStart = await cards.withdrawWindowStart();

      [perTx, remaining, resetsAt] = await cards.withdrawAllowance();
      expect(remaining).eq(DAILY - parseEther("4000"));
      expect(resetsAt).eq(windowStart + 86400n);

      await time.increase(86400);
      [perTx, remaining, resetsAt] = await cards.withdrawAllowance();
      expect(remaining).eq(DAILY);
    });

    it("reverts for a caller without CARDS_ADMIN_ROLE", async function () {
      const { cards, deployer, other } = await fundedFixture();
      await expect(cards.connect(deployer).withdrawPayment(other.address, parseEther("100")))
        .revertedWithCustomError(cards, "MissingRole").withArgs(await cards.CARDS_ADMIN_ROLE());
    });

    it("reverts on zero recipient or zero amount", async function () {
      const { cards, funder, other } = await fundedFixture();
      await expect(cards.connect(funder).withdrawPayment(ethers.ZeroAddress, parseEther("1")))
        .revertedWithCustomError(cards, "ZeroAddress");
      await expect(cards.connect(funder).withdrawPayment(other.address, 0n))
        .revertedWithCustomError(cards, "NothingRequested");
    });

    it("leaves the counter untouched when the transfer reverts", async function () {
      const { cards, funder, other, usdt } = await loadFixture(cardsFixture);

      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("100"))).reverted;
      expect(await cards.withdrawnInWindow()).eq(0n);
      expect(await usdt.balanceOf(cards.target)).eq(0n);
    });
  });

  describe("withdraw limits", function () {
    it("lets SECURED_CARDS_ROLE move the limits", async function () {
      const { cards, deployer } = await loadFixture(cardsFixture);

      await expect(cards.connect(deployer).setWithdrawLimits(parseEther("1000"), parseEther("20000")))
        .emit(cards, "WithdrawLimitsUpdated").withArgs(parseEther("1000"), parseEther("20000"));

      expect(await cards.withdrawPerTxLimit()).eq(parseEther("1000"));
      expect(await cards.withdrawDailyLimit()).eq(parseEther("20000"));
    });

    it("reverts when the daily limit is below the per-tx limit", async function () {
      const { cards, deployer } = await loadFixture(cardsFixture);
      await expect(cards.connect(deployer).setWithdrawLimits(parseEther("5000"), parseEther("4999")))
        .revertedWithCustomError(cards, "InvalidLimits").withArgs(parseEther("5000"), parseEther("4999"));
    });

    it("keeps what is already spent when the daily limit is lowered mid-window", async function () {
      const { cards, deployer, funder, other } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("60000"));
      await cards.connect(funder).withdrawPayment(other.address, parseEther("5000"));

      await cards.connect(deployer).setWithdrawLimits(parseEther("1000"), parseEther("3000"));

      const [, remaining] = await cards.withdrawAllowance();
      expect(remaining).eq(0n);
      await expect(cards.connect(funder).withdrawPayment(other.address, parseEther("1000")))
        .revertedWithCustomError(cards, "DailyLimitExceeded").withArgs(0n, parseEther("1000"));
    });

    it("applies a raised daily limit to the window in progress", async function () {
      const { cards, deployer, funder, other } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("60000"));
      await cards.connect(deployer).setWithdrawLimits(parseEther("5000"), parseEther("5000"));
      await cards.connect(funder).withdrawPayment(other.address, parseEther("5000"));

      await cards.connect(deployer).setWithdrawLimits(parseEther("5000"), parseEther("8000"));

      const [, remaining] = await cards.withdrawAllowance();
      expect(remaining).eq(parseEther("3000"));
      await cards.connect(funder).withdrawPayment(other.address, parseEther("3000"));
      expect(await cards.withdrawnInWindow()).eq(parseEther("8000"));
    });

    it("pauses withdrawPayment when both limits are set to zero", async function () {
      const { cards, deployer, funder, other } = await loadFixture(cardsFixture);
      await cards.connect(funder).deposit(parseEther("100"));
      await cards.connect(deployer).setWithdrawLimits(0n, 0n);

      await expect(cards.connect(funder).withdrawPayment(other.address, 1n))
        .revertedWithCustomError(cards, "PerTxLimitExceeded").withArgs(0n, 1n);
    });

    it("reverts for CARDS_ADMIN_ROLE editing limits", async function () {
      const { cards, funder } = await loadFixture(cardsFixture);
      await expect(cards.connect(funder).setWithdrawLimits(parseEther("1"), parseEther("1")))
        .revertedWithCustomError(cards, "MissingRole").withArgs(await cards.SECURED_CARDS_ROLE());
    });
  });

  describe("nonce (payment id)", function () {
    async function fundedFixture() {
      const ctx = await loadFixture(cardsFixture);
      await ctx.cards.connect(ctx.funder).deposit(parseEther("1000"));
      return ctx;
    }

    it("marks the nonce used only after a successful claim", async function () {
      const { cards, signer, user, verifyingContract } = await fundedFixture();
      expect(await cards.usedNonces(42n)).eq(false);

      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, parseEther("10"), deadline, 42n);
      await cards.connect(user).claim(parseEther("10"), deadline, 42n, sig);

      expect(await cards.usedNonces(42n)).eq(true);
    });

    it("rejects a fresh signature that reuses a spent nonce", async function () {
      const { cards, signer, user, verifyingContract } = await fundedFixture();

      const first = await deadlineFromNow();
      const sigA = await signCardsClaim(verifyingContract, signer, user.address, parseEther("10"), first, 42n);
      await cards.connect(user).claim(parseEther("10"), first, 42n, sigA);

      // another amount and another deadline -> another signature hash, caught by the nonce itself
      const second = await deadlineFromNow(7200);
      const sigB = await signCardsClaim(verifyingContract, signer, user.address, parseEther("25"), second, 42n);
      await expect(cards.connect(user).claim(parseEther("25"), second, 42n, sigB))
        .revertedWithCustomError(cards, "NonceUsed").withArgs(42n);
    });

    it("burns the nonce globally, not per user", async function () {
      const { cards, signer, user, other, verifyingContract } = await fundedFixture();

      const deadline = await deadlineFromNow();
      const sigUser = await signCardsClaim(verifyingContract, signer, user.address, parseEther("10"), deadline, 7n);
      await cards.connect(user).claim(parseEther("10"), deadline, 7n, sigUser);

      const sigOther = await signCardsClaim(verifyingContract, signer, other.address, parseEther("10"), deadline, 7n);
      await expect(cards.connect(other).claim(parseEther("10"), deadline, 7n, sigOther))
        .revertedWithCustomError(cards, "NonceUsed").withArgs(7n);
    });

    it("keeps unrelated nonces spendable", async function () {
      const { cards, signer, user, other, verifyingContract } = await fundedFixture();

      const deadline = await deadlineFromNow();
      for (const [who, nonce] of [[user, 1n], [other, 2n], [user, 3n]] as [any, bigint][]) {
        const sig = await signCardsClaim(verifyingContract, signer, who.address, parseEther("10"), deadline, nonce);
        await expect(cards.connect(who).claim(parseEther("10"), deadline, nonce, sig))
          .emit(cards, "Claimed").withArgs(who.address, nonce, parseEther("10"));
      }
      expect(await cards.usedNonces(1n)).eq(true);
      expect(await cards.usedNonces(2n)).eq(true);
      expect(await cards.usedNonces(3n)).eq(true);
      expect(await cards.usedNonces(4n)).eq(false);
    });

    it("does not spend the nonce when the claim reverts", async function () {
      const { cards, signer, funder, user, verifyingContract } = await loadFixture(cardsFixture);

      const amount = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, amount, deadline, 99n);

      await expect(cards.connect(user).claim(amount, deadline, 99n, sig))
        .revertedWithCustomError(cards, "InsufficientClaimReserve").withArgs(0n, amount);
      expect(await cards.usedNonces(99n)).eq(false);

      await cards.connect(funder).deposit(parseEther("100"));
      await expect(cards.connect(user).claim(amount, deadline, 99n, sig))
        .emit(cards, "Claimed").withArgs(user.address, 99n, amount);
      expect(await cards.usedNonces(99n)).eq(true);
    });

    it("still reports an exact signature replay as SignatureReplay", async function () {
      const { cards, signer, user, verifyingContract } = await fundedFixture();

      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, signer, user.address, parseEther("10"), deadline, 5n);
      await cards.connect(user).claim(parseEther("10"), deadline, 5n, sig);

      await expect(cards.connect(user).claim(parseEther("10"), deadline, 5n, sig))
        .revertedWithCustomError(cards, "SignatureReplay");
    });

    it("does not spend the nonce on a bad signature", async function () {
      const { cards, other, user, verifyingContract } = await fundedFixture();

      const deadline = await deadlineFromNow();
      const sig = await signCardsClaim(verifyingContract, other, user.address, parseEther("10"), deadline, 11n);

      await expect(cards.connect(user).claim(parseEther("10"), deadline, 11n, sig))
        .revertedWithCustomError(cards, "WrongSignature");
      expect(await cards.usedNonces(11n)).eq(false);
    });
  });
});
