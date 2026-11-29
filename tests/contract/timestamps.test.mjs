// Ultrareview #3 (2026-11-28): caller-supplied timestamps were only checked
// against the future (blockTimeGte), then used as the reference for freshness
// and cooldowns, so backdating defeated both:
//   redeem        - currentTime = attestationEpoch made any old escrow
//                   attestation "fresh"; the attestation had no nonce, so one
//                   signed snapshot (high float, low outstanding) replayed forever.
//   manualReissue - the 1-hour cooldown compared and stored the caller's time.
//   retuneClass   - same for the 60-second per-class cooldown.
//
// Fix:
//   * every such currentTime must also be recent: blockTimeLt(t + TIME_SKEW());
//   * escrow-attestation freshness is checked against BLOCK time
//     (blockTimeLt(attestationEpoch + tolerance)), and each attestation is
//     usable once (_usedEscrowAttestations);
//   * cooldowns compare against BLOCK time and the latest real time the
//     previous call can have had (last + TIME_SKEW()):
//     blockTimeGte(last + TIME_SKEW() + cooldown). So consecutive calls are at
//     least `cooldown` seconds of block time apart however the stored time was
//     chosen; an honest caller waits at most TIME_SKEW() longer;
//   * manualReissue gains `executedAt` (recent, owner-signed) for the cooldown,
//     because its `currentTime` is the council-approved proposal time and may
//     legitimately be hours old by the time 2 of 3 rings have signed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32, padTag, RTlib } from '../parity/harness.mjs';
import { settleWorld, SPLIT, T0 } from './settle-world.mjs';
import { signOwnerAction } from './owner-signer.mjs';
import { signMessage } from './machine-signer.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const SKEW = 300n;           // TIME_SKEW() in ebt-v8 / tariff-registry-v1
const ESCROW_TOL = 3600n;    // CAL_ESCROW_STALE_TOLERANCE()
const NOW = 2_000_000n;

const STALE = /STALE_TIMESTAMP/;

// ------------------------------------------------------------ manualReissue
const TP = { scheduleId: b32(0x31), classPath: b32(0x32), epoch: 1n, fiatValueAtMint: 2n };
const RE = { producerKey: b32(0x41), producerAddr: { bytes: b32(0x42) }, amount: 1000n };

/** Council approves the reissue proposed at `proposedAt`; owner + meter authority execute it at `executedAt`. */
async function reissue(w, proposedAt, executedAt) {
  const P = w.ebtMod.pureCircuits;
  const approvedArgs = [RE.producerKey, RE.producerAddr, RE.amount, 1n, b32(0x43), TP, proposedAt];
  await w.approve(P.councilReissueHash(w.ebt.addressBytes, ...approvedArgs));
  const args = [...approvedArgs, executedAt];
  const seq = w.ebt.ledger().reissuanceCount;
  const coSig = signMessage(P.reissueMessage(w.ebt.addressBytes, RE.producerKey, RE.producerAddr, RE.amount, seq), w.keys.hat.sk);
  return w.ebt.call('manualReissue', ...args, coSig, signOwnerAction(w.ebtMod, w.ebt, 'manualReissue', args, { sk: w.keys.owner.sk }));
}

test('TS-M1 (negative): manualReissue refuses an executedAt older than the skew', { skip }, async () => {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  await assert.rejects(reissue(w, NOW - 10n, NOW - SKEW - 1n), STALE);
  assert.equal(w.ebt.ledger().reissuanceCount, 0n);
});

test('TS-M2 (negative): the reissue cooldown is measured in block time, not claimed time', { skip }, async () => {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  await reissue(w, NOW, NOW);
  // Cooldown + skew of block time minus one second: refused, whatever the timestamps say.
  w.ebt.setTime(NOW + 3600n + SKEW - 1n);
  await assert.rejects(reissue(w, NOW + 3600n + SKEW - 1n, NOW + 3600n + SKEW - 1n), /Reissue cooldown not elapsed/);
  w.ebt.setTime(NOW + 3600n + SKEW);
  await reissue(w, NOW + 3600n + SKEW, NOW + 3600n + SKEW);
  assert.equal(w.ebt.ledger().reissuanceCount, 2n);
});

test('TS-M3 (negative): backdating the first reissue cannot compress the cooldown', { skip }, async () => {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  await reissue(w, NOW - SKEW + 1n, NOW - SKEW + 1n);  // as old as the skew allows
  w.ebt.setTime(NOW + 3599n);                        // 3599 s of real block time later
  await assert.rejects(reissue(w, NOW + 3599n, NOW + 3599n), /Reissue cooldown not elapsed/);
});

test('TS-M4: a council approval given hours before execution still executes', { skip }, async () => {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  await reissue(w, NOW - 6n * 3600n, NOW);
  assert.equal(w.ebt.ledger().reissuanceCount, 1n);
});

// ------------------------------------------------------------------- redeem
const giveBalance = (c, amount) => {
  const raw = RTlib.rawTokenType(padTag('pollpower:ebt:v8:epoch1'), c.address);
  c.setBalance(new Map([[{ tag: 'unshielded', raw }, amount]]));
};
const ESC = (epoch) => ({ float: 1_000_000n, outstanding: 0n, epoch });
const signEsc = (w, a) => signMessage(w.ebtMod.pureCircuits.escrowMessage(w.ebt.addressBytes, a.float, a.outstanding, a.epoch), w.keys.escrow.sk);
const redeemKes = (w, a, sig, time, amount = 10n) => w.ebt.call('redeem',
  amount, b32(0x51), b32(0x52), 0n, TP, a.float, a.outstanding, a.epoch, sig, time);

async function funded() {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  await reissue(w, NOW, NOW);       // supply 1000
  giveBalance(w.ebt, 1000n);
  return w;
}

test('TS-R1 (negative): an old escrow attestation cannot be made fresh by backdating currentTime', { skip }, async () => {
  const w = await funded();
  const old = ESC(NOW);
  const sig = signEsc(w, old);
  w.ebt.setTime(NOW + ESCROW_TOL + 1n);
  // Before the fix: currentTime = attestationEpoch passed the freshness check.
  await assert.rejects(redeemKes(w, old, sig, old.epoch), /STALE_TIMESTAMP|ESCROW_ATTESTATION_STALE/);
  // A recent currentTime does not help either: the attestation itself is stale.
  await assert.rejects(redeemKes(w, old, sig, NOW + ESCROW_TOL + 1n), /ESCROW_ATTESTATION_STALE/);
  assert.equal(w.ebt.ledger()._totalRedeemed, 0n);
});

test('TS-R2 (negative): an escrow attestation is used once', { skip }, async () => {
  const w = await funded();
  const a = ESC(NOW);
  const sig = signEsc(w, a);
  await redeemKes(w, a, sig, NOW);
  await assert.rejects(redeemKes(w, a, sig, NOW), /ESCROW_ATTESTATION_USED/);
  assert.equal(w.ebt.ledger()._totalRedeemed, 10n);
});

test('TS-R3 (negative): redeem refuses a currentTime older than the skew', { skip }, async () => {
  const w = await funded();
  const a = ESC(NOW);
  await assert.rejects(redeemKes(w, a, signEsc(w, a), NOW - SKEW - 1n), STALE);
});

test('TS-R4: a fresh attestation with a fresh time redeems', { skip }, async () => {
  const w = await funded();
  w.ebt.setTime(NOW + 100n);
  const a = ESC(NOW + 50n);
  await redeemKes(w, a, signEsc(w, a), NOW + 100n);
  assert.equal(w.ebt.ledger()._totalRedeemed, 10n);
});

// -------------------------------------------------------------- retuneClass
test('TS-T1 (negative): retuneClass refuses a currentTime older than the skew', { skip }, async () => {
  const w = await settleWorld();
  await assert.rejects(w.retune(SPLIT, 100n, 2n, NOW - SKEW - 1n, NOW), STALE);
});

test('TS-T2 (negative): the retune cooldown is measured in block time', { skip }, async () => {
  const w = await settleWorld();
  await w.retune(SPLIT, 100n, 2n, NOW, NOW);
  const ready = NOW + 60n + SKEW;
  w.tr.setTime(ready - 1n);
  // Claiming a later time is refused as future; claiming the real time is inside the cooldown.
  await assert.rejects(w.retune(SPLIT, 100n, 3n, ready, ready - 1n), /timestamp cannot be in the future/);
  await assert.rejects(w.retune(SPLIT, 100n, 3n, ready - 1n, ready - 1n), /RETUNE_COOLDOWN/);
  await w.retune(SPLIT, 100n, 3n, ready, ready);
});

test('TS-T3 (negative): backdating a retune cannot compress the next cooldown below 60 s of block time', { skip }, async () => {
  const w = await settleWorld();
  await w.retune(SPLIT, 100n, 2n, NOW - SKEW + 1n, NOW);  // as old as the skew allows
  await assert.rejects(w.retune(SPLIT, 100n, 3n, NOW + 59n, NOW + 59n), /RETUNE_COOLDOWN/);
});
