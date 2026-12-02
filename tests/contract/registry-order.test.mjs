// Review 2026-11-29 (#3): TariffRegistry council setters ran approvals in any
// order within an epoch, so an older approved-but-unexecuted action could
// undo a newer one:
//   setValidator       - an older rotation puts the previous validator back;
//   setNationalContext - its approval did not bind the time at all, so the
//                        last one executed in the epoch won;
//   registerLane / retireLane - an older register re-registers a lane retired
//                        after it, an older retire retires a newer registration.
//
// Fix: each stores the proposal time of the change last applied
// (_validatorSetAt, _nationalContextSetAt, _laneSetAt per lane) and refuses
// currentTime <= it (COUNCIL_ACTION_OUT_OF_ORDER). setNationalContext's
// approval hash now binds currentTime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32, padTag, runtimePersistentHash } from '../parity/harness.mjs';
import { settleWorld, T0, le32, laneArgs, charterProof } from './settle-world.mjs';
import { newMachineKey } from './machine-signer.mjs';
import { registerLaneActionHash } from '../../tooling/tariff/lane.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const OOO = /COUNCIL_ACTION_OUT_OF_ORDER/;
// Proposal times before the registry's block time (T0), oldest first.
const TA = T0 - 400n, TB = T0 - 300n, TC = T0 - 200n, TD = T0 - 100n;

// --------------------------------------------------------------- validator
const approveValidator = (w, pk, t) =>
  w.approve(w.trMod.pureCircuits.setValidatorActionHash(w.tr.addressBytes, pk, w.tr.ledger()._currentEpoch, t));

test('RO-1 (negative): an older approved validator rotation cannot run after a newer one', { skip }, async () => {
  const w = await settleWorld();
  const A = newMachineKey().pk, B = newMachineKey().pk;
  await approveValidator(w, A, TA);
  await approveValidator(w, B, TB);
  await w.tr.call('setValidator', B, TB);
  await assert.rejects(w.tr.call('setValidator', A, TA), OOO);
  assert.deepEqual(w.tr.ledger()._validatorPk, B);
  assert.equal(w.tr.ledger()._validatorSetAt, TB);
});

test('RO-2: validator rotations in proposal order go through', { skip }, async () => {
  const w = await settleWorld();
  const A = newMachineKey().pk, B = newMachineKey().pk;
  await approveValidator(w, A, TA);
  await w.tr.call('setValidator', A, TA);
  await approveValidator(w, B, TB);
  await w.tr.call('setValidator', B, TB);
  assert.deepEqual(w.tr.ledger()._validatorPk, B);
});

// -------------------------------------------------------- national context
/** setNationalContext's approval: now binds currentTime (last element). */
const natHash = (w, [ld, ops, band], t) => runtimePersistentHash([
  padTag('pp:tariff:v1:setNationalContext'), w.tr.addressBytes, le32(w.tr.ledger()._currentEpoch),
  le32(ld), le32(ops), le32(band), le32(t)]);

test('RO-3 (negative): an older approved national context cannot run after a newer one', { skip }, async () => {
  const w = await settleWorld();
  const older = [300n, 2100n, 15n], newer = [400n, 2200n, 10n];
  await w.approve(natHash(w, older, TA));
  await w.approve(natHash(w, newer, TB));
  await w.tr.call('setNationalContext', ...newer, TB);
  await assert.rejects(w.tr.call('setNationalContext', ...older, TA), OOO);
  const L = w.tr.ledger();
  assert.equal(L._pendingLDFloorBps, 400n);
  assert.equal(L._nationalContextSetAt, TB);
});

test('RO-4 (negative): the approval binds the time, so it cannot be replayed at another time', { skip }, async () => {
  const w = await settleWorld();
  const ctx = [300n, 2100n, 15n];
  await w.approve(natHash(w, ctx, TA));
  await assert.rejects(w.tr.call('setNationalContext', ...ctx, TB), /FEDERATION_APPROVAL_INVALID/);
  await w.tr.call('setNationalContext', ...ctx, TA);
});

// ------------------------------------------------------------------- lanes
const laneFor = (w) => ({
  scheduleId: w.scheduleId, laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n, remitAddress: b32(0x72),
  basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: 2n, remittanceMode: 1n,
});
const approveRegister = (w, l, t) => w.approve(registerLaneActionHash(w.tr.addressBytes, l, w.tr.ledger()._currentEpoch, t));
const register = (w, l, t) => w.tr.call('registerLane', ...laneArgs(l), charterProof, t);
const approveRetire = (w, l, t) => w.approve(runtimePersistentHash([padTag('pp:tariff:v1:retireLane'), w.tr.addressBytes,
  l.scheduleId, l.leviedBy, le32(l.laneKindByte), le32(w.tr.ledger()._currentEpoch), le32(t)]));
const retire = (w, l, t) => w.tr.call('retireLane', l.scheduleId, l.leviedBy, l.laneKindByte, t);
const recOf = (w, l) => [...w.tr.ledger()._registeredLanes].map(([, r]) => r).find((r) => r.leviedBy.every((x, i) => x === l.leviedBy[i]));

test('RO-5 (negative): an older approved registration cannot re-register a lane retired after it', { skip }, async () => {
  const w = await settleWorld();
  const l = laneFor(w);
  await approveRegister(w, l, TA);
  await register(w, l, TA);
  await approveRegister(w, l, TB);            // a re-registration, approved but not run
  await approveRetire(w, l, TC);
  await retire(w, l, TC);
  await assert.rejects(register(w, l, TB), OOO);
  assert.notEqual(recOf(w, l).retiredEpoch, 0n, 'still retired');
});

test('RO-6 (negative): an older approved retirement cannot retire a newer registration', { skip }, async () => {
  const w = await settleWorld();
  const l = laneFor(w);
  await approveRegister(w, l, TA);
  await register(w, l, TA);
  await approveRetire(w, l, TB);
  await retire(w, l, TB);
  await approveRetire(w, l, TC);              // a second retirement, approved but not run
  await approveRegister(w, l, TD);
  await register(w, l, TD);                   // re-registered
  await assert.rejects(retire(w, l, TC), OOO);
  assert.equal(recOf(w, l).retiredEpoch, 0n, 'still live');
  assert.equal(w.tr.ledger()._laneSetAt.size(), 1n);
});

test('RO-7: register, retire, re-register in proposal order go through', { skip }, async () => {
  const w = await settleWorld();
  const l = laneFor(w);
  await approveRegister(w, l, TA);
  await register(w, l, TA);
  await approveRetire(w, l, TB);
  await retire(w, l, TB);
  await approveRegister(w, l, TC);
  await register(w, l, TC);
  assert.equal(recOf(w, l).retiredEpoch, 0n);
});
