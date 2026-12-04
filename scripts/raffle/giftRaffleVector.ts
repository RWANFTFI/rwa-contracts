// Control example of a raffle: rules hash, Merkle root and proofs of the
// participant list, winners and backups for a fixed seed. One file for the Solidity test, the backend and the Verify
// page: each computes the same values on its own and compares them with this file.
//
// The math (tree, proofs, picks) is in raffleMath.ts, shared with the tests.
//
// Run: npx ts-node scripts/raffle/giftRaffleVector.ts  →  test/fixtures/giftRaffleVector.json
import { HDNodeWallet, keccak256, toUtf8Bytes } from "ethers";
import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { buildTree, leafHash, picks, proofOf, rootFromProof } from "./raffleMath";

const OUT = join(__dirname, "..", "..", "test", "fixtures", "giftRaffleVector.json");

// ---- the example ----

const campaignId = 1n;
const usdt = (x: number) => (BigInt(x) * 10n ** 18n).toString();

// a sample rules document (the title is sample data in Russian); its schema is the backend's. The hash is over the
// exact UTF-8 bytes of the published file
const rulesJson = JSON.stringify({
  version: 1,
  campaignId: Number(campaignId),
  title: "Розыгрыш ваучеров — контрольный пример",
  prizeType: "VOUCHER",
  mode: "random",
  places: 3,
  entryDeadline: 1798761600,
  claimPeriodDays: 7,
  conditions: [
    { type: "structure", scope: "first_line" },
    { type: "telegram", channel: "@example_channel" },
  ],
  prizes: [
    { place: 1, voucherUsdt: "55" },
    { place: 2, voucherUsdt: "25" },
    { place: 3, voucherUsdt: "10" },
  ],
});
const rulesHash = keccak256(toUtf8Bytes(rulesJson));

// participants: hardhat default accounts #1..#7, so a Solidity test can claim from them
const MNEMONIC = "test test test test test test test test test test test junk";
const accounts = Array.from({ length: 7 }, (_, i) =>
  HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i + 1}`).address
);

const leaves = accounts.map((account, index) => leafHash(campaignId, index, account));
const tree = buildTree(leaves);
const root = tree[0];
const participants = accounts.map((account, index) => {
  const proof = proofOf(tree, leaves[index]);
  if (rootFromProof(leaves[index], proof) !== root) throw new Error(`proof of ${index} does not verify`);
  return { index, account, leafHash: leaves[index], proof };
});

// "-3": the first labels gave index 0 as the first winner, which would not catch a pick returned as k instead of a[j]
const SEED_LABEL = "gift-raffle-vector-seed-3";
const seed = BigInt(keccak256(toUtf8Bytes(SEED_LABEL)));
const places = 3;
const prizes = [55, 25, 10].map((v, i) => ({ place: i + 1, voucherValue: usdt(v) }));
const order = picks(seed, accounts.length, accounts.length);
const winners = order.slice(0, places).map((index, i) => ({ place: i + 1, index, account: accounts[index] }));
const backups = order.slice(places).map((index, i) => ({ queue: i + 1, index, account: accounts[index] }));

// replacements in this order: place 2 — CONDITIONS, then place 1 — EXPIRED; each takes the next backup
const replacements = [
  { place: 2, reason: "CONDITIONS", oldIndex: winners[1].index, newIndex: backups[0].index, prize: prizes[1] },
  { place: 1, reason: "EXPIRED", oldIndex: winners[0].index, newIndex: backups[1].index, prize: prizes[0] },
];

// guaranteed case: fewer participants than places — everyone wins, the last places go back to the leader
const small = { participants: 3, places: 5 };
const smallOrder = picks(seed, small.participants, small.participants);

const vector = {
  description: "Raffle control example",
  generator: "scripts/raffle/giftRaffleVector.ts",
  merkle: {
    tree: "@openzeppelin/merkle-tree StandardMerkleTree",
    leafTypes: ["uint256", "uint256", "address"],
    leaf: "keccak256(bytes.concat(keccak256(abi.encode(campaignId, index, account))))",
  },
  campaignId: campaignId.toString(),
  rules: { json: rulesJson, hash: rulesHash, hashOf: "keccak256 of the UTF-8 bytes of json" },
  participants,
  root,
  seed: {
    hex: "0x" + seed.toString(16).padStart(64, "0"),
    decimal: seed.toString(),
    from: `keccak256("${SEED_LABEL}")`,
  },
  formula: "pick k: j = k + uint256(keccak256(abi.encode(seed, k))) % (n - k); pick = a[j]; a[j] = a[k]",
  places,
  prizes,
  picks: order,
  winners,
  backups,
  replacements,
  guaranteedCase: {
    participants: small.participants,
    places: small.places,
    picks: smallOrder,
    winners: smallOrder.map((index, i) => ({ place: i + 1, index })),
    returnedPlaces: Array.from({ length: small.places - small.participants }, (_, i) => small.participants + i + 1),
  },
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(vector, null, 2) + "\n");
console.log(`root ${root}\nrulesHash ${rulesHash}\npicks ${order.join(",")}\n→ ${OUT}`);
