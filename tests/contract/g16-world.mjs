// The G16 test world: the compiled contracts in memory, in the Preprod state
// after the ceremony (council, TariffRegistry with the zero charter root and
// K3, EBT bound to both), and every G16 step as the tools run it. Shared by
// tests/contract/g16-setup.test.mjs and post-g16.test.mjs.
import assert from 'node:assert/strict';
import { buildExists, loadContract, deploy, createWorld, b32, hex } from '../parity/harness.mjs';
import { newCouncilKey, approvalDigest, signDigest } from './council-signer.mjs';
import { newOwnerKey, signOwnerAction } from './owner-signer.mjs';
import { newMachineKey, signMessage } from './machine-signer.mjs';
import { ActionLogTree } from './settle-world.mjs';
import { G16_SETUP } from '../../tooling/devnet/setup-order.mjs';
import { parseG16Params, planBootstrap, planLane, planRetune, planEbtMirror, planK5Swap, g16Rows } from '../../tooling/g16/g16-lib.mjs';
import { ACTIONS } from '../../tooling/council/council-actions.mjs';

export const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
export const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
export const T = 2_000_000n;   // block time and every stamp (retune and settle need recent ones)
export const K3 = 3200n;
export const h = (b) => hex(b);
export const pt = (p) => ({ x: String(p.x), y: String(p.y) });
export const SPLIT = { producerShareBps: '5700', ldShareBps: '1000', opsShareBps: '2000', daoShareBps: '500', operatorMarginBps: '500', statutoryTotalBps: '300' };

export function rawParams(keys, o = {}) {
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
export async function preprodWorld({ params } = {}) {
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
export async function runAll(w, upTo) {
  for (const s of G16_SETUP) {
    const row = w.rows().find((r) => r.id === s.id);
    if (!row.state.startsWith('done')) await w.steps[s.id]();
    if (s.id === upTo) return;
  }
}

