// Ultrareview #9 (2026-11-28): registerSchedule derives scheduleId from
// (self, nodeId, effectiveEpoch) only and inserted without a membership check.
// A second council-approved registration for the same node and effective
// epoch (different scheduleHash/operator, or a later currentEpoch, so a fresh
// approval hash) silently replaced the live record (new operator inherits the
// old class entries and lanes) or revived a retired one (retiredEpoch back to
// 0, re-mirrored live into EBT). Fix: refuse SCHEDULE_ALREADY_REGISTERED.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, runtimePersistentHash, padTag, b32, hex } from '../parity/harness.mjs';
import { signMessage } from './machine-signer.mjs';
import { newMachineKey } from './machine-signer.mjs';
import { settleWorld, T0 } from './settle-world.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const le32 = (n) => { const b = new Uint8Array(32); let x = BigInt(n); for (let i = 0; x > 0n; i++, x >>= 8n) b[i] = Number(x & 0xffn); return b; };

/** Council-approves and submits registerSchedule(node, scheduleHash, operator, 100, effectiveEpoch). */
async function register(w, node, scheduleHash, operatorPk, effectiveEpoch) {
  const P = w.trMod.pureCircuits;
  const opId = P.operatorKeyId(operatorPk);
  const h = P.registerScheduleActionHash(w.tr.addressBytes, node, scheduleHash, opId, 100n, effectiveEpoch, w.tr.ledger()._currentEpoch);
  await w.approve(h);
  return w.tr.call('registerSchedule', node, scheduleHash, opId, 100n, effectiveEpoch, signMessage(P.signerMessage(h), w.validator.sk), T0);
}
async function advance(w, to) {
  const from = w.tr.ledger()._currentEpoch;
  const h = runtimePersistentHash([padTag('pp:tariff:v1:advanceEpoch'), w.tr.addressBytes, le32(from), le32(to), le32(100), w.tr.ledger()._governanceRoot]);
  await w.approve(h);
  await w.tr.call('advanceEpoch', to, 100n, w.tr.ledger()._governanceRoot, T0);
}
const DUP = /SCHEDULE_ALREADY_REGISTERED/;

test('TR-S9-1 (negative): a second approved registration for the same node and epoch cannot replace a live schedule', { skip }, async () => {
  const w = await settleWorld({ advanceEpoch: false });   // registry at epoch 0 (schedule effective at 1)
  const node = w.record.nodeId;
  const before = w.tr.ledger()._registeredSchedules.lookup(w.scheduleId);
  const rogueOperator = newMachineKey();
  await assert.rejects(register(w, node, b32(0x5d), rogueOperator.pk, before.effectiveEpoch), DUP);
  const after = w.tr.ledger()._registeredSchedules.lookup(w.scheduleId);
  assert.equal(hex(after.operatorPubkey), hex(before.operatorPubkey), 'operator unchanged');
  assert.equal(hex(after.scheduleHash), hex(before.scheduleHash), 'scheduleHash unchanged');
});

test('TR-S9-2 (negative): a retired schedule cannot be revived by re-registering its node and epoch', { skip }, async () => {
  const w = await settleWorld({ advanceEpoch: false });   // registry at epoch 0 (schedule effective at 1)
  const node = w.record.nodeId;
  await register(w, node, b32(0x5e), w.operator.pk, 5n);            // pending schedule, effective at epoch 5
  const sid = w.tr.ledger()._activeScheduleByNode.lookup(node);
  await advance(w, 1n);
  const retire = runtimePersistentHash([padTag('pp:tariff:v1:retireSchedule'), w.tr.addressBytes, sid, le32(1)]);
  await w.approve(retire);
  await w.tr.call('retireSchedule', sid, T0);
  assert.equal(w.tr.ledger()._registeredSchedules.lookup(sid).retiredEpoch, 1n);
  await assert.rejects(register(w, node, b32(0x5f), w.operator.pk, 5n), DUP);
  assert.equal(w.tr.ledger()._registeredSchedules.lookup(sid).retiredEpoch, 1n, 'stays retired');
});

test('TR-S9-3: the same node can still register a schedule for a different effective epoch', { skip }, async () => {
  const w = await settleWorld({ advanceEpoch: false });   // registry at epoch 0 (schedule effective at 1)
  const node = w.record.nodeId;
  await register(w, node, b32(0x60), w.operator.pk, 7n);
  const sid = w.tr.ledger()._activeScheduleByNode.lookup(node);
  assert.notEqual(hex(sid), hex(w.scheduleId));
  assert.equal(w.tr.ledger()._registeredSchedules.lookup(sid).effectiveEpoch, 7n);
  assert.equal(w.tr.ledger()._registeredSchedules.lookup(w.scheduleId).retiredEpoch, 0n, 'first schedule untouched');
});
