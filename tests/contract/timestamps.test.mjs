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
//     (blockTimeLt(attestationEpoch + tolerance)), and the EBT redeemed
//     since the last clean snapshot accumulates (_escrowRedeemedTotal; review
//     2026-11-29 and ultrareview 2026-12-01: in EBT, one total across epochs,
//     reset only by a snapshot provably after the last redemption, capped at
//     the attested outstanding; the float covers outstanding x rate, see
//     escrow-units.test.mjs), so one attestation serves many redemptions but
//     never more than it attested;
//   * TIME_SKEW() covers the time between fixing currentTime and inclusion,
//     which includes proving (5 min quiet, 15+ min busy): 3600 s;
//   * escrow attestations: never older than the newest one already used
//     (ESCROW_ATTESTATION_SUPERSEDED, Garrett 2026-11-29);
//   * retuneClass (Garrett 2026-11-29, burst-tolerant): stamp >= previous
//     stamp + 60 s, plus freshness; a backdated burst is bounded by
//     TIME_SKEW / 60 and EBT's 64-root window covers it;
//   * the manualReissue cooldown (conservative) compares against BLOCK time and
//     the latest real time the previous call can have had (last + TIME_SKEW()):
//     blockTimeGte(last + TIME_SKEW() + cooldown). So consecutive calls are at
//     least `cooldown` seconds of block time apart however the stored time was
//     chosen; an honest caller waits at most TIME_SKEW() longer;
//   * manualReissue gains `executedAt` (recent, owner-signed) for the cooldown,
//     because its `currentTime` is the council-approved proposal time and may
//     legitimately be hours old by the time 2 of 3 rings have signed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32, RTlib } from '../parity/harness.mjs';
import { settleWorld, SPLIT, T0 } from './settle-world.mjs';
import { signOwnerAction } from './owner-signer.mjs';
import { signMessage } from './machine-signer.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const SKEW = 3600n;          // TIME_SKEW() in ebt-v8 / tariff-registry-v1
const PROVING = 20n * 60n;   // a busy-host proving + inclusion delay (observed 15+ min)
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

// Ultrareview 2026-12-01 (#1): the block-time cooldown no longer ties the
// approval time to the last reissue, so an approved-but-superseded reissue
// stayed executable forever. Now the approval time must be later than the
// last applied one (_lastReissueApprovedAt, COUNCIL_ACTION_OUT_OF_ORDER), as
// for every other council action.
test('TS-M5 (negative): a superseded reissue approval is refused once a newer one ran', { skip }, async () => {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  const P = w.ebtMod.pureCircuits;
  // P1 (proposed NOW - 100) is approved but not executed; P2 (NOW - 50) is approved and runs.
  const p1 = [RE.producerKey, RE.producerAddr, RE.amount, 1n, b32(0x43), TP, NOW - 100n];
  await w.approve(P.councilReissueHash(w.ebt.addressBytes, ...p1));
  await reissue(w, NOW - 50n, NOW);
  assert.equal(w.ebt.ledger()._lastReissueApprovedAt, NOW - 50n);
  // Well past the cooldown, owner and meter authority sign P1 afresh: refused.
  const later = NOW + 3600n + SKEW + 10n;
  w.ebt.setTime(later);
  const args = [...p1, later];
  const coSig = signMessage(P.reissueMessage(w.ebt.addressBytes, RE.producerKey, RE.producerAddr, RE.amount, 1n), w.keys.hat.sk);
  await assert.rejects(
    w.ebt.call('manualReissue', ...args, coSig, signOwnerAction(w.ebtMod, w.ebt, 'manualReissue', args, { sk: w.keys.owner.sk })),
    /COUNCIL_ACTION_OUT_OF_ORDER/);
  assert.equal(w.ebt.ledger().reissuanceCount, 1n);
  // A newer approval still runs.
  await reissue(w, later, later);
  assert.equal(w.ebt.ledger().reissuanceCount, 2n);
  assert.equal(w.ebt.ledger()._lastReissueApprovedAt, later);
});

test('TS-M6 (negative): an approval at the same proposal time as the last applied one is refused', { skip }, async () => {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  await reissue(w, NOW - 50n, NOW);
  const later = NOW + 3600n + SKEW;
  w.ebt.setTime(later);
  // Another amount (another approval hash), same proposal time.
  const P = w.ebtMod.pureCircuits;
  const p = [RE.producerKey, RE.producerAddr, 999n, 1n, b32(0x43), TP, NOW - 50n];
  await w.approve(P.councilReissueHash(w.ebt.addressBytes, ...p));
  const args = [...p, later];
  const coSig = signMessage(P.reissueMessage(w.ebt.addressBytes, RE.producerKey, RE.producerAddr, 999n, 1n), w.keys.hat.sk);
  await assert.rejects(
    w.ebt.call('manualReissue', ...args, coSig, signOwnerAction(w.ebtMod, w.ebt, 'manualReissue', args, { sk: w.keys.owner.sk })),
    /COUNCIL_ACTION_OUT_OF_ORDER/);
});

// ------------------------------------------------------------------- redeem
const ESC = (epoch) => ({ float: 1_000_000n, outstanding: 1000n, epoch });
const signEsc = (w, a) => signMessage(w.ebtMod.pureCircuits.escrowMessage(w.ebt.addressBytes, a.float, a.outstanding, a.epoch), w.keys.escrow.sk);
const redeemKes = (w, a, sig, time, amount = 10n) => w.ebt.call('redeem',
  amount, b32(0x51), b32(0x52), 0n, TP, a.float, a.outstanding, a.epoch, sig, time);

async function funded() {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  await reissue(w, NOW, NOW);       // supply 1000
  await w.setKesRate(2n, NOW);      // council-set KES redemption rate (ultrareview #2)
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

// Review 2026-11-29: the running total is in EBT, capped at the attested
// outstanding (and the float covers outstanding x rate 2).
test('TS-R2: one escrow attestation serves several redemptions, up to its outstanding', { skip }, async () => {
  const w = await funded();
  const a = { float: 100n, outstanding: 25n, epoch: NOW };  // 25 EBT outstanding, 50 KES owed <= 100
  const sig = signEsc(w, a);
  await redeemKes(w, a, sig, NOW);                          // 10
  await redeemKes(w, a, sig, NOW);                          // 20
  assert.equal(w.ebt.ledger()._escrowRedeemedTotal, 20n);
  // 20 + 10 > 25: refused, although the float alone would pass.
  await assert.rejects(redeemKes(w, a, sig, NOW), /ESCROW_OUTSTANDING_EXCEEDED/);
  await redeemKes(w, a, sig, NOW, 5n);                      // 20 + 5 = 25: exactly the outstanding
  assert.equal(w.ebt.ledger()._escrowRedeemedTotal, 25n);
  assert.equal(w.ebt.ledger()._totalRedeemed, 25n);
});

test('TS-R2b: a newer epoch signed within TIME_SKEW of the last redemption carries the running total', { skip }, async () => {
  const w = await funded();
  const a = { float: 100n, outstanding: 25n, epoch: NOW };
  await redeemKes(w, a, signEsc(w, a), NOW);
  await redeemKes(w, a, signEsc(w, a), NOW);
  // 60 s later the snapshot cannot be shown to include the 20 redeemed (a
  // redemption stamped NOW may land up to NOW + SKEW), so they still count.
  w.ebt.setTime(NOW + 60n);
  const b = { float: 100n, outstanding: 30n, epoch: NOW + 60n };
  await redeemKes(w, b, signEsc(w, b), NOW + 60n);
  assert.equal(w.ebt.ledger()._escrowRedeemedTotal, 30n);
  await assert.rejects(redeemKes(w, b, signEsc(w, b), NOW + 60n, 1n), /ESCROW_OUTSTANDING_EXCEEDED/);
});

test('TS-R2c (negative): once a newer attestation is used, older ones are refused', { skip }, async () => {
  const w = await funded();
  const a = { float: 10_000n, outstanding: 1000n, epoch: NOW };
  const b = { float: 10_000n, outstanding: 990n, epoch: NOW + 60n };
  const sigA = signEsc(w, a);
  await redeemKes(w, a, sigA, NOW);
  w.ebt.setTime(NOW + 60n);
  await redeemKes(w, b, signEsc(w, b), NOW + 60n);
  assert.equal(w.ebt.ledger()._latestEscrowEpoch, NOW + 60n);
  // a is still fresh (60 s old) and has headroom, but b superseded it.
  await assert.rejects(redeemKes(w, a, sigA, NOW + 60n), /ESCROW_ATTESTATION_SUPERSEDED/);
  // The same epoch as the latest is fine (several redemptions per attestation).
  await redeemKes(w, b, signEsc(w, b), NOW + 60n);
  assert.equal(w.ebt.ledger()._totalRedeemed, 30n);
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

// Retune cooldown (Garrett 2026-11-29: burst-tolerant): each stamp must be at
// least RETUNE_MIN_INTERVAL_S (60 s) after the previous one AND recent. An honest
// operator waits 60 s; stamps can only move forward and never past block time,
// so a burst is at most TIME_SKEW / 60 retunes, then one per 60 s.
test('TS-T2: an honest operator retunes again 60 s later', { skip }, async () => {
  const w = await settleWorld();
  await w.retune(SPLIT, 100n, 2n, NOW, NOW);
  await w.retune(SPLIT, 100n, 3n, NOW + 60n, NOW + 60n);
});

test('TS-T3 (negative): a stamp less than 60 s after the previous one is refused, whatever the block time', { skip }, async () => {
  const w = await settleWorld();
  await w.retune(SPLIT, 100n, 2n, NOW, NOW);
  await assert.rejects(w.retune(SPLIT, 100n, 3n, NOW + 59n, NOW + 600n), /RETUNE_COOLDOWN/);
  // Backdating below the previous stamp is refused too (stamps only move forward).
  await assert.rejects(w.retune(SPLIT, 100n, 3n, NOW - 100n, NOW + 600n), /RETUNE_COOLDOWN/);
});

test('TS-T4 (negative): a backdated burst ends when the stamps reach block time', { skip }, async () => {
  const w = await settleWorld();
  // Same block (NOW) throughout; first stamp backdated 119 s (inside the skew).
  await w.retune(SPLIT, 100n, 2n, NOW - 119n, NOW);
  await w.retune(SPLIT, 100n, 3n, NOW - 59n, NOW);
  // The next allowed stamp is NOW + 1: in the future, so refused until block time gets there.
  await assert.rejects(w.retune(SPLIT, 100n, 4n, NOW + 1n, NOW), /timestamp cannot be in the future/);
  await assert.rejects(w.retune(SPLIT, 100n, 4n, NOW, NOW), /RETUNE_COOLDOWN/);
});

// ------------------------------------------- real proving delay (not pinned)
// currentTime / executedAt are fixed when the caller signs, BEFORE proving; the
// block that includes the call comes after proving + inclusion. These tests set
// block time PROVING (20 min) after the stamp, instead of pinning it to the
// stamp, and expect every call to go through; SKEW after the stamp is stale.

test('TS-P1: retuneClass stamped before a 20-minute prove still lands', { skip }, async () => {
  const w = await settleWorld();
  await w.retune(SPLIT, 100n, 2n, NOW, NOW + PROVING);
  // ...but not once the stamp is SKEW old.
  await assert.rejects(w.retune(SPLIT, 100n, 3n, NOW + PROVING, NOW + PROVING + SKEW), STALE);
});

test('TS-P2: redeem stamped before a 20-minute prove still lands', { skip }, async () => {
  const w = await funded();
  const a = ESC(NOW);
  const sig = signEsc(w, a);
  w.ebt.setTime(NOW + PROVING);
  await redeemKes(w, a, sig, NOW);
  assert.equal(w.ebt.ledger()._totalRedeemed, 10n);
  w.ebt.setTime(NOW + SKEW);
  await assert.rejects(redeemKes(w, a, sig, NOW), STALE);
});

test('TS-P3: manualReissue executed before a 20-minute prove still lands', { skip }, async () => {
  const w = await settleWorld();
  const P = w.ebtMod.pureCircuits;
  w.ebt.setTime(NOW);
  const approvedArgs = [RE.producerKey, RE.producerAddr, RE.amount, 1n, b32(0x43), TP, NOW];
  await w.approve(P.councilReissueHash(w.ebt.addressBytes, ...approvedArgs));
  const args = [...approvedArgs, NOW];                       // executedAt = signing time
  const coSig = signMessage(P.reissueMessage(w.ebt.addressBytes, RE.producerKey, RE.producerAddr, RE.amount, 0n), w.keys.hat.sk);
  const ownerSig = signOwnerAction(w.ebtMod, w.ebt, 'manualReissue', args, { sk: w.keys.owner.sk });
  w.ebt.setTime(NOW + PROVING);                              // included 20 min later
  await w.ebt.call('manualReissue', ...args, coSig, ownerSig);
  assert.equal(w.ebt.ledger().reissuanceCount, 1n);
});

test('TS-P4 (negative): a reissue executed SKEW before inclusion is stale', { skip }, async () => {
  const w = await settleWorld();
  w.ebt.setTime(NOW + SKEW);
  await assert.rejects(reissue(w, NOW, NOW), STALE);
});
