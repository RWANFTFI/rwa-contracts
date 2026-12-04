import { impersonateAccount, loadFixture, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { parseEther } from "ethers";
import { deployFixture } from "./utils/deployFixture";
import { depositSigned } from "./utils/testHelpers";

// The backend makes no view calls: it links user ids and addresses from events only.
// Every new id comes with UserCreated; the ids issued before the event existed get it from ServiceFacet.emitUserIds
// (SERVICE_ROLE, the backend key), in parts under the BSC transaction gas cap; a wallet change moves an id by
// WalletAddressSwapped, as before

describe("User ids from events", function () {
  async function fixture() {
    const f = await deployFixture();
    const dao = await f.dao.getAddress();
    await impersonateAccount(dao);
    await setBalance(dao, parseEther("1"));
    return { ...f, daoSigner: await ethers.getSigner(dao) };
  }

  /// the UserCreated pairs of a transaction, in order
  async function pairsOf(f: any, tx: any) {
    const receipt = await (await tx).wait();
    return receipt.logs
      .map((l: any) => f.serviceFacet.interface.parseLog(l))
      .filter((e: any) => e?.name === "UserCreated")
      .map((e: any) => [e.args.user, e.args.userId]);
  }

  it("A new id comes with UserCreated: registration, a signed deposit, a deposit of the backend; a known address gets none", async function () {
    const f = await loadFixture(fixture);
    const { testing, payment, serviceFacet, view, usdt, signer, service, deployer, users, txFee } = f;

    const registered = users[1];
    const pairs = await pairsOf(f, testing.registerUser(registered, deployer));
    expect(pairs).deep.eq([[registered.address, await view.getUserIdByAddress(registered)]]);

    const depositor = users[2]; // a deposit before the registration issues the id
    await usdt.mint(depositor, parseEther("10"));
    await usdt.connect(depositor).approve(payment, parseEther("10"));
    expect(await pairsOf(f, depositSigned(payment, signer, depositor, parseEther("5"), txFee))).deep.eq([
      [depositor.address, await view.getUserIdByAddress(depositor)],
    ]);
    expect(await pairsOf(f, depositSigned(payment, signer, depositor, parseEther("5"), txFee))).deep.eq([]);

    const fresh = ethers.Wallet.createRandom().address;
    await usdt.mint(service, parseEther("1"));
    await usdt.connect(service).approve(payment, parseEther("1"));
    expect(await pairsOf(f, serviceFacet.connect(service).depositToUser(fresh, parseEther("1"), "test"))).deep.eq([
      [fresh, await view.getUserIdByAddress(fresh)],
    ]);
    expect(await view.getUserIdByAddress(fresh)).eq((await view.getUserIdByAddress(depositor)) + 1n);
  });

  it("emitUserIds: every issued id with its current wallet; past the last id it stops; changes nothing", async function () {
    const f = await loadFixture(fixture);
    const { testing, serviceFacet, daoFacet, view, service, deployer, users, daoSigner, parameters, marketing, txFee } = f;
    for (const u of users.slice(1, 4)) await testing.registerUser(u, deployer);
    const moved = users[2]; // a wallet change moves an account with an NFT
    await time.increase(23 * 24 * 60 * 60); // levels open 10-22 days after the deploy
    await testing.setBalance(moved, (await parameters.getRegular(1)).price, 0);
    await marketing.connect(moved).buyNFT(1, deployer, [], { value: txFee });
    const newWallet = users[10];
    const movedId = await view.getUserIdByAddress(moved);
    await daoFacet.connect(daoSigner).changeWallet(newWallet, moved);

    const last = await view.getUserIdByAddress(users[3]);
    const pairs = await pairsOf(f, serviceFacet.connect(service).emitUserIds(1, last + 100n));
    const expected = [];
    for (let id = 1n; id <= last; id++) expected.push([await view.getUserAddressById(id), id]);
    expect(pairs).deep.eq(expected);
    expect(pairs).deep.include([newWallet.address, movedId]);
    expect(pairs.map((p: any) => p[0])).not.include(moved.address);

    expect(await pairsOf(f, serviceFacet.connect(service).emitUserIds(2, 3))).deep.eq(expected.slice(1, 3));
    expect(await view.getUserAddressById(movedId)).eq(newWallet.address);
  });

  it("emitUserIds: SERVICE_ROLE only; id 0, a range backwards or past the last id reverts", async function () {
    const f = await loadFixture(fixture);
    const { serviceFacet, view, service, users, deployer, testing } = f;
    await testing.registerUser(users[1], deployer);
    const last = await view.getUserIdByAddress(users[1]);

    await expect(serviceFacet.connect(users[1]).emitUserIds(1, last)).revertedWithCustomError(serviceFacet, "MissingRole");
    await expect(serviceFacet.connect(service).emitUserIds(0, last)).revertedWithCustomError(serviceFacet, "OutOfRange");
    await expect(serviceFacet.connect(service).emitUserIds(last, last - 1n)).revertedWithCustomError(serviceFacet, "OutOfRange");
    await expect(serviceFacet.connect(service).emitUserIds(last + 1n, last + 5n)).revertedWithCustomError(serviceFacet, "OutOfRange");
  });

  it("gas: about 4.1 thousand an id, 3,000 ids a call stay under the BSC cap of 16,777,216", async function () {
    const f = await loadFixture(fixture);
    const { testing, serviceFacet, service, deployer, view } = f;
    for (let i = 0; i < 200; i++) await testing.registerUser(ethers.Wallet.createRandom().address, deployer);
    const last = await view.getUserIdByAddress(await view.getUserAddressById(201n));
    const small = await serviceFacet.connect(service).emitUserIds.estimateGas(1, 1);
    const big = await serviceFacet.connect(service).emitUserIds.estimateGas(1, last);
    const perId = Number(big - small) / Number(last - 1n);
    console.log(`      gas: emitUserIds ${perId.toFixed(0)} an id, 3,000 ids ~ ${Math.round(Number(small) + perId * 2999)}`);
    expect(Number(small) + perId * 2999).lessThan(16_777_216);
  });
});
