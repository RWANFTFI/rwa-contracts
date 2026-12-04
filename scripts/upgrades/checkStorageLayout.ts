/*
 * ============================================================
 * STORAGE LAYOUT GUARD — all diamond storage structs, TokenReserveV2, and every struct nested in them
 * ============================================================
 *
 * Verifies that every storage struct (DiamondStorage, TreeStorage, ResolverStorage, ParametersStorage,
 * MarketingStorage, FarmingStorage, TokenReserveV2Storage, ...) and every struct reachable from them (struct
 * fields, mapping values, array elements, at any depth: LibTypes.User, LibDaStorage.Batch, ...) only ever grows by
 * APPENDING fields. Any change to an existing field (slot, byte-offset, type, name, order) or any removal is
 * rejected — those are exactly the mistakes that silently corrupt a live contract on upgrade.
 *
 * Rules:
 *   - every struct: existing fields stay byte-for-byte in place, new ones only at the end;
 *   - a struct stored as an array element (`Promo[]`, `Voucher[3]`, at any depth) must also keep its size in
 *     storage: elements lie next to each other, a bigger element moves every element after it. Appending into
 *     the padding of its last slot is fine, a new slot is not;
 *   - a struct embedded as a field may grow: the fields after it move, and that is caught on the parent;
 *   - a struct as a mapping value may grow freely: every entry lives at its own hashed slot;
 *   - a static array of single-slot values as a mapping value (`mapping(K => uint256[22])`) may get longer for the
 *     same reason: element i stays at the hashed slot of its key + i, nothing lies after the array.
 *
 * How it works:
 *   - StorageLayoutProbe.sol declares one state variable per storage struct, which forces solc to emit each
 *     struct's layout. In solc output, struct member slots are RELATIVE to the struct start, so the structs are
 *     independent of each other and of their order in the probe.
 *   - We read each struct's layout from the build-info, walk every type reachable from it, and compare each
 *     struct member by member against a committed baseline:
 *       storage-layout/<StructName>.json            the probe structs (a list of fields)
 *       storage-layout/nested/<Lib.Struct>.json     the nested structs (fields, size, array use)
 *   - Probe structs are auto-discovered: add a variable to the probe and it is guarded, with all its nested
 *     structs (their baselines are created on the first run).
 *   - A baseline of a probe struct with no probe variable fails the run: the struct would lose its guard.
 *
 * Usage:
 *   npx hardhat run scripts/upgrades/checkStorageLayout.ts
 *
 *   New structs get a baseline created automatically (review + commit it). Every run fails (exit 1) on any
 *   incompatible change.
 *   Baselines describe what is deployed: re-bless them together with the upgrade that deploys the new layout:
 *     UPDATE_BASELINE=1 npx hardhat run scripts/upgrades/checkStorageLayout.ts
 *   It writes only compatible (append-only) layouts and still fails on an incompatible one. To drop a baseline
 *   on purpose (a storage that was never deployed), delete its file in a reviewed commit.
 *
 * Wire into the upgrade flow / CI before generating an upgrade proposal.
 * ============================================================
 */

import { artifacts, run } from "hardhat";
import fs from "fs";
import path from "path";

const PROBE_FQN = "contracts/diamond/StorageLayoutProbe.sol:StorageLayoutProbe";
const BASELINE_DIR = "storage-layout";
const NESTED_DIR = path.join(BASELINE_DIR, "nested");

type Member = { label: string; slot: string; offset: number; type: string };
type StructLayout = { struct: string; members: Member[] };
/// a struct reachable from a probe struct; `inArray`: stored as an array element somewhere, its size must not change
type NestedLayout = { struct: string; numberOfBytes: string; inArray: boolean; members: Member[] };
type SolcType = {
  label: string;
  encoding: string;
  numberOfBytes: string;
  members?: { label: string; slot: string; offset: number; type: string }[];
  key?: string;
  value?: string;
  base?: string;
};

async function extractLayouts(): Promise<{ probe: StructLayout[]; nested: NestedLayout[] }> {
  await run("compile");

  const buildInfo = await artifacts.getBuildInfo(PROBE_FQN);
  if (!buildInfo) {
    throw new Error(
      `No build-info for ${PROBE_FQN}. Did the probe compile? ` +
        `Make sure "storageLayout" is in solidity outputSelection.`
    );
  }

  const [source, name] = PROBE_FQN.split(":");
  const layout = (buildInfo.output.contracts as any)[source][name].storageLayout;
  if (!layout) {
    throw new Error(
      `storageLayout missing from build-info. Add "storageLayout" to ` +
        `solidity.settings.outputSelection in hardhat.config.ts.`
    );
  }
  const types: Record<string, SolcType> = layout.types;
  const structName = (t: SolcType) => t.label.replace(/^struct\s+/, ""); // e.g. LibDiamond.DiamondStorage
  const membersOf = (t: SolcType): Member[] =>
    t.members!.map((m) => ({ label: m.label, slot: String(m.slot), offset: m.offset, type: types[m.type].label }));

  // Every struct reachable from the probe structs: through struct fields (keeping the array context of the
  // parent), mapping values (a fresh context) and array elements (static or dynamic).
  const nested = new Map<string, NestedLayout>();
  const visited = new Set<string>();
  const walk = (id: string, inArray: boolean) => {
    const key = `${id}|${inArray}`;
    if (visited.has(key)) return;
    visited.add(key);
    const t = types[id];
    if (t.members) {
      const label = structName(t);
      const known = nested.get(label);
      if (known) known.inArray ||= inArray;
      else nested.set(label, { struct: label, numberOfBytes: t.numberOfBytes, inArray, members: membersOf(t) });
      t.members.forEach((m) => walk(m.type, inArray));
    } else if (t.encoding === "mapping") walk(t.value!, false);
    else if (t.base) walk(t.base, true); // dynamic_array, or a static array in place
  };

  // Every state variable of the probe is a storage struct. For each, the member layout (slots relative to the
  // struct base) lives in types[<structType>].members — independent of the variable's own slot.
  const probe: StructLayout[] = layout.storage.map((v: any) => {
    const structType = types[v.type];
    if (!structType.members) {
      throw new Error(`Probe variable \`${v.label}\` is not a struct (type ${structType.label}).`);
    }
    structType.members.forEach((m) => walk(m.type, false));
    return { struct: structName(structType), members: membersOf(structType) };
  });
  const probeNames = new Set(probe.map((p) => p.struct));
  return { probe, nested: [...nested.values()].filter((n) => !probeNames.has(n.struct)) };
}

function shortName(structLabel: string): string {
  return structLabel.split(".").pop() as string; // LibDiamond.DiamondStorage -> DiamondStorage
}

function fmt(m: Member): string {
  return `slot ${m.slot}, offset ${m.offset}: ${m.type} ${m.label}`;
}

/// `mapping(K => T[N])` against `mapping(K => T[M])`, M >= N, T one full slot wide: the same storage, a longer array
function sameOrLongerArrayInMapping(was: string, now: string): boolean {
  const parse = (t: string) => t.match(/^(mapping\(.+ => (?:uint256|int256|bytes32))\[(\d+)\]\)$/);
  const a = parse(was);
  const b = parse(now);
  return !!a && !!b && a[1] === b[1] && BigInt(b[2]) >= BigInt(a[2]);
}

function diff(baseline: Member[], current: Member[]): string[] {
  const errors: string[] = [];

  if (current.length < baseline.length) {
    errors.push(
      `field count shrank: ${baseline.length} -> ${current.length}. ` +
        `Fields must never be removed.`
    );
  }

  // Every pre-existing field must be byte-for-byte identical and in place.
  for (let i = 0; i < baseline.length; i++) {
    const b = baseline[i];
    const c = current[i];
    if (!c) {
      errors.push(`missing field #${i}: expected [${fmt(b)}].`);
      continue;
    }
    const sameType = b.type === c.type || sameOrLongerArrayInMapping(b.type, c.type);
    if (b.label !== c.label || b.slot !== c.slot || b.offset !== c.offset || !sameType) {
      errors.push(`field #${i} changed:\n        was: [${fmt(b)}]\n        now: [${fmt(c)}]`);
    }
  }

  return errors;
}

function sizeErrors(baseline: NestedLayout, current: NestedLayout): string[] {
  if (!(baseline.inArray || current.inArray) || baseline.numberOfBytes === current.numberOfBytes) return [];
  return [
    `stored as an array element, its size must not change: ${baseline.numberOfBytes} -> ${current.numberOfBytes} ` +
      `bytes. Every element after the first would move; put the new fields in a new mapping.`,
  ];
}

const writeJson = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");

/** checks one struct against its baseline file; returns false if incompatible */
function check(struct: string, file: string, members: Member[], errorsFor: (baseline: any) => string[], toBaseline: (old?: any) => unknown): boolean {
  if (!fs.existsSync(file)) {
    writeJson(file, toBaseline());
    console.log(`✓ ${struct}: baseline created (${members.length} fields) — review & commit.`);
    return true;
  }
  const baseline = JSON.parse(fs.readFileSync(file, "utf8"));
  const errors = errorsFor(baseline);
  if (errors.length > 0) {
    console.error(`✗ ${struct}: INCOMPATIBLE with baseline${process.env.UPDATE_BASELINE ? " (not re-blessed)" : ""}:`);
    errors.forEach((e) => console.error(`    • ${e}`));
    return false;
  }
  const before: Member[] = Array.isArray(baseline) ? baseline : baseline.members;
  const appended = members.length - before.length;
  if (process.env.UPDATE_BASELINE && JSON.stringify(toBaseline(baseline)) !== JSON.stringify(baseline)) {
    writeJson(file, toBaseline(baseline));
    console.log(`✓ ${struct}: compatible, baseline re-blessed (${appended} field(s) appended).`);
  } else if (appended > 0) {
    console.log(`✓ ${struct}: compatible, ${appended} field(s) appended (safe):`);
    members.slice(before.length).forEach((m) => console.log(`    + ${fmt(m)}`));
  } else {
    console.log(`✓ ${struct}: unchanged (${members.length} fields).`);
  }
  return true;
}

async function main() {
  const { probe, nested } = await extractLayouts();
  fs.mkdirSync(NESTED_DIR, { recursive: true });

  let failed = false;

  for (const { struct, members } of probe) {
    const file = path.join(BASELINE_DIR, `${shortName(struct)}.json`);
    if (!check(struct, file, members, (b: Member[]) => diff(b, members), () => members)) failed = true;
  }

  console.log("\nNested structs:");
  for (const n of nested) {
    const file = path.join(NESTED_DIR, `${n.struct}.json`);
    const ok = check(
      n.struct,
      file,
      n.members,
      (b: NestedLayout) => [...diff(b.members, n.members), ...sizeErrors(b, n)],
      (old?: NestedLayout) => ({ ...n, inArray: n.inArray || (old?.inArray ?? false) })
    );
    if (!ok) failed = true;
  }

  // a baseline without its struct: a probe struct lost its guard; a nested one is no longer reachable, its parent
  // field changed type (reported above) or the struct was renamed
  const probeFiles = new Set(probe.map((p) => `${shortName(p.struct)}.json`));
  for (const f of fs.readdirSync(BASELINE_DIR).filter((f) => f.endsWith(".json"))) {
    if (probeFiles.has(f)) continue;
    failed = true;
    console.error(`✗ ${f}: baseline without a probe variable — put the struct back into StorageLayoutProbe.sol.`);
  }
  const nestedFiles = new Set(nested.map((n) => `${n.struct}.json`));
  for (const f of fs.readdirSync(NESTED_DIR).filter((f) => f.endsWith(".json"))) {
    if (!nestedFiles.has(f)) console.warn(`! nested/${f}: no longer reachable from the probe structs.`);
  }

  if (failed) {
    console.error(
      `\nLayout guard failed. Fix the layout: existing fields stay in place, new ones go to the end, structs in ` +
        `arrays keep their size. UPDATE_BASELINE=1 re-blesses only compatible layouts.`
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
