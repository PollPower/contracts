// T16 — lane mirror staleness (v2 brief T16, I-14-B). Ultrareview #4
// (Garrett 2026-11-29): freshness is per lane and exact. settle asks the
// registry (settleView) for each enumerated lane's last change and requires
// the mirror to be at it; unrelated registry activity no longer matters (the
// old rule compared every lane with a 64-entry window of the registry-wide head).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildScenario, buildSettleArgs, assertReverts, doAdvanceEpoch, doRetireLane } from '../lib.mjs';

test('T16 a lane changed in the registry but not re-mirrored -> LANE_MIRROR_STALE', () => {
  const sc = buildScenario();
  const l = sc.lanes[0];
  doRetireLane(sc.fx, { scheduleId: sc.scheduleId, leviedBy: l.leviedBy, laneKindByte: l.laneKindByte, currentTime: 1_700_000n });
  sc.ebt.syncRegistryRoot();
  assertReverts(() => sc.ebt.settle(buildSettleArgs(sc)), 'LANE_MIRROR_STALE');
  assert.equal(sc.ebt.settlementCount, 0n);
});

test('T16b unrelated registry activity (100 epoch advances) does not make lanes stale', () => {
  const sc = buildScenario();
  for (let i = 0; i < 100; i++) doAdvanceEpoch(sc.fx, 1_600_000n + BigInt(i), sc.refRate);
  sc.ebt.syncRegistryRoot();
  sc.ebt.settle(buildSettleArgs(sc));
  assert.equal(sc.ebt.settlementCount, 1n);
});
