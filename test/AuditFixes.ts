import { impersonateAccount, loadFixture, mine, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { ethers, upgrades } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { deployHarness, deployPoolProxy } from "./utils/daLibraries";
import { ParameterField } from "./utils/testTypes";
import { depositSigned, getSelectors, signAccumulative, signFinLedgerPassiveWithdraw, signSell } from "./utils/testHelpers";
import { MAINNET_TIMING, contractTiming } from "../scripts/helpers/daTiming";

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
  describe("Parameters: the purchase shares with the matching", function () {
    it("Count the three matching levels rounded up: a set the purchase would overpay is refused, the one below passes and pays", async function () {
      const f = await loadFixture(fixture);
      const { parameters, marketing, testing, usdt, users, deployer, txFee } = f;
      const get = async (field: number) => parameters.getParameter(field, 0);
      const [total, devs, matching] = [await get(ParameterField.TotalDistributePercent), await get(ParameterField.ToDevsPercent), await get(ParameterField.MatchingPercent)];
      const sponsor = 250n;
      expect((sponsor * matching * 3n) % 1000n).not.eq(0n); // a matching share with a fraction
      // rounded down the shares sum to 1000 exactly, the purchase pays half a per mille more
      const reserve = 1000n - total - sponsor - devs - (sponsor * matching * 3n) / 1000n;
      const update = (tokenReserve: bigint) =>
        parameters.connect(f.daoSigner).applyParameterUpdates([
          { field: ParameterField.SponsorPercent, index: 0, value: sponsor },
          { field: ParameterField.TokenReservePercent, index: 0, value: tokenReserve },
        ]);
      await expect(update(reserve)).revertedWithCustomError(parameters, "WrongPercentageSum").withArgs(1); // TotalDistributePercent
      await update(reserve - 1n);

      // a repeat purchase with three uplines over the sponsor goes through
      const [open1, open2] = [(await parameters.getRegular(1)).unlocksAfter, (await parameters.getRegular(2)).unlocksAfter];
      await time.setNextBlockTimestamp(open1 > open2 ? open1 : open2);
      await mine();
      let upline = deployer;
      for (const user of users.slice(3, 7)) {
        await testing.registerUser(user, upline);
        await testing.setBalance(user, parseEther("1000"), 0);
        await usdt.mint(await marketing.getAddress(), parseEther("1000"));
        await marketing.connect(user).buyNFT(1, upline, [], { value: txFee });
        upline = user;
      }
      await expect(marketing.connect(users[6]).upgradeRegular(2, [], { value: txFee })).emit(marketing, "TokenBought");
    });
  });

  describe("The root's purchases", function () {
    it("Leave the sponsor share of the root to the company: no freeze and no lost profit on account 0", async function () {
      const f = await loadFixture(fixture);
      const { parameters, marketing, account, testing, usdt, users, deployer, txFee } = f;
      const root = deployer;
      expect(await f.view.getSponsor(root)).eq(ethers.ZeroAddress);
      await time.setNextBlockTimestamp((await parameters.getRegular(4)).unlocksAfter);
      await mine();
      await testing.setBalance(root, parseEther("100000"), 0);
      await usdt.mint(await marketing.getAddress(), parseEther("100000"));
      // a repeat purchase of the root: nobody to lose the sponsor share
      await expect(marketing.connect(root).upgradeRegular(4, [], { value: txFee })).not.emit(marketing, "LostProfit");

      // an AutoBuy of the root in a purchase of its partner: nothing frozen on account 0
      await account.connect(root).toggleAutoBuy({ value: txFee });
      await testing.setLimit(root, 0);
      const partner = users[3];
      await testing.registerUser(partner, root);
      await testing.setBalance(partner, (await parameters.getRegular(4)).price, 0);
      const tx = marketing.connect(partner).buyNFT(4, root, [], { value: txFee });
      await expect(tx).emit(marketing, "TokenBought").withArgs(root.address, anyValue, 4, anyValue, true);
      await expect(tx).not.emit(marketing, "Frozen");
    });
  });

  describe("UpgradeInit_DAv2 checks", function () {
    async function initWith(f: any, node: string, pool: string) {
      const cut = await ethers.getContractAt("IDiamondCut", await f.view.getAddress());
      const data = f.dav2Init.interface.encodeFunctionData("init", [f.deployer.address, await f.dao.getAddress(), ...f.dav2Bounds, node, pool]);
      return cut.diamondCut([], f.dav2Init, data);
    }

    async function nodeOf(f: any, diamond: string) {
      return upgrades.deployProxy(await ethers.getContractFactory("DepositTRv2"), [diamond, await f.usdt.getAddress(), 30, 24 * 60 * 60]);
    }

    async function poolOf(f: any, diamond: string, node: string) {
      const pool = await deployPoolProxy();
      await f.usdt.approve(pool.target, parseEther("1"));
      await pool.initialize(f.usdt.target, diamond, node, 300, 10, parseEther("1"), contractTiming(MAINNET_TIMING));
      return pool.getAddress();
    }

    it("Refuse a pool of another diamond or another node, and a node of another diamond", async function () {
      const f: any = await loadFixture(fixture);
      const diamond = await f.view.getAddress();
      const stranger = f.users[9].address;
      const node = await (await nodeOf(f, diamond)).getAddress();
      await expect(initWith(f, node, await poolOf(f, stranger, node))).revertedWith("TokenReserve of another diamond");
      await expect(initWith(f, node, await poolOf(f, diamond, await f.daNode.getAddress()))).revertedWith("TokenReserve of another diamond");
      const foreignNode = await (await nodeOf(f, stranger)).getAddress();
      await expect(initWith(f, foreignNode, await poolOf(f, diamond, foreignNode))).revertedWith("Node of another diamond");
    });
  });

  describe("transferAccumulative", function () {
    it("Refuses a transfer to oneself: it would only restart the burn timer", async function () {
      const f = await loadFixture(fixture);
      const { payment, testing, signer, users, deployer, txFee } = f;
      const user = users[3];
      await testing.registerUser(user, deployer);
      await testing.setBalance(user, 0, parseEther("100"));
      const deadline = BigInt((await time.latest()) + 600);
      const signature = await signAccumulative(await payment.getAddress(), signer, user.address, user.address, parseEther("10"), deadline);
      await expect(payment.connect(user).transferAccumulative(user, parseEther("10"), deadline, signature, { value: txFee }))
        .revertedWithCustomError(payment, "SelfTransfer");
    });
  });
  describe("Hardening before the external audit", function () {
    async function rejectingHolder(f: any) {
      const rejecter: any = await (await ethers.getContractFactory("RejectingHolder")).deploy();
      await f.adminFacet.connect(f.holder).changeHolder(rejecter);
      return rejecter;
    }

    async function openPool(f: any) {
      await f.tokenReserve.connect(f.admin).setSwitches(true, true);
      await time.setNextBlockTimestamp((await f.parameters.getRegular(1)).unlocksAfter);
      await mine();
    }

    /// a user with a regular NFT of the level and USDT on the diamond balance
    async function nftHolder(f: any, user: any, level: number) {
      const { parameters, marketing, testing, view, deployer, txFee } = f;
      await testing.registerUser(user, deployer);
      await testing.setBalance(user, (await parameters.getRegular(level)).price, 0);
      await marketing.connect(user).buyNFT(level, deployer, [], { value: txFee });
      await testing.setBalance(user, parseEther("10000"), 0);
      await f.usdt.mint(await marketing.getAddress(), parseEther("10000"));
      return view.getUserIdByAddress(user);
    }

    it("Refuse the zero address: setDAO, changeHolder, changeWallet", async function () {
      const f = await loadFixture(fixture);
      const { daoFacet, adminFacet, daoSigner, holder, users } = f;
      await expect(daoFacet.connect(daoSigner).setDAO(ethers.ZeroAddress)).revertedWithCustomError(daoFacet, "ZeroAddress");
      await expect(adminFacet.connect(holder).changeHolder(ethers.ZeroAddress)).revertedWithCustomError(adminFacet, "ZeroAddress");
      await deposited(f, users[3], parseEther("10"));
      await expect(daoFacet.connect(daoSigner).changeWallet(ethers.ZeroAddress, users[3].address)).revertedWithCustomError(
        daoFacet,
        "ZeroAddress"
      );
    });

    it("A holder that rejects BNB blocks no user action of the diamond; the holder takes the fees to any address", async function () {
      const f = await loadFixture(fixture);
      const { adminFacet, users, txFee } = f;
      const rejecter = await rejectingHolder(f);
      const diamond = await adminFacet.getAddress();
      await deposited(f, users[3], parseEther("10"));
      await deposited(f, users[4], parseEther("10"));
      expect(await ethers.provider.getBalance(diamond)).eq(2n * txFee);

      const withdraw = (to: string) => adminFacet.interface.encodeFunctionData("withdrawNative", [to]);
      await expect(adminFacet.connect(users[3]).withdrawNative(users[3])).revertedWithCustomError(adminFacet, "AccessRestricted");
      await expect(rejecter.exec(diamond, withdraw(ethers.ZeroAddress))).revertedWithCustomError(adminFacet, "ZeroAddress");
      const to = ethers.Wallet.createRandom().address;
      await rejecter.exec(diamond, withdraw(to));
      expect(await ethers.provider.getBalance(to)).eq(2n * txFee);
      expect(await ethers.provider.getBalance(diamond)).eq(0n);
      await expect(rejecter.exec(diamond, withdraw(to))).revertedWithCustomError(adminFacet, "ZeroValue");
    });

    it("A holder that rejects BNB blocks no purchase of DA; the holder takes the fees of the pool to any address", async function () {
      const f = await loadFixture(fixture);
      const { tokenReserve: pool, parameters, users, txFee } = f;
      await openPool(f);
      const user = users[3];
      await nftHolder(f, user, 4);
      const rejecter = await rejectingHolder(f);
      const step = ((await parameters.getRegular(4)).price * 3n) / 90n;
      await expect(pool.connect(user).buy(step, false, { value: txFee })).emit(pool, "Bought");
      expect(await ethers.provider.getBalance(pool)).eq(txFee);

      const withdraw = (to: string) => pool.interface.encodeFunctionData("withdrawNative", [to]);
      await expect(pool.connect(user).withdrawNative(user)).revertedWithCustomError(pool, "OnlyHolder");
      await expect(rejecter.exec(pool, withdraw(ethers.ZeroAddress))).revertedWithCustomError(pool, "ZeroAddress");
      const to = ethers.Wallet.createRandom().address;
      await rejecter.exec(pool, withdraw(to));
      expect(await ethers.provider.getBalance(to)).eq(txFee);
      await expect(rejecter.exec(pool, withdraw(to))).revertedWithCustomError(pool, "ZeroAmount");
    });

    it("No USDT for zero DA: a manual purchase and a budget worth less than one DA unit revert", async function () {
      const f = await loadFixture(fixture);
      const { tokenReserve: pool, view, users, txFee } = f;
      await openPool(f);
      const user = users[3];
      await nftHolder(f, user, 4);
      // at a price of 1 USDT and more one wei of USDT buys less than one DA unit
      expect((900n * (await pool.supply())) / (1000n * (await pool.liquidity()))).eq(0n);
      const balance = (await view.getUser(user)).balance;
      await expect(pool.connect(user).buy(1, false, { value: txFee })).revertedWithCustomError(pool, "ZeroAmount");
      await expect(pool.connect(user).enable(1, { value: txFee })).revertedWithCustomError(pool, "ZeroAmount");
      await expect(pool.connect(user).topUp(1, { value: txFee })).revertedWithCustomError(pool, "ZeroAmount");
      expect((await view.getUser(user)).balance).eq(balance);
    });

    it("No USDT for zero DA in the autobuy: a budget rest worth less than one DA unit is skipped and stays", async function () {
      const f = await loadFixture(fixture);
      const { tokenReserve: pool, marketing, parameters, users, txFee } = f;
      await openPool(f);
      const user = users[3];
      const id = await nftHolder(f, user, 4);
      const step = ((await parameters.getRegular(4)).price * 3n) / 90n;
      await pool.connect(user).enable(step + 1n, { value: txFee }); // today's step is bought, one wei stays
      expect((await pool.userView(id)).budget).eq(1n);

      // the upgrade starts a new cycle and buys its first step from the budget: one wei buys no DA unit
      const up = await marketing.connect(user).upgradeRegular(5, [], { value: txFee });
      await expect(up).emit(pool, "NewCycle");
      await expect(up).not.emit(pool, "Bought");
      const v = await pool.userView(id);
      expect([v.bought, v.budget]).deep.eq([0n, 1n]);
    });
  });

  // BIZ-522: the NFTs of mainnet were deployed with lab.rwanftfi.com; only the diamond may change it
  describe("UpgradeInit_NftBaseUrl", function () {
    it("Moves the metadata of all four NFTs from lab to api, only by the diamond owner, idempotent", async function () {
      const f = await loadFixture(fixture);
      const diamond = await f.view.getAddress();
      const c = await f.view.getContracts();
      const nfts: [string, string][] = [
        [c.regularContract, "Base"],
        [c.ambContract, "Ambassador"],
        [c.giftContract, "Gift"],
        [c.voucherContract, "Voucher"],
      ];
      // the state of mainnet: lab, and a token in each contract
      await impersonateAccount(diamond);
      await setBalance(diamond, parseEther("1"));
      const asDiamond = await ethers.getSigner(diamond);
      const ids: bigint[] = [];
      for (const [address, name] of nfts) {
        const nft = await ethers.getContractAt("RegularNFT", address, asDiamond);
        await nft.setBaseURL(`https://lab.rwanftfi.com/v1/nft/info-blockchain/${name}`);
        const id = await nft.safeMint.staticCall(f.users[0]);
        await nft.safeMint(f.users[0]);
        expect(await nft.tokenURI(id)).eq(`https://lab.rwanftfi.com/v1/nft/info-blockchain/${name}/${id}/metadata.json`);
        ids.push(id);
      }

      const init = await ethers.deployContract("UpgradeInit_NftBaseUrl");
      const cut = await ethers.getContractAt("IDiamondCut", diamond);
      const data = init.interface.encodeFunctionData("init");
      await expect(cut.connect(f.users[1]).diamondCut([], init, data)).reverted;
      for (let run = 0; run < 2; run++) {
        await cut.diamondCut([], init, data);
        for (let i = 0; i < nfts.length; i++) {
          const nft = await ethers.getContractAt("RegularNFT", nfts[i][0]);
          expect(await nft.tokenURI(ids[i])).eq(`https://api.rwanftfi.com/v1/nft/info-blockchain/${nfts[i][1]}/${ids[i]}/metadata.json`);
        }
      }
    });
  });
});
