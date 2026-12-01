// DEVNET-GATE scenarios (Garrett, 2026-11-29), run on the real compiled
// contracts in the in-memory harness BEFORE the devnet: the exact steps the
// `gate` stage of `stack.mjs all` runs for DG-3b, DG-4, DG-3 and DG-8, through
// the same scenario code (tooling/devnet/gate-lib.mjs), must each be refused
// for the expected reason and recover. DG-1 / DG-1b (transaction balancing)
// exist only on the devnet; the harness does not balance transactions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32, RTlib, padTag } from '../parity/harness.mjs';
import { settleWorld, T0, SPLIT } from './settle-world.mjs';
import { signSettle, chipHwId, sessionFrom16 } from './hat-signer.mjs';
import { signMessage } from './machine-signer.mjs';
import { signOwnerAction } from './owner-signer.mjs';
import { planSettle } from '../../tooling/settle/settle-plan.mjs';
import { createGateRecorder, laneGates, escrowGate, nextRetuneNonce, retuneNonceKeyOf, GATE_IDS, ebtTokenTypeHex, amountOfToken } from '../../tooling/devnet/gate-lib.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;

// As the devnet: one live 300 bps lane; lane 2 (100 bps) comes and goes.
const BASE = { ...SPLIT, producerShareBps: SPLIT.producerShareBps - 300n, statutoryTotalBps: 300n };
const WIDE = { ...BASE, producerShareBps: BASE.producerShareBps - 100n, statutoryTotalBps: 400n };
const laneOf = (w, leviedBy, bps) => ({ scheduleId: w.scheduleId, laneKindByte: 1n, leviedBy: b32(leviedBy), bpsShare: bps,
  remitAddress: b32(0x72), basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: 0n, remittanceMode: 1n });

/** The lane-gate ops on the harness: the same calls the devnet stage makes. */
async function harnessLaneOps() {
  const w = await settleWorld({ split: BASE });
  await w.addLiveLane(laneOf(w, 0x71, 300n), BASE);
  const lane2 = laneOf(w, 0x81, 100n);
  const opId = w.trMod.pureCircuits.operatorKeyId(w.operator.pk);
  let t = T0 + 10_000n;
  let last = /** @type {{ seq: number, split: any, at: bigint } | null} */ (null);
  let lane2Seq = -1;
  let n = 0;
  const ops = {
    amount: 10_000n,
    async retune(/** @type {any} */ split) {
      t += 100n;
      await w.retune(split, 100n, nextRetuneNonce(w.tr.ledger(), opId, w.scheduleId), t);
      w.syncTree();
      last = { seq: w.entries.length - 1, split, at: t };
    },
    async sync() { w.syncTree(); await w.sync(); },
    async mirrorRetune() { await w.mirrorClass(/** @type {any} */ (last).seq, /** @type {any} */ (last).split, 100n, /** @type {any} */ (last).at); },
    async registerLane2() { lane2Seq = await w.registerLane({ ...lane2, effectiveEpoch: w.tr.ledger()._currentEpoch + 1n }); },
    async advanceEpoch() { await w.advanceEpoch(); },
    async mirrorLane2() { await w.mirrorLane(lane2Seq, lane2); },
    async retireLane2() { lane2Seq = await w.retireLane(lane2); },
    async settle() {
      n++;
      const f = {
        sessionID: sessionFrom16(new Uint8Array(16).fill(0x20 + n)), amount: 10_000n, producerKey: b32(0x63),
        producerAddr: { bytes: b32(0x64) }, meterKeyHash: b32(0x65), chipHwId: chipHwId(w.keys.chip),
        chipSessionUwh: 10_000_000n + 7n, chipUptimeMs: 50_000n + BigInt(n), chipNonce: 9_000n + BigInt(n),
      };
      const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
      // From EBT's mirrors alone (no registry pre-check), so the CONTRACT refuses.
      const { args, split } = planSettle({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: w.tr.ledger()._currentEpoch, currentTime: T0 });
      await w.ebt.call('settle', ...args);
      return { split };
    },
    async supply() { return w.ebt.ledger()._totalSupply; },
  };
  return { w, ops, opId };
}

test('DGS-1: lane gates DG-3b, DG-4, DG-3 pass on the harness (expected refusals, then recovery)', { skip }, async () => {
  const { ops } = await harnessLaneOps();
  const g = createGateRecorder({ log: () => {} });
  await laneGates(ops, g, { base: BASE, wide: WIDE });
  const s = g.summary();
  for (const id of ['DG-3b', 'DG-4', 'DG-3']) assert.equal(s[id].result, 'pass', `${id}: ${JSON.stringify(s[id].steps)}`);
  assert.equal(s['DG-1'].result, 'not-run');
});

test('DGS-2: nextRetuneNonce / retuneNonceKeyOf match the registry (per operator, schedule, epoch)', { skip }, async () => {
  const { w, ops, opId } = await harnessLaneOps();
  const k = retuneNonceKeyOf(opId, w.scheduleId, w.tr.ledger()._currentEpoch);
  const before = w.tr.ledger()._retuneNonces.lookup(k);
  assert.equal(nextRetuneNonce(w.tr.ledger(), opId, w.scheduleId), before + 1n);
  await ops.retune(BASE);   // throws RETUNE_NONCE_MISMATCH if the key or the rule were wrong
  assert.equal(w.tr.ledger()._retuneNonces.lookup(k), before + 1n);
  await w.advanceEpoch();
  assert.equal(nextRetuneNonce(w.tr.ledger(), opId, w.scheduleId), 1n, 'a new epoch starts at 1');
});

const NOW = 2_000_000n;
const TP = { scheduleId: b32(0x31), classPath: b32(0x32), epoch: 1n, fiatValueAtMint: 2n };

async function harnessEscrowOps() {
  const w = await settleWorld();
  w.ebt.setTime(NOW);
  const P = w.ebtMod.pureCircuits;
  const RE = [b32(0x41), { bytes: b32(0x42) }, 1000n, 1n, b32(0x43), TP, NOW];
  await w.approve(P.councilReissueHash(w.ebt.addressBytes, ...RE));
  const args = [...RE, NOW];
  const coSig = signMessage(P.reissueMessage(w.ebt.addressBytes, RE[0], RE[1], RE[2], 0n), w.keys.hat.sk);
  await w.ebt.call('manualReissue', ...args, coSig, signOwnerAction(w.ebtMod, w.ebt, 'manualReissue', args, { sk: w.keys.owner.sk }));
  let clock = NOW;
  const ops = {
    async setKesRate(/** @type {bigint} */ rate) { await w.setKesRate(rate, clock); },
    async epochNow() { clock += 10n; w.ebt.setTime(clock + 5n); return clock; },
    async epochAfterQuiet() { clock += 3600n; w.ebt.setTime(clock + 5n); return clock; },
    async redeemKes(/** @type {bigint} */ amount, /** @type {any} */ a) {
      const sig = signMessage(P.escrowMessage(w.ebt.addressBytes, a.float, a.outstanding, a.epoch), w.keys.escrow.sk);
      await w.ebt.call('redeem', amount, b32(0x51), b32(0x52), 0n, TP, a.float, a.outstanding, a.epoch, sig, clock);
    },
    async redeemed() { return w.ebt.ledger()._totalRedeemed; },
    async escrowTotal() { return w.ebt.ledger()._escrowRedeemedTotal; },
    async lastRate() { const L = w.ebt.ledger(); return L._redemptionLog.lookup(L._redemptionCount - 1n).kesRate; },
  };
  return { w, ops };
}

test('DGS-3: escrow gate DG-8 passes on the harness (cap, solvency, carried total, no going back, clean restart)', { skip }, async () => {
  const { ops } = await harnessEscrowOps();
  const g = createGateRecorder({ log: () => {} });
  await escrowGate(ops, g, { rate: 2n, outstanding: 250n, step: 50n });
  const s = g.summary()['DG-8'];
  assert.equal(s.result, 'pass', JSON.stringify(s.steps));
  assert.ok(s.steps.length >= 9);
  assert.ok(s.steps.some((x) => /restarts the total/.test(JSON.stringify(x))), 'the clean-restart step ran');
});

test('DGS-5: ebtTokenTypeHex is the token redeem takes (DG-1 expects the wallet to lack exactly this)', { skip }, async () => {
  const { w, ops } = await harnessEscrowOps();
  await ops.setKesRate(2n);
  const e = await ops.epochNow();
  await ops.redeemKes(10n, { float: 500n, outstanding: 250n, epoch: e });
  const hexOf = ebtTokenTypeHex(w.ebt.address);
  assert.equal(hexOf, RTlib.rawTokenType(padTag('pollpower:ebt:v8:epoch1'), w.ebt.address));
  assert.equal(amountOfToken(w.ebt.effects().unshieldedInputs, hexOf), 10n);
});

test('DGS-4: the gate ids the stage records are exactly DEVNET-GATE DG-1, 1b, 3b, 4, 3, 8, 1c', () => {
  assert.deepEqual(GATE_IDS, ['DG-1', 'DG-1b', 'DG-3b', 'DG-4', 'DG-3', 'DG-8', 'DG-1c']);
});
