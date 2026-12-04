import { impersonateAccount, loadFixture, mine, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { deployHarness } from "./utils/daLibraries";
import { ParameterField } from "./utils/testTypes";
import { depositSigned, getSelectors, signFinLedgerPassiveWithdraw, signSell } from "./utils/testHelpers";

// The fixes of the internal review before the audit
describe("Audit fixes", function () {
  async function fixture() {
    const f = await deployFixture();
    const dao = await f.dao.getAddress();
    await impersonateAccount(dao);
    await setBalance(dao, parseEther("1"));
    return { ...f, daoSigner: await ethers.getSigner(dao) };
  }

  async function deposited(f: any, user: any, amount: bigint) {
    await f.usdt.mint(user, amount);
    await f.usdt.connect(user).approve(f.payment, amount);
    await depositSigned(f.payment, f.signer, user, amount, f.txFee);
  }

  describe("setBanStatus", function () {
    it("Reverts for an address without an account and leaves the newcomers alone", async function () {
      const f = await loadFixture(fixture);
      const stranger = ethers.Wallet.createRandom().address;
      await expect(f.daoFacet.connect(f.daoSigner).setBanStatus(stranger, true)).revertedWithCustomError(f.daoFacet, "UserNotExists");
      // a newcomer still registers by a deposit
      await deposited(f, f.users[3], parseEther("10"));
      expect(await f.view.getUserIdByAddress(f.users[3])).gt(0n);
    });

    it("Bans an account by its address", async function () {
      const f = await loadFixture(fixture);
      await deposited(f, f.users[3], parseEther("10"));
      await f.daoFacet.connect(f.daoSigner).setBanStatus(f.users[3], true);
      await expect(depositSigned(f.payment, f.signer, f.users[3], parseEther("1"), f.txFee)).revertedWithCustomError(
        f.payment,
        "UserBanned"
      );
      // the others are not touched
      await deposited(f, f.users[4], parseEther("10"));
    });
  });

  describe("changeWallet", function () {
    it("Moves an account without an NFT: a deposit before the first purchase", async function () {
      const f = await loadFixture(fixture);
      const depositor = f.users[2];
      await deposited(f, depositor, parseEther("100"));
      const id = await f.view.getUserIdByAddress(depositor);
      const fresh = ethers.Wallet.createRandom().address;
      await f.daoFacet.connect(f.daoSigner).changeWallet(fresh, depositor.address);
      expect(await f.view.getUserIdByAddress(fresh)).eq(id);
      expect(await f.view.getUserIdByAddress(depositor)).eq(0n);
      expect(await f.view.getUserAddressById(id)).eq(fresh);
    });

    it("Reverts for an old address without an account", async function () {
      const f = await loadFixture(fixture);
      const stranger = ethers.Wallet.createRandom().address;
      const fresh = ethers.Wallet.createRandom().address;
      await expect(f.daoFacet.connect(f.daoSigner).changeWallet(fresh, stranger)).revertedWithCustomError(f.daoFacet, "UserNotExists");
    });
  });

  describe("FinLedger passive signatures", function () {
    const FINCORE = 2;
    const LEVEL = 4;

    async function deployProxy(name: string, initArgs: unknown[]): Promise<any> {
      const proxy = await upgrades.deployProxy(await ethers.getContractFactory(name), initArgs);
      await proxy.waitForDeployment();
      return ethers.getContractAt(name, await proxy.getAddress());
    }

    it("Bind the user id: a business sale leaves the old address no passive of the account", async function () {
      const f: any = await loadFixture(fixture);
      const { deployer, admin, signer, adminContract, view, parameters, testing, marketing, users, txFee, usdt, account, payment } = f;
      const multisig = (await ethers.getSigners())[7];
      await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter);
      await mine();
      const diamond = await view.getAddress();

      const facet = await ethers.deployContract("FinProFacet");
      const cut = await ethers.getContractAt("IDiamondCut", diamond);
      await cut.diamondCut([{ facetAddress: facet.target, action: 0, functionSelectors: getSelectors(facet.interface) }], ethers.ZeroAddress, "0x");
      const finPro = await ethers.getContractAt("FinProFacet", diamond);
      const params = await deployProxy("FinParams", [
        diamond,
        500,
        [500, 500],
        [],
        admin.address,
        [{ productId: FINCORE, name: "FinCore", baseCap: 25000, marketingBonus: 5000 }],
      ]);
      const ledger = await deployProxy("FinLedger", [diamond, parseEther("1000"), parseEther("5000")]);
      await finPro.setFinProLedger(ledger);
      const claim = await deployProxy("FinClaim", [diamond, usdt.target, ledger.target]);
      const tree = await upgrades.deployProxy(await ethers.getContractFactory("FinTree"), [diamond, "t", deployer.address, deployer.address]);
      const invest = await deployProxy("FinCoreInvestV2", [diamond, await tree.getAddress(), usdt.target, params.target, ledger.target, FINCORE]);
      await adminContract.grantRole(await ledger.FINPRO_SIGNER_ROLE(), signer);
      await adminContract.grantRole(await ledger.FINPRO_ADMIN_ROLE(), multisig);
      await ledger.connect(multisig).setClaim(claim);
      await ledger.connect(multisig).setProductContract(FINCORE, invest);

      // the seller: account U at address A
      const seller = users[0];
      const buyer = users[5];
      const nft = await parameters.getRegular(LEVEL);
      await testing.registerUser(seller, deployer);
      await testing.setBalance(seller, nft.price, 0);
      await marketing.connect(seller).buyNFT(LEVEL, deployer, [], { value: txFee });
      const U = await view.getUserIdByAddress(seller);

      // a passive withdrawal signed for U at A and kept
      const d = BigInt((await time.latest()) + 600);
      const stale = await signFinLedgerPassiveWithdraw(await ledger.getAddress(), signer, seller.address, U, FINCORE, parseEther("100"), 0n, d);

      // the business sale moves U to the buyer, A becomes a new account V by a deposit
      await parameters.connect(f.daoSigner).applyParameterUpdates([{ field: ParameterField.BusinessSale, index: 0, value: 1 }]);
      await depositSigned(payment, signer, seller, parseEther("500"), txFee);
      const sd = BigInt((await time.latest()) + 600);
      const sellSig = await signSell(await account.getAddress(), signer, seller.address, buyer.address, sd);
      await account.connect(seller).sellBusiness(buyer, sd, sellSig, { value: txFee });
      await depositSigned(payment, signer, seller, parseEther("1"), txFee);
      const V = await view.getUserIdByAddress(seller);
      expect(V).not.eq(0n);
      expect(V).not.eq(U);

      // the signature of U does not pass for V
      await expect(ledger.connect(seller).requestPassiveWithdraw(FINCORE, parseEther("100"), 0n, d, stale)).revertedWithCustomError(
        ledger,
        "WrongSignature"
      );
      // U at the buyer's address with its own signature
      const d2 = BigInt((await time.latest()) + 600);
      const fresh = await signFinLedgerPassiveWithdraw(await ledger.getAddress(), signer, buyer.address, U, FINCORE, parseEther("100"), 0n, d2);
      await expect(ledger.connect(buyer).requestPassiveWithdraw(FINCORE, parseEther("100"), 0n, d2, fresh))
        .emit(ledger, "PassiveWithdrawRequested")
        .withArgs(U, FINCORE, 1n, parseEther("100"), parseEther("100"));
    });
  });

  describe("UpgradeInit_DAv2", function () {
    it("Leaves the diamond no USDT allowance to the TokenReserve", async function () {
      const f: any = await loadFixture(fixture);
      expect(await f.usdt.allowance(await f.view.getAddress(), f.tokenReserve.target)).eq(0n);
    });
  });

  describe("TokenReserveV2.availableOf", function () {
    const E18 = 10n ** 18n;
    const DAY = 86400;

    it("With a pending new limit and the subscription on shows the day the next action buys from the budget", async function () {
      const sim: any = await deployHarness();
      await sim.setup(10, 3, 4);
      await sim.addUser(1, 6, false, 1000n * E18, 300, 10n ** 9n * E18, 10n ** 9n * E18);
      const act = (t: number, method: string, args: unknown[]) => sim.act(1, t, sim.interface.encodeFunctionData(method, args));
      let t = 20000 * DAY + 3600;
      await act(t, "enable", [3000n * E18]);
      const slot = (await sim.userView(1)).slot;
      for (let i = 0; i < 2; i++) {
        t += DAY;
        await sim.tickAt(slot, t);
      }
      // the auto rebuy marks a new limit of 5 000 x 300%
      await sim.nftAt(1, t, 0, true, 5000n * E18, 300);
      const step = (5000n * E18 * 3n) / 90n;
      const [available, opened, dayBought] = await sim.availableOf(1);
      expect([available, opened, dayBought]).deep.eq([0n, step, true]);
      // the manual purchase the view forbids is the one the contract rejects
      await expect(act(t, "buy", [step, false])).revertedWithCustomError(sim, "DayAlreadyBought");
      // the next action starts the new limit and buys its day 0 from the budget
      await act(t, "refreshLimit", []);
      expect([...(await sim.availableOf(1))]).deep.eq([0n, step, true]);
      expect((await sim.userView(1)).bought).eq(step);
    });

    it("Without the subscription shows the whole step of day 0", async function () {
      const sim: any = await deployHarness();
      await sim.setup(10, 3, 4);
      await sim.addUser(1, 6, false, 1000n * E18, 300, 10n ** 9n * E18, 10n ** 9n * E18);
      const t = 20000 * DAY + 3600;
      await sim.act(1, t, sim.interface.encodeFunctionData("buy", [10n * E18, false]));
      await sim.nftAt(1, t + DAY, 0, true, 5000n * E18, 300);
      const step = (5000n * E18 * 3n) / 90n;
      expect([...(await sim.availableOf(1))]).deep.eq([step, step, false]);
    });
  });

  describe("TokenReserveV2.claim", function () {
    const E18 = 10n ** 18n;
    const DAY = 86400n;
    const account = ethers.toBeHex(0x10001n, 20);

    async function boughtBySlot(claimDeadlineDays: bigint) {
      const sim: any = await deployHarness();
      await sim.setup(400, 3, 4);
      await sim.setParams(100, [250, 400, 500], claimDeadlineDays * DAY, 800, 150, [100, 150, 200]);
      await sim.addUser(1, 5, false, 1000n * E18, 300, 10000n * E18, 3000n * E18);
      const t0 = 20000n * DAY; // slot 0
      await sim.act(1, t0, sim.interface.encodeFunctionData("enable", [3000n * E18]));
      await sim.tickAt(0, t0 + 89n * DAY + 10n); // the slot buys days 1..89, its DA stay unclaimed
      return { sim, t0 };
    }

    it("Claims what a due stage before the claim deadline claimed itself", async function () {
      // the claim deadline of 200 days: day 290 of the batch, after stage 1 (day 210)
      const { sim, t0 } = await boughtBySlot(200n);
      const unclaimed = await sim.unclaimedOf(account);
      expect(unclaimed).gt(0n);
      const wallet = await sim.balanceOf(account);
      // stage 1 is due and the backend has not run it: the claim runs it, the DA come to the wallet less the stage share
      await expect(sim.act(1, t0 + 211n * DAY, sim.interface.encodeFunctionData("claim", []))).emit(sim, "Claimed");
      expect(await sim.unclaimedOf(account)).eq(0n);
      expect(await sim.balanceOf(account)).gt(wallet);
    });

    it("Reverts when no DA came to the wallet", async function () {
      const { sim, t0 } = await boughtBySlot(120n);
      await sim.act(1, t0 + 100n * DAY, sim.interface.encodeFunctionData("claim", []));
      expect(await sim.unclaimedOf(account)).eq(0n);
      await expect(sim.act(1, t0 + 101n * DAY, sim.interface.encodeFunctionData("claim", []))).revertedWithCustomError(
        sim,
        "NothingToClaim"
      );
    });
  });
});
