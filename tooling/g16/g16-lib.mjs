// @ts-check
// G16: the post-deploy setup of the suite (TariffRegistry v1, EBT v8), as pure
// planning code. Every function here takes ledger snapshots and returns the
// exact circuit call to make (and, for council-gated calls, the action hash the
// council approves), or { done } when the chain already has it. Nothing here
// touches a network or a key: tooling/g16/g16-step.mjs and
// tooling/council/council-approve.mjs do the I/O, and
// tests/contract/g16-setup.test.mjs runs the same plans on the compiled
// contracts in memory.
//
// The order is G16_SETUP (tooling/devnet/setup-order.mjs), the only copy:
// bootstrap, charter (advanceEpoch to 1), schedule (effective 2), every lane
// (effective 2), advance (advanceEpoch to 2: schedule and lanes live), retune
// (statutory share = the live lane total), EBT mirror, K5 swap. Ported from
// wi16-g16-prep (4f2a99c), which retuned before registering the lanes; the
// ultrareview build refuses that (RETUNE_STATUTORY_MISMATCH).
import * as RT from '@midnight-ntwrk/compact-runtime';
import { G16_SETUP } from '../devnet/setup-order.mjs';
import { assertJubjubKey } from '../keys/jubjub-point.mjs';
import { registerLaneActionHash, registerLaneArgs, assertPollPowerRemit } from '../tariff/lane.mjs';
import { classKeyOf, laneKeyOf, registryClassKeyOf } from '../settle/settle-plan.mjs';
import { nextRetuneNonce } from '../devnet/gate-lib.mjs';
import { bytesToHex as hex, eqBytes as eq, le32, pad32 } from '../bytes.mjs';

export { hex };
export const CHARTER_DEPTH = 12;
export const ACTION_LOG_DEPTH = 24n;
export const MAX_LANES = 4;   // EBT settle has four lane slots
const RETUNE_MIN_INTERVAL_S = 60n;
/** Action-log kinds (tariff-registry-v1.compact emitAction calls). */
export const KIND = Object.freeze({ SCHEDULE: 0, LANE: 1, RETUNE: 2, SCHEDULE_RETIRED: 3, EPOCH: 4, NATIONAL: 5, LANE_RETIRED: 7 });

const ZERO = new Uint8Array(32);
const V = (/** @type {number} */ n) => new RT.CompactTypeVector(n, new RT.CompactTypeBytes(32));
const ph = (/** @type {Uint8Array[]} */ parts) => RT.persistentHash(V(parts.length), parts);
const isZero = (/** @type {Uint8Array} */ b) => eq(b, ZERO);

/** 32-byte hex (64 chars, optional 0x) to bytes, or throws naming the field. */
export function hex32(/** @type {unknown} */ v, /** @type {string} */ name) {
  const s = String(v ?? '').toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error(`${name} must be 32 bytes of hex (64 characters)`);
  return Uint8Array.from(Buffer.from(s, 'hex'));
}

// ---------------------------------------------------------------------------
// Charter tree (TR assertCharterMembership): depth 12, leaf = H(pad("pp:fed:charter:leaf"), nodeId),
// inner = H(pad("pp:fed:charter:node"), left, right). An empty subtree is 32
// zero bytes at every level (as the devnet and the contract tests build it).
// ---------------------------------------------------------------------------

/** @param {Uint8Array[]} nodeIds in leaf order @returns {{ root: Uint8Array, proof: (nodeId: Uint8Array) => { siblings: Uint8Array[], indices: boolean[] } }} */
export function charterTree(nodeIds) {
  if (!nodeIds.length) throw new Error('the charter needs at least one node');
  if (nodeIds.length > 2 ** CHARTER_DEPTH) throw new Error(`the charter holds at most ${2 ** CHARTER_DEPTH} nodes`);
  const seen = new Set();
  for (const n of nodeIds) {
    if (!(n instanceof Uint8Array) || n.length !== 32) throw new Error('charter node ids must be 32 bytes');
    if (isZero(n)) throw new Error('a charter node id cannot be zero');
    if (seen.has(hex(n))) throw new Error(`duplicate charter node id ${hex(n)}`);
    seen.add(hex(n));
  }
  const leafTag = pad32('pp:fed:charter:leaf'), nodeTag = pad32('pp:fed:charter:node');
  /** @type {Uint8Array[][]} */
  const levels = [nodeIds.map((n) => ph([leafTag, n]))];
  for (let l = 0; l < CHARTER_DEPTH; l++) {
    const cur = levels[l], next = [];
    for (let i = 0; i < cur.length; i += 2) {
      const a = cur[i], b = cur[i + 1] ?? ZERO;
      next.push(isZero(a) && isZero(b) ? ZERO : ph([nodeTag, a, b]));
    }
    levels.push(next);
  }
  const root = levels[CHARTER_DEPTH][0];
  return {
    root,
    proof(nodeId) {
      let idx = nodeIds.findIndex((n) => eq(n, nodeId));
      if (idx < 0) throw new Error(`node ${hex(nodeId)} is not in the charter`);
      const siblings = [], indices = [];
      for (let l = 0; l < CHARTER_DEPTH; l++) {
        const right = idx % 2 === 1;
        indices.push(right);
        siblings.push(levels[l][right ? idx - 1 : idx + 1] ?? ZERO);
        idx = Math.floor(idx / 2);
      }
      return { siblings, indices };
    },
  };
}

/**
 * TR advanceEpoch's action hash. The contract has no pure circuit for it; in
 * the ultrareview build (tariff-registry-v1.compact advanceEpoch) it is
 * persistentHash<Vector<6, Bytes<32>>>([pad("pp:tariff:v1:advanceEpoch"), self,
 * currentEpoch, newEpoch, newRate, newGovernanceRoot]), integers as
 * (x as Field) as Bytes<32>; no currentTime. Pinned against the compiled
 * contract by tests/contract/g16-setup.test.mjs G16-2.
 */
export function advanceEpochActionHash(/** @type {Uint8Array} */ tr, /** @type {bigint} */ currentEpoch, /** @type {bigint} */ newEpoch, /** @type {bigint} */ rate, /** @type {Uint8Array} */ root) {
  return ph([pad32('pp:tariff:v1:advanceEpoch'), tr, le32(currentEpoch), le32(newEpoch), le32(rate), root]);
}

/** The sanity-band divmod witnesses retuneClass needs (both edges use ref * band% / 100). */
export function bandDiv(/** @type {bigint} */ refRate, /** @type {bigint} */ bandPct) {
  const n = refRate * bandPct * 100n;
  return { quotient: n / 10000n, remainder: n % 10000n };
}

// ---------------------------------------------------------------------------
// Parameters (an owner-only file outside the repo, like preprod-params.json)
// ---------------------------------------------------------------------------

const BPS = ['producerShareBps', 'ldShareBps', 'opsShareBps', 'daoShareBps', 'operatorMarginBps', 'statutoryTotalBps'];
const uint = (/** @type {unknown} */ v, /** @type {string} */ name, max = 2n ** 64n - 1n) => {
  if (!/^[0-9]+$/.test(String(v ?? ''))) throw new Error(`${name} must be a non-negative integer`);
  const x = BigInt(String(v));
  if (x > max) throw new Error(`${name} is too large`);
  return x;
};
const point = (/** @type {any} */ p, /** @type {string} */ name) => { assertJubjubKey(p, name); return { x: BigInt(p.x), y: BigInt(p.y) }; };

/**
 * Validates the G16 parameters and converts them to contract values.
 * @param {any} raw
 * @param {{ refRate?: bigint, ldFloorBps?: bigint, opsFloorBps?: bigint, bandPct?: bigint }} [o]
 *   refRate: K3 (the deployed reference rate; both advances re-pass it unchanged).
 */
export function parseG16Params(raw, o = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('G16 params: not a JSON object');
  const nodeIds = (raw.charter?.nodeIds ?? []).map((/** @type {unknown} */ n, /** @type {number} */ i) => hex32(n, `charter.nodeIds[${i}]`));
  const tree = charterTree(nodeIds);
  const refRate = uint(raw.refRateFiatPerKwh, 'refRateFiatPerKwh');
  if (refRate === 0n) throw new Error('refRateFiatPerKwh must be positive');
  if (o.refRate !== undefined && refRate !== o.refRate) throw new Error(`refRateFiatPerKwh ${refRate} differs from K3 (${o.refRate}); G16 re-passes K3 unchanged`);

  const s = raw.schedule ?? {};
  const schedule = {
    nodeId: hex32(s.nodeId, 'schedule.nodeId'),
    scheduleHash: hex32(s.scheduleHashHex, 'schedule.scheduleHashHex'),
    operatorPk: point(s.operatorPk, 'schedule.operatorPk'),
  };
  if (!nodeIds.some((n) => eq(n, schedule.nodeId))) throw new Error('schedule.nodeId is not in charter.nodeIds');
  if (isZero(schedule.scheduleHash)) throw new Error('schedule.scheduleHashHex cannot be zero');

  const c = raw.class ?? {};
  const split = Object.fromEntries(BPS.map((k) => [k, uint(c.split?.[k], `class.split.${k}`, 10000n)]));
  const sum = BPS.reduce((a, k) => a + split[k], 0n);
  if (sum !== 10000n) throw new Error(`class.split sums to ${sum} bps, must be exactly 10000`);
  if (split.ldShareBps < (o.ldFloorBps ?? 200n)) throw new Error(`class.split.ldShareBps is below the LD floor (${o.ldFloorBps ?? 200n})`);
  if (split.opsShareBps < (o.opsFloorBps ?? 2000n)) throw new Error(`class.split.opsShareBps is below the ops floor (${o.opsFloorBps ?? 2000n})`);
  const klass = { classPath: hex32(c.classPathHex, 'class.classPathHex'), split, rate: uint(c.rateFiatPerKwh, 'class.rateFiatPerKwh') };
  const delta = bandDiv(refRate, o.bandPct ?? 20n).quotient;
  if (klass.rate < refRate - delta || klass.rate > refRate + delta) throw new Error(`class.rateFiatPerKwh ${klass.rate} is outside the ±${o.bandPct ?? 20n}% band around ${refRate} (${refRate - delta}..${refRate + delta})`);

  const statutoryAccounts = (raw.statutoryAccounts ?? []).map((/** @type {unknown} */ a, /** @type {number} */ i) => hex32(a, `statutoryAccounts[${i}]`));
  const lanes = (raw.lanes ?? []).map((/** @type {any} */ l, /** @type {number} */ i) => {
    const lane = {
      laneKindByte: uint(l.laneKindByte, `lanes[${i}].laneKindByte`, 15n), leviedBy: hex32(l.leviedByHex, `lanes[${i}].leviedByHex`),
      bpsShare: uint(l.bpsShare, `lanes[${i}].bpsShare`, 10000n), remitAddress: hex32(l.remitAddressHex, `lanes[${i}].remitAddressHex`),
      basis: uint(l.basis, `lanes[${i}].basis`, 255n), applicabilityHash: hex32(l.applicabilityHashHex, `lanes[${i}].applicabilityHashHex`),
      statuteRefHash: hex32(l.statuteRefHashHex, `lanes[${i}].statuteRefHashHex`), remittanceMode: uint(l.remittanceMode, `lanes[${i}].remittanceMode`, 255n),
    };
    if (isZero(lane.leviedBy)) throw new Error(`lanes[${i}].leviedByHex cannot be zero`);
    assertPollPowerRemit({ ...lane, scheduleId: ZERO, effectiveEpoch: 1n }, statutoryAccounts);
    return lane;
  });
  if (lanes.length > MAX_LANES) throw new Error(`at most ${MAX_LANES} lanes per schedule (EBT settle has ${MAX_LANES} lane slots); the params have ${lanes.length}`);
  const keys = new Set(lanes.map((/** @type {any} */ l) => `${hex(l.leviedBy)}:${l.laneKindByte}`));
  if (keys.size !== lanes.length) throw new Error('two lanes share (leviedBy, laneKindByte)');
  const laneSum = lanes.reduce((/** @type {bigint} */ a, /** @type {any} */ l) => a + l.bpsShare, 0n);
  if (laneSum !== split.statutoryTotalBps) throw new Error(`the lanes sum to ${laneSum} bps but the class's statutoryTotalBps is ${split.statutoryTotalBps}`);

  const meterAuthorityPk = raw.meterAuthority?.newPk ? point(raw.meterAuthority.newPk, 'meterAuthority.newPk') : null;
  return { nodeIds, charterRoot: tree.root, charterProof: tree.proof, refRate, schedule, klass, statutoryAccounts, lanes, meterAuthorityPk };
}

/** @typedef {ReturnType<typeof parseG16Params>} G16 */

// ---------------------------------------------------------------------------
// Registry reads (the same rules the contract applies)
// ---------------------------------------------------------------------------

const live = (/** @type {any} */ r, /** @type {bigint} */ epoch) =>
  BigInt(r.effectiveEpoch) <= epoch && (BigInt(r.retiredEpoch) === 0n || BigInt(r.retiredEpoch) > epoch);

/**
 * The schedule's live lane total as retuneClass and settleView read it
 * (tariff-registry-v1.compact foldedLaneTotals): the pending part counts once
 * its epoch has come.
 */
export function liveLaneTotal(/** @type {any} */ trL, /** @type {Uint8Array} */ sid) {
  if (!trL._scheduleLaneTotals.member(sid)) return 0n;
  const t = trL._scheduleLaneTotals.lookup(sid);
  const pending = BigInt(t.pendingBps), cur = BigInt(trL._currentEpoch);
  return pending !== 0n && BigInt(t.pendingEpoch) <= cur ? BigInt(t.liveBps) + pending : BigInt(t.liveBps);
}

/** The params' schedule on chain: { sid, rec }, or throws (step schedule first). */
export function activeSchedule(/** @type {any} */ trL, /** @type {G16} */ g) {
  if (!trL._activeScheduleByNode.member(g.schedule.nodeId)) throw new Error('REFUSED: register the schedule first (step schedule)');
  const sid = trL._activeScheduleByNode.lookup(g.schedule.nodeId);
  return { sid, rec: trL._registeredSchedules.lookup(sid) };
}

/** The registry's record of g.lanes[i] on the params' schedule, or null. */
function laneRecord(/** @type {any} */ trL, /** @type {Uint8Array} */ sid, /** @type {any} */ l) {
  const k = laneKeyOf(sid, l.leviedBy, l.laneKindByte);
  return trL._registeredLanes.member(k) ? trL._registeredLanes.lookup(k) : null;
}

/**
 * Fields of a registered lane that differ from the params' lane: every
 * parameter the registry stores (its key, schedule/leviedBy/kind, matched it).
 * @returns {string[]} "field: chain X, params Y" for each difference
 */
function laneDiffs(/** @type {any} */ r, /** @type {any} */ l) {
  /** @type {string[]} */
  const out = [];
  for (const f of ['bpsShare', 'basis', 'remittanceMode']) if (BigInt(r[f]) !== BigInt(l[f])) out.push(`${f}: chain ${r[f]}, params ${l[f]}`);
  for (const f of ['remitAddress', 'applicabilityHash', 'statuteRefHash']) if (!eq(r[f], l[f])) out.push(`${f}: chain ${hex(r[f])}, params ${hex(l[f])}`);
  return out;
}

/** Refuses a registered lane whose fields differ from g.lanes[i] (G16 never reads it as done). */
function assertLaneMatches(/** @type {any} */ r, /** @type {any} */ l, /** @type {number} */ i) {
  const d = laneDiffs(r, l);
  if (d.length) throw new Error(`REFUSED: PARAMS_MISMATCH: lane ${i} is registered with other fields than the params (${d.join('; ')}): `
    + 'retire it or correct the params; G16 does not treat it as done');
}

/** Refuses an active schedule for the params' node whose fields differ from the params. */
function assertScheduleMatches(/** @type {any} */ trP, /** @type {any} */ rec, /** @type {G16} */ g) {
  const s = g.schedule, d = [];
  if (!eq(rec.scheduleHash, s.scheduleHash)) d.push(`scheduleHash: chain ${hex(rec.scheduleHash)}, params ${hex(s.scheduleHash)}`);
  const opId = trP.operatorKeyId(s.operatorPk);
  if (!eq(rec.operatorPubkey, opId)) d.push(`operator key id: chain ${hex(rec.operatorPubkey)}, params ${hex(opId)}`);
  if (BigInt(rec.refRateFiatPerKwh) !== g.refRate) d.push(`refRate: chain ${rec.refRateFiatPerKwh}, params ${g.refRate}`);
  if (d.length) throw new Error(`REFUSED: PARAMS_MISMATCH: schedule for node ${hex(s.nodeId).slice(0, 12)}… is registered with other fields than the params (${d.join('; ')}): `
    + 'retire it or correct the params; G16 does not treat it as done');
}

// ---------------------------------------------------------------------------
// Plans. Each takes ledger snapshots and returns { circuit, args } (+ the
// action hash for council steps), or { done: reason } when the chain already
// has it. They refuse anything out of order.
// ---------------------------------------------------------------------------

export function planBootstrap(/** @type {any} */ trL) {
  if (trL._bootstrapComplete) return { done: 'the action log is bootstrapped' };
  return { circuit: 'bootstrapActionLog', args: [ACTION_LOG_DEPTH] };
}

/** advanceEpoch to install the charter root (the first advance). */
export function planCharter(/** @type {Uint8Array} */ tr, /** @type {any} */ trL, /** @type {G16} */ g, /** @type {bigint} */ t) {
  if (!trL._bootstrapComplete) throw new Error('REFUSED: bootstrap the TariffRegistry action log first');
  if (eq(trL._governanceRoot, g.charterRoot)) return { done: `the charter root is installed (registry at epoch ${trL._currentEpoch})` };
  if (BigInt(trL._refRateFiatPerKwh) !== g.refRate) throw new Error(`REFUSED: the registry's reference rate is ${trL._refRateFiatPerKwh}, the params re-pass ${g.refRate}`);
  const cur = BigInt(trL._currentEpoch), next = cur + 1n;
  return { circuit: 'advanceEpoch', args: [next, g.refRate, g.charterRoot, t], actionHash: advanceEpochActionHash(tr, cur, next, g.refRate, g.charterRoot), epoch: cur };
}

/** registerSchedule, effective the next epoch, minus the validator signature (args[5]). */
export function planSchedule(/** @type {any} */ trP, /** @type {Uint8Array} */ tr, /** @type {any} */ trL, /** @type {G16} */ g, /** @type {bigint} */ t) {
  if (!eq(trL._governanceRoot, g.charterRoot)) throw new Error('REFUSED: install the charter root first (step charter)');
  const s = g.schedule;
  if (trL._activeScheduleByNode.member(s.nodeId)) assertScheduleMatches(trP, trL._registeredSchedules.lookup(trL._activeScheduleByNode.lookup(s.nodeId)), g);
  if (trL._activeScheduleByNode.member(s.nodeId)) return { done: `node ${hex(s.nodeId).slice(0, 12)}… has schedule ${hex(trL._activeScheduleByNode.lookup(s.nodeId)).slice(0, 12)}…` };
  const cur = BigInt(trL._currentEpoch), eff = cur + 1n;
  const opId = trP.operatorKeyId(s.operatorPk);
  const actionHash = trP.registerScheduleActionHash(tr, s.nodeId, s.scheduleHash, opId, g.refRate, eff, cur);
  return { circuit: 'registerSchedule', args: [s.nodeId, s.scheduleHash, opId, g.refRate, eff, null, t], actionHash, signerMessage: trP.signerMessage(actionHash), epoch: cur };
}

/**
 * registerLane for g.lanes[i], effective at the schedule's effective epoch, so
 * every lane goes live with the schedule in one advance (the registry allows
 * one pending epoch per schedule). The charter proof is an argument here.
 */
export function planLane(/** @type {Uint8Array} */ tr, /** @type {any} */ trL, /** @type {G16} */ g, /** @type {number} */ i, /** @type {bigint} */ t) {
  const { sid, rec } = activeSchedule(trL, g);
  const base = g.lanes[i];
  if (!base) throw new Error(`no lane ${i} in the params (have ${g.lanes.length})`);
  const r = laneRecord(trL, sid, base);
  if (r && BigInt(r.retiredEpoch) === 0n) assertLaneMatches(r, base, i);
  if (r && BigInt(r.retiredEpoch) === 0n) return { done: `lane ${i} is registered (effective epoch ${r.effectiveEpoch})` };
  const cur = BigInt(trL._currentEpoch), eff = BigInt(rec.effectiveEpoch);
  if (cur >= eff) {
    throw new Error(`REFUSED: the registry is at epoch ${cur} and the schedule went live at ${eff}: G16 registers every lane before the advance `
      + `(a lane registered now goes live only at epoch ${cur + 1n}, after a further advance and a second retune)`);
  }
  const lane = { ...base, scheduleId: sid, effectiveEpoch: eff };
  assertPollPowerRemit(lane, g.statutoryAccounts);
  return { circuit: 'registerLane', args: [...registerLaneArgs(lane), g.charterProof(g.schedule.nodeId), t], actionHash: registerLaneActionHash(tr, lane, cur, t), epoch: cur, lane };
}

/**
 * advanceEpoch to the schedule's effective epoch (the second advance): the
 * schedule and every lane go live. Re-passes K3 and the charter root.
 * Refused until the schedule and every lane of the params are registered for
 * that epoch and their pending total equals the class's statutory share.
 */
export function planAdvance(/** @type {Uint8Array} */ tr, /** @type {any} */ trL, /** @type {G16} */ g, /** @type {bigint} */ t) {
  const { sid, rec } = activeSchedule(trL, g);
  const cur = BigInt(trL._currentEpoch), eff = BigInt(rec.effectiveEpoch);
  if (cur >= eff) return { done: `the registry is at epoch ${cur}; the schedule is effective from epoch ${eff}` };
  g.lanes.forEach((l, i) => {
    const r = laneRecord(trL, sid, l);
    if (!r || BigInt(r.retiredEpoch) !== 0n) throw new Error(`REFUSED: lane ${i} is not registered (step lanes)`);
    assertLaneMatches(r, l, i);
    if (BigInt(r.effectiveEpoch) !== eff) throw new Error(`REFUSED: lane ${i} is effective at epoch ${r.effectiveEpoch}, the schedule at ${eff}`);
  });
  if (cur + 1n !== eff) throw new Error(`REFUSED: the registry is at epoch ${cur}; the schedule is effective at ${eff}, not the next epoch`);
  if (!eq(trL._governanceRoot, g.charterRoot)) throw new Error('REFUSED: the registry\'s governance root is not the params\' charter root');
  if (BigInt(trL._refRateFiatPerKwh) !== g.refRate) throw new Error(`REFUSED: the registry's reference rate is ${trL._refRateFiatPerKwh}, the params re-pass ${g.refRate}`);
  const t0 = trL._scheduleLaneTotals.member(sid) ? trL._scheduleLaneTotals.lookup(sid) : { liveBps: 0n, pendingBps: 0n, pendingEpoch: 0n };
  const after = BigInt(t0.liveBps) + (BigInt(t0.pendingEpoch) === eff ? BigInt(t0.pendingBps) : 0n);
  if (after !== g.klass.split.statutoryTotalBps) {
    throw new Error(`REFUSED: after the advance the schedule's live lane total would be ${after} bps, the class statutory share is ${g.klass.split.statutoryTotalBps}`);
  }
  return { circuit: 'advanceEpoch', args: [eff, g.refRate, g.charterRoot, t], actionHash: advanceEpochActionHash(tr, cur, eff, g.refRate, g.charterRoot), epoch: cur, target: eff };
}

/**
 * Read-back after the advance (tr-advance verify): the registry at `target`
 * or later, the schedule live, every lane of the params live, the live lane
 * total equal to the class's statutory share, K3 and the charter root unchanged.
 * @returns {[boolean, string][]}
 */
export function advanceChecks(/** @type {any} */ trL, /** @type {G16} */ g, /** @type {bigint} */ target) {
  const cur = BigInt(trL._currentEpoch);
  /** @type {[boolean, string][]} */
  const out = [[cur >= target, `TR epoch ${cur} (approved: epoch ${target})`]];
  if (!trL._activeScheduleByNode.member(g.schedule.nodeId)) return [...out, [false, 'schedule not registered']];
  const { sid, rec } = activeSchedule(trL, g);
  out.push([live(rec, cur), `schedule ${hex(sid).slice(0, 12)}… ${live(rec, cur) ? 'live' : 'NOT live'} at epoch ${cur} (effective ${rec.effectiveEpoch})`]);
  g.lanes.forEach((l, i) => {
    const r = laneRecord(trL, sid, l);
    const ok = !!r && live(r, cur);
    out.push([ok, `lane ${i} (kind ${l.laneKindByte}, ${l.bpsShare} bps): ${r ? `${ok ? 'live' : 'NOT live'} (effective ${r.effectiveEpoch}, retired ${r.retiredEpoch})` : 'not registered'}`]);
  });
  const total = liveLaneTotal(trL, sid), stat = g.klass.split.statutoryTotalBps;
  out.push([total === stat, total === stat ? `live lane total ${total} bps = class statutory ${stat}` : `live lane total ${total} bps, class statutory ${stat} (must be equal)`]);
  out.push([eq(trL._governanceRoot, g.charterRoot) && BigInt(trL._refRateFiatPerKwh) === g.refRate,
    `charter root and reference rate unchanged (K3 ${trL._refRateFiatPerKwh})`]);
  return out;
}

/**
 * retuneClass, minus the operator signature (args[5]); sign `signerMessage`.
 * Pre-check (the contract's RETUNE_STATUTORY_MISMATCH, before any signature
 * or transaction): the class's statutory share equals the schedule's live lane
 * total. `o.skipPrecheck` is for the test that shows the contract refuses too.
 */
export function planRetune(/** @type {any} */ trP, /** @type {Uint8Array} */ tr, /** @type {any} */ trL, /** @type {G16} */ g, /** @type {bigint} */ t, /** @type {{ skipPrecheck?: boolean }} */ o = {}) {
  const { sid, rec } = activeSchedule(trL, g);
  const cur = BigInt(trL._currentEpoch);
  if (!live(rec, cur)) throw new Error(`REFUSED: the schedule is not live yet (effective epoch ${rec.effectiveEpoch}, registry at ${cur}): step advance first`);
  const k = g.klass;
  const ck = registryClassKeyOf(sid, k.classPath);
  const prev = trL._classEntries.member(ck) ? trL._classEntries.lookup(ck) : null;
  if (prev && BPS.every((f) => BigInt(prev.bps[f]) === k.split[f]) && BigInt(prev.rateFiatPerKwh) === k.rate) {
    return { done: `the class has this split and rate (retuned at ${prev.lastUpdatedAt})` };
  }
  if (!o.skipPrecheck) {
    const total = liveLaneTotal(trL, sid);
    if (total !== k.split.statutoryTotalBps) {
      throw new Error(`REFUSED: RETUNE_STATUTORY_MISMATCH pre-check: the schedule's live lane total is ${total} bps, the class statutory share ${k.split.statutoryTotalBps}`);
    }
    if (prev && t < BigInt(prev.lastUpdatedAt) + RETUNE_MIN_INTERVAL_S) {
      throw new Error(`REFUSED: RETUNE_COOLDOWN pre-check: the last retune was stamped ${prev.lastUpdatedAt}; stamp at least ${BigInt(prev.lastUpdatedAt) + RETUNE_MIN_INTERVAL_S}`);
    }
  }
  const opId = trP.operatorKeyId(g.schedule.operatorPk);
  if (!eq(rec.operatorPubkey, opId)) throw new Error('REFUSED: the params operator key is not the schedule\'s operator');
  const div = bandDiv(BigInt(rec.refRateFiatPerKwh), BigInt(trL._SANITY_BAND_PCT));
  const nonce = nextRetuneNonce(trL, opId, sid);
  const auth = trP.retuneAuthHash(tr, sid, k.classPath, k.split, k.rate, cur, nonce, t);
  return { circuit: 'retuneClass', args: [sid, k.classPath, k.split, k.rate, g.schedule.operatorPk, null, nonce, t, div, div], signerMessage: trP.signerMessage(auth) };
}

/**
 * EBT catch-up: syncRegistryRoot when EBT's root mirror is behind, then each
 * item settle reads at exactly its last registry change (settleView): the
 * schedule, every lane of the params (_laneLastSeq) and the class
 * (_classLastSeq). `tree`/`entries` are the action log rebuilt from the TR
 * ledger (checked against the TR root here). Returns the calls in order.
 */
export function planEbtMirror(/** @type {any} */ trL, /** @type {any} */ eL, /** @type {G16} */ g, /** @type {{ root: () => Uint8Array, proof: (seq: number) => any }} */ tree, /** @type {any[]} */ entries) {
  const { sid } = activeSchedule(trL, g);
  if (!eq(tree.root(), trL.registryActionLogRoot)) throw new Error('JS action-log tree != the TariffRegistry root');
  const k = g.klass;
  const ce = trL._classEntries.member(registryClassKeyOf(sid, k.classPath)) ? trL._classEntries.lookup(registryClassKeyOf(sid, k.classPath)) : null;
  if (!ce || BigInt(ce.bps.statutoryTotalBps) !== k.split.statutoryTotalBps) throw new Error('REFUSED: retune the class first (step retune)');
  const calls = [];
  if (BigInt(eL._registryActionLogCountMirror) !== BigInt(trL._actionSeq) || !eq(eL._registryActionLogRootMirror, trL.registryActionLogRoot)) {
    calls.push({ circuit: 'syncRegistryRoot', args: [] });
  }
  const at = (/** @type {Uint8Array} */ key, /** @type {number} */ seq) => eL._mirrorSeq.member(key) && BigInt(eL._mirrorSeq.lookup(key)) === BigInt(seq);
  let sSeq = -1;
  for (let i = entries.length - 1; i >= 0 && sSeq < 0; i--) {
    const e = entries[i];
    if ((Number(e.kind) === KIND.SCHEDULE || Number(e.kind) === KIND.SCHEDULE_RETIRED) && eq(e.scheduleId, sid)) sSeq = i;
  }
  if (sSeq < 0) throw new Error('no schedule entry in the action log');
  if (!at(sid, sSeq)) calls.push({ circuit: 'mirrorScheduleLifecycle', args: [entries[sSeq], trL._registeredSchedules.lookup(sid), tree.proof(sSeq)] });
  for (const l of g.lanes) {
    const key = laneKeyOf(sid, l.leviedBy, l.laneKindByte);
    if (!trL._registeredLanes.member(key)) throw new Error(`REFUSED: lane ${hex(l.leviedBy).slice(0, 12)}…/${l.laneKindByte} is not registered (step lanes)`);
    const seq = Number(trL._laneLastSeq.lookup(key));
    const rec = trL._registeredLanes.lookup(key);
    if (!at(key, seq)) calls.push({ circuit: Number(entries[seq].kind) === KIND.LANE ? 'mirrorRegisterLane' : 'mirrorRetireLane', args: [entries[seq], rec, tree.proof(seq)] });
  }
  const cSeq = Number(trL._classLastSeq.lookup(registryClassKeyOf(sid, k.classPath)));
  if (!at(classKeyOf(sid, k.classPath), cSeq)) {
    calls.push({ circuit: 'mirrorClassStatutoryTotal', args: [entries[cSeq], sid, k.classPath, ce.bps, BigInt(ce.rateFiatPerKwh), BigInt(ce.lastUpdatedAt), tree.proof(cSeq)] });
  }
  return calls;
}

/** K5 swap: EBT execOwnerOp(1, currentOwnerPk, newMeterAuthorityPk); the owner signs over these args at the current _ownerNonce. */
export function planK5Swap(/** @type {any} */ eL, /** @type {G16} */ g) {
  if (!g.meterAuthorityPk) throw new Error('meterAuthority.newPk is missing from the params');
  const cur = eL._meterAuthorityPubkey;
  if (BigInt(cur.x) === g.meterAuthorityPk.x && BigInt(cur.y) === g.meterAuthorityPk.y) return { done: 'EBT uses this meter-authority key' };
  return { circuit: 'execOwnerOp', args: [1n, { x: BigInt(eL._ownerPk.x), y: BigInt(eL._ownerPk.y) }, g.meterAuthorityPk], nonce: BigInt(eL._ownerNonce) };
}

// ---------------------------------------------------------------------------
// The steps of G16_SETUP, by id: how each is run and its current plan.
// ---------------------------------------------------------------------------

/**
 * @typedef {{ trP: any, tr: Uint8Array, trL: any, eL: any, g: G16, t: bigint,
 *   actionLog: { tree: any, entries: any[] } }} PlanCtx
 */

/** id -> { how (the command that runs it), plan(ctx) }. Keys = the ids of G16_SETUP. */
export const G16_HANDLERS = Object.freeze({
  bootstrap: { how: 'g16-step bootstrap', plan: (/** @type {PlanCtx} */ c) => planBootstrap(c.trL) },
  charter: { how: 'council-approve --action tr-charter', plan: (/** @type {PlanCtx} */ c) => planCharter(c.tr, c.trL, c.g, c.t) },
  schedule: { how: 'council-approve --action tr-schedule', plan: (/** @type {PlanCtx} */ c) => planSchedule(c.trP, c.tr, c.trL, c.g, c.t) },
  lanes: {
    how: 'council-approve --action tr-lane --lane <i>',
    plan: (/** @type {PlanCtx} */ c) => {
      for (let i = 0; i < c.g.lanes.length; i++) {
        const p = planLane(c.tr, c.trL, c.g, i, c.t);
        if (!p.done) return { ...p, todo: `lane ${i} of ${c.g.lanes.length}` };
      }
      return { done: `${c.g.lanes.length} lane${c.g.lanes.length === 1 ? '' : 's'} registered` };
    },
  },
  advance: { how: 'council-approve --action tr-advance', plan: (/** @type {PlanCtx} */ c) => planAdvance(c.tr, c.trL, c.g, c.t) },
  retune: { how: 'g16-step retune', plan: (/** @type {PlanCtx} */ c) => planRetune(c.trP, c.tr, c.trL, c.g, c.t) },
  'ebt-mirror': {
    how: 'g16-step ebt-mirror',
    plan: (/** @type {PlanCtx} */ c) => {
      const calls = planEbtMirror(c.trL, c.eL, c.g, c.actionLog.tree, c.actionLog.entries);
      return calls.length ? { todo: calls.map((x) => x.circuit).join(', '), calls } : { done: 'EBT mirrors are current' };
    },
  },
  'k5-swap': { how: 'g16-step k5-swap', plan: (/** @type {PlanCtx} */ c) => planK5Swap(c.eL, c.g) },
});

/** Every G16 step, in G16_SETUP order: { id, what, who, how, state } (state: done / NEXT / waiting). */
export function g16Rows(/** @type {PlanCtx} */ c) {
  let next = false;
  return G16_SETUP.map((s) => {
    const h = /** @type {Record<string, any>} */ (G16_HANDLERS)[s.id];
    if (!h) throw new Error(`G16_SETUP step ${s.id} has no handler`);
    let state;
    try {
      const p = h.plan(c);
      if (p.done) state = `done: ${p.done}`;
      else { state = next ? `pending${p.todo ? ` (${p.todo})` : ''}` : `NEXT${p.todo ? ` (${p.todo})` : ''}`; next = true; }
    } catch (e) {
      const msg = String(/** @type {any} */ (e)?.message ?? e).replace(/^REFUSED: /, '');
      state = msg.startsWith('PARAMS_MISMATCH: ') ? `MISMATCH: ${msg.slice('PARAMS_MISMATCH: '.length)}` : `waiting: ${msg}`;
    }
    return { id: s.id, what: s.what, who: s.who, how: h.how, state };
  });
}
