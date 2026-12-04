import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { deployFixture } from "./utils/deployFixture";
import { switchAdminContract } from "./utils/testHelpers";

export async function deployFinTree(diamond: string, root: string, writer: string, name = "Test product") {
  const factory = await ethers.getContractFactory("FinTree");
  const tree = await upgrades.deployProxy(factory, [diamond, name, root, writer]);
  await tree.waitForDeployment();
  return ethers.getContractAt("FinTree", await tree.getAddress());
}

async function treeFixture() {
  const base = await loadFixture(deployFixture);
  const { view, deployer, users, testing } = base;

  // users[0..9] exist in the diamond, users[10..] do not
  for (const user of users.slice(0, 10)) await testing.registerUser(user, deployer);

  // the deployer is the tree root and a writer, so tests register directly
  const tree = await deployFinTree(await view.getAddress(), deployer.address, deployer.address);
  const id = (user: any) => view.getUserIdByAddress(user);

  return { ...base, tree, id };
}

describe("FinTree", function () {
  it("Initializes once, with the root on top", async function () {
    const { tree, adminContract, view, deployer, users, id } = await loadFixture(treeFixture);
    const rootId = await id(deployer);

    expect(await tree.adminContract()).eq(await adminContract.getAddress());
    expect(await tree.diamond()).eq(await view.getAddress());
    expect(await tree.name()).eq("Test product");
    expect(await tree.version()).eq("1");
    expect(await tree.root()).eq(rootId);
    expect(await tree.totalUsers()).eq(1);
    expect(await tree.active()).eq(true);
    expect(await tree.isWriter(deployer)).eq(true);

    const node = await tree.getNode(rootId);
    expect(node.exists).eq(true);
    expect(node.depth).eq(0);
    expect(node.up).eq(0);

    await expect(tree.initialize(users[0], "Again", users[0], users[0])).revertedWithCustomError(
      tree,
      "InvalidInitialization"
    );
  });

  it("Does not let anybody initialize the implementation", async function () {
    const { tree, view, deployer } = await loadFixture(treeFixture);
    const implementation = await ethers.getContractAt(
      "FinTree",
      await upgrades.erc1967.getImplementationAddress(await tree.getAddress())
    );
    await expect(implementation.initialize(view, "Impl", deployer, deployer)).revertedWithCustomError(
      implementation,
      "InvalidInitialization"
    );
  });

  it("Rejects zero addresses on initialization", async function () {
    const { view, deployer } = await loadFixture(treeFixture);
    const factory = await ethers.getContractFactory("FinTree");
    const diamond = await view.getAddress();
    for (const args of [
      [ethers.ZeroAddress, "T", deployer.address, deployer.address],
      [diamond, "T", deployer.address, ethers.ZeroAddress],
    ]) {
      await expect(upgrades.deployProxy(factory, args)).revertedWithCustomError(factory, "ZeroAddress");
    }
  });

  it("Rejects an unknown root", async function () {
    const { view, users, deployer } = await loadFixture(treeFixture);
    await expect(deployFinTree(await view.getAddress(), users[20].address, deployer.address)).revertedWithCustomError(
      await ethers.getContractFactory("FinTree"),
      "UserNotExists"
    );
  });

  it("Follows the AdminContract of the diamond", async function () {
    const { tree, view, deployer, users } = await loadFixture(treeFixture);
    const next = await switchAdminContract(await view.getAddress());
    expect(await tree.adminContract()).eq(next.target);

    // SECURED_ROLE of the old AdminContract stops working at once, the new one decides
    await expect(tree.setWriter(users[0], true)).revertedWithCustomError(tree, "MissingRole");
    await next.grantRole(await tree.SECURED_ROLE(), deployer);
    await tree.setWriter(users[0], true);
    expect(await tree.isWriter(users[0])).eq(true);
  });

  it("Places users exactly like the main tree", async function () {
    const { tree, testing, view, deployer, users, id } = await loadFixture(treeFixture);
    // fresh users, so the main tree is built under the same root in the same order
    const fresh = users.slice(10, 30);
    const sponsors: string[] = [];
    for (let i = 0; i < fresh.length; i++) {
      // sponsors jump around the already placed users to exercise the spillover
      const sponsor = i < 3 || i % 5 == 0 ? deployer.address : fresh[((i * 37 + 11) % 17) % i].address;
      sponsors.push(sponsor);
      await testing.registerUser(fresh[i], sponsor);
    }

    // users[0..9] were registered in the main tree by the fixture, place them the same way here
    for (const user of users.slice(0, 10)) await tree.register(user, deployer);
    for (let i = 0; i < fresh.length; i++) await tree.register(fresh[i], sponsors[i]);

    for (const user of users) {
      const main = await view.getTreeUser(user);
      const node = await tree.getNodeByAddress(user);
      expect([node.up, node.left, node.right, node.sponsor]).deep.eq([main.up, main.left, main.right, main.sponsor]);
    }
    expect(await tree.totalUsers()).eq(31);
    expect((await tree.getNode(await id(deployer))).subtreeSize).eq(30);
  });

  it("Tracks depth, subtree size and join time", async function () {
    const { tree, deployer, users, id } = await loadFixture(treeFixture);
    // root <- 0 (left), 1 (right); 2 spills into the left subtree under 0
    await tree.register(users[0], deployer);
    await tree.register(users[1], deployer);
    await tree.register(users[2], deployer);
    const joinedAt = await time.latest();

    const [root, first, second, third] = await tree.getNodes([
      await id(deployer),
      await id(users[0]),
      await id(users[1]),
      await id(users[2]),
    ]);

    expect(root.subtreeSize).eq(3);
    expect(first.subtreeSize).eq(1);
    expect(second.subtreeSize).eq(0);
    expect([first.depth, second.depth, third.depth]).deep.eq([1n, 1n, 2n]);
    expect(third.up).eq(await id(users[0]));
    expect(third.sponsor).eq(await id(deployer));
    expect(third.joinedAt).eq(joinedAt);

    const uppers = await tree.getUpperUsers(await id(users[2]), 4);
    expect(uppers).deep.eq([await id(users[0]), await id(deployer), 0n, 0n]);
  });

  it("Emits the placement with addresses", async function () {
    const { tree, deployer, users } = await loadFixture(treeFixture);
    await expect(tree.register(users[0], deployer))
      .emit(tree, "UserPlaced")
      .withArgs(users[0].address, deployer.address, deployer.address, true);
  });

  it("Validates users and sponsors", async function () {
    const { tree, deployer, users, id } = await loadFixture(treeFixture);
    await tree.register(users[0], deployer);

    await expect(tree.register(users[0], deployer)).revertedWithCustomError(tree, "UserExists");
    // users[1] exists in the diamond, but not in this tree
    await expect(tree.register(users[2], users[1])).revertedWithCustomError(tree, "NoReferal");
    // users[20] is not in the diamond at all
    await expect(tree.register(users[20], deployer)).revertedWithCustomError(tree, "UserNotExists");
    await expect(tree.register(users[2], users[20])).revertedWithCustomError(tree, "NoReferal");
    await expect(tree.registerById(0, await id(deployer))).revertedWithCustomError(tree, "UserNotExists");

    expect(await tree.isUserExistsByAddress(users[0])).eq(true);
    expect(await tree.isUserExistsByAddress(users[1])).eq(false);
    expect(await tree.isUserExistsByAddress(users[20])).eq(false);
  });

  it("Lets only writers place users, while the tree is active", async function () {
    const { tree, deployer, admin, users } = await loadFixture(treeFixture);

    await expect(tree.connect(users[0]).register(users[1], deployer)).revertedWithCustomError(tree, "NotWriter");

    await expect(tree.connect(users[0]).setActive(false)).revertedWithCustomError(tree, "MissingRole");
    await tree.connect(admin).setActive(false);
    await expect(tree.register(users[1], deployer)).revertedWithCustomError(tree, "TreeInactive");
    await tree.connect(admin).setActive(true);
    await tree.register(users[1], deployer);
  });

  it("Manages writers", async function () {
    const { tree, deployer, users, adminContract } = await loadFixture(treeFixture);
    // any contract can be a writer, the admin contract will do
    const contract = await adminContract.getAddress();

    // SECURED_ROLE belongs to the deployer in the fixture
    await expect(tree.connect(users[0]).setWriter(users[0], true)).revertedWithCustomError(tree, "MissingRole");
    await tree.setWriter(users[0], true);
    await tree.connect(users[0]).register(users[1], deployer);
    await tree.setWriter(users[0], false);
    await expect(tree.connect(users[0]).register(users[2], deployer)).revertedWithCustomError(tree, "NotWriter");

    // a writer hands its rights over to a contract only
    await expect(tree.transferWriter(users[0])).revertedWithCustomError(tree, "NotContract");
    await expect(tree.connect(users[0]).transferWriter(contract)).revertedWithCustomError(tree, "NotWriter");

    const tx = tree.transferWriter(contract);
    await expect(tx).emit(tree, "WriterUpdated").withArgs(deployer.address, false);
    await expect(tx).emit(tree, "WriterUpdated").withArgs(contract, true);
    expect(await tree.isWriter(deployer)).eq(false);
    expect(await tree.isWriter(contract)).eq(true);

    await tree.setWriter(deployer, true);
    await expect(tree.transferWriter(contract)).revertedWithCustomError(tree, "WriterAlreadySet");
  });

  it("Is a valid upgradeable implementation", async function () {
    await upgrades.validateImplementation(await ethers.getContractFactory("FinTree"));
  });
});
