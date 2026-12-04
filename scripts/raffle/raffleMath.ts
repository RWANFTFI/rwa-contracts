// Raffle math shared by the control example (scripts/raffle/giftRaffleVector.ts), the tests and (as a reference) the
// backend and the Verify page: the participant tree and the winner picks.
//
// The tree is the OpenZeppelin StandardMerkleTree (@openzeppelin/merkle-tree), leaf types
// ["uint256", "uint256", "address"] = (raffleId, index, account), rebuilt here without the package; checked against
// StandardMerkleTree 1.0.8 (same root and proofs).
import { AbiCoder, concat, keccak256 } from "ethers";

const coder = AbiCoder.defaultAbiCoder();

/// keccak256(bytes.concat(keccak256(abi.encode(raffleId, index, account)))) — what the contract checks
export function leafHash(raffleId: bigint, index: number, account: string): string {
  return keccak256(keccak256(coder.encode(["uint256", "uint256", "address"], [raffleId, index, account])));
}

/// the pair is hashed in ascending order, as OpenZeppelin MerkleProof does
function hashPair(a: string, b: string): string {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

/// array tree: leaves sorted ascending and laid from the end, parents above them, the root at 0
export function buildTree(leaves: string[]): string[] {
  const sorted = [...leaves].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : BigInt(x) > BigInt(y) ? 1 : 0));
  const tree: string[] = new Array(2 * sorted.length - 1);
  sorted.forEach((leaf, i) => (tree[tree.length - 1 - i] = leaf));
  for (let i = tree.length - 1 - sorted.length; i >= 0; i--) tree[i] = hashPair(tree[2 * i + 1], tree[2 * i + 2]);
  return tree;
}

export function proofOf(tree: string[], leaf: string): string[] {
  let i = tree.indexOf(leaf);
  if (i < 0) throw new Error("leaf not in the tree");
  const proof: string[] = [];
  while (i > 0) {
    proof.push(tree[i % 2 === 0 ? i - 1 : i + 1]);
    i = Math.floor((i - 1) / 2);
  }
  return proof;
}

/// MerkleProof.processProof
export function rootFromProof(leaf: string, proof: string[]): string {
  return proof.reduce((h, sibling) => hashPair(h, sibling), leaf);
}

/// the list of a raffle: root and a proof for every participant, in the order of the list
export function participantTree(raffleId: bigint, accounts: string[]) {
  const leaves = accounts.map((account, index) => leafHash(raffleId, index, account));
  const tree = buildTree(leaves);
  return { root: tree[0], leaves, proofs: leaves.map((leaf) => proofOf(tree, leaf)) };
}

/// picks 0..count−1, a Fisher–Yates step each: j = k + keccak256(abi.encode(seed, k)) % (n − k); pick = a[j];
/// a[j] = a[k]. Places 1..min(N, n) take the first picks, backups the next ones in the order of replacements
export function picks(seed: bigint, n: number, count: number): number[] {
  const a = new Map<number, number>();
  const at = (x: number) => (a.has(x) ? (a.get(x) as number) : x);
  const out: number[] = [];
  for (let k = 0; k < Math.min(count, n); k++) {
    const h = BigInt(keccak256(coder.encode(["uint256", "uint256"], [seed, k])));
    const j = k + Number(h % BigInt(n - k));
    out.push(at(j));
    a.set(j, at(k));
  }
  return out;
}
