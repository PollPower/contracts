// G16 (post-deploy setup) on the compiled contracts, from the Preprod starting
// state: TariffRegistry deployed with the zero charter root and K3, EBT bound to
// it, nothing else. The order is G16_SETUP (tooling/devnet/setup-order.mjs) and
// every call is what tooling/g16/g16-lib.mjs plans and the council actions in
// tooling/council/council-actions.mjs prepare / call / verify, so the scripts
// run exactly this. Ported from wi16-g16-prep (4f2a99c) to the ultrareview
// build: lanes before the advance that makes them live, then the retune.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, loadContract, deploy, createWorld, b32, hex, runtimePersistentHash } from '../parity/harness.mjs';
import { newCouncilKey, approvalDigest, signDigest } from './council-signer.mjs';
import { newOwnerKey, signOwnerAction } from './owner-signer.mjs';
import { newMachineKey, signMessage } from './machine-signer.mjs';
import { newChipKey, chipHwId, signSettle, sessionFrom16 } from './hat-signer.mjs';
import { ActionLogTree } from './settle-world.mjs';
import { le32, pad32 } from '../../tooling/bytes.mjs';
import { G16_SETUP } from '../../tooling/devnet/setup-order.mjs';
import { planSettle } from '../../tooling/settle/settle-plan.mjs';
import {
  parseG16Params, charterTree, planBootstrap, planCharter, planSchedule, planLane, planAdvance, advanceChecks, planRetune,
  planEbtMirror, planK5Swap, advanceEpochActionHash, liveLaneTotal, g16Rows, G16_HANDLERS,
} from '../../tooling/g16/g16-lib.mjs';
import { ACTIONS } from '../../tooling/council/council-actions.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const T = 2_000_000n;   // block time and every stamp (retune and settle need recent ones)
const K3 = 3200n;
const h = (b) => hex(b);
const pt = (p) => ({ x: String(p.x), y: String(p.y) });
const SPLIT = { producerShareBps: '5700', ldShareBps: '1000', opsShareBps: '2000', daoShareBps: '500', operatorMarginBps: '500', statutoryTotalBps: '300' };

function rawParams(keys, o = {}) {
  return {
    charter: { nodeIds: [h(b32(0x0e)), h(b32(0x0f)), h(b32(0x10))] },
    refRateFiatPerKwh: String(K3),
    schedule: { nodeId: h(b32(0x10)), scheduleHashHex: h(b32(0x5c)), operatorPk: pt(keys.operator.pk) },
    class: { classPathHex: h(b32(0xc1)), rateFiatPerKwh: String(K3), split: SPLIT },
    statutoryAccounts: [h(b32(0x72))],
    lanes: [{ laneKindByte: '1', leviedByHex: h(b32(0x71)), bpsShare: '300', remitAddressHex: h(b32(0x72)), basis: '0',
      applicabilityHashHex: h(b32(0x73)), statuteRefHashHex: h(b32(0x74)), remittanceMode: '1' }],
    meterAuthority: { newPk: pt(keys.newHat.pk) },
    ...o,
  };
}

/** The Preprod state after the ceremony: council, TR (zero root, K3), EBT. */
async function preprodWorld({ params } = {}) {
  const world = createWorld();
  const ms = await loadContract('multisig-v8');
  const trMod = await loadContract('tariff-registry-v1');
  const ebtMod = await loadContract('ebt-v8');
  const councilKeys = Array.from({ length: 7 }, newCouncilKey);   // 3 live slots, the rest padding
  const council = world.register(await deploy(ms, {}, [councilKeys.map((k) => k.point), 3n, 2n], {}, { world }), ms, 'multisig-v8');
  const approvals = [];   // every approve call: [hashHex, slot]
  const approve = async (hash, slots = [0, 2]) => {
    for (const i of slots) {
      approvals.push([h(hash), i]);
      await council.call('approve', hash, BigInt(i), signDigest(approvalDigest(ms, council.addressBytes, hash, 0n), councilKeys[i].sk));
    }
  };
  const keys = { validator: newMachineKey(), operator: newMachineKey(), owner: newOwnerKey(), hat: newMachineKey(), newHat: newMachineKey(), escrow: newMachineKey() };
  const charter = { proof: null };   // the witness answers from the params under test
  const tr = await deploy(trMod, {
    charter_membership_proof: (ctx, nodeId) => [ctx.privateState, charter.proof(nodeId)],
    witness_divmod: (ctx, n, d) => [ctx.privateState, { quotient: n / d, remainder: n % d }],
    action_log_path_bits: (ctx, seq) => [ctx.privateState, Array.from({ length: 24 }, (_, i) => ((seq >> BigInt(i)) & 1n) === 1n)],
  }, [{ bytes: council.addressBytes }, b32(0), K3, keys.validator.pk], {}, { world });
  world.register(tr, trMod, 'tariff-registry-v1');
  const ebt = await deploy(ebtMod, {}, [keys.owner.pk, keys.hat.pk, { bytes: council.addressBytes }, { bytes: b32(0x21) }, { bytes: b32(0x23) },
    keys.escrow.pk, { bytes: tr.addressBytes }], {}, { world });
  for (const c of [council, tr, ebt]) c.setTime(T);
  const g = parseG16Params(params ? params(keys) : rawParams(keys), { refRate: K3 });
  charter.proof = g.charterProof;
  const actionLog = () => {
    const L = tr.ledger(), tree = new ActionLogTree(), entries = [];
    for (let i = 0n; i < L._actionSeq; i++) { const e = L._actionLog.lookup(i); entries.push(e); tree.append(e.payloadHash); }
    return { tree, entries };
  };
  const byBuild = { 'tariff-registry-v1': tr, 'ebt-v8': ebt, 'multisig-v8': council };
  const mods = { 'tariff-registry-v1': trMod, 'ebt-v8': ebtMod, 'multisig-v8': ms };
  // The council actions' context, on the in-memory contracts.
  const rec = { council: h(council.addressBytes), tr: h(tr.addressBytes), ebt: h(ebt.addressBytes) };
  const ctx = { rec, inputs: { tariff: { refRateFiatPerKwh: String(K3) } }, g16: g, ledger: async (b) => byBuild[b].ledger(), module: async (b) => mods[b] };
  /** A council action end to end: prepare (hash), 2-of-3 approval, call, verify. */
  const councilAction = async (name, o = {}) => {
    const a = ACTIONS[name];
    const prep = await a.prepare(ctx, T, o);
    await approve(prep.actionHash);
    const p = { ...rec, ...prep.fields, time: String(T), actionHash: h(prep.actionHash) };
    const sign = a.signer ? (msg) => signMessage(msg, keys[a.signer].sk) : undefined;
    const call = await a.call(ctx, p, sign);
    await byBuild[call.build].call(call.circuit, ...call.args);
    const checks = await a.verify(ctx, p);
    assert.ok(checks.every(([ok]) => ok), `${name} verify: ${JSON.stringify(checks.map(([ok, m]) => `${ok} ${m}`))}`);
    return { prep, p, checks };
  };
  const run = (c, plan) => c.call(plan.circuit, ...plan.args);
  /** One G16_SETUP step by id, as the tools run it (council steps through council-actions). */
  const steps = {
    bootstrap: async () => { const p = planBootstrap(tr.ledger()); if (!p.done) await run(tr, p); },
    charter: () => councilAction('tr-charter'),
    schedule: () => councilAction('tr-schedule'),
    lanes: async () => {
      for (let i = 0; i < g.lanes.length; i++) if (!planLane(tr.addressBytes, tr.ledger(), g, i, T).done) await councilAction('tr-lane', { lane: i });
    },
    advance: () => councilAction('tr-advance'),
    retune: async () => {
      const p = planRetune(trMod.pureCircuits, tr.addressBytes, tr.ledger(), g, T);
      if (p.done) return;
      p.args[5] = signMessage(p.signerMessage, keys.operator.sk);
      await run(tr, p);
    },
    'ebt-mirror': async () => { const { tree, entries } = actionLog(); for (const c of planEbtMirror(tr.ledger(), ebt.ledger(), g, tree, entries)) await run(ebt, c); },
    'k5-swap': async () => {
      const p = planK5Swap(ebt.ledger(), g);
      if (p.done) return;
      await ebt.call(p.circuit, ...p.args, signOwnerAction(ebtMod, ebt, p.circuit, p.args, { sk: keys.owner.sk }));
    },
  };
  const rows = () => g16Rows({ trP: trMod.pureCircuits, tr: tr.addressBytes, trL: tr.ledger(), eL: ebt.ledger(), g, t: T, actionLog: actionLog() });
  return { world, tr, trMod, ebt, ebtMod, council, ms, approve, approvals, keys, g, steps, actionLog, charter, ctx, councilAction, rows, rec };
}

/**
 * Every G16 step, in G16_SETUP order, by id, as an operator runs them: read
 * the status first and skip what the chain already has (a resumed run).
 */
async function runAll(w, upTo) {
  for (const s of G16_SETUP) {
    const row = w.rows().find((r) => r.id === s.id);
    if (!row.state.startsWith('done')) await w.steps[s.id]();
    if (s.id === upTo) return;
  }
}

test('G16-0: G16_SETUP drives the tools: every step has an id and a handler, and no handler is outside the order', () => {
  const ids = G16_SETUP.map((s) => s.id);
  assert.deepEqual(ids, ['bootstrap', 'charter', 'schedule', 'lanes', 'advance', 'retune', 'ebt-mirror', 'k5-swap']);
  assert.deepEqual(Object.keys(G16_HANDLERS).sort(), [...ids].sort());
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(G16_SETUP.map((s) => s.op), ['bootstrapActionLog', 'advanceEpoch', 'registerSchedule', 'registerLane', 'advanceEpoch', 'retuneClass', 'ebtMirror', 'k5Swap']);
});

test('G16-1: the whole setup in the G16_SETUP order, every step then reads done, and a settle pays the lane', { skip }, async () => {
  const w = await preprodWorld();
  await runAll(w);
  const L = w.tr.ledger();
  assert.equal(L._currentEpoch, 2n, 'charter epoch 1, then the advance that makes the schedule and lanes live');
  assert.equal(h(L._governanceRoot), h(w.g.charterRoot));
  assert.equal(L._refRateFiatPerKwh, K3, 'K3 re-passed unchanged by both advances');
  const sid = L._activeScheduleByNode.lookup(b32(0x10));
  assert.equal(L._registeredSchedules.lookup(sid).effectiveEpoch, 2n);
  assert.equal(liveLaneTotal(L, sid), 300n);
  const E = w.ebt.ledger();
  assert.equal(E._scheduleLiveMirror.lookup(sid), true);
  assert.equal(E._registeredLanesMirror.size(), 1n);
  assert.equal(E._meterAuthorityPubkey.x, w.keys.newHat.pk.x, 'K5 swapped');
  // Every step now reads done, in order.
  const rows = w.rows();
  assert.deepEqual(rows.map((r) => r.id), ['bootstrap', 'charter', 'schedule', 'lanes', 'advance', 'retune', 'ebt-mirror', 'k5-swap']);
  for (const r of rows) assert.match(r.state, /^done/, `${r.id}: ${r.state}`);

  // A settle on the set-up suite (producer attested by the owner, chip bound by
  // the council, HAT countersigned by the NEW meter-authority key) pays the lane.
  const { ebt, ebtMod, keys } = w;
  const P = ebtMod.pureCircuits;
  const producer = { key: b32(0x63), meter: b32(0x65), payout: b32(0x64) };
  const attKey = runtimePersistentHash([producer.key, producer.meter]);
  const attArgs = [attKey, producer.key, producer.meter, 1n, b32(0x53), T];
  await ebt.call('attestProducerOwnership', ...attArgs, signOwnerAction(ebtMod, ebt, 'attestProducerOwnership', attArgs, { sk: keys.owner.sk }));
  const chip = newChipKey();
  await w.approve(P.councilChipHash(ebt.addressBytes, 1n, chip.pk, chipHwId(chip), producer.meter, producer.key, { bytes: producer.payout }, sid, w.g.klass.classPath, T));
  await ebt.call('registerChip', chip.pk, chipHwId(chip), producer.meter, producer.key, { bytes: producer.payout }, sid, w.g.klass.classPath, T);
  const amount = 10_000n;
  const f = { sessionID: sessionFrom16(b32(0x01).slice(0, 16)), amount, producerKey: producer.key, producerAddr: { bytes: producer.payout },
    meterKeyHash: producer.meter, chipHwId: chipHwId(chip), chipSessionUwh: amount * 1000n, chipUptimeMs: 3_600_000n, chipNonce: 1n };
  const s = signSettle(ebtMod, ebt, f, { chip, hatSk: keys.newHat.sk });
  const { args, split } = planSettle({ ebtModule: ebtMod, ledger: ebt.ledger(), registryLedger: w.tr.ledger(), fields: f, chip: s, currentTime: T });
  assert.deepEqual(split.lanes, [300n, 0n, 0n, 0n], '3% of 10000 to the statutory lane (slot 0 of 4)');
  await ebt.call('settle', ...args);
  assert.equal(ebt.ledger()._settledSessions.member(f.sessionID), true);
});

test('G16-2: the approval hash advanceEpoch consumes is the JS one (6 fields, no currentTime); any other rate or root is refused', { skip }, async () => {
  const w = await preprodWorld();
  await w.steps.bootstrap();
  const tr = w.tr.addressBytes;
  // The registry's own hash, recomputed from the contract source layout.
  const own = (cur, next, rate, root) => runtimePersistentHash([pad32('pp:tariff:v1:advanceEpoch'), tr, le32(cur), le32(next), le32(rate), root]);
  assert.equal(h(advanceEpochActionHash(tr, 0n, 1n, K3, w.g.charterRoot)), h(own(0n, 1n, K3, w.g.charterRoot)));
  await w.approve(advanceEpochActionHash(tr, 0n, 1n, K3 + 1n, w.g.charterRoot));
  await assert.rejects(w.tr.call('advanceEpoch', 1n, K3, w.g.charterRoot, T), /FEDERATION_APPROVAL_INVALID/);
  await w.approve(advanceEpochActionHash(tr, 0n, 1n, K3, b32(0x99)));
  await assert.rejects(w.tr.call('advanceEpoch', 1n, K3, w.g.charterRoot, T), /FEDERATION_APPROVAL_INVALID/);
  await w.approve(advanceEpochActionHash(tr, 0n, 1n, K3, w.g.charterRoot), [0]);   // one of three
  await assert.rejects(w.tr.call('advanceEpoch', 1n, K3, w.g.charterRoot, T), /FEDERATION_APPROVAL_INVALID/);
  await w.approve(advanceEpochActionHash(tr, 0n, 1n, K3, w.g.charterRoot), [2]);   // the second of three
  await w.tr.call('advanceEpoch', 1n, K3, w.g.charterRoot, T);
  assert.equal(w.tr.ledger()._currentEpoch, 1n);
});

test('G16-3 (negative): a node outside the charter cannot get a schedule, even with a council approval', { skip }, async () => {
  const w = await preprodWorld();
  await runAll(w, 'charter');
  assert.throws(() => charterTree(w.g.nodeIds).proof(b32(0x44)), /not in the charter/);
  const P = w.trMod.pureCircuits;
  const outsider = b32(0x44);
  const opId = P.operatorKeyId(w.keys.operator.pk);
  const ah = P.registerScheduleActionHash(w.tr.addressBytes, outsider, b32(0x5c), opId, K3, 2n, 1n);
  await w.approve(ah);
  w.charter.proof = () => w.g.charterProof(b32(0x10));   // a real proof, for another node
  await assert.rejects(w.tr.call('registerSchedule', outsider, b32(0x5c), opId, K3, 2n, signMessage(P.signerMessage(ah), w.keys.validator.sk), T));
});

test('G16-4 (negative): every step out of order is refused before any transaction', { skip }, async () => {
  const w = await preprodWorld();
  const P = w.trMod.pureCircuits, tr = w.tr.addressBytes;
  const L = () => w.tr.ledger();
  assert.throws(() => planCharter(tr, L(), w.g, T), /bootstrap/);
  await w.steps.bootstrap();
  assert.throws(() => planSchedule(P, tr, L(), w.g, T), /charter root first/);
  await w.steps.charter();
  assert.throws(() => planLane(tr, L(), w.g, 0, T), /schedule first/);
  assert.throws(() => planAdvance(tr, L(), w.g, T), /schedule first/);
  await w.steps.schedule();
  assert.throws(() => planAdvance(tr, L(), w.g, T), /lane 0 is not registered/);
  assert.throws(() => planRetune(P, tr, L(), w.g, T), /not live yet/);
  await w.steps.lanes();
  assert.throws(() => planRetune(P, tr, L(), w.g, T), /not live yet/);
  const a = w.actionLog();
  assert.throws(() => planEbtMirror(L(), w.ebt.ledger(), w.g, a.tree, a.entries), /retune the class first/);
  await w.steps.advance();
  // A lane registered after the advance would only go live an epoch later: refused for G16.
  assert.match(planLane(tr, L(), w.g, 0, T).done, /registered/);
  await w.steps.retune();
  assert.equal(w.rows().find((r) => r.id === 'ebt-mirror').state.startsWith('NEXT'), true);
});

test('G16-5 (negative): the K5 swap needs the owner key over exactly these arguments', { skip }, async () => {
  const w = await preprodWorld();
  const p = planK5Swap(w.ebt.ledger(), w.g);
  const other = newMachineKey();
  const forged = signOwnerAction(w.ebtMod, w.ebt, p.circuit, [1n, p.args[1], other.pk], { sk: w.keys.owner.sk });
  await assert.rejects(w.ebt.call(p.circuit, ...p.args, forged), /Only owner/);
  const notOwner = signOwnerAction(w.ebtMod, w.ebt, p.circuit, p.args, { sk: newOwnerKey().sk });
  await assert.rejects(w.ebt.call(p.circuit, ...p.args, notOwner), /Only owner/);
  await w.steps['k5-swap']();
  assert.equal(w.ebt.ledger()._meterAuthorityPubkey.y, w.keys.newHat.pk.y);
});

test('G16-6 (negative): bad parameters are refused before anything is planned', { skip }, async () => {
  const k = { operator: newMachineKey(), newHat: newMachineKey() };
  const bad = (o, re) => assert.throws(() => parseG16Params(rawParams(k, o), { refRate: K3 }), re);
  bad({ refRateFiatPerKwh: '3300' }, /differs from K3/);
  bad({ charter: { nodeIds: [h(b32(0x0e)), h(b32(0x0e))] } }, /duplicate charter node/);
  bad({ charter: { nodeIds: [h(b32(0))] } }, /cannot be zero/);
  bad({ charter: { nodeIds: [h(b32(0x0e))] } }, /schedule.nodeId is not in charter/);
  const base = rawParams(k);
  bad({ class: { ...base.class, rateFiatPerKwh: '3841' } }, /outside the ±20% band/);
  bad({ class: { ...base.class, split: { ...base.class.split, daoShareBps: '501' } } }, /sums to 10001/);
  bad({ class: { ...base.class, split: { ...base.class.split, ldShareBps: '100', daoShareBps: '1400' } } }, /LD floor/);
  bad({ lanes: [{ ...base.lanes[0], remitAddressHex: h(b32(0x99)) }] }, /not a PollPower statutory account/);
  bad({ lanes: [{ ...base.lanes[0], remittanceMode: '0' }] }, /remittanceMode 1/);
  bad({ lanes: [{ ...base.lanes[0], bpsShare: '200' }] }, /lanes sum to 200/);
  bad({ lanes: [{ ...base.lanes[0], leviedByHex: h(b32(0)) }] }, /leviedByHex cannot be zero/);
  bad({ lanes: Array.from({ length: 5 }, (_, i) => ({ ...base.lanes[0], leviedByHex: h(b32(0x80 + i)), bpsShare: '60' })) }, /at most 4 lanes/);
  bad({ schedule: { ...base.schedule, operatorPk: { x: '1', y: '2' } } }, /operatorPk/);
  bad({ meterAuthority: { newPk: { x: '5', y: '7' } } }, /meterAuthority.newPk/);
  assert.ok(parseG16Params(rawParams(k), { refRate: K3 }).charterRoot);
});

test('G16-7: tr-advance verifies the epoch, the schedule and every lane live; it re-passes K3 and the charter root', { skip }, async () => {
  const two = (keys) => {
    const r = rawParams(keys);
    return { ...r, lanes: [{ ...r.lanes[0], bpsShare: '200' }, { ...r.lanes[0], leviedByHex: h(b32(0x75)), bpsShare: '100' }] };
  };
  const w = await preprodWorld({ params: two });
  await runAll(w, 'lanes');
  const plan = planAdvance(w.tr.addressBytes, w.tr.ledger(), w.g, T);
  assert.deepEqual(plan.args.slice(0, 3), [2n, K3, w.g.charterRoot]);
  assert.equal(h(plan.actionHash), h(advanceEpochActionHash(w.tr.addressBytes, 1n, 2n, K3, w.g.charterRoot)));
  // Before: nothing live; the checks say so.
  assert.ok(advanceChecks(w.tr.ledger(), w.g, 2n).some(([ok]) => !ok));
  const { checks } = await w.councilAction('tr-advance');
  const text = checks.map(([, m]) => m).join('\n');
  assert.match(text, /epoch 2/);
  assert.match(text, /schedule .* live/);
  assert.equal(checks.filter(([, m]) => /^lane \d/.test(m)).length, 2, 'one check per lane');
  assert.match(text, /live lane total 300 bps = class statutory 300/);
  // Done now: preparing it again is refused (nothing approved twice).
  await assert.rejects(ACTIONS['tr-advance'].prepare(w.ctx, T), /REFUSED: advance: .*epoch 2/);
});

test('G16-8 (negative): the retune pre-check refuses a statutory share that differs from the live lane total', { skip }, async () => {
  const w = await preprodWorld();
  await runAll(w, 'advance');
  // An extra lane on the schedule, registered and made live outside the params.
  const sid = w.tr.ledger()._activeScheduleByNode.lookup(b32(0x10));
  const extra = { ...w.g.lanes[0], scheduleId: sid, leviedBy: b32(0x77), bpsShare: 200n, effectiveEpoch: 3n };
  const { registerLaneActionHash, registerLaneArgs } = await import('../../tooling/tariff/lane.mjs');
  await w.approve(registerLaneActionHash(w.tr.addressBytes, extra, 2n, T));
  await w.tr.call('registerLane', ...registerLaneArgs(extra), w.g.charterProof(w.g.schedule.nodeId), T);
  await w.approve(advanceEpochActionHash(w.tr.addressBytes, 2n, 3n, K3, w.g.charterRoot));
  await w.tr.call('advanceEpoch', 3n, K3, w.g.charterRoot, T);
  assert.equal(liveLaneTotal(w.tr.ledger(), sid), 500n);
  assert.throws(() => planRetune(w.trMod.pureCircuits, w.tr.addressBytes, w.tr.ledger(), w.g, T),
    /RETUNE_STATUTORY_MISMATCH pre-check: the schedule's live lane total is 500 bps, the class statutory share 300/);
  // The contract would have refused it the same way.
  const p = planRetune(w.trMod.pureCircuits, w.tr.addressBytes, w.tr.ledger(), w.g, T, { skipPrecheck: true });
  p.args[5] = signMessage(p.signerMessage, w.keys.operator.sk);
  await assert.rejects(w.tr.call(p.circuit, ...p.args), /RETUNE_STATUTORY_MISMATCH/);
});

test('G16-9: resume after the advance lands: every earlier step reads done, nothing is approved twice, the rest completes', { skip }, async () => {
  const w = await preprodWorld();
  await runAll(w, 'advance');   // stop here: as if the operator's session ended after the advance landed
  const approvedBefore = w.approvals.length;
  const council = () => w.council.ledger()._approvals.size();
  const recordedBefore = council();
  // Resume: re-read the chain. Every step up to the advance reads done; the next is the retune.
  const rows = w.rows();
  const upTo = rows.findIndex((r) => r.id === 'advance');
  for (const r of rows.slice(0, upTo + 1)) assert.match(r.state, /^done/, `${r.id}: ${r.state}`);
  assert.match(rows[upTo + 1].state, /^NEXT/);
  // The council actions refuse to prepare anything already done (no second approval).
  for (const [name, o] of [['tr-charter'], ['tr-schedule'], ['tr-lane', { lane: 0 }], ['tr-advance']]) {
    await assert.rejects(ACTIONS[name].prepare(w.ctx, T, o), /REFUSED/, name);
  }
  // Run everything again from the top, as a resumed operator would.
  await runAll(w);
  assert.equal(w.approvals.length, approvedBefore, 'no approval was submitted again');
  assert.equal(council(), recordedBefore, 'the council recorded no new approval');
  for (const r of w.rows()) assert.match(r.state, /^done/, `${r.id}: ${r.state}`);
});
