import {
  time,
  loadFixture,
  mine,
  impersonateAccount,
  setBalance,
} from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers } from "hardhat";
import { deployFixture } from "./utils/deployFixture";
import { signFinCoreJoin, switchAdminContract } from "./utils/testHelpers";
import { deployFinTree } from "./FinTree";

const LEVEL = 4;
const GIFT_LEVEL = 3;

async function productFixture() {
  const base = await loadFixture(deployFixture);
  const { deployer, admin, signer, adminContract, view, parameters, testing, marketing, resolver, adminFacet, gift, users, txFee } =
    base;

  await time.setNextBlockTimestamp((await parameters.getRegular(1)).unlocksAfter);
  await mine();

  const diamond = await view.getAddress();
  // the list of the diamond fixture, only to show that the invest ignores it
  const sanctions = await ethers.getContractAt("SanctionsList", await view.getAdditionalContract("SANCTIONS_CONTRACT"));

  // the deployer is the first writer and hands the tree over to the invest, as the deploy script does
  const tree = await deployFinTree(diamond, deployer.address, deployer.address);
  const invest = await ethers.deployContract("FinCoreInvest", [diamond, tree.target]);
  await tree.transferWriter(invest);
  await adminContract.grantRole(await invest.FINCORE_SIGNER_ROLE(), signer);

  // users[0] regular NFT, users[1] gift NFT, users[2] in the diamond without an NFT
  const nft = await parameters.getRegular(LEVEL);
  await testing.registerUser(users[0], deployer);
  await testing.setBalance(users[0], nft.price, 0);
  await marketing.connect(users[0]).buyNFT(LEVEL, deployer, [], { value: txFee });

  const tokenId = await gift.getNextTokenId();
  await adminFacet.connect(admin).mintGiftNFT([{ level: GIFT_LEVEL, recipients: [{ recipient: users[1], amount: 1 }] }]);
  await resolver.connect(users[1]).activateGift(tokenId, deployer, { value: txFee });

  await testing.registerUser(users[2], deployer);

  return { ...base, tree, invest, sanctions };
}

async function sign(invest: any, signer: any, user: any, sponsor: string, deadline?: bigint) {
  deadline ??= BigInt((await time.latest()) + 3600);
  const signature = await signFinCoreJoin(await invest.getAddress(), signer, user.address, sponsor, deadline);
  return { deadline, signature };
}

async function join(invest: any, signer: any, user: any, sponsor: string) {
  const s = await sign(invest, signer, user, sponsor);
  return invest.connect(user).join(sponsor, s.deadline, s.signature);
}

describe("FinCoreInvest", function () {
  it("Places NFT holders in the product tree, gift holders included", async function () {
    const { tree, invest, signer, view, deployer, users } = await loadFixture(productFixture);

    await expect(join(invest, signer, users[0], deployer.address))
      .emit(invest, "Joined")
      .withArgs(users[0].address, deployer.address, await view.getUserIdByAddress(users[0]));
    await join(invest, signer, users[1], users[0].address);

    expect(await tree.totalUsers()).eq(3);
    const node = await tree.getNodeByAddress(users[1]);
    expect(node.sponsor).eq(await view.getUserIdByAddress(users[0]));
    expect(node.up).eq(await view.getUserIdByAddress(users[0]));
  });

  it("Requires a diamond user with an NFT and a sponsor in the tree", async function () {
    const { invest, tree, signer, deployer, users } = await loadFixture(productFixture);

    await expect(join(invest, signer, users[2], deployer.address)).revertedWithCustomError(invest, "NoNFT");
    await expect(join(invest, signer, users[20], deployer.address)).revertedWithCustomError(
      invest,
      "UserNotExists"
    );
    // users[1] has an NFT but has not joined yet
    await expect(join(invest, signer, users[0], users[1].address)).revertedWithCustomError(tree, "NoReferal");
    await join(invest, signer, users[0], deployer.address);
    await expect(join(invest, signer, users[0], deployer.address)).revertedWithCustomError(tree, "UserExists");
  });

  it("Does not read a sanctions list: the backend checks sanctions before signing", async function () {
    const { invest, tree, sanctions, signer, deployer, users } = await loadFixture(productFixture);
    await sanctions.addToSanctionsList([users[0]]);
    await join(invest, signer, users[0], deployer.address);
    expect(await tree.isUserExistsByAddress(users[0])).eq(true);
  });

  it("Accepts only product signer signatures", async function () {
    const { invest, tree, adminContract, signer, admin, deployer, users } = await loadFixture(productFixture);
    const user = users[0];

    // SIGNER_ROLE of the main contract is not enough
    const other = await ethers.getSigners().then((s) => s[6]);
    await adminContract.grantRole(await adminContract.SIGNER_ROLE(), other);
    let s = await sign(invest, other, user, deployer.address);
    await expect(invest.connect(user).join(deployer, s.deadline, s.signature)).revertedWithCustomError(
      invest,
      "WrongSignature"
    );

    // the signature is bound to the sender and to the sponsor
    s = await sign(invest, signer, users[1], deployer.address);
    await expect(invest.connect(user).join(deployer, s.deadline, s.signature)).revertedWithCustomError(
      invest,
      "WrongSignature"
    );
    s = await sign(invest, signer, user, admin.address);
    await expect(invest.connect(user).join(deployer, s.deadline, s.signature)).revertedWithCustomError(
      invest,
      "WrongSignature"
    );

    const expired = await sign(invest, signer, user, deployer.address, BigInt(await time.latest()));
    await expect(
      invest.connect(user).join(deployer, expired.deadline, expired.signature)
    ).revertedWithCustomError(invest, "DeadlineExpired");

    // a signature is used once, before the tree is even asked
    s = await sign(invest, signer, user, deployer.address);
    await invest.connect(user).join(deployer, s.deadline, s.signature);
    await expect(invest.connect(user).join(deployer, s.deadline, s.signature)).revertedWithCustomError(
      invest,
      "SignatureUsed"
    );
    // a new deadline gives a new signature, then the tree refuses a second place
    s = await sign(invest, signer, user, deployer.address, s.deadline + 1n);
    await expect(invest.connect(user).join(deployer, s.deadline, s.signature)).revertedWithCustomError(
      tree,
      "UserExists"
    );
  });

  it("Does not burn a signature on a failed join", async function () {
    const { invest, tree, signer, deployer, users, parameters, testing, marketing, txFee } =
      await loadFixture(productFixture);
    const s = await sign(invest, signer, users[2], deployer.address);
    await expect(invest.connect(users[2]).join(deployer, s.deadline, s.signature)).revertedWithCustomError(
      invest,
      "NoNFT"
    );

    const nft = await parameters.getRegular(LEVEL);
    await testing.setBalance(users[2], nft.price, 0);
    await marketing.connect(users[2]).buyNFT(LEVEL, deployer, [], { value: txFee });
    await invest.connect(users[2]).join(deployer, s.deadline, s.signature);
    expect(await tree.isUserExistsByAddress(users[2])).eq(true);
  });

  it("Rejects a replay from an address freed by a wallet change", async function () {
    const { invest, tree, signer, deployer, users, view, daoFacet, dao, parameters, testing, marketing, txFee } =
      await loadFixture(productFixture);
    const [seller, buyer] = [users[0], users[5]];
    const s = await sign(invest, signer, seller, deployer.address);
    await invest.connect(seller).join(deployer, s.deadline, s.signature);
    const oldId = await view.getUserIdByAddress(seller);

    // the DAO moves the id with the tree place to a new wallet, the old address is clean again
    await impersonateAccount(await dao.getAddress());
    await setBalance(await dao.getAddress(), ethers.parseEther("1"));
    const daoSigner = await ethers.getSigner(await dao.getAddress());
    await daoFacet.connect(daoSigner).changeWallet(buyer, seller);
    expect(await view.getUserIdByAddress(buyer)).eq(oldId);
    expect(await tree.isUserExistsByAddress(buyer)).eq(true);
    expect(await view.getUserIdByAddress(seller)).eq(0);

    // the old address comes back with a new id and an NFT, its old signature is still in time
    await testing.registerUser(seller, deployer);
    const nft = await parameters.getRegular(LEVEL);
    await testing.setBalance(seller, nft.price, 0);
    await marketing.connect(seller).buyNFT(LEVEL, deployer, [], { value: txFee });
    expect(await tree.isUserExistsByAddress(seller)).eq(false);
    await expect(invest.connect(seller).join(deployer, s.deadline, s.signature)).revertedWithCustomError(
      invest,
      "SignatureUsed"
    );

    // a fresh signature from the backend lets the new id in
    await join(invest, signer, seller, deployer.address);
    expect(await tree.isUserExistsByAddress(seller)).eq(true);
  });

  it("Hands the tree over to the next product contract", async function () {
    const { tree, invest, view, signer, deployer, users } = await loadFixture(productFixture);
    await join(invest, signer, users[0], deployer.address);

    const next = await ethers.deployContract("FinCoreInvest", [await view.getAddress(), tree.target]);

    await expect(invest.connect(users[0]).transferTreeWriter(next)).revertedWithCustomError(
      invest,
      "MissingRole"
    );
    // SECURED_ROLE belongs to the deployer in the fixture
    await expect(invest.transferTreeWriter(next)).emit(invest, "TreeWriterTransferred").withArgs(next.target);

    expect(await tree.isWriter(invest)).eq(false);
    expect(await tree.isWriter(next)).eq(true);

    await expect(join(invest, signer, users[1], deployer.address)).revertedWithCustomError(tree, "NotWriter");
    await join(next, signer, users[1], users[0].address);
    expect(await tree.totalUsers()).eq(3);
  });

  it("Follows the AdminContract of the diamond", async function () {
    const { invest, view, signer, deployer, users } = await loadFixture(productFixture);
    const next = await switchAdminContract(await view.getAddress());
    expect(await invest.adminContract()).eq(next.target);

    // the signer of the old AdminContract is no longer accepted, the new one decides
    await expect(join(invest, signer, users[0], deployer.address)).revertedWithCustomError(invest, "WrongSignature");
    await next.grantRole(await invest.FINCORE_SIGNER_ROLE(), signer);
    await join(invest, signer, users[0], deployer.address);
  });
});
