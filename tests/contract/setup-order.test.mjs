// Setup order (Garrett, 2026-12-01). The 2026-12-01 devnet pass failed in the
// stack's `tariff` stage: it retuned the class to a 300-bps statutory split
// before any lane existed, and retuneClass now requires statutoryTotalBps ==
// the schedule's LIVE lane total (RETUNE_STATUTORY_MISMATCH, c15198b). The
// gate scenarios did not catch it because they build their own world.
//
// These tests replay, on the real compiled contracts, the exact step lists the
// devnet stack (TARIFF_SETUP) and the Preprod G16 plan (G16_SETUP) run, from
// tooling/devnet/setup-order.mjs, and end with a settle that pays the lane.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, b32, loadContract, deploy, createWorld, runtimePersistentHash, padTag } from '../parity/harness.mjs';
import { settleWorld, SPLIT, T0, ActionLogTree, charterProof, charterRoot, NODE, laneArgs, le32 } from './settle-world.mjs';
import { newCouncilKey, approvalDigest, signDigest } from './council-signer.mjs';
import { newMachineKey, signMessage } from './machine-signer.mjs';
import { newOwnerKey } from './owner-signer.mjs';
import { signSettle, chipHwId, sessionFrom16 } from './hat-signer.mjs';
import { planSettle } from '../../tooling/settle/settle-plan.mjs';
import { registerLaneActionHash } from '../../tooling/tariff/lane.mjs';
import { nextRetuneNonce } from '../../tooling/devnet/gate-lib.mjs';
import { TARIFF_SETUP, G16_SETUP, runSetup, setupSeqs, orderProblems } from '../../tooling/devnet/setup-order.mjs';
import { G16_SETUP as CEREMONY_G16 } from '../../tooling/deploy/preprod-ceremony.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const MISMATCH = /RETUNE_STATUTORY_MISMATCH/;
// As the devnet and Preprod: one 300-bps statutory lane; the class carries it.
const WITH_LANE = { ...SPLIT, producerShareBps: SPLIT.producerShareBps - 300n, statutoryTotalBps: 300n };
const laneFor = (/** @type {Uint8Array} */ sid, /** @type {bigint} */ eff) => ({
  scheduleId: sid, laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n, remitAddress: b32(0x72),
  basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: eff, remittanceMode: 1n,
});

/** The stack's tariff-stage ops on the harness (schedule registered at epoch 0, effective 1, as the stack does). */
async function stackWorld() {
  const w = await settleWorld({ advanceEpoch: false, initialClass: false, registerChip: false });
  const opId = w.trMod.pureCircuits.operatorKeyId(w.operator.pk);
  const lane = laneFor(w.scheduleId, 1n);   // the stack's LANE: effective epoch 1
  let retunedAt = 0n;
  const ops = {
    async registerSchedule() {
      // settleWorld registered it exactly as the stack does (epoch 0, effective 1).
      assert.equal(w.tr.ledger()._registeredSchedules.lookup(w.scheduleId).effectiveEpoch, 1n);
    },
    async registerLane() { await w.registerLane(lane); },
    async advanceEpoch() { await w.advanceEpoch(); },
    async retuneClass() {
      retunedAt = T0 + 100n;
      await w.retune(WITH_LANE, 100n, nextRetuneNonce(w.tr.ledger(), opId, w.scheduleId), retunedAt);
    },
  };
  return { w, ops, lane, at: () => retunedAt };
}

/** A settle planned from EBT's mirrors alone (as pp-settle-service does). */
async function settleOnce(/** @type {any} */ w, n = 1) {
  const f = {
    sessionID: sessionFrom16(new Uint8Array(16).fill(0x30 + n)), amount: 10_000n, producerKey: b32(0x63),
    producerAddr: { bytes: b32(0x64) }, meterKeyHash: b32(0x65), chipHwId: chipHwId(w.keys.chip),
    chipSessionUwh: 10_000_000n + 7n, chipUptimeMs: 70_000n + BigInt(n), chipNonce: 5_000n + BigInt(n),
  };
  const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  const { args, split } = planSettle({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: w.tr.ledger()._currentEpoch, currentTime: T0 });
  await w.ebt.call('settle', ...args);
  return split;
}

test('SO-0: the step lists are in a valid order (pure check), and the ceremony prints the same G16 list', () => {
  assert.deepEqual(orderProblems(TARIFF_SETUP), []);
  assert.deepEqual(orderProblems(G16_SETUP.map((s) => s.op)), []);
  assert.equal(CEREMONY_G16, G16_SETUP);
  // The orders that failed: retune before the lane, or before the lane is live.
  assert.match(orderProblems(['registerSchedule', 'retuneClass', 'registerLane', 'advanceEpoch']).join(';'), /retuneClass.*registerLane/);
  assert.match(orderProblems(['registerSchedule', 'registerLane', 'retuneClass', 'advanceEpoch']).join(';'), /retuneClass.*advanceEpoch/);
});

test('SO-1: the stack order (TARIFF_SETUP) lands on the contracts; EBT mirrors by kind; a settle pays the lane', { skip }, async () => {
  const { w, ops, lane, at } = await stackWorld();
  await runSetup(TARIFF_SETUP, ops);
  // The ebt stage: sync, then mirror the setup entries found by kind (as stack.mjs mirrorAndAttest).
  w.syncTree();
  await w.sync();
  const seqs = setupSeqs(w.entries);
  assert.equal(seqs.schedule, 0);
  await w.mirrorLane(seqs.lane, lane);
  await w.mirrorClass(seqs.cls, WITH_LANE, 100n, at());
  await w.registerChip(w.keys.chip);
  const supply0 = w.ebt.ledger()._totalSupply;
  const split = await settleOnce(w);
  assert.equal(split.lanes[0], 300n, 'the 300-bps lane is paid 300 of 10000');
  assert.ok(w.ebt.ledger()._totalSupply > supply0, 'the settle minted');
});

test('SO-2 (negative): the previous stack order (retune before the lane) is refused RETUNE_STATUTORY_MISMATCH', { skip }, async () => {
  const { ops } = await stackWorld();
  await assert.rejects(runSetup(['registerSchedule', 'retuneClass', 'registerLane', 'advanceEpoch'], ops), MISMATCH);
});

test('SO-3 (negative): lane registered but not yet live: still refused', { skip }, async () => {
  const { ops } = await stackWorld();
  await assert.rejects(runSetup(['registerSchedule', 'registerLane', 'retuneClass'], ops), MISMATCH);
});

/** A fresh council + TariffRegistry + EBT with nothing set up: the G16 starting point after the deploy steps. */
async function freshSuite() {
  const world = createWorld();
  const ms = await loadContract('multisig-v8');
  const trMod = await loadContract('tariff-registry-v1');
  const ebtMod = await loadContract('ebt-v8');
  const councilKeys = Array.from({ length: 7 }, newCouncilKey);
  const council = world.register(await deploy(ms, {}, [councilKeys.map((k) => k.point), 3n, 2n], {}, { world }), ms, 'multisig-v8');
  const approve = async (/** @type {Uint8Array} */ h) => {
    for (const i of [0, 1]) await council.call('approve', h, BigInt(i), signDigest(approvalDigest(ms, council.addressBytes, h, 0n), councilKeys[i].sk));
  };
  const validator = newMachineKey();
  const operator = newMachineKey();
  const pathBits = (/** @type {bigint} */ seq) => Array.from({ length: 24 }, (_, i) => ((seq >> BigInt(i)) & 1n) === 1n);
  const tr = await deploy(trMod, {
    charter_membership_proof: (/** @type {any} */ c) => [c.privateState, charterProof],
    witness_divmod: (/** @type {any} */ c, /** @type {bigint} */ n, /** @type {bigint} */ d) => [c.privateState, { quotient: n / d, remainder: n % d }],
    action_log_path_bits: (/** @type {any} */ c, /** @type {bigint} */ seq) => [c.privateState, pathBits(seq)],
  }, [{ bytes: council.addressBytes }, b32(0), 100n, validator.pk], {}, { world });   // Preprod: empty charter (K2 = zero) until G16
  world.register(tr, trMod, 'tariff-registry-v1');
  const owner = newOwnerKey();
  const ebt = await deploy(ebtMod, {}, [owner.pk, newMachineKey().pk, { bytes: council.addressBytes },
    { bytes: b32(0x21) }, { bytes: b32(0x23) }, newMachineKey().pk, { bytes: tr.addressBytes }], {}, { world });
  return { tr, trMod, ebt, approve, validator, operator };
}

test('SO-4: the G16 plan (G16_SETUP, as preprod-ceremony.mjs prints it) lands on a fresh suite', { skip }, async () => {
  const { tr, trMod, ebt, approve, validator, operator } = await freshSuite();
  const P = trMod.pureCircuits;
  const opId = P.operatorKeyId(operator.pk);
  const tree = new ActionLogTree();
  const entries = /** @type {any[]} */ ([]);
  const syncTree = () => { const L = tr.ledger(); for (let i = entries.length; i < Number(L._actionSeq); i++) { const e = L._actionLog.lookup(BigInt(i)); entries.push(e); tree.append(e.payloadHash); } };
  let sid = /** @type {Uint8Array} */ (new Uint8Array(32));
  let t = T0;
  const advance = async (/** @type {Uint8Array} */ root) => {
    const L = tr.ledger();
    const from = L._currentEpoch;
    await approve(runtimePersistentHash([padTag('pp:tariff:v1:advanceEpoch'), tr.addressBytes, le32(from), le32(from + 1n), le32(100), root]));
    await tr.call('advanceEpoch', from + 1n, 100n, root, t);
  };
  let advances = 0;
  const ops = {
    async bootstrapActionLog() { await tr.call('bootstrapActionLog', 24n); },
    async advanceEpoch() { await advance(advances++ === 0 ? charterRoot : tr.ledger()._governanceRoot); },
    async registerSchedule() {
      const eff = tr.ledger()._currentEpoch + 1n;   // effective at the next epoch (Preprod: 2)
      const h = P.registerScheduleActionHash(tr.addressBytes, NODE, b32(0x5c), opId, 100n, eff, tr.ledger()._currentEpoch);
      await approve(h);
      await tr.call('registerSchedule', NODE, b32(0x5c), opId, 100n, eff, signMessage(P.signerMessage(h), validator.sk), t);
      sid = tr.ledger()._activeScheduleByNode.lookup(NODE);
    },
    async registerLane() {
      const l = laneFor(sid, tr.ledger()._currentEpoch + 1n);   // the schedule's epoch
      t += 1n;
      await approve(registerLaneActionHash(tr.addressBytes, l, tr.ledger()._currentEpoch, t));
      await tr.call('registerLane', ...laneArgs(l), charterProof, t);
    },
    async retuneClass() {
      t += 100n;
      tr.setTime(t);
      const nonce = nextRetuneNonce(tr.ledger(), opId, sid);
      const auth = P.retuneAuthHash(tr.addressBytes, sid, b32(0xc1), WITH_LANE, 100n, tr.ledger()._currentEpoch, nonce, t);
      await tr.call('retuneClass', sid, b32(0xc1), WITH_LANE, 100n, operator.pk, signMessage(P.signerMessage(auth), operator.sk), nonce, t,
        { quotient: 20n, remainder: 0n }, { quotient: 20n, remainder: 0n });
    },
    async ebtMirror() {
      syncTree();
      await ebt.call('syncRegistryRoot');
      const s = setupSeqs(entries);
      await ebt.call('mirrorScheduleLifecycle', entries[s.schedule], tr.ledger()._registeredSchedules.lookup(sid), tree.proof(s.schedule));
      const { findLane } = await import('../../tooling/tariff/lane.mjs');
      await ebt.call('mirrorRegisterLane', entries[s.lane], findLane(tr.ledger(), sid, b32(0x71), 1n), tree.proof(s.lane));
      await ebt.call('mirrorClassStatutoryTotal', entries[s.cls], sid, b32(0xc1), WITH_LANE, 100n, t, tree.proof(s.cls));
    },
    async k5Swap() { /* owner op 1; no tariff dependency, not part of this order check */ },
  };
  await runSetup(G16_SETUP.map((s) => s.op), ops);
  assert.equal(tr.ledger()._currentEpoch, 2n, 'schedule and lane live at epoch 2');
  assert.equal(ebt.ledger()._registryActionLogCountMirror, tr.ledger()._actionSeq);
});

test('SO-5 (negative): the earlier G16 plan (retune at step 4, lanes at step 5) is refused at the retune', { skip }, async () => {
  const { tr, trMod, approve, validator, operator } = await freshSuite();
  const P = trMod.pureCircuits;
  const opId = P.operatorKeyId(operator.pk);
  await tr.call('bootstrapActionLog', 24n);
  await approve(runtimePersistentHash([padTag('pp:tariff:v1:advanceEpoch'), tr.addressBytes, le32(0n), le32(1n), le32(100), charterRoot]));
  await tr.call('advanceEpoch', 1n, 100n, charterRoot, T0);
  const h = P.registerScheduleActionHash(tr.addressBytes, NODE, b32(0x5c), opId, 100n, 2n, 1n);
  await approve(h);
  await tr.call('registerSchedule', NODE, b32(0x5c), opId, 100n, 2n, signMessage(P.signerMessage(h), validator.sk), T0);
  const sid = tr.ledger()._activeScheduleByNode.lookup(NODE);
  const t = T0 + 100n;
  tr.setTime(t);
  const auth = P.retuneAuthHash(tr.addressBytes, sid, b32(0xc1), WITH_LANE, 100n, 1n, 1n, t);
  await assert.rejects(tr.call('retuneClass', sid, b32(0xc1), WITH_LANE, 100n, operator.pk, signMessage(P.signerMessage(auth), operator.sk), 1n, t,
    { quotient: 20n, remainder: 0n }, { quotient: 20n, remainder: 0n }), MISMATCH);
});
