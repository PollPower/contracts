// Ultrareview #10 (2026-11-28): verifyEventProof accepted a Merkle proof only
// against the ONE latest synced registry root, and syncRegistryRoot is
// permissionless. Any registry append + sync landing between a keeper building
// its proof and the proof's inclusion invalidated every in-flight mirror write
// (EVENT_PROOF_INVALID); an operator retuning + syncing every block could keep
// EBT from ever mirroring a lane retirement.
//
// Fix: EBT keeps the roots of its last REGISTRY_ROOT_WINDOW() syncs (each sync
// that changes the root) and accepts a proof against any of them. Safe: the
// registry log is append-only (an older root's leaves are all still in the
// log) and advanceMirror still refuses rolling a mirrored item back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32, runtimePersistentHash, padTag } from '../parity/harness.mjs';
import { settleWorld, ActionLogTree, CLASS, SPLIT, T0 } from './settle-world.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const WINDOW = 64; // REGISTRY_ROOT_WINDOW() in ebt-v8.compact (Garrett 2026-11-29: 8 -> 64)

// Retune split variants: same class, rate 100; only the ld/producer shares move.
const split = (k) => ({ ...SPLIT, producerShareBps: SPLIT.producerShareBps - BigInt(k), ldShareBps: SPLIT.ldShareBps + BigInt(k) });

/** A registry append (retune k, nonce k+1) followed by a permissionless sync. */
async function appendAndSync(w, k) {
  const at = T0 + 100n * BigInt(k);   // > retune cooldown (60 s between stamps)
  await w.retune(split(k), 100n, BigInt(k + 1), at);
  w.syncTree();
  await w.sync();
  return { seq: w.entries.length - 1, at };
}
/** The EventProof for `seq` against the log as it stood with only `count` entries. */
function proofAt(w, seq, count) {
  const t = new ActionLogTree();
  for (const l of w.tree.leaves.slice(0, count)) t.append(l);
  return t.proof(seq);
}
const mirror = (w, seq, k, at, proof) =>
  w.ebt.call('mirrorClassStatutoryTotal', w.entries[seq], w.scheduleId, CLASS, split(k), 100n, at, proof);

test('MR-10-1: a proof built before another append + sync still mirrors', { skip }, async () => {
  const w = await settleWorld();
  const { seq, at } = await appendAndSync(w, 1);          // keeper builds its proof now
  const proof = proofAt(w, seq, seq + 1);
  await appendAndSync(w, 2);                              // someone appends and syncs first
  await mirror(w, seq, 1, at, proof);
  const cKey = runtimePersistentHash([padTag('pp:ebt:v8:classKey'), w.scheduleId, CLASS]);
  assert.equal(w.ebt.ledger()._classSplitMirror.lookup(cKey).ldShareBps, split(1).ldShareBps);
  assert.equal(w.ebt.ledger()._mirrorSeq.lookup(cKey), BigInt(seq));
});

test('MR-10-2 (negative): a proof against a root EBT never synced is refused', { skip }, async () => {
  const w = await settleWorld();
  const { seq, at } = await appendAndSync(w, 1);
  // Same leaf, but in a tree with an extra fabricated leaf: a root the registry never had.
  const t = new ActionLogTree();
  for (const l of w.tree.leaves) t.append(l);
  t.append(b32(0xee));
  await assert.rejects(mirror(w, seq, 1, at, t.proof(seq)), /EVENT_PROOF_INVALID/);
});

test('MR-10-3 (negative): a proof older than the root window is refused', { skip }, async () => {
  const w = await settleWorld();
  const { seq, at } = await appendAndSync(w, 1);
  const proof = proofAt(w, seq, seq + 1);
  for (let k = 2; k <= WINDOW + 1; k++) await appendAndSync(w, k);   // WINDOW newer roots
  await assert.rejects(mirror(w, seq, 1, at, proof), /EVENT_PROOF_INVALID/);
});

test('MR-10-5: a proof survives WINDOW - 1 newer roots (a burst of retunes during a slow prove)', { skip }, async () => {
  const w = await settleWorld();
  const { seq, at } = await appendAndSync(w, 1);
  const proof = proofAt(w, seq, seq + 1);
  for (let k = 2; k <= WINDOW; k++) await appendAndSync(w, k);       // WINDOW - 1 newer roots
  await mirror(w, seq, 1, at, proof);
});

test('MR-10-4: the newest root keeps working (no regression)', { skip }, async () => {
  const w = await settleWorld();
  await appendAndSync(w, 1);
  const { seq, at } = await appendAndSync(w, 2);
  await mirror(w, seq, 2, at, w.tree.proof(seq));
});
