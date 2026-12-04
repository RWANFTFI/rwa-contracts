import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import {
  signCreateNFT,
  signAddFunds,
  signRequest,
  signBatchRequest,
  signClaim,
  signEnableAutoReinvest,
  signDisableAutoReinvest,
  signRequestRefund,
  signRefund,
} from "./utils/testHelpers";

const BASE_URL = "https://example.com/v1/nft";

async function finProFixture() {
  const [deployer, signer, secured, user, other, recipient, dao] = await ethers.getSigners();

  const adminContract = await ethers.deployContract("AdminContract");
  const usdt = await ethers.deployContract("USDT", [deployer, deployer]);
  const sanctions = await ethers.deployContract("SanctionsList", [[]]);

  const finPro = await ethers.deployContract("FinPro", [
    adminContract.target,
    "FinProTest",
    "FinProNFT",
    "FP",
    BASE_URL,
    usdt.target,
    sanctions.target,
    dao.address,
  ]);

  const nft = await ethers.getContractAt("FinProNFT", await finPro.nft());

  await adminContract.grantRole(await adminContract.SECURED_ROLE(), deployer);
  await adminContract.grantRole(await adminContract.SECURED_ROLE(), secured);
  await adminContract.grantRole(await finPro.FINFLOW_MAIN_ADMIN_ROLE(), secured);
  await adminContract.grantRole(await finPro.FINFLOW_ADMIN_ROLE(), secured);
  await adminContract.grantRole(await finPro.FINFLOW_CLAIMER_ROLE(), secured);
  await adminContract.grantRole(await adminContract.SIGNER_ROLE(), signer);

  // Fund users + approvals
  for (const u of [deployer, secured, user, other]) {
    await usdt.mint(u, parseEther("1000000"));
    await usdt.connect(u).approve(finPro.target, ethers.MaxUint256);
  }

  const verifyingContract = await finPro.getAddress();
  const claimTTL = Number(await finPro.CLAIM_TTL());

  return { deployer, signer, secured, user, other, recipient, dao, adminContract, usdt, sanctions, finPro, nft, verifyingContract, claimTTL };
}

async function deadlineFromNow(seconds = 3600) {
  return BigInt((await time.latest()) + seconds);
}

// Creates a position (NFT) for the user with a deposit and returns the tokenId.
async function createPosition(
  finPro: any,
  signer: any,
  user: any,
  verifyingContract: string,
  deposit: bigint,
  nonce: bigint,
  autoReinvest: boolean = false,
  lockDuration: bigint = 0n,
): Promise<bigint> {
  const deadline = await deadlineFromNow();
  const sig = await signCreateNFT(verifyingContract, signer, user.address, deposit, autoReinvest, lockDuration, deadline, nonce);
  const tx = await finPro.connect(user).createNFT(deposit, autoReinvest, lockDuration, deadline, nonce, sig);
  const receipt = await tx.wait();
  const ev = receipt!.logs
    .map((l: any) => { try { return finPro.interface.parseLog(l); } catch { return null; } })
    .find((p: any) => p && p.name === "NFTCreated");
  return ev!.args.tokenId as bigint;
}

describe("FinPro", function () {
  describe("Deploy", function () {
    it("stores constructor params and deploys soulbound NFT", async function () {
      const { finPro, nft, adminContract, usdt, sanctions } = await loadFixture(finProFixture);
      expect(await finPro.projectName()).eq("FinProTest");
      expect(await finPro.adminContract()).eq(adminContract.target);
      expect(await finPro.paymentToken()).eq(usdt.target);
      expect(await finPro.aml()).eq(sanctions.target);
      expect(await finPro.claimReserve()).eq(0n);
      expect(await finPro.withdrawableBalance()).eq(0n);
      expect(await finPro.CLAIM_TTL()).gt(0n);

      expect(await nft.name()).eq("FinProNFT");
      expect(await nft.symbol()).eq("FP");
      expect(await nft.owner()).eq(finPro.target);
    });

    it("emits Initialized with the deployed NFT address", async function () {
      const [deployer] = await ethers.getSigners();
      const adminContract = await ethers.deployContract("AdminContract");
      const usdt = await ethers.deployContract("USDT", [deployer, deployer]);
      const sanctions = await ethers.deployContract("SanctionsList", [[]]);

      const finPro = await ethers.deployContract("FinPro", [
        adminContract.target, "FinProTest", "FinProNFT", "FP", BASE_URL, usdt.target, sanctions.target, deployer.address,
      ]);
      await expect(finPro.deploymentTransaction())
        .emit(finPro, "Initialized").withArgs(await finPro.nft());
    });
  });

  describe("createNFT", function () {
    it("takes funds, mints NFT and emits event", async function () {
      const { finPro, nft, signer, user, usdt, verifyingContract } = await loadFixture(finProFixture);
      const deposit = parseEther("100");
      const deadline = await deadlineFromNow();
      const sig = await signCreateNFT(verifyingContract, signer, user.address, deposit, false, 0n, deadline, 0n);

      await expect(finPro.connect(user).createNFT(deposit, false, 0n, deadline, 0n, sig))
        .emit(finPro, "NFTCreated").withArgs(user.address, 0n, deposit);

      expect(await nft.ownerOf(0)).eq(user.address);
      expect(await finPro.withdrawableBalance()).eq(deposit);
      expect(await finPro.claimReserve()).eq(0n);
      expect(await usdt.balanceOf(finPro.target)).eq(deposit);
    });

    it("enables auto-reinvest when flag is true", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const deposit = parseEther("100");
      const lock = 7n * 24n * 60n * 60n;
      const deadline = await deadlineFromNow();
      const sig = await signCreateNFT(verifyingContract, signer, user.address, deposit, true, lock, deadline, 0n);

      const tx = await finPro.connect(user).createNFT(deposit, true, lock, deadline, 0n, sig);
      const ts = BigInt((await tx.getBlock())!.timestamp);
      await expect(tx).emit(finPro, "NFTCreated").withArgs(user.address, 0n, deposit);
      await expect(tx).emit(finPro, "AutoReinvestEnabled").withArgs(user.address, 0n, ts + lock);

      expect(await finPro.autoReinvestEnabledAt(0n)).eq(ts);
      expect(await finPro.autoReinvestUnlockAt(0n)).eq(ts + lock);
    });

    it("does not enable auto-reinvest when flag is false", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const deposit = parseEther("100");
      const deadline = await deadlineFromNow();
      const sig = await signCreateNFT(verifyingContract, signer, user.address, deposit, false, 0n, deadline, 0n);

      await finPro.connect(user).createNFT(deposit, false, 0n, deadline, 0n, sig);
      expect(await finPro.autoReinvestEnabledAt(0n)).eq(0n);
    });

    it("reverts for sanctioned user", async function () {
      const { finPro, signer, user, sanctions, verifyingContract } = await loadFixture(finProFixture);
      await sanctions.addToSanctionsList([user.address]);
      const deposit = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCreateNFT(verifyingContract, signer, user.address, deposit, false, 0n, deadline, 0n);

      await expect(finPro.connect(user).createNFT(deposit, false, 0n, deadline, 0n, sig))
        .revertedWithCustomError(finPro, "UserSanctioned").withArgs(user.address);
    });

    it("reverts when deadline passed", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const deposit = parseEther("10");
      const deadline = BigInt(await time.latest()) - 1n;
      const sig = await signCreateNFT(verifyingContract, signer, user.address, deposit, false, 0n, deadline, 0n);

      await expect(finPro.connect(user).createNFT(deposit, false, 0n, deadline, 0n, sig))
        .revertedWithCustomError(finPro, "DeadlineExpired");
    });

    it("reverts on signature from non-signer", async function () {
      const { finPro, other, user, verifyingContract } = await loadFixture(finProFixture);
      const deposit = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCreateNFT(verifyingContract, other, user.address, deposit, false, 0n, deadline, 0n);

      await expect(finPro.connect(user).createNFT(deposit, false, 0n, deadline, 0n, sig))
        .revertedWithCustomError(finPro, "WrongSignature");
    });

    it("reverts when signature reused (replay)", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const deposit = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signCreateNFT(verifyingContract, signer, user.address, deposit, false, 0n, deadline, 0n);

      await finPro.connect(user).createNFT(deposit, false, 0n, deadline, 0n, sig);
      await expect(finPro.connect(user).createNFT(deposit, false, 0n, deadline, 0n, sig))
        .revertedWithCustomError(finPro, "SignatureReplay");
    });
  });

  describe("addFunds", function () {
    it("tops up the position and emits FundsAdded", async function () {
      const { finPro, signer, user, usdt, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const amount = parseEther("50");
      const deadline = await deadlineFromNow();
      const sig = await signAddFunds(verifyingContract, signer, user.address, tokenId, amount, deadline, 1n);

      await expect(finPro.connect(user).addFunds(tokenId, amount, deadline, 1n, sig))
        .emit(finPro, "FundsAdded").withArgs(user.address, tokenId, amount);

      expect(await finPro.withdrawableBalance()).eq(parseEther("150"));
      expect(await finPro.claimReserve()).eq(0n);
      expect(await usdt.balanceOf(finPro.target)).eq(parseEther("150"));
    });

    it("reverts when caller is not the token owner", async function () {
      const { finPro, signer, user, other, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const amount = parseEther("50");
      const deadline = await deadlineFromNow();
      const sig = await signAddFunds(verifyingContract, signer, other.address, tokenId, amount, deadline, 1n);

      await expect(finPro.connect(other).addFunds(tokenId, amount, deadline, 1n, sig))
        .revertedWithCustomError(finPro, "NotTokenOwner").withArgs(tokenId);
    });
  });

  describe("request", function () {
    it("creates an on-chain claim record and emits ClaimRequested", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const claimAmount = parseEther("40");
      const deadline = await deadlineFromNow();
      const sig = await signRequest(verifyingContract, signer, user.address, tokenId, 0n, claimAmount, 0n, deadline, 1n);

      await expect(finPro.connect(user).request(tokenId, 0n, claimAmount, 0n, deadline, 1n, sig))
        .emit(finPro, "ClaimRequested").withArgs(user.address, tokenId, 1n, claimAmount);

      expect(await finPro.outstandingClaims(tokenId)).eq(1n);
      const req = await finPro.claimRequests(1n);
      expect(req.tokenId).eq(tokenId);
      expect(req.amount).eq(claimAmount);
      expect(req.claimed).eq(false);
    });

    it("emits ReinvestRequested (signal only, no record) and ClaimRequested together", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const reinvest = parseEther("10");
      const claimAmount = parseEther("20");
      const deadline = await deadlineFromNow();
      const sig = await signRequest(verifyingContract, signer, user.address, tokenId, reinvest, claimAmount, 0n, deadline, 1n);

      const tx = finPro.connect(user).request(tokenId, reinvest, claimAmount, 0n, deadline, 1n, sig);
      await expect(tx).emit(finPro, "ReinvestRequested").withArgs(user.address, tokenId, reinvest);
      await expect(tx).emit(finPro, "ClaimRequested").withArgs(user.address, tokenId, 1n, claimAmount);
    });

    it("pure reinvest does not create a claim record", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const reinvest = parseEther("10");
      const deadline = await deadlineFromNow();
      const sig = await signRequest(verifyingContract, signer, user.address, tokenId, reinvest, 0n, 0n, deadline, 1n);

      await expect(finPro.connect(user).request(tokenId, reinvest, 0n, 0n, deadline, 1n, sig))
        .emit(finPro, "ReinvestRequested").withArgs(user.address, tokenId, reinvest);

      expect(await finPro.outstandingClaims(tokenId)).eq(0n);
      expect(await finPro.nextRequestId()).eq(0n);
    });

    it("reverts when both amounts are zero", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const deadline = await deadlineFromNow();
      const sig = await signRequest(verifyingContract, signer, user.address, tokenId, 0n, 0n, 0n, deadline, 1n);

      await expect(finPro.connect(user).request(tokenId, 0n, 0n, 0n, deadline, 1n, sig))
        .revertedWithCustomError(finPro, "NothingRequested");
    });

    it("enforces the cooldown (nextRequestDeadline)", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const nextAllowed = BigInt(await time.latest()) + 1000n;
      const d1 = await deadlineFromNow();
      const sig1 = await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), nextAllowed, d1, 1n);
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), nextAllowed, d1, 1n, sig1);
      expect(await finPro.nextRequestAllowedAt(tokenId)).eq(nextAllowed);

      const d2 = await deadlineFromNow();
      const sig2 = await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d2, 2n);
      await expect(finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d2, 2n, sig2))
        .revertedWithCustomError(finPro, "RequestCooldown").withArgs(tokenId);

      // After the cooldown, allowed again.
      await time.increaseTo(nextAllowed);
      const d3 = await deadlineFromNow();
      const sig3 = await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d3, 3n);
      await expect(finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d3, 3n, sig3))
        .emit(finPro, "ClaimRequested");
    });

    it("allows multiple outstanding claim requests (queue)", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      for (let i = 1; i <= 3; i++) {
        const deadline = await deadlineFromNow();
        const sig = await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("5"), 0n, deadline, BigInt(i));
        await finPro.connect(user).request(tokenId, 0n, parseEther("5"), 0n, deadline, BigInt(i), sig);
      }
      expect(await finPro.outstandingClaims(tokenId)).eq(3n);
      expect(await finPro.nextRequestId()).eq(3n);
    });
  });

  describe("batchRequest", function () {
    it("creates claim records for multiple tokens of the same owner", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("200"), 1n);

      const amounts = [parseEther("30"), parseEther("50")];
      const tokenIds = [tokenId0, tokenId1];
      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, tokenIds, amounts, 0n, deadline, 2n);

      const tx = finPro.connect(user).batchRequest(tokenIds, amounts, 0n, deadline, 2n, sig);
      await expect(tx).emit(finPro, "ClaimRequested").withArgs(user.address, tokenId0, 1n, amounts[0]);
      await expect(tx).emit(finPro, "ClaimRequested").withArgs(user.address, tokenId1, 2n, amounts[1]);

      expect(await finPro.outstandingClaims(tokenId0)).eq(1n);
      expect(await finPro.outstandingClaims(tokenId1)).eq(1n);
      expect(await finPro.nextRequestId()).eq(2n);

      const req0 = await finPro.claimRequests(1n);
      expect(req0.tokenId).eq(tokenId0);
      expect(req0.amount).eq(amounts[0]);
      expect(req0.claimed).eq(false);
    });

    it("sets nextRequestAllowedAt for all tokens to the same deadline", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 1n);

      const nextAllowed = BigInt(await time.latest()) + 1000n;
      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, [tokenId0, tokenId1], [parseEther("10"), parseEther("20")], nextAllowed, deadline, 2n);
      await finPro.connect(user).batchRequest([tokenId0, tokenId1], [parseEther("10"), parseEther("20")], nextAllowed, deadline, 2n, sig);

      expect(await finPro.nextRequestAllowedAt(tokenId0)).eq(nextAllowed);
      expect(await finPro.nextRequestAllowedAt(tokenId1)).eq(nextAllowed);
    });

    it("reverts if any token is not owned by caller", async function () {
      const { finPro, signer, user, other, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId1 = await createPosition(finPro, signer, other, verifyingContract, parseEther("100"), 1n);

      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, [tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 2n);

      await expect(finPro.connect(user).batchRequest([tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 2n, sig))
        .revertedWithCustomError(finPro, "NotTokenOwner").withArgs(tokenId1);
    });

    it("reverts if any token is in cooldown", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 1n);

      // Set the cooldown on tokenId1 only, through a single request.
      const nextAllowed = BigInt(await time.latest()) + 9999n;
      const dr = await deadlineFromNow();
      const sr = await signRequest(verifyingContract, signer, user.address, tokenId1, 0n, parseEther("5"), nextAllowed, dr, 2n);
      await finPro.connect(user).request(tokenId1, 0n, parseEther("5"), nextAllowed, dr, 2n, sr);

      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, [tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 3n);

      await expect(finPro.connect(user).batchRequest([tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 3n, sig))
        .revertedWithCustomError(finPro, "RequestCooldown").withArgs(tokenId1);
    });

    it("reverts if any token has autoReinvest enabled", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 1n);

      const lock = 7n * 24n * 60n * 60n;
      const de = await deadlineFromNow();
      await finPro.connect(user).enableAutoReinvest(tokenId1, lock, de, 2n, await signEnableAutoReinvest(verifyingContract, signer, user.address, tokenId1, lock, de, 2n));

      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, [tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 3n);

      await expect(finPro.connect(user).batchRequest([tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 3n, sig))
        .revertedWithCustomError(finPro, "AutoReinvestActive").withArgs(tokenId1);
    });

    it("reverts if any claimAmount is zero", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 1n);

      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, [tokenId0, tokenId1], [parseEther("10"), 0n], 0n, deadline, 2n);

      await expect(finPro.connect(user).batchRequest([tokenId0, tokenId1], [parseEther("10"), 0n], 0n, deadline, 2n, sig))
        .revertedWithCustomError(finPro, "NothingRequested");
    });

    it("reverts on array length mismatch", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, [tokenId0], [parseEther("10"), parseEther("20")], 0n, deadline, 1n);

      await expect(finPro.connect(user).batchRequest([tokenId0], [parseEther("10"), parseEther("20")], 0n, deadline, 1n, sig))
        .revertedWithCustomError(finPro, "ArrayLengthMismatch");
    });

    it("reverts on wrong signature", async function () {
      const { finPro, signer, other, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, other, user.address, [tokenId0], [parseEther("10")], 0n, deadline, 1n);

      await expect(finPro.connect(user).batchRequest([tokenId0], [parseEther("10")], 0n, deadline, 1n, sig))
        .revertedWithCustomError(finPro, "WrongSignature");
    });

    it("reverts entire batch when one token has refundRequested", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId0 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 1n);

      const dr = await deadlineFromNow();
      await finPro.connect(user).requestRefund(tokenId1, parseEther("100"), dr, 2n, await signRequestRefund(verifyingContract, signer, user.address, tokenId1, parseEther("100"), dr, 2n));

      const deadline = await deadlineFromNow();
      const sig = await signBatchRequest(verifyingContract, signer, user.address, [tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 3n);

      await expect(finPro.connect(user).batchRequest([tokenId0, tokenId1], [parseEther("10"), parseEther("10")], 0n, deadline, 3n, sig))
        .revertedWithCustomError(finPro, "RefundAlreadyRequested").withArgs(tokenId1);
    });
  });

  describe("claim (batch)", function () {
    it("pays out a batch of requests to the owner and clears them", async function () {
      const { finPro, signer, secured, user, usdt, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);

      // Claims are covered only by the funds from deposit.
      await finPro.connect(secured).deposit(parseEther("100"));

      // Two requests.
      const a1 = parseEther("40");
      const a2 = parseEther("60");
      const dA = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, a1, 0n, dA, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, a1, 0n, dA, 1n));
      const dB = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, a2, 0n, dB, 2n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, a2, 0n, dB, 2n));

      const deadline = await deadlineFromNow();
      const sig = await signClaim(verifyingContract, signer, user.address, [1n, 2n], deadline, 3n);

      const before = await usdt.balanceOf(user.address);
      const tx = finPro.connect(user).claim([1n, 2n], deadline, 3n, sig);
      await expect(tx).emit(finPro, "Claimed").withArgs(user.address, tokenId, 1n, a1);
      await expect(tx).emit(finPro, "Claimed").withArgs(user.address, tokenId, 2n, a2);

      expect(await usdt.balanceOf(user.address)).eq(before + a1 + a2);
      expect(await finPro.claimReserve()).eq(0n);
      expect(await finPro.withdrawableBalance()).eq(parseEther("1000"));
      expect(await finPro.outstandingClaims(tokenId)).eq(0n);
      expect((await finPro.claimRequests(1n)).claimed).eq(true);
      expect((await finPro.claimRequests(2n)).claimed).eq(true);
    });

    it("reverts with InsufficientClaimReserve when the claim pool is underfunded", async function () {
      const { finPro, signer, secured, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      // The claim pool covers only part of the request.
      await finPro.connect(secured).deposit(parseEther("30"));
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("40"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("40"), 0n, d, 1n));

      const dc = await deadlineFromNow();
      await expect(finPro.connect(user).claim([1n], dc, 2n, await signClaim(verifyingContract, signer, user.address, [1n], dc, 2n)))
        .revertedWithCustomError(finPro, "InsufficientClaimReserve").withArgs(parseEther("30"), parseEther("40"));
    });

    it("reverts when a request is already claimed", async function () {
      const { finPro, signer, secured, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      await finPro.connect(secured).deposit(parseEther("10"));
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));

      const dc = await deadlineFromNow();
      await finPro.connect(user).claim([1n], dc, 2n, await signClaim(verifyingContract, signer, user.address, [1n], dc, 2n));

      const dc2 = await deadlineFromNow();
      await expect(finPro.connect(user).claim([1n], dc2, 3n, await signClaim(verifyingContract, signer, user.address, [1n], dc2, 3n)))
        .revertedWithCustomError(finPro, "ClaimAlreadyExecuted").withArgs(1n);
    });

    it("reverts when a request is expired", async function () {
      const { finPro, signer, user, verifyingContract, claimTTL } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));

      await time.increase(claimTTL + 1);

      const dc = await deadlineFromNow();
      await expect(finPro.connect(user).claim([1n], dc, 2n, await signClaim(verifyingContract, signer, user.address, [1n], dc, 2n)))
        .revertedWithCustomError(finPro, "ClaimExpired").withArgs(1n);
    });

    it("reverts when caller does not own the request's token", async function () {
      const { finPro, signer, user, other, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));

      const dc = await deadlineFromNow();
      await expect(finPro.connect(other).claim([1n], dc, 2n, await signClaim(verifyingContract, signer, other.address, [1n], dc, 2n)))
        .revertedWithCustomError(finPro, "NotTokenOwner").withArgs(tokenId);
    });

    it("reverts on signature from non-signer", async function () {
      const { finPro, signer, other, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));

      const dc = await deadlineFromNow();
      await expect(finPro.connect(user).claim([1n], dc, 2n, await signClaim(verifyingContract, other, user.address, [1n], dc, 2n)))
        .revertedWithCustomError(finPro, "WrongSignature");
    });
  });

  describe("sweepExpiredClaims / extendExpiredClaims (FINFLOW_MAIN_ADMIN_ROLE)", function () {
    it("admin sweeps expired claims to a recipient", async function () {
      const { finPro, signer, secured, user, recipient, usdt, verifyingContract, claimTTL } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const amount = parseEther("40");
      await finPro.connect(secured).deposit(amount);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, amount, 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, amount, 0n, d, 1n));

      await time.increase(claimTTL + 1);

      await expect(finPro.connect(secured).sweepExpiredClaims([1n], recipient.address))
        .emit(finPro, "ClaimSwept").withArgs(tokenId, 1n, recipient.address, amount);

      expect(await usdt.balanceOf(recipient.address)).eq(amount);
      expect(await finPro.outstandingClaims(tokenId)).eq(0n);
      expect((await finPro.claimRequests(1n)).claimed).eq(true);
      expect(await finPro.claimReserve()).eq(0n);
      expect(await finPro.withdrawableBalance()).eq(parseEther("1000"));
    });

    it("reverts sweeping a non-expired claim", async function () {
      const { finPro, signer, secured, user, recipient, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));

      await expect(finPro.connect(secured).sweepExpiredClaims([1n], recipient.address))
        .revertedWithCustomError(finPro, "ClaimNotExpired").withArgs(1n);
    });

    it("non-admin cannot sweep", async function () {
      const { finPro, signer, user, recipient, verifyingContract, claimTTL } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));
      await time.increase(claimTTL + 1);

      await expect(finPro.connect(user).sweepExpiredClaims([1n], recipient.address))
        .revertedWithCustomError(finPro, "MissingRole");
    });

    it("admin extends an expired claim, making it claimable again", async function () {
      const { finPro, signer, secured, user, verifyingContract, claimTTL } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const amount = parseEther("40");
      await finPro.connect(secured).deposit(amount);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, amount, 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, amount, 0n, d, 1n));

      await time.increase(claimTTL + 1);
      await expect(finPro.connect(secured).extendExpiredClaims([1n])).emit(finPro, "ClaimExtended");

      // Now the request is valid again.
      const dc = await deadlineFromNow();
      await expect(finPro.connect(user).claim([1n], dc, 2n, await signClaim(verifyingContract, signer, user.address, [1n], dc, 2n)))
        .emit(finPro, "Claimed").withArgs(user.address, tokenId, 1n, amount);
    });

    it("reverts extending a non-expired claim", async function () {
      const { finPro, signer, secured, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));

      await expect(finPro.connect(secured).extendExpiredClaims([1n]))
        .revertedWithCustomError(finPro, "ClaimNotExpired").withArgs(1n);
    });
  });

  describe("autoReinvest", function () {
    it("enables, stores unlock time and blocks money methods", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const lock = 7n * 24n * 60n * 60n;
      const d = await deadlineFromNow();
      const tx = await finPro.connect(user).enableAutoReinvest(tokenId, lock, d, 1n, await signEnableAutoReinvest(verifyingContract, signer, user.address, tokenId, lock, d, 1n));
      const ts = BigInt((await tx.getBlock())!.timestamp);
      await expect(tx).emit(finPro, "AutoReinvestEnabled").withArgs(user.address, tokenId, ts + lock);
      expect(await finPro.autoReinvestEnabledAt(tokenId)).eq(ts);

      // request / requestRefund are blocked; addFunds is not.
      const dr = await deadlineFromNow();
      await expect(finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, dr, 2n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, dr, 2n)))
        .revertedWithCustomError(finPro, "AutoReinvestActive").withArgs(tokenId);
      const drr = await deadlineFromNow();
      await expect(finPro.connect(user).requestRefund(tokenId, parseEther("10"), drr, 4n, await signRequestRefund(verifyingContract, signer, user.address, tokenId, parseEther("10"), drr, 4n)))
        .revertedWithCustomError(finPro, "AutoReinvestActive").withArgs(tokenId);
    });

    it("allows addFunds while auto-reinvest is on", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const lock = 7n * 24n * 60n * 60n;
      const de = await deadlineFromNow();
      await finPro.connect(user).enableAutoReinvest(tokenId, lock, de, 1n, await signEnableAutoReinvest(verifyingContract, signer, user.address, tokenId, lock, de, 1n));

      const df = await deadlineFromNow();
      await expect(finPro.connect(user).addFunds(tokenId, parseEther("10"), df, 2n, await signAddFunds(verifyingContract, signer, user.address, tokenId, parseEther("10"), df, 2n)))
        .emit(finPro, "FundsAdded").withArgs(user.address, tokenId, parseEther("10"));
      expect(await finPro.withdrawableBalance()).eq(parseEther("110"));
    });

    it("cannot disable before lock expires, then can after", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const lock = 7n * 24n * 60n * 60n;
      const d = await deadlineFromNow();
      await finPro.connect(user).enableAutoReinvest(tokenId, lock, d, 1n, await signEnableAutoReinvest(verifyingContract, signer, user.address, tokenId, lock, d, 1n));

      const dd = await deadlineFromNow();
      await expect(finPro.connect(user).disableAutoReinvest(tokenId, dd, 2n, await signDisableAutoReinvest(verifyingContract, signer, user.address, tokenId, dd, 2n)))
        .revertedWithCustomError(finPro, "AutoReinvestLocked").withArgs(tokenId);

      await time.increase(Number(lock) + 1);
      const dd2 = await deadlineFromNow();
      await expect(finPro.connect(user).disableAutoReinvest(tokenId, dd2, 3n, await signDisableAutoReinvest(verifyingContract, signer, user.address, tokenId, dd2, 3n)))
        .emit(finPro, "AutoReinvestDisabled").withArgs(user.address, tokenId);
      expect(await finPro.autoReinvestEnabledAt(tokenId)).eq(0n);
    });

    it("reverts enabling twice and disabling when not enabled", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      const dd = await deadlineFromNow();
      await expect(finPro.connect(user).disableAutoReinvest(tokenId, dd, 1n, await signDisableAutoReinvest(verifyingContract, signer, user.address, tokenId, dd, 1n)))
        .revertedWithCustomError(finPro, "AutoReinvestNotEnabled").withArgs(tokenId);

      const lock = 7n * 24n * 60n * 60n;
      const d = await deadlineFromNow();
      await finPro.connect(user).enableAutoReinvest(tokenId, lock, d, 2n, await signEnableAutoReinvest(verifyingContract, signer, user.address, tokenId, lock, d, 2n));

      const d2 = await deadlineFromNow();
      await expect(finPro.connect(user).enableAutoReinvest(tokenId, lock, d2, 3n, await signEnableAutoReinvest(verifyingContract, signer, user.address, tokenId, lock, d2, 3n)))
        .revertedWithCustomError(finPro, "AutoReinvestAlreadyEnabled").withArgs(tokenId);
    });

    it("claim still works while auto-reinvest is on", async function () {
      const { finPro, signer, secured, user, usdt, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      await finPro.connect(secured).deposit(parseEther("40"));

      // A request before auto-reinvest is enabled.
      const amount = parseEther("40");
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, amount, 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, amount, 0n, d, 1n));

      const lock = 7n * 24n * 60n * 60n;
      const de = await deadlineFromNow();
      await finPro.connect(user).enableAutoReinvest(tokenId, lock, de, 2n, await signEnableAutoReinvest(verifyingContract, signer, user.address, tokenId, lock, de, 2n));

      const before = await usdt.balanceOf(user.address);
      const dc = await deadlineFromNow();
      await expect(finPro.connect(user).claim([1n], dc, 3n, await signClaim(verifyingContract, signer, user.address, [1n], dc, 3n)))
        .emit(finPro, "Claimed").withArgs(user.address, tokenId, 1n, amount);
      expect(await usdt.balanceOf(user.address)).eq(before + amount);
    });
  });

  describe("requestRefund / refund", function () {
    it("requests and executes a refund of the fixed amount", async function () {
      const { finPro, signer, secured, user, usdt, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      // The refund is paid from claimReserve (topped up through deposit).
      await finPro.connect(secured).deposit(parseEther("100"));

      const amount = parseEther("100");
      const dr = await deadlineFromNow();
      await expect(finPro.connect(user).requestRefund(tokenId, amount, dr, 1n, await signRequestRefund(verifyingContract, signer, user.address, tokenId, amount, dr, 1n)))
        .emit(finPro, "RefundRequested").withArgs(user.address, tokenId, amount);
      expect(await finPro.refundRequested(tokenId)).eq(true);
      expect(await finPro.refundAmounts(tokenId)).eq(amount);

      const before = await usdt.balanceOf(user.address);
      const df = await deadlineFromNow();
      await expect(finPro.connect(user).refund(tokenId, df, 2n, await signRefund(verifyingContract, signer, user.address, tokenId, df, 2n)))
        .emit(finPro, "Refunded").withArgs(user.address, tokenId, amount);
      expect(await usdt.balanceOf(user.address)).eq(before + amount);
      expect(await finPro.claimReserve()).eq(0n);
      expect(await finPro.withdrawableBalance()).eq(parseEther("100"));
    });

    it("freezes the position after requestRefund", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const dr = await deadlineFromNow();
      await finPro.connect(user).requestRefund(tokenId, parseEther("50"), dr, 1n, await signRequestRefund(verifyingContract, signer, user.address, tokenId, parseEther("50"), dr, 1n));

      const d = await deadlineFromNow();
      await expect(finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 2n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 2n)))
        .revertedWithCustomError(finPro, "RefundAlreadyRequested").withArgs(tokenId);
    });

    it("reverts requestRefund while there are outstanding claim requests", async function () {
      const { finPro, signer, user, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("1000"), 0n);
      const d = await deadlineFromNow();
      await finPro.connect(user).request(tokenId, 0n, parseEther("10"), 0n, d, 1n, await signRequest(verifyingContract, signer, user.address, tokenId, 0n, parseEther("10"), 0n, d, 1n));

      const dr = await deadlineFromNow();
      await expect(finPro.connect(user).requestRefund(tokenId, parseEther("50"), dr, 2n, await signRequestRefund(verifyingContract, signer, user.address, tokenId, parseEther("50"), dr, 2n)))
        .revertedWithCustomError(finPro, "OutstandingClaimsExist").withArgs(tokenId);
    });
  });

  describe("withdraw / deposit", function () {
    it("deposit funds the claim pool only, withdraw drains the withdrawable pool only", async function () {
      const { finPro, signer, secured, user, recipient, usdt, verifyingContract } = await loadFixture(finProFixture);

      // deposit tops up claimReserve ONLY.
      await expect(finPro.connect(secured).deposit(parseEther("500")))
        .emit(finPro, "Deposited").withArgs(parseEther("500"));
      expect(await finPro.claimReserve()).eq(parseEther("500"));
      expect(await finPro.withdrawableBalance()).eq(0n);

      // createNFT fills withdrawableBalance, the only one that can be withdrawn.
      await createPosition(finPro, signer, user, verifyingContract, parseEther("300"), 0n);
      expect(await finPro.withdrawableBalance()).eq(parseEther("300"));

      await expect(finPro.connect(secured).withdraw(parseEther("200"), recipient.address))
        .emit(finPro, "Withdrawn").withArgs(recipient.address, parseEther("200"));
      expect(await finPro.withdrawableBalance()).eq(parseEther("100"));
      expect(await finPro.claimReserve()).eq(parseEther("500"));
      expect(await usdt.balanceOf(recipient.address)).eq(parseEther("200"));
    });

    it("withdraw cannot dip into the claim pool (reverts InsufficientWithdrawable)", async function () {
      const { finPro, secured, recipient } = await loadFixture(finProFixture);
      await finPro.connect(secured).deposit(parseEther("500"));
      await expect(finPro.connect(secured).withdraw(parseEther("1"), recipient.address))
        .revertedWithCustomError(finPro, "InsufficientWithdrawable").withArgs(0n, parseEther("1"));
    });

    it("SECURED withdraws from the claim pool via withdrawClaimReserve", async function () {
      const { finPro, secured, recipient, usdt } = await loadFixture(finProFixture);
      await finPro.connect(secured).deposit(parseEther("500"));

      await expect(finPro.connect(secured).withdrawClaimReserve(parseEther("200"), recipient.address))
        .emit(finPro, "ClaimReserveWithdrawn").withArgs(recipient.address, parseEther("200"));
      expect(await finPro.claimReserve()).eq(parseEther("300"));
      expect(await finPro.withdrawableBalance()).eq(0n);
      expect(await usdt.balanceOf(recipient.address)).eq(parseEther("200"));
    });

    it("withdrawClaimReserve cannot dip into the withdrawable pool (reverts InsufficientClaimReserve)", async function () {
      const { finPro, signer, secured, user, recipient, verifyingContract } = await loadFixture(finProFixture);
      await createPosition(finPro, signer, user, verifyingContract, parseEther("300"), 0n);
      await expect(finPro.connect(secured).withdrawClaimReserve(parseEther("1"), recipient.address))
        .revertedWithCustomError(finPro, "InsufficientClaimReserve").withArgs(0n, parseEther("1"));
    });

    it("non-SECURED cannot withdrawClaimReserve", async function () {
      const { finPro, secured, user, recipient } = await loadFixture(finProFixture);
      await finPro.connect(secured).deposit(parseEther("100"));
      await expect(finPro.connect(user).withdrawClaimReserve(parseEther("1"), recipient.address))
        .revertedWithCustomError(finPro, "MissingRole");
    });

    it("non-FINFLOW_CLAIMER cannot withdraw", async function () {
      const { finPro, user, recipient } = await loadFixture(finProFixture);
      await expect(finPro.connect(user).withdraw(parseEther("1"), recipient.address))
        .revertedWithCustomError(finPro, "MissingRole");
    });

    it("non-FINFLOW_ADMIN cannot deposit", async function () {
      const { finPro, user } = await loadFixture(finProFixture);
      await expect(finPro.connect(user).deposit(parseEther("1")))
        .revertedWithCustomError(finPro, "MissingRole");
    });
  });

  describe("transferOwnership", function () {
    it("SECURED_ROLE transfers NFT ownership", async function () {
      const { finPro, nft, secured, other } = await loadFixture(finProFixture);
      await expect(finPro.connect(secured).transferOwnership(other.address))
        .emit(finPro, "OwnershipTransferred").withArgs(other.address);
      expect(await nft.owner()).eq(other.address);
    });

    it("non-SECURED cannot transfer ownership", async function () {
      const { finPro, user, other } = await loadFixture(finProFixture);
      await expect(finPro.connect(user).transferOwnership(other.address))
        .revertedWithCustomError(finPro, "MissingRole");
    });
  });

  describe("FinProNFT soulbound", function () {
    it("cannot transfer / approve", async function () {
      const { finPro, nft, signer, user, other, verifyingContract } = await loadFixture(finProFixture);
      await createPosition(finPro, signer, user, verifyingContract, parseEther("10"), 0n);

      await expect(nft.connect(user).transferFrom(user.address, other.address, 0))
        .revertedWithCustomError(nft, "Soulbound");
      await expect(nft.connect(user).approve(other.address, 0))
        .revertedWithCustomError(nft, "Soulbound");
      await expect(nft.connect(user).setApprovalForAll(other.address, true))
        .revertedWithCustomError(nft, "Soulbound");
    });

    it("only owner (FinPro) can mint directly", async function () {
      const { nft, user } = await loadFixture(finProFixture);
      await expect(nft.connect(user).mint(user.address))
        .revertedWithCustomError(nft, "OwnableUnauthorizedAccount");
    });

    it("tokenURI reverts for non-existent token", async function () {
      const { nft } = await loadFixture(finProFixture);
      await expect(nft.tokenURI(0)).revertedWithCustomError(nft, "ERC721NonexistentToken");
    });

    it("tokenURI returns a string for a minted token", async function () {
      const { finPro, nft, signer, user, verifyingContract } = await loadFixture(finProFixture);
      await createPosition(finPro, signer, user, verifyingContract, parseEther("10"), 0n);

      const uri = await nft.tokenURI(0);
      expect(uri).contain(BASE_URL);
      expect(uri).contain("/metadata.json");
    });
  });

  describe("setBaseURL", function () {
    it("FINFLOW_MAIN_ADMIN_ROLE can update base URL through FinPro", async function () {
      const { finPro, secured } = await loadFixture(finProFixture);
      await expect(finPro.connect(secured).setBaseURL("https://new.example.com")).not.reverted;
    });

    it("non-FINFLOW_MAIN_ADMIN cannot update base URL", async function () {
      const { finPro, user } = await loadFixture(finProFixture);
      await expect(finPro.connect(user).setBaseURL("https://new.example.com"))
        .revertedWithCustomError(finPro, "MissingRole");
    });
  });

  describe("transferNFT", function () {
    it("DAO transfers a single NFT to another user and emits NFTTransferred", async function () {
      const { finPro, nft, signer, user, other, dao, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      await expect(finPro.connect(dao).transferNFT(user.address, other.address, [tokenId]))
        .emit(finPro, "NFTTransferred").withArgs(user.address, other.address, tokenId);

      expect(await nft.ownerOf(tokenId)).eq(other.address);
    });

    it("DAO transfers a batch of NFTs to another user and emits NFTTransferred per token", async function () {
      const { finPro, nft, signer, user, other, dao, verifyingContract } = await loadFixture(finProFixture);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId2 = await createPosition(finPro, signer, user, verifyingContract, parseEther("50"), 1n);

      const tx = finPro.connect(dao).transferNFT(user.address, other.address, [tokenId1, tokenId2]);
      await expect(tx).emit(finPro, "NFTTransferred").withArgs(user.address, other.address, tokenId1);
      await expect(tx).emit(finPro, "NFTTransferred").withArgs(user.address, other.address, tokenId2);

      expect(await nft.ownerOf(tokenId1)).eq(other.address);
      expect(await nft.ownerOf(tokenId2)).eq(other.address);
    });

    it("reverts when from is not the current owner", async function () {
      const { finPro, nft, signer, user, other, dao, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      await expect(finPro.connect(dao).transferNFT(other.address, dao.address, [tokenId]))
        .revertedWithCustomError(nft, "WrongOwner");
    });

    it("reverts (and reverts the whole batch) when one token in the batch is not owned by from", async function () {
      const { finPro, nft, signer, user, other, dao, verifyingContract } = await loadFixture(finProFixture);
      const tokenId1 = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);
      const tokenId2 = await createPosition(finPro, signer, other, verifyingContract, parseEther("50"), 0n);

      await expect(finPro.connect(dao).transferNFT(user.address, other.address, [tokenId1, tokenId2]))
        .revertedWithCustomError(nft, "WrongOwner");

      expect(await nft.ownerOf(tokenId1)).eq(user.address);
    });

    it("reverts when caller is not DAO", async function () {
      const { finPro, signer, user, other, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      await expect(finPro.connect(user).transferNFT(user.address, other.address, [tokenId]))
        .revertedWithCustomError(finPro, "OnlyDAO");
    });

    it("new owner can operate the position after transfer", async function () {
      const { finPro, signer, user, other, dao, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      await finPro.connect(dao).transferNFT(user.address, other.address, [tokenId]);

      const amount = parseEther("50");
      const deadline = await deadlineFromNow();
      const sig = await signAddFunds(verifyingContract, signer, other.address, tokenId, amount, deadline, 1n);
      await expect(finPro.connect(other).addFunds(tokenId, amount, deadline, 1n, sig))
        .emit(finPro, "FundsAdded").withArgs(other.address, tokenId, amount);
    });
  });

  describe("setDAO", function () {
    it("DAO sets a new DAO address and emits DAOChanged", async function () {
      const { finPro, dao, other } = await loadFixture(finProFixture);
      await expect(finPro.connect(dao).setDAO(other.address))
        .emit(finPro, "DAOChanged").withArgs(dao.address, other.address);
      expect(await finPro.dao()).eq(other.address);
    });

    it("new DAO can call DAO-only methods, old one cannot", async function () {
      const { finPro, signer, user, other, dao, verifyingContract } = await loadFixture(finProFixture);
      const tokenId = await createPosition(finPro, signer, user, verifyingContract, parseEther("100"), 0n);

      await finPro.connect(dao).setDAO(other.address);

      await expect(finPro.connect(dao).transferNFT(user.address, other.address, [tokenId]))
        .revertedWithCustomError(finPro, "OnlyDAO");

      await expect(finPro.connect(other).transferNFT(user.address, dao.address, [tokenId]))
        .emit(finPro, "NFTTransferred");
    });

    it("reverts when caller is not DAO", async function () {
      const { finPro, user, other } = await loadFixture(finProFixture);
      await expect(finPro.connect(user).setDAO(other.address))
        .revertedWithCustomError(finPro, "OnlyDAO");
    });

    it("reverts when new DAO is zero address", async function () {
      const { finPro, dao } = await loadFixture(finProFixture);
      await expect(finPro.connect(dao).setDAO(ethers.ZeroAddress))
        .revertedWithCustomError(finPro, "ZeroAddress");
    });
  });
});
