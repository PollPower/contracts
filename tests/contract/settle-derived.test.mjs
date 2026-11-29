// Ultrareview #6(a), #7, #4, #5 (Garrett 2026-11-29). Before: settle took
// scheduleId, classPath, epoch and fiatValueAtMint from the submitter (#6),
// the epoch was free (#7), a lane's mirror only had to be within 64 entries of
// the registry-wide head (#4), and the keeper's lanes only had to sum to the
// class total recorded at the last retune, so a lane registered later could be
// left out (#5). All four were shown accepted on the pre-fix build.
//
// Fix: no tariff input. The schedule and class are the chip's council binding
// (registerChip), the rate is the class's mirrored rate, and one witness-free
// cross-contract call (TariffRegistry.settleView) returns the registry's
// current epoch, the schedule's liveness at it, the schedule's live lane total
// and each lane's last change; each mirrored lane must be at that change
// exactly (LANE_MIRROR_STALE) and the enumerated lanes must be all of the
// schedule's live lanes (LANE_TOTAL_MISMATCH).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BUILD, buildExists, b32, runtimePersistentHash, padTag } from '../parity/harness.mjs';
import { settleWorld, SPLIT, CLASS, T0, laneKeyOf, le32 } from './settle-world.mjs';
import { signSettle, chipHwId, sessionFrom16, newChipKey } from './hat-signer.mjs';
import { planSettleArgs } from '../../tooling/settle/settle-plan.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;

// A class with a 300-bps statutory share (one lane).
const SPLIT_L = { producerShareBps: 5700n, ldShareBps: 1000n, opsShareBps: 2000n, daoShareBps: 500n, operatorMarginBps: 500n, statutoryTotalBps: 300n };
const laneFor = (w, o = {}) => ({
  scheduleId: w.scheduleId, laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n, remitAddress: b32(0x72),
  basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: 2n, remittanceMode: 1n, ...o,
});
let n = 0;
/** A planned settle (lanes chosen from EBT's own mirrors, as pp-settle-service does). */
function planned(w, amount = 10_000n) {
  n++;
  const f = {
    sessionID: sessionFrom16(new Uint8Array(16).fill(0x10 + (n % 100))), amount, producerKey: b32(0x63),
    producerAddr: { bytes: b32(0x64) }, meterKeyHash: b32(0x65), chipHwId: chipHwId(w.keys.chip),
    chipSessionUwh: amount * 1000n + 1n, chipUptimeMs: 90_000n + BigInt(n), chipNonce: 11_000n + BigInt(n),
  };
  const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  return planSettleArgs({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: w.tr.ledger()._currentEpoch, currentTime: T0 });
}
const lastSettle = (w) => w.ebt.ledger()._settleLog.lookup(w.ebt.ledger().settlementCount - 1n);
/** A world whose class carries one 300-bps lane, registered + mirrored at epoch 1, live from epoch 2. */
async function laneWorld() {
  const w = await settleWorld({ split: SPLIT_L });
  const lane = laneFor(w);
  await w.addLiveLane(lane, SPLIT_L);   // registered, mirrored, live at epoch 2, class retuned to 300
  return { w, lane };
}

// ------------------------------------------------------------------ #6(a)
test('SD-6-1: settle has no schedule / class / epoch / fiatValueAtMint input', { skip }, () => {
  const info = JSON.parse(fs.readFileSync(path.join(BUILD, 'ebt-v8', 'compiler', 'contract-info.json'), 'utf8'));
  const names = info.circuits.find((c) => c.name === 'settle').arguments.map((a) => a.name);
  for (const x of ['scheduleId', 'classPath', 'epoch', 'fiatValueAtMint']) assert.ok(!names.includes(x), x);
  assert.equal(names.length, 25);
});

test('SD-6-2: the settle record carries the chip\'s schedule and class, the registry epoch and the mirrored rate', { skip }, async () => {
  const w = await settleWorld();
  await w.settle(10_000n);
  const e = lastSettle(w);
  assert.deepEqual(e.scheduleId, w.scheduleId);
  assert.deepEqual(e.classPath, CLASS);
  assert.equal(e.epoch, 1n, 'the registry is at epoch 1');
  assert.equal(e.fiatValueAtMint, 100n, 'the class rate retuned to 100');
});

test('SD-6-3 (negative): a chip bound to a class EBT has not mirrored cannot settle', { skip }, async () => {
  const w = await settleWorld({ registerChip: false });
  await w.registerChip(w.keys.chip, { classPath: b32(0xc2) });
  await assert.rejects(w.settle(10_000n), /CLASS_NOT_LIVE/);
});

test('SD-6-4 (negative): a chip bound to another schedule settles under that schedule only', { skip }, async () => {
  const w = await settleWorld({ registerChip: false });
  await w.registerChip(w.keys.chip, { scheduleId: b32(0x99) });   // a schedule the registry does not have
  // The class key is per schedule, so EBT has no class (CLASS_NOT_LIVE) for it either way.
  await assert.rejects(w.settle(10_000n), /CLASS_NOT_LIVE|SCHEDULE_NOT_LIVE/);
});

// --------------------------------------------------------------------- #7
test('SD-7-1: the recorded epoch follows the registry\'s epoch', { skip }, async () => {
  const w = await settleWorld();
  await w.advanceEpoch();
  w.syncTree();
  await w.sync();
  await w.settle(10_000n);
  assert.equal(lastSettle(w).epoch, 2n);
});

test('SD-7-2 (negative): no settle before the schedule\'s effective epoch', { skip }, async () => {
  const w = await settleWorld({ advanceEpoch: false });        // registry at 0, schedule effective at 1
  assert.equal(w.ebt.ledger()._scheduleLiveMirror.lookup(w.scheduleId), true, 'the old mirror says live');
  await assert.rejects(w.settle(10_000n), /SCHEDULE_NOT_LIVE/);
});

test('SD-7-3 (negative): a schedule retired in the registry stops settling without any re-mirror', { skip }, async () => {
  const w = await settleWorld();
  await w.approve(runtimePersistentHash([padTag('pp:tariff:v1:retireSchedule'), w.tr.addressBytes, w.scheduleId, le32(1)]));
  await w.tr.call('retireSchedule', w.scheduleId, T0);
  assert.equal(w.ebt.ledger()._scheduleLiveMirror.lookup(w.scheduleId), true, 'mirror not updated');
  await assert.rejects(w.settle(10_000n), /SCHEDULE_NOT_LIVE/);
});

// --------------------------------------------------------------------- #4
test('SD-4-1: a lane end to end: chip registration, mirrors, live view; settle pays the lane', { skip }, async () => {
  const { w } = await laneWorld();
  const args = planned(w);
  assert.deepEqual(args[15], [300n, 0n, 0n, 0n], '3% of 10000 in slot 0');
  const before = w.ebt.ledger()._totalSupply;
  await w.ebt.call('settle', ...args);
  assert.equal(w.ebt.ledger()._totalSupply - before, 10_000n);
  assert.equal(lastSettle(w).epoch, 2n);
});

test('SD-4-2 (negative): a lane whose mirror is one change behind is refused (LANE_MIRROR_STALE)', { skip }, async () => {
  const { w, lane } = await laneWorld();
  const args = planned(w);                 // planned while the mirror is current
  await w.retireLane(lane);                // one registry change to this lane, not re-mirrored
  await assert.rejects(w.ebt.call('settle', ...args), /LANE_MIRROR_STALE/);
  // The settle path's planner refuses it too, before submitting.
  assert.throws(() => planSettleArgs({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), registryLedger: w.tr.ledger(),
    fields: {}, chip: { chipPubkey: w.keys.chip.pk }, currentTime: T0 }), /LANE_MIRROR_/);
});

test('SD-4-3: unrelated registry activity does not make a lane stale (no registry-wide window)', { skip }, async () => {
  const { w } = await laneWorld();
  // 70 retunes of ANOTHER class: more than the old 64-entry tolerance.
  const OTHER = b32(0xc3);
  const P = w.trMod.pureCircuits;
  for (let k = 1; k <= 70; k++) {
    const t = T0 + 100n * BigInt(k);
    w.tr.setTime(t);
    // (nonce k + 1: the class retune in laneWorld used nonce 1 of this epoch; the
    // other class carries the live 300-bps lane too, as retuneClass requires.)
    const auth = P.retuneAuthHash(w.tr.addressBytes, w.scheduleId, OTHER, SPLIT_L, 100n, w.tr.ledger()._currentEpoch, BigInt(k + 1), t);
    await w.tr.call('retuneClass', w.scheduleId, OTHER, SPLIT_L, 100n, w.operator.pk,
      (await import('./machine-signer.mjs')).signMessage(P.signerMessage(auth), w.operator.sk), BigInt(k + 1), t,
      { quotient: 20n, remainder: 0n }, { quotient: 20n, remainder: 0n });
  }
  w.syncTree();
  await w.sync();
  await w.ebt.call('settle', ...planned(w));
});

// --------------------------------------------------------------------- #5
test('SD-5-1 (negative): a live lane cannot be left out (LANE_TOTAL_MISMATCH)', { skip }, async () => {
  const w = await settleWorld();                 // class statutory total 0 (retuned before the lane)
  await w.registerLane(laneFor(w));              // never mirrored by the keeper
  await w.advanceEpoch();                        // the lane is live
  w.syncTree();
  await w.sync();
  // The keeper's lanes (none) match the stale class total (0), but not the schedule's live lanes (300).
  await assert.rejects(w.settle(10_000n), /LANE_TOTAL_MISMATCH/);
});

test('SD-5-2: a lane registered for a future epoch does not block settles before it', { skip }, async () => {
  const w = await settleWorld();
  await w.registerLane(laneFor(w));              // effective at 2; registry at 1
  await w.settle(10_000n);
  const v = await w.tr.call('settleView', w.scheduleId, CLASS, b32(0), b32(0), b32(0), b32(0));
  assert.equal(v.laneTotalBps, 0n, 'pending, not live yet');
});

test('SD-5-3: settleView reports the epoch, liveness, live lane total and each lane\'s last change', { skip }, async () => {
  const { w, lane } = await laneWorld();
  const k = laneKeyOf(lane.scheduleId, lane.leviedBy, lane.laneKindByte);
  const v = await w.tr.call('settleView', w.scheduleId, CLASS, k, b32(0), b32(0), b32(0));
  assert.equal(v.epoch, 2n);
  assert.equal(v.scheduleLive, true);
  assert.equal(v.laneTotalBps, 300n);
  assert.equal(v.seq0, w.tr.ledger()._laneLastSeq.lookup(k));
  assert.equal(v.seq1, 0n);
  await w.retireLane(lane);
  const v2 = await w.tr.call('settleView', w.scheduleId, CLASS, k, b32(0), b32(0), b32(0));
  assert.equal(v2.laneTotalBps, 0n, 'a retired lane leaves the total at once');
  assert.ok(v2.seq0 > v.seq0);
});

test('SD-5-4 (negative): one pending effective epoch per schedule at a time', { skip }, async () => {
  const w = await settleWorld();
  await w.registerLane(laneFor(w));                                            // pending for epoch 2
  await assert.rejects(w.registerLane(laneFor(w, { leviedBy: b32(0x81), effectiveEpoch: 3n })), /LANE_PENDING_EPOCH_CONFLICT/);
  await w.registerLane(laneFor(w, { leviedBy: b32(0x81) }));                   // same epoch 2: fine
  await w.advanceEpoch();
  await w.registerLane(laneFor(w, { leviedBy: b32(0x91), effectiveEpoch: 3n })); // epoch 2 is live now: fine
  const v = await w.tr.call('settleView', w.scheduleId, CLASS, b32(0), b32(0), b32(0), b32(0));
  assert.equal(v.laneTotalBps, 600n);
});

test('SD-6-5 (negative): a revoked chip cannot settle, whatever it is bound to', { skip }, async () => {
  const w = await settleWorld();
  await w.revokeChip(w.keys.chip);
  await assert.rejects(w.settle(10_000n), /CHIP_REVOKED/);
  void newChipKey;
});
