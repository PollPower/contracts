// Review 2026-11-29 (#3, Garrett: option 1): the escrow solvency guard added
// attestedOutstandingEbt (EBT) to amount x rate (KES), mixing units. And the
// running total was keyed on the whole attestation, so two attestations
// sharing an epoch each started with fresh headroom.
//
// Ultrareview 2026-12-01 (#4): a running total per epoch still did not hold
// across overlapping attestations. An older epoch stays usable until a newer
// one is first used, so KES redemptions landing under E1 after E2's snapshot
// were counted neither in E2's snapshot nor in E2's fresh total.
//
// Fix (no attestor change):
//   * trustFloat >= attestedOutstandingEbt x kesRate (SOLVENCY_GUARD_FAILED):
//     the coins being redeemed are already part of what was outstanding at
//     attestation time, so nothing is added on top;
//   * ONE running total across epochs (_escrowRedeemedTotal), and
//     total + amount <= attestedOutstandingEbt (ESCROW_OUTSTANDING_EXCEEDED);
//   * the total restarts at 0 only when a newer epoch is first used AND that
//     epoch is provably after every KES redemption counted so far:
//     attestationEpoch >= _escrowLastRedeemAt + TIME_SKEW, where
//     _escrowLastRedeemAt is the latest redemption stamp (a redemption stamped
//     t lands before block time t + TIME_SKEW). Otherwise the total carries
//     forward (counting some redemptions twice: safe, never short).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32 } from '../parity/harness.mjs';
import { settleWorld } from './settle-world.mjs';
import { signOwnerAction } from './owner-signer.mjs';
import { signMessage } from './machine-signer.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const NOW = 2_000_000n;
const RATE = 2n;   // KES per EBT
const SKEW = 3600n; // TIME_SKEW()
const TP = { scheduleId: b32(0x31), classPath: b32(0x32), epoch: 1n, fiatValueAtMint: 2n };
const signEsc = (w, a) => signMessage(w.ebtMod.pureCircuits.escrowMessage(w.ebt.addressBytes, a.float, a.outstanding, a.epoch), w.keys.escrow.sk);
const redeemKes = (w, a, amount, stamp = NOW) => w.ebt.call('redeem',
  amount, b32(0x51), b32(0x52), 0n, TP, a.float, a.outstanding, a.epoch, signEsc(w, a), stamp);
const total = (w) => w.ebt.ledger()._escrowRedeemedTotal;

async function funded() {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  // 1000 EBT of supply through a council-approved reissue (as timestamps.test.mjs).
  const P = w.ebtMod.pureCircuits;
  const RE = [b32(0x41), { bytes: b32(0x42) }, 1000n, 1n, b32(0x43), TP, NOW];
  await w.approve(P.councilReissueHash(w.ebt.addressBytes, ...RE));
  const args = [...RE, NOW];
  const coSig = signMessage(P.reissueMessage(w.ebt.addressBytes, RE[0], RE[1], RE[2], 0n), w.keys.hat.sk);
  await w.ebt.call('manualReissue', ...args, coSig, signOwnerAction(w.ebtMod, w.ebt, 'manualReissue', args, { sk: w.keys.owner.sk }));
  await w.setKesRate(RATE, NOW);
  return w;
}

test('EU-1 (negative): the float must cover the outstanding EBT at the KES rate', { skip }, async () => {
  const w = await funded();
  // 1000 EBT outstanding at 2 KES = 2000 KES owed; the float is 1999.
  // Before: 1000 + 10 x 2 = 1020 <= 1999 passed.
  await assert.rejects(redeemKes(w, { float: 1999n, outstanding: 1000n, epoch: NOW }, 10n), /SOLVENCY_GUARD_FAILED/);
  assert.equal(w.ebt.ledger()._totalRedeemed, 0n);
});

test('EU-2: a float that covers outstanding x rate redeems', { skip }, async () => {
  const w = await funded();
  await redeemKes(w, { float: 2000n, outstanding: 1000n, epoch: NOW }, 10n);
  assert.equal(w.ebt.ledger()._totalRedeemed, 10n);
  assert.equal(total(w), 10n, 'running total in EBT');
  assert.equal(w.ebt.ledger()._escrowLastRedeemAt, NOW);
});

test('EU-3 (negative): one epoch never redeems more EBT than it attested outstanding', { skip }, async () => {
  const w = await funded();
  const a = { float: 1_000_000n, outstanding: 30n, epoch: NOW };
  await redeemKes(w, a, 20n);
  // Before: the float alone (30 + 40 <= 1e6) passed.
  await assert.rejects(redeemKes(w, a, 20n), /ESCROW_OUTSTANDING_EXCEEDED/);
  await redeemKes(w, a, 10n);                      // 20 + 10 = 30: exactly the outstanding
  assert.equal(total(w), 30n);
  await assert.rejects(redeemKes(w, a, 1n), /ESCROW_OUTSTANDING_EXCEEDED/);
});

test('EU-4 (negative): two attestations sharing an epoch share one running total', { skip }, async () => {
  const w = await funded();
  const a = { float: 1_000_000n, outstanding: 30n, epoch: NOW };
  const b = { float: 2_000_000n, outstanding: 30n, epoch: NOW };   // same epoch, other float
  await redeemKes(w, a, 20n);
  // Before: b had its own key and started from 0.
  await assert.rejects(redeemKes(w, b, 20n), /ESCROW_OUTSTANDING_EXCEEDED/);
  await redeemKes(w, b, 10n);
  assert.equal(total(w), 30n);
});

test('EU-5: a newer epoch within TIME_SKEW of the last redemption carries the total forward', { skip }, async () => {
  const w = await funded();
  await redeemKes(w, { float: 1_000_000n, outstanding: 30n, epoch: NOW }, 30n);
  w.ebt.setTime(NOW + 60n);
  // The redemption stamped NOW may land as late as NOW + SKEW, after this
  // snapshot was taken: its 30 still count against the new outstanding.
  const b = { float: 1_000_000n, outstanding: 970n, epoch: NOW + 60n };
  await assert.rejects(redeemKes(w, b, 941n, NOW + 60n), /ESCROW_OUTSTANDING_EXCEEDED/);
  await redeemKes(w, b, 940n, NOW + 60n);
  const L = w.ebt.ledger();
  assert.equal(L._escrowRedeemedTotal, 970n);
  assert.equal(L._latestEscrowEpoch, NOW + 60n);
  assert.equal(L._totalRedeemed, 970n);
});

test('EU-6: a kWh redemption needs no attestation and does not touch the running total', { skip }, async () => {
  const w = await funded();
  const a = { float: 0n, outstanding: 0n, epoch: 0n };
  await w.ebt.call('redeem', 5n, b32(0x51), b32(0x52), 1n, TP, a.float, a.outstanding, a.epoch, signEsc(w, a), NOW);
  assert.equal(total(w), 0n);
  assert.equal(w.ebt.ledger()._escrowLastRedeemAt, 0n);
});

// The reviewer's case: A1 (epoch E1) and A2 (E2, later) are both valid; nothing
// was redeemed between the two snapshots. Redemptions land under A1 after A2's
// snapshot was taken, then under A2. Before: A2's total started at 0, so up to
// another full outstanding was redeemed against a float sized for one.
test('EU-7 (negative): redemptions under an older epoch after a newer snapshot count against the newer one', { skip }, async () => {
  const w = await funded();
  const E1 = NOW, E2 = NOW + 60n;
  const a1 = { float: 600n, outstanding: 300n, epoch: E1 };
  const a2 = { float: 600n, outstanding: 300n, epoch: E2 };   // same outstanding: nothing redeemed between
  w.ebt.setTime(E2 + 5n);
  await redeemKes(w, a1, 300n, E2 + 5n);   // lands after A2's snapshot, under E1
  assert.equal(total(w), 300n);
  await assert.rejects(redeemKes(w, a2, 1n, E2 + 5n), /ESCROW_OUTSTANDING_EXCEEDED/);
  assert.equal(w.ebt.ledger()._totalRedeemed, 300n);
});

test('EU-8: a snapshot at least TIME_SKEW after the last redemption restarts the total', { skip }, async () => {
  const w = await funded();
  await redeemKes(w, { float: 600n, outstanding: 300n, epoch: NOW }, 300n);
  // One second short: still carried.
  w.ebt.setTime(NOW + SKEW - 1n);
  const early = { float: 1400n, outstanding: 700n, epoch: NOW + SKEW - 1n };
  await assert.rejects(redeemKes(w, early, 401n, NOW + SKEW - 1n), /ESCROW_OUTSTANDING_EXCEEDED/);
  // At the boundary: every redemption counted so far landed before the
  // snapshot, which reports the 700 still outstanding. Fresh total.
  const w2 = await funded();
  await redeemKes(w2, { float: 600n, outstanding: 300n, epoch: NOW }, 300n);
  w2.ebt.setTime(NOW + SKEW);
  const clean = { float: 1400n, outstanding: 700n, epoch: NOW + SKEW };
  await redeemKes(w2, clean, 700n, NOW + SKEW);
  assert.equal(total(w2), 700n);
  assert.equal(w2.ebt.ledger()._totalRedeemed, 1000n);
  // Further redemptions against the same epoch accumulate as usual.
  await assert.rejects(redeemKes(w2, clean, 1n, NOW + SKEW), /ESCROW_OUTSTANDING_EXCEEDED/);
});

test('EU-9 (negative): the reset reference is the latest redemption stamp, not the last one to land', { skip }, async () => {
  const w = await funded();
  const a = { float: 600n, outstanding: 300n, epoch: NOW };
  w.ebt.setTime(NOW + 100n);
  await redeemKes(w, a, 100n, NOW + 100n);
  await redeemKes(w, a, 100n, NOW);         // stamped earlier, lands later
  assert.equal(w.ebt.ledger()._escrowLastRedeemAt, NOW + 100n);
  // NOW + SKEW is clear of the second stamp but not of the first (which may
  // land up to NOW + 100 + SKEW): carried.
  w.ebt.setTime(NOW + SKEW);
  const b = { float: 600n, outstanding: 300n, epoch: NOW + SKEW };
  await assert.rejects(redeemKes(w, b, 101n, NOW + SKEW), /ESCROW_OUTSTANDING_EXCEEDED/);
  await redeemKes(w, b, 100n, NOW + SKEW);
  assert.equal(total(w), 300n);
});

test('EU-10: an epoch already in use never restarts the total, however late', { skip }, async () => {
  const w = await funded();
  const a = { float: 600n, outstanding: 300n, epoch: NOW };
  await redeemKes(w, a, 200n, NOW);
  w.ebt.setTime(NOW + SKEW - 1n);           // a still fresh (tolerance 3600)
  await assert.rejects(redeemKes(w, a, 101n, NOW + SKEW - 1n), /ESCROW_OUTSTANDING_EXCEEDED/);
  await redeemKes(w, a, 100n, NOW + SKEW - 1n);
  assert.equal(total(w), 300n);
});
