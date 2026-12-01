// T09 — escrow solvency guard boundary (v2 brief T9, I-14-F). A KES redemption
// succeeds when the attested trust float exactly covers outstanding EBT x the KES
// rate (review 2026-11-29), and fails SOLVENCY_GUARD_FAILED one unit short.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildScenario, buildSettleArgs, makeEscrowAttestation,
  REDEMPTION_KES, assertReverts, nonZero32,
} from '../lib.mjs';

function redeemKes(sc, tariffPath, att) {
  const attestationSig = makeEscrowAttestation(sc.escrowKey, att);
  sc.ebt.redeem({
    amount: 100n, redeemer: nonZero32(0x61), payoutRef: nonZero32(0x62),
    redemptionKind: REDEMPTION_KES, tariffPath, ...att, attestationSig,
    currentTime: 2_000_000n,
  });
}

test('T09 solvency guard: exact float passes, one short fails', () => {
  const base = { attestedOutstandingEbt: 100n, attestationEpoch: 2_000_000n };

  // Exactly covering -> passes.
  {
    const sc = buildScenario();
    sc.ebt.settle(buildSettleArgs(sc));
    sc.ebt.setKesRedemptionRate({ rate: 100n });
    const tariffPath = { scheduleId: sc.scheduleId, classPath: sc.classPath, epoch: 2n, fiatValueAtMint: 100n };
    redeemKes(sc, tariffPath, { ...base, attestedTrustFloat: 10000n });
    assert.equal(sc.ebt._redemptionCount, 1n);
  }

  // One satoshi short -> SOLVENCY_GUARD_FAILED.
  {
    const sc = buildScenario();
    sc.ebt.settle(buildSettleArgs(sc));
    sc.ebt.setKesRedemptionRate({ rate: 100n });
    const tariffPath = { scheduleId: sc.scheduleId, classPath: sc.classPath, epoch: 2n, fiatValueAtMint: 100n };
    assertReverts(
      () => redeemKes(sc, tariffPath, { ...base, attestedTrustFloat: 9999n }),
      'SOLVENCY_GUARD_FAILED',
    );
    assert.equal(sc.ebt._redemptionCount, 0n);
  }
});

// Ultrareview #2: the council rate prices the obligation, not the caller's claim.
test('T09b KES obligation uses the council rate, not fiatValueAtMint', () => {
  const sc = buildScenario();
  sc.ebt.settle(buildSettleArgs(sc));
  sc.ebt.setKesRedemptionRate({ rate: 100n });
  const cheap = { scheduleId: sc.scheduleId, classPath: sc.classPath, epoch: 2n, fiatValueAtMint: 1n };
  assertReverts(
    () => redeemKes(sc, cheap, { attestedOutstandingEbt: 100n, attestationEpoch: 2_000_000n, attestedTrustFloat: 9999n }),
    'SOLVENCY_GUARD_FAILED',
  );
});

test('T09c no KES redemption before a rate is set', () => {
  const sc = buildScenario();
  sc.ebt.settle(buildSettleArgs(sc));
  const tp = { scheduleId: sc.scheduleId, classPath: sc.classPath, epoch: 2n, fiatValueAtMint: 100n };
  assertReverts(
    () => redeemKes(sc, tp, { attestedOutstandingEbt: 100n, attestationEpoch: 2_000_000n, attestedTrustFloat: 10n ** 9n }),
    'KES_RATE_NOT_SET',
  );
});

test('T09d an attestation older than one already used is refused', () => {
  const sc = buildScenario();
  sc.ebt.settle(buildSettleArgs(sc));
  sc.ebt.setKesRedemptionRate({ rate: 1n });
  const tp = { scheduleId: sc.scheduleId, classPath: sc.classPath, epoch: 2n, fiatValueAtMint: 100n };
  const newer = { attestedOutstandingEbt: 100n, attestationEpoch: 2_000_000n, attestedTrustFloat: 10n ** 9n };
  const older = { ...newer, attestationEpoch: 1_999_990n };
  redeemKes(sc, tp, newer);
  assertReverts(() => redeemKes(sc, tp, older), 'ESCROW_ATTESTATION_SUPERSEDED');
});

// Review 2026-11-29 (#1), ultrareview 2026-12-01 (#4): EBT redeemed since the
// last clean snapshot never exceeds the attested outstanding; attestations
// sharing an epoch share the total.
test('T09e one attestation epoch never redeems more EBT than it attested outstanding', () => {
  const sc = buildScenario();
  sc.ebt.settle(buildSettleArgs(sc));
  sc.ebt.setKesRedemptionRate({ rate: 1n });
  const tp = { scheduleId: sc.scheduleId, classPath: sc.classPath, epoch: 2n, fiatValueAtMint: 100n };
  const a = { attestedOutstandingEbt: 150n, attestationEpoch: 2_000_000n, attestedTrustFloat: 10n ** 9n };
  redeemKes(sc, tp, a);                                              // 100 of 150
  assertReverts(() => redeemKes(sc, tp, a), 'ESCROW_OUTSTANDING_EXCEEDED');
  const b = { ...a, attestedTrustFloat: 2n * 10n ** 9n };            // same epoch, other float
  assertReverts(() => redeemKes(sc, tp, b), 'ESCROW_OUTSTANDING_EXCEEDED');
  assert.equal(sc.ebt._escrowRedeemedTotal, 100n);
});

// Ultrareview 2026-12-01 (#4): the reviewer's overlap, on the model.
test('T09f redemptions under an older epoch after a newer snapshot count against it', () => {
  const sc = buildScenario();
  sc.ebt.settle(buildSettleArgs(sc));
  sc.ebt.setKesRedemptionRate({ rate: 1n });
  const tp = { scheduleId: sc.scheduleId, classPath: sc.classPath, epoch: 2n, fiatValueAtMint: 100n };
  const a1 = { attestedOutstandingEbt: 150n, attestationEpoch: 2_000_000n, attestedTrustFloat: 10n ** 9n, now: 2_000_065n };
  const a2 = { ...a1, attestationEpoch: 2_000_060n };
  redeemKes(sc, tp, a1);                                              // 100 under E1
  assertReverts(() => redeemKes(sc, tp, a2), 'ESCROW_OUTSTANDING_EXCEEDED');
  assert.equal(sc.ebt._escrowRedeemedTotal, 100n);
});
