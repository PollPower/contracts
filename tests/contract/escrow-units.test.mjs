// Review 2026-11-29 (#3, Garrett: option 1): the escrow solvency guard added
// attestedOutstandingEbt (EBT) to amount x rate (KES), mixing units. And the
// running total was keyed on the whole attestation, so two attestations
// sharing an epoch each started with fresh headroom.
//
// Fix (no attestor change):
//   * trustFloat >= attestedOutstandingEbt x kesRate (SOLVENCY_GUARD_FAILED):
//     the coins being redeemed are already part of what was outstanding at
//     attestation time, so nothing is added on top;
//   * redeemedSoFar + amount <= attestedOutstandingEbt, in EBT
//     (ESCROW_OUTSTANDING_EXCEEDED);
//   * the running total is keyed on attestationEpoch alone
//     (_escrowRedeemedByEpoch), shared by every attestation of that epoch.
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
const TP = { scheduleId: b32(0x31), classPath: b32(0x32), epoch: 1n, fiatValueAtMint: 2n };
const signEsc = (w, a) => signMessage(w.ebtMod.pureCircuits.escrowMessage(w.ebt.addressBytes, a.float, a.outstanding, a.epoch), w.keys.escrow.sk);
const redeemKes = (w, a, amount) => w.ebt.call('redeem',
  amount, b32(0x51), b32(0x52), 0n, TP, a.float, a.outstanding, a.epoch, signEsc(w, a), NOW);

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
  assert.equal(w.ebt.ledger()._escrowRedeemedByEpoch.lookup(NOW), 10n, 'running total in EBT');
});

test('EU-3 (negative): one epoch never redeems more EBT than it attested outstanding', { skip }, async () => {
  const w = await funded();
  const a = { float: 1_000_000n, outstanding: 30n, epoch: NOW };
  await redeemKes(w, a, 20n);
  // Before: the float alone (30 + 40 <= 1e6) passed.
  await assert.rejects(redeemKes(w, a, 20n), /ESCROW_OUTSTANDING_EXCEEDED/);
  await redeemKes(w, a, 10n);                      // 20 + 10 = 30: exactly the outstanding
  assert.equal(w.ebt.ledger()._escrowRedeemedByEpoch.lookup(NOW), 30n);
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
  assert.equal(w.ebt.ledger()._escrowRedeemedByEpoch.lookup(NOW), 30n);
});

test('EU-5: a newer epoch starts from its own attested outstanding', { skip }, async () => {
  const w = await funded();
  await redeemKes(w, { float: 1_000_000n, outstanding: 30n, epoch: NOW }, 30n);
  w.ebt.setTime(NOW + 60n);
  // The attestor's next snapshot already excludes the 30 redeemed.
  const b = { float: 1_000_000n, outstanding: 970n, epoch: NOW + 60n };
  await w.ebt.call('redeem', 40n, b32(0x51), b32(0x52), 0n, TP, b.float, b.outstanding, b.epoch, signEsc(w, b), NOW + 60n);
  const L = w.ebt.ledger();
  assert.equal(L._escrowRedeemedByEpoch.lookup(NOW + 60n), 40n);
  assert.equal(L._escrowRedeemedByEpoch.lookup(NOW), 30n);
  assert.equal(L._totalRedeemed, 70n);
});

test('EU-6: a kWh redemption needs no attestation and does not touch the running total', { skip }, async () => {
  const w = await funded();
  const a = { float: 0n, outstanding: 0n, epoch: 0n };
  await w.ebt.call('redeem', 5n, b32(0x51), b32(0x52), 1n, TP, a.float, a.outstanding, a.epoch, signEsc(w, a), NOW);
  assert.equal(w.ebt.ledger()._escrowRedeemedByEpoch.size(), 0n);
});
