// Ultrareview #1 (2026-11-28): redeem checked EBT's OWN balance
// (unshieldedBalanceGte) and then "burned" by sendUnshielded to kernel.self(),
// which nets to zero. The redeemer handed over nothing: anyone could redeem
// (and drain the KES escrow) without holding a single EBT.
// Fix (Garrett 2026-11-29): receiveUnshielded the caller's tokens and keep them
// locked in EBT (no circuit sends EBT out), and decrement _totalSupply.
// Receiving the tokens is the authorization; there is no redeemer key.
//
// Ultrareview #2 (2026-11-28): the KES obligation was amount x the caller's own
// tariffPath.fiatValueAtMint (only a 1..1e9 band). Fix (Garrett 2026-11-29): a
// council-set KES redemption rate (_kesRedemptionRate, setKesRedemptionRate
// with council approval); the caller's fiatValueAtMint no longer prices it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildExists, b32, padTag, RTlib, ROOT } from '../parity/harness.mjs';
import { settleWorld } from './settle-world.mjs';
import { signOwnerAction } from './owner-signer.mjs';
import { signMessage } from './machine-signer.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const NOW = 2_000_000n;
const TP = (fiat) => ({ scheduleId: b32(0x31), classPath: b32(0x32), epoch: 1n, fiatValueAtMint: fiat });
const RE = { producerKey: b32(0x41), producerAddr: { bytes: b32(0x42) }, amount: 1000n };

async function world() {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  const P = w.ebtMod.pureCircuits;
  const approved = [RE.producerKey, RE.producerAddr, RE.amount, 1n, b32(0x43), TP(2n), NOW];
  await w.approve(P.councilReissueHash(w.ebt.addressBytes, ...approved));
  const args = [...approved, NOW];
  const coSig = signMessage(P.reissueMessage(w.ebt.addressBytes, RE.producerKey, RE.producerAddr, RE.amount, 0n), w.keys.hat.sk);
  await w.ebt.call('manualReissue', ...args, coSig, signOwnerAction(w.ebtMod, w.ebt, 'manualReissue', args, { sk: w.keys.owner.sk }));
  return w;   // supply 1000, EBT itself holds no EBT
}
const signEsc = (w, a) => signMessage(w.ebtMod.pureCircuits.escrowMessage(w.ebt.addressBytes, a.float, a.outstanding, a.epoch), w.keys.escrow.sk);
const ESC = { float: 1_000_000n, outstanding: 1000n, epoch: NOW };
const redeem = (w, { amount = 10n, kind = 0n, fiat = 2n, a = ESC } = {}) => w.ebt.call('redeem',
  amount, b32(0x51), b32(0x52), kind, TP(fiat), a.float, a.outstanding, a.epoch, signEsc(w, a), NOW);
const ebtToken = (w) => ({ tag: 'unshielded', raw: RTlib.rawTokenType(padTag('pollpower:ebt:v8:epoch1'), w.ebt.address) });
const amountOf = (m, t) => { for (const [k, v] of m) if (k.tag === t.tag && k.raw === t.raw) return v; return 0n; };

// ------------------------------------------------------------------- #1
test('RB-1-1: redeem takes the tokens from the caller (unshielded input) and sends nothing out', { skip }, async () => {
  const w = await world();
  await w.setKesRate(2n, NOW);
  await redeem(w, { amount: 10n });
  const fx = w.ebt.effects();
  assert.equal(amountOf(fx.unshieldedInputs, ebtToken(w)), 10n, 'the transaction must supply 10 EBT');
  assert.equal(fx.unshieldedOutputs.size, 0, 'no EBT leaves the contract');
  assert.equal(w.ebt.ledger()._totalSupply, 990n);
  assert.equal(w.ebt.ledger()._totalRedeemed, 10n);
});

test('RB-1-2: redeem does not depend on EBT\'s own balance (KWH, no escrow)', { skip }, async () => {
  const w = await world();
  w.ebt.setBalance(new Map());                         // EBT holds nothing
  await redeem(w, { amount: 7n, kind: 1n });
  assert.equal(amountOf(w.ebt.effects().unshieldedInputs, ebtToken(w)), 7n);
  assert.equal(w.ebt.ledger()._totalSupply, 993n);
});

test('RB-1-3 (guard): no EBT circuit sends unshielded tokens (redeemed EBT stays locked)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'ebt', 'ebt-v8.compact'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.equal(/\bsendUnshielded\s*\(/.test(src), false);
  assert.equal(/\breceiveUnshielded\s*\(/.test(src), true);
});

// ------------------------------------------------------------------- #2
test('RB-2-1 (negative): a KES redemption is priced at the council rate, not the caller\'s fiatValueAtMint', { skip }, async () => {
  const w = await world();
  await w.setKesRate(2n, NOW);
  // Review 2026-11-29: the float covers the outstanding EBT at the rate.
  const tight = { float: 15n, outstanding: 10n, epoch: NOW };   // 10 EBT x 2 = 20 KES owed > 15
  // Refused, though the caller claims fiatValueAtMint 1 (10 x 1 = 10 <= 15).
  await assert.rejects(redeem(w, { amount: 10n, fiat: 1n, a: tight }), /SOLVENCY_GUARD_FAILED/);
  const enough = { float: 20n, outstanding: 10n, epoch: NOW };
  await redeem(w, { amount: 7n, fiat: 1_000_000n, a: enough });  // 10 x 2 = 20: fine, whatever the claim
  const e = w.ebt.ledger()._redemptionLog.lookup(0n);
  assert.equal(e.kesRate, 2n);
});

test('RB-2-2 (negative): no KES redemption before the council sets a rate', { skip }, async () => {
  const w = await world();
  assert.equal(w.ebt.ledger()._kesRedemptionRate, 0n);
  await assert.rejects(redeem(w), /KES_RATE_NOT_SET/);
});

test('RB-2-3 (negative): only a council-approved rate is set, once per approval', { skip }, async () => {
  const w = await world();
  await assert.rejects(w.ebt.call('setKesRedemptionRate', 5n, NOW), /Council has not approved/);
  await w.setKesRate(5n, NOW);
  assert.equal(w.ebt.ledger()._kesRedemptionRate, 5n);
  // Replayed: refused (the same proposal time is no longer newer than the applied one).
  await assert.rejects(w.ebt.call('setKesRedemptionRate', 5n, NOW), /Action already executed|COUNCIL_ACTION_OUT_OF_ORDER/);
  // A different rate needs its own approval.
  w.ebt.setTime(NOW + 1n);
  await assert.rejects(w.ebt.call('setKesRedemptionRate', 6n, NOW + 1n), /Council has not approved/);
});
