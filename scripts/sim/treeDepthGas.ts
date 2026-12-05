// Gas of a first NFT purchase deep in the tree: the registration writes a counter at every ancestor up to the root
// (LibTreeLogic._incrementUp), so its gas grows with the depth. A chain of accounts registered one under another; at
// each measured depth the 22 nearest uplines hold an NFT (the tree pays them and stops), and a new account buys its
// first NFT under the chain end: the registration and the purchase in one transaction, against the BSC transaction
// gas cap of 16,777,216. Local hardhat network only.
// npx hardhat run scripts/sim/treeDepthGas.ts           DEPTHS=100,500,1000 by default
import { ethers, network } from "hardhat";
import { impersonateAccount, mine, setBalance, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";
import { deployFixture } from "../../test/utils/deployFixture";
import { depositSigned } from "../../test/utils/testHelpers";

const DEPTHS = (process.env.DEPTHS ?? "100,500,1000").split(",").map(Number);
const LEVEL = 6;
const UPLINES = 22;
const CAP = 16_777_216n;

async function signerOf(address: string) {
  await impersonateAccount(address);
  await setBalance(address, parseEther("10"));
  return ethers.getSigner(address);
}

async function main() {
  if (network.name !== "hardhat") throw new Error("local hardhat network only");
  await network.provider.send("evm_setBlockGasLimit", ["0x" + (1_000_000_000).toString(16)]);
  const f: any = await deployFixture();
  let unlock = 0n;
  for (let level = 1; level <= 10; level++) {
    const u = (await f.parameters.getRegular(level)).unlocksAfter;
    if (u > unlock) unlock = u;
  }
  await time.setNextBlockTimestamp(unlock);
  await mine();
  const price = (await f.parameters.getRegular(LEVEL)).price;
  await f.usdt.mint(await f.marketing.getAddress(), price * 1000n);

  const chain: string[] = [f.deployer.address];
  const max = Math.max(...DEPTHS);
  const rows: string[] = [];
  for (let depth = 1; depth <= max; depth++) {
    const account = ethers.Wallet.createRandom().address;
    const tx = await f.testing.registerUser(account, chain[chain.length - 1]);
    chain.push(account);
    if (!DEPTHS.includes(depth)) continue;
    const registration = (await tx.wait()).gasUsed;
    // the 22 nearest uplines of the next buyer get an NFT, so the tree pays them and stops there
    for (let i = chain.length - 1; i > chain.length - 1 - UPLINES && i > 0; i--) {
      const upline = chain[i];
      if ((await f.view.getActiveToken(upline)) !== 0n) continue;
      await f.testing.setBalance(upline, price, 0);
      await f.marketing.connect(await signerOf(upline)).buyNFT(LEVEL, chain[i - 1], [], { value: f.txFee });
    }
    // a newcomer: the deposit gives the account id, the first purchase places it in the tree under the chain end
    const signer = await signerOf(ethers.Wallet.createRandom().address);
    await f.usdt.mint(signer.address, price * 2n);
    await f.usdt.connect(signer).approve(f.payment, price * 2n);
    await depositSigned(f.payment, f.signer, signer, price * 2n, f.txFee); // over the price: a deposit fee, if any
    const purchase = await (await f.marketing.connect(signer).buyNFT(LEVEL, chain[chain.length - 1], [], { value: f.txFee, gasLimit: 30_000_000 })).wait();
    const share = ((Number(purchase.gasUsed) * 100) / Number(CAP)).toFixed(1);
    rows.push(`depth ${depth}: registration alone ${registration}; first NFT purchase with the registration ${purchase.gasUsed} (${share}% of the cap)`);
    console.log(rows[rows.length - 1]);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
