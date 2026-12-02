// Review 2026-11-29 (C): settle checked each lane's mirror against the lane's
// last registry change, but not the class. A retune synced into EBT but not
// re-mirrored settled at the old split / rate.
//
// Fix: TariffRegistry.settleView also returns the class's last retune seq
// (classSeq); settle asserts _mirrorSeq[classKey] == it (CLASS_MIRROR_STALE,
// retry-later). settle-plan's assertMirrorsCurrent also compares the rate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists } from '../parity/harness.mjs';
import { settleWorld, T0 } from './settle-world.mjs';
import { signSettle, chipHwId, sessionFrom16 } from './hat-signer.mjs';
import { planSettleArgs } from '../../tooling/settle/settle-plan.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const b32 = (x) => new Uint8Array(32).fill(x);
const STALE = /CLASS_MIRROR_STALE/;

/** A rate-only retune (same split, rate 100 -> 120), synced into EBT but not mirrored. */
async function retunedNotMirrored() {
  const w = await settleWorld();
  const t = T0 + 100n;
  await w.retune(w.initialSplit, 120n, 2n, t);
  w.syncTree();
  await w.sync();
  return { w, t };
}

test('CM-1 (negative): a class retuned in the registry but not re-mirrored does not settle', { skip }, async () => {
  const { w } = await retunedNotMirrored();
  const before = w.ebt.ledger()._totalSupply;
  // Before: settled at the mirrored (old) rate of 100.
  await assert.rejects(w.settle(100n), STALE);
  assert.equal(w.ebt.ledger()._totalSupply, before);
});

test('CM-2: once the retune is mirrored, settle goes through', { skip }, async () => {
  const { w, t } = await retunedNotMirrored();
  await w.mirrorClass(w.entries.length - 1, w.initialSplit, 120n, t);
  await w.settle(100n);
  assert.equal(w.ebt.ledger()._totalSupply, 100n);
});

test('CM-3 (negative): the plan catches a rate-only retune before proving', { skip }, async () => {
  const { w } = await retunedNotMirrored();
  const f = {
    sessionID: sessionFrom16(new Uint8Array(16).fill(0x51)), amount: 100n, producerKey: b32(0x63),
    producerAddr: { bytes: b32(0x64) }, meterKeyHash: b32(0x65), chipHwId: chipHwId(w.keys.chip),
    chipSessionUwh: 100_999n, chipUptimeMs: 90_001n, chipNonce: 7_001n,
  };
  const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  // Before: only the split fields were compared, and they are unchanged.
  assert.throws(() => planSettleArgs({
    ebtModule: w.ebtMod, ledger: w.ebt.ledger(), registryLedger: w.tr.ledger(), fields: f, chip: s, currentTime: T0,
  }), /CLASS_MIRROR_BEHIND/);
});

test('CM-4: settleView returns the class\'s last retune seq', { skip }, async () => {
  const { w } = await retunedNotMirrored();
  const v = await w.tr.call('settleView', w.scheduleId, b32(0xc1), b32(0), b32(0), b32(0), b32(0));
  assert.equal(v.classSeq, BigInt(w.entries.length - 1));
});
