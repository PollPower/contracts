// Review finding (2026-11-29, ultrareview #5 follow-up): retuneClass accepted
// any statutoryTotalBps that fit the 10000-bps sum, so a class could carry a
// statutory share no live lane backs (or miss one that is live); settle then
// refused every session for that class (LANE_SUM_MISMATCH /
// LANE_TOTAL_MISMATCH) with nothing at retune to say why.
//
// Fix: retuneClass requires newSplitBps.statutoryTotalBps to equal the
// schedule's live lane total (foldedLaneTotals(scheduleId).liveBps)
// (RETUNE_STATUTORY_MISMATCH). Lanes still pending (future effective epoch)
// do not count until their epoch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32 } from '../parity/harness.mjs';
import { settleWorld, SPLIT, T0 } from './settle-world.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const MISMATCH = /RETUNE_STATUTORY_MISMATCH/;
// 300 bps statutory: the producer share gives up 300.
const WITH_LANE = { ...SPLIT, producerShareBps: SPLIT.producerShareBps - 300n, statutoryTotalBps: 300n };
const laneFor = (w) => ({
  scheduleId: w.scheduleId, laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n, remitAddress: b32(0x72),
  basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: 2n, remittanceMode: 1n,
});

test('RS-1 (negative): a statutory share with no live lane behind it is refused at retune', { skip }, async () => {
  const w = await settleWorld();
  await assert.rejects(w.retune(WITH_LANE, 100n, 2n, T0 + 100n), MISMATCH);
});

test('RS-2 (negative): a lane still pending does not count yet', { skip }, async () => {
  const w = await settleWorld();
  await w.registerLane(laneFor(w));                    // effective at epoch 2; registry at 1
  await assert.rejects(w.retune(WITH_LANE, 100n, 2n, T0 + 100n), MISMATCH);
  await w.retune(SPLIT, 100n, 2n, T0 + 100n);          // 0 still matches
});

test('RS-3: once the lane is live, the class must carry exactly its share', { skip }, async () => {
  const w = await settleWorld();
  await w.registerLane(laneFor(w));
  await w.advanceEpoch();                              // the lane is live (300)
  await assert.rejects(w.retune(SPLIT, 100n, 1n, T0 + 100n), MISMATCH, 'leaving the live lane out');
  await w.retune(WITH_LANE, 100n, 1n, T0 + 100n);
  const L = w.tr.ledger();
  assert.equal([...L._classEntries].find(([, e]) => e.bps.statutoryTotalBps === 300n) !== undefined, true);
});
