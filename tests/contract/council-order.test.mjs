// Review finding (2026-11-29): council-gated setters accepted any approved
// currentTime that is not in the future, so an older approved-but-unexecuted
// action could run AFTER a newer one: the KES rate reverts to the older value,
// a chip is rebound to an older binding, or a revoked chip is reactivated.
//
// Fix: each setting stores the proposal time of the change last applied
// (_kesRateSetAt; ChipRecord.setAt per chip) and refuses currentTime <= it
// (COUNCIL_ACTION_OUT_OF_ORDER).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32 } from '../parity/harness.mjs';
import { settleWorld, T0 } from './settle-world.mjs';
import { chipHwId } from './hat-signer.mjs';
import { newMachineKey } from './machine-signer.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const OOO = /COUNCIL_ACTION_OUT_OF_ORDER/;
const T1 = T0 + 1000n, T2 = T0 + 2000n;

// ----------------------------------------------------------------- KES rate
test('CO-1 (negative): an older approved KES rate cannot run after a newer one', { skip }, async () => {
  const w = await settleWorld();
  const P = w.ebtMod.pureCircuits;
  await w.approve(P.councilKesRateHash(w.ebt.addressBytes, 5n, T1));   // older proposal
  await w.approve(P.councilKesRateHash(w.ebt.addressBytes, 7n, T2));   // newer proposal
  await w.ebt.call('setKesRedemptionRate', 7n, T2);
  await assert.rejects(w.ebt.call('setKesRedemptionRate', 5n, T1), OOO);
  assert.equal(w.ebt.ledger()._kesRedemptionRate, 7n);
  assert.equal(w.ebt.ledger()._kesRateSetAt, T2);
});

test('CO-2: rate changes applied in proposal order go through', { skip }, async () => {
  const w = await settleWorld();
  await w.setKesRate(5n, T1);
  await w.setKesRate(7n, T2);
  assert.equal(w.ebt.ledger()._kesRedemptionRate, 7n);
});

// -------------------------------------------------------------------- chips
const chipArgs = (w, binding, t) => [w.keys.chip.pk, chipHwId(w.keys.chip), b32(0x65), b32(0x63),
  { bytes: binding.payout }, w.scheduleId, binding.classPath ?? b32(0xc1), t];
async function approveRegister(w, binding, t) {
  await w.approve(w.ebtMod.pureCircuits.councilChipHash(w.ebt.addressBytes, 1n, ...chipArgs(w, binding, t)));
}
async function approveRevoke(w, t) {
  const z = b32(0);
  await w.approve(w.ebtMod.pureCircuits.councilChipHash(w.ebt.addressBytes, 2n, w.keys.chip.pk, z, z, z, { bytes: z }, z, z, t));
}

test('CO-3 (negative): an older approved chip binding cannot replace a newer one', { skip }, async () => {
  const w = await settleWorld({ registerChip: false });
  const A = { payout: b32(0x64) }, B = { payout: b32(0x99) };
  await approveRegister(w, A, T1);
  await approveRegister(w, B, T2);
  await w.ebt.call('registerChip', ...chipArgs(w, B, T2));
  await assert.rejects(w.ebt.call('registerChip', ...chipArgs(w, A, T1)), OOO);
  const rec = w.ebt.ledger()._chips.lookup(w.keys.chip.pk);
  assert.deepEqual(rec.producerAddr, B.payout);
  assert.equal(rec.setAt, T2);
});

test('CO-4 (negative): an older approved registration cannot reactivate a chip revoked later', { skip }, async () => {
  const w = await settleWorld({ registerChip: false });
  const A = { payout: b32(0x64) };
  await approveRegister(w, A, T0 + 10n);      // first registration
  await w.ebt.call('registerChip', ...chipArgs(w, A, T0 + 10n));
  await approveRegister(w, A, T1);            // a re-registration, approved but not run
  await approveRevoke(w, T2);                 // then revoked
  await w.ebt.call('revokeChip', w.keys.chip.pk, T2);
  await assert.rejects(w.ebt.call('registerChip', ...chipArgs(w, A, T1)), OOO);
  assert.equal(w.ebt.ledger()._chips.lookup(w.keys.chip.pk).active, false);
});

test('CO-5 (negative): an older approved revocation cannot undo a newer registration', { skip }, async () => {
  const w = await settleWorld({ registerChip: false });
  const A = { payout: b32(0x64) };
  await approveRegister(w, A, T0 + 10n);
  await w.ebt.call('registerChip', ...chipArgs(w, A, T0 + 10n));
  await approveRevoke(w, T1);                 // approved, not run
  await approveRegister(w, A, T2);            // newer re-registration runs first
  await w.ebt.call('registerChip', ...chipArgs(w, A, T2));
  await assert.rejects(w.ebt.call('revokeChip', w.keys.chip.pk, T1), OOO);
  assert.equal(w.ebt.ledger()._chips.lookup(w.keys.chip.pk).active, true);
});

test('CO-6: register, revoke, re-register in proposal order go through', { skip }, async () => {
  const w = await settleWorld({ registerChip: false });
  const A = { payout: b32(0x64) };
  await approveRegister(w, A, T0 + 10n);
  await w.ebt.call('registerChip', ...chipArgs(w, A, T0 + 10n));
  await approveRevoke(w, T1);
  await w.ebt.call('revokeChip', w.keys.chip.pk, T1);
  await approveRegister(w, A, T2);
  await w.ebt.call('registerChip', ...chipArgs(w, A, T2));
  assert.equal(w.ebt.ledger()._chips.lookup(w.keys.chip.pk).active, true);
});

// ---------------------------------------------------------- escrow attestor
// Review 2026-11-29 (#2): execMultisigOp op 4 (setEscrowAttestor) stores the
// proposal time of the rotation last applied (_escrowAttestorSetAt).
async function approveAttestor(w, pk, t) {
  await w.approve(w.ebtMod.pureCircuits.councilActionHash(w.ebt.addressBytes, 4n, { bytes: b32(0) }, pk, t));
}
const rotate = (w, pk, t) => w.ebt.call('execMultisigOp', 4n, { bytes: b32(0) }, pk, t);

test('CO-7 (negative): an older approved attestor rotation cannot run after a newer one', { skip }, async () => {
  const w = await settleWorld();
  const A = newMachineKey().pk, B = newMachineKey().pk;
  await approveAttestor(w, A, T1);            // older proposal
  await approveAttestor(w, B, T2);            // newer proposal
  await rotate(w, B, T2);
  await assert.rejects(rotate(w, A, T1), OOO);
  const L = w.ebt.ledger();
  assert.deepEqual(L._escrowAttestorPubkey, B);
  assert.equal(L._escrowAttestorSetAt, T2);
});

test('CO-8: attestor rotations applied in proposal order go through', { skip }, async () => {
  const w = await settleWorld();
  const A = newMachineKey().pk, B = newMachineKey().pk;
  await approveAttestor(w, A, T1);
  await rotate(w, A, T1);
  await approveAttestor(w, B, T2);
  await rotate(w, B, T2);
  assert.deepEqual(w.ebt.ledger()._escrowAttestorPubkey, B);
});
