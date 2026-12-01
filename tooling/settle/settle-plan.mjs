// @ts-check
// planSettleArgs: EBT `settle`'s full argument list, built from the contract's
// LIVE mirrors (WI-16 step 4; used by the devnet stack and, through the chain
// adapter, by pp-settle-service).
//
// v9 binds the dividend / ops / DAO shares to the mirrored class
// (SPLIT_OFF_CLASS) and the statutory lanes to the mirrored lanes
// (LANE_SUM_MISMATCH, SLICE_OFF_POLICY). A countersigned session is spent once,
// so the split is never hardcoded: it is read from EBT's own mirrors at submit
// time, and anything the contract would refuse is refused here first.
import * as RT from '@midnight-ntwrk/compact-runtime';

const pad32 = (/** @type {string} */ s) => { const b = new Uint8Array(32); b.set(new TextEncoder().encode(s)); return b; };
const eq = (/** @type {Uint8Array} */ a, /** @type {Uint8Array} */ b) => a.length === b.length && a.every((x, i) => x === b[i]);
const V3 = new RT.CompactTypeVector(3, new RT.CompactTypeBytes(32));

/** EBT's classKey(scheduleId, classPath): persistentHash([pad("pp:ebt:v8:classKey"), scheduleId, classPath]). */
export const classKeyOf = (/** @type {Uint8Array} */ scheduleId, /** @type {Uint8Array} */ classPath) =>
  RT.persistentHash(V3, [pad32('pp:ebt:v8:classKey'), scheduleId, classPath]);

/**
 * Largest-remainder apportionment: each slice within one base unit of its
 * exact bps share, and the slices sum exactly to `amount`.
 */
export function slicesFor(/** @type {bigint} */ amount, /** @type {bigint[]} */ bps) {
  const exact = bps.map((b) => amount * b);
  const floors = exact.map((x) => x / 10000n);
  let left = amount - floors.reduce((a, x) => a + x, 0n);
  const order = exact.map((x, i) => ({ i, rem: x % 10000n })).sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.i - b.i));
  for (const { i, rem } of order) { if (left === 0n) break; if (rem > 0n) { floors[i] += 1n; left -= 1n; } }
  if (left !== 0n) throw new Error(`apportionment left ${left} unassigned (bps do not sum to 10000?)`);
  return floors;
}

const SPLIT_FIELDS = ['producerShareBps', 'ldShareBps', 'opsShareBps', 'daoShareBps', 'operatorMarginBps', 'statutoryTotalBps'];
const LANE_FIELDS = ['bpsShare', 'remitAddress', 'retiredEpoch', 'effectiveEpoch', 'remittanceMode'];
const same = (/** @type {any} */ a, /** @type {any} */ b) => (a instanceof Uint8Array ? eq(a, b) : toBig(a) === toBig(b));

const V4 = new RT.CompactTypeVector(4, new RT.CompactTypeBytes(32));
const le32 = (/** @type {bigint} */ n) => { const b = new Uint8Array(32); let x = n; for (let i = 0; x > 0n; i++, x >>= 8n) b[i] = Number(x & 0xffn); return b; };
/** laneKey(scheduleId, leviedBy, kind), the same in TariffRegistry and EBT. */
export const laneKeyOf = (/** @type {Uint8Array} */ scheduleId, /** @type {Uint8Array} */ leviedBy, /** @type {bigint} */ kind) =>
  RT.persistentHash(V4, [pad32('pp:tariff:v1:laneKey'), scheduleId, leviedBy, le32(kind)]);

/** TariffRegistry's classSplitKey(scheduleId, classPath) (its own tag, not EBT's). */
export const registryClassKeyOf = (/** @type {Uint8Array} */ scheduleId, /** @type {Uint8Array} */ classPath) =>
  RT.persistentHash(V3, [pad32('pp:tariff:v1:classSplitKey'), scheduleId, classPath]);

/**
 * Fix #5: after a sync, the class and this schedule's lanes in EBT's mirrors
 * must equal the TariffRegistry's own records, or a retune / lane change
 * synced but not re-mirrored would settle at the old split. Lanes are matched
 * by (scheduleId, leviedBy, kind), so the two contracts' key tags don't matter.
 */
export function assertMirrorsCurrent(/** @type {any} */ L, /** @type {any} */ R, /** @type {Uint8Array} */ scheduleId, /** @type {Uint8Array} */ classPath) {
  const rk = registryClassKeyOf(scheduleId, classPath);
  if (R._classEntries.member(rk)) {
    const reg = R._classEntries.lookup(rk).bps;
    const ck = classKeyOf(scheduleId, classPath);
    const mir = L._classSplitMirror.member(ck) ? L._classSplitMirror.lookup(ck) : null;
    if (!mir || SPLIT_FIELDS.some((k) => !same(reg[k], mir[k]))) throw new Error('CLASS_MIRROR_BEHIND: the class split in EBT differs from the TariffRegistry; re-mirror it (mirrorClassStatutoryTotal) before settling');
    // Review 2026-11-29 (C): a rate-only retune too (settle refuses it as CLASS_MIRROR_STALE).
    const rate = L._classRateMirror.member(ck) ? L._classRateMirror.lookup(ck) : null;
    if (rate === null || toBig(rate) !== toBig(R._classEntries.lookup(rk).rateFiatPerKwh)) throw new Error('CLASS_MIRROR_BEHIND: the class rate in EBT differs from the TariffRegistry; re-mirror the retune (mirrorClassStatutoryTotal) before settling');
    const last = R._classLastSeq.member(rk) ? toBig(R._classLastSeq.lookup(rk)) : 0n;
    const at = L._mirrorSeq.member(ck) ? toBig(L._mirrorSeq.lookup(ck)) : -1n;
    if (at !== last) throw new Error('CLASS_MIRROR_STALE: the class was retuned in the registry since it was mirrored; re-mirror the retune and retry');
  }
  const mirrored = [...L._registeredLanesMirror].map(([, m]) => m.record);
  for (const [, rec] of R._registeredLanes) {
    if (!eq(rec.scheduleId, scheduleId)) continue;
    const m = mirrored.find((x) => eq(x.scheduleId, rec.scheduleId) && eq(x.leviedBy, rec.leviedBy) && toBig(x.laneKindByte) === toBig(rec.laneKindByte));
    if (!m || LANE_FIELDS.some((k) => !same(rec[k], m[k]))) throw new Error('LANE_MIRROR_BEHIND: a lane of this schedule in EBT differs from the TariffRegistry; re-mirror it before settling');
  }
}

/** settle's SCHEDULE_NOT_LIVE, from the registry (as TariffRegistry.settleView computes it). */
export function assertScheduleLive(/** @type {any} */ R, /** @type {Uint8Array} */ scheduleId, /** @type {bigint} */ epoch) {
  const rec = R._registeredSchedules.member(scheduleId) ? R._registeredSchedules.lookup(scheduleId) : null;
  const live = rec && toBig(rec.effectiveEpoch) <= epoch && (toBig(rec.retiredEpoch) === 0n || toBig(rec.retiredEpoch) > epoch);
  if (!live) throw new Error('SCHEDULE_NOT_LIVE (registry): the schedule is not live at the registry epoch; retry later');
}

/**
 * settle's LANE_MIRROR_STALE and LANE_TOTAL_MISMATCH, from the registry
 * (ultrareview #4/#5): each chosen lane's mirror is at the lane's last change,
 * and the chosen lanes are all of the schedule's live lanes.
 */
export function assertLanesCurrent(/** @type {any} */ L, /** @type {any} */ R, /** @type {Uint8Array} */ scheduleId, /** @type {any[]} */ lanes, /** @type {bigint} */ laneTotal, /** @type {bigint} */ epoch) {
  // Matched by laneKey (review 2026-11-29, B): each ledger read builds new
  // record objects, so identity (r === m.record) never matched.
  const chosen = lanes.map((r) => laneKeyOf(r.scheduleId, r.leviedBy, toBig(r.laneKindByte)));
  for (const [k, m] of L._registeredLanesMirror) {
    if (!chosen.some((c) => eq(c, k))) continue;
    const last = R._laneLastSeq.member(k) ? toBig(R._laneLastSeq.lookup(k)) : 0n;
    if (toBig(m.writeActionSeq) !== last) throw new Error('LANE_MIRROR_STALE: a lane changed in the registry since it was mirrored; re-mirror it and retry');
  }
  let total = 0n;
  if (R._scheduleLaneTotals.member(scheduleId)) {
    const t = R._scheduleLaneTotals.lookup(scheduleId);
    total = toBig(t.liveBps) + (toBig(t.pendingBps) !== 0n && toBig(t.pendingEpoch) <= epoch ? toBig(t.pendingBps) : 0n);
  }
  if (total !== laneTotal) throw new Error(`LANE_TOTAL_MISMATCH: the schedule has ${total} bps of live lanes, the mirror ${laneTotal}; mirror the lanes (and retune the class) and retry`);
}

/** The live statutory lanes of `scheduleId` at `epoch` (as settleCheckSlot requires). */
export function liveLanes(/** @type {any} */ ledger, /** @type {Uint8Array} */ scheduleId, /** @type {bigint} */ epoch) {
  const out = [];
  for (const [, m] of ledger._registeredLanesMirror) {
    const r = m.record;
    if (!eq(r.scheduleId, scheduleId)) continue;
    if (r.effectiveEpoch > epoch) continue;
    if (r.retiredEpoch !== 0n && r.retiredEpoch <= epoch) continue;
    out.push(r);
  }
  if (out.length > 4) throw new Error(`SCHEDULE_LANE_OVERFLOW: more than 4 live lanes (${out.length})`);
  return out;
}

const ZERO = new Uint8Array(32);
const toBig = (/** @type {any} */ x) => BigInt(x);
/** hatSig as meter-authority-service returns it (decimal strings) or as bigints. */
export const hatSigOf = (/** @type {any} */ s) => ({ announcement: { x: toBig(s.announcement.x), y: toBig(s.announcement.y) }, response: toBig(s.response) });

/**
 * @param {object} p
 * @param {any} p.ebtModule   the EBT build (for its ledger types; unused pure circuits kept for parity)
 * @param {any} p.ledger      EBT's current ledger (module.ledger(state.data))
 * @param {any} [p.registryLedger] the TariffRegistry's current ledger. Fix #5: when given, the
 *   plan is refused while the registry has entries EBT has not synced (syncRegistryRoot) and
 *   re-mirrored, so a retune or lane change never settles at the old split.
 * @param {any} p.fields      { sessionID, amount, producerKey, producerAddr:{bytes}, meterKeyHash, chipHwId, chipSessionUwh, chipUptimeMs, chipNonce }
 * @param {any} p.chip        { chipPubkey, chipSigR, chipSigS, hatSig }
 * @param {bigint} [p.epoch]  the registry's current epoch; taken from p.registryLedger when given
 * @param {bigint} p.currentTime
 * @returns {any[]} settle's arguments in order
 *
 * Ultrareview #6(a)/#7 (2026-11-29): settle takes no tariff input. The schedule
 * and class are the chip's council binding (EBT _chips), the epoch is the
 * registry's current one and fiatValueAtMint the class's mirrored rate; the
 * plan reads the same values to choose the lanes and slices.
 */
export function planSettleArgs(p) {
  return planSettle(p).args;
}

/**
 * settle's argument positions by name (EBT v8 since 6fb1a18: 25 arguments,
 * no tariff inputs). tests/contract/stage-args.test.mjs checks them against
 * the compiled circuit.
 */
export const SETTLE_ARG = Object.freeze({
  sessionID: 0, amount: 1, producerKey: 2, producerAddr: 3, meterKeyHash: 4, chipHwId: 5, chipSessionUwh: 6,
  chipUptimeMs: 7, chipNonce: 8, chipPubkey: 9, chipSigR: 10, chipSigS: 11, hatSig: 12,
  leviedBys: 13, laneKindBytes: 14, laneAmts: 15,
  producerBps: 16, opsBps: 17, ldBps: 18, daoBps: 19,
  producerAmt: 20, opsAmt: 21, divAmt: 22, daoAmt: 23, currentTime: 24, count: 25,
});

/**
 * settle's argument list from named parts, with no checks (the planner's
 * checks are planSettle's). For callers that must reach the contract with a
 * call the planner refuses (devnet attacks), and for planSettle itself.
 * @param {{ fields: any, chip: any, lanes: { leviedBy: Uint8Array, laneKindByte: bigint, amt: bigint }[],
 *           bps: { producer: bigint, ops: bigint, ld: bigint, dao: bigint },
 *           amts: { producer: bigint, ops: bigint, ld: bigint, dao: bigint }, currentTime: bigint }} o
 */
export function settleCallArgs(o) {
  const f = o.fields;
  const slot = (/** @type {number} */ i) => o.lanes[i];
  return [
    f.sessionID, toBig(f.amount), f.producerKey, f.producerAddr, f.meterKeyHash,
    f.chipHwId, toBig(f.chipSessionUwh), toBig(f.chipUptimeMs), toBig(f.chipNonce),
    o.chip.chipPubkey, o.chip.chipSigR, o.chip.chipSigS, hatSigOf(o.chip.hatSig),
    [0, 1, 2, 3].map((i) => slot(i)?.leviedBy ?? ZERO),
    [0, 1, 2, 3].map((i) => (slot(i) ? toBig(slot(i).laneKindByte) : 0n)),
    [0, 1, 2, 3].map((i) => (slot(i) ? toBig(slot(i).amt) : 0n)),
    o.bps.producer, o.bps.ops, o.bps.ld, o.bps.dao,
    o.amts.producer, o.amts.ops, o.amts.ld, o.amts.dao,
    o.currentTime,
  ];
}

/**
 * planSettleArgs plus the planned split by name (review 2026-11-29, A): callers
 * read the slices from here, never from argument positions.
 * @param {any} p as planSettleArgs
 * @returns {{ args: any[], split: { producer: bigint, ops: bigint, ld: bigint, dao: bigint, lanes: bigint[] },
 *             bps: { producer: bigint, ops: bigint, ld: bigint, dao: bigint, lanes: bigint[] } }}
 */
export function planSettle(p) {
  const L = p.ledger;
  if (!L._chips.member(p.chip.chipPubkey)) throw new Error('CHIP_NOT_REGISTERED: refusing before submit');
  const chipRec = L._chips.lookup(p.chip.chipPubkey);
  const scheduleId = chipRec.scheduleId;
  const classPath = chipRec.classPath;
  const epoch = p.registryLedger ? toBig(p.registryLedger._currentEpoch) : p.epoch;
  if (epoch === undefined) throw new Error('planSettleArgs: pass registryLedger (or epoch)');
  if (p.registryLedger && toBig(p.registryLedger._actionSeq) > toBig(L._registryActionLogCountMirror)) {
    throw new Error(`REGISTRY_AHEAD_OF_MIRROR: the TariffRegistry has ${p.registryLedger._actionSeq} entries, EBT synced ${L._registryActionLogCountMirror}; `
      + 'call syncRegistryRoot and re-mirror the changed items before settling');
  }
  if (p.registryLedger) assertMirrorsCurrent(L, p.registryLedger, scheduleId, classPath);
  if (p.registryLedger) assertScheduleLive(p.registryLedger, scheduleId, epoch);
  const ck = classKeyOf(scheduleId, classPath);
  if (!L._classSplitMirror.member(ck) || !L._classRateMirror.member(ck)) throw new Error('CLASS_NOT_LIVE (mirror): refusing before submit');
  const cls = L._classSplitMirror.lookup(ck);
  const lanes = liveLanes(L, scheduleId, epoch);
  const laneTotal = lanes.reduce((a, r) => a + toBig(r.bpsShare), 0n);
  if (laneTotal !== toBig(cls.statutoryTotalBps)) throw new Error(`LANE_SUM_MISMATCH (mirror): live lanes ${laneTotal} bps != class statutory ${cls.statutoryTotalBps}`);
  if (p.registryLedger) assertLanesCurrent(L, p.registryLedger, scheduleId, lanes, laneTotal, epoch);
  const ld = toBig(cls.ldShareBps), ops = toBig(cls.opsShareBps), dao = toBig(cls.daoShareBps);
  const producer = 10000n - ld - ops - dao - laneTotal;
  if (producer < 0n) throw new Error('class shares exceed 10000 bps');
  const amount = toBig(p.fields.amount);
  const [producerAmt, opsAmt, divAmt, daoAmt, ...laneAmts] = slicesFor(amount, [producer, ops, ld, dao, ...lanes.map((r) => toBig(r.bpsShare))]);
  const lanesBy4 = [0, 1, 2, 3].map((i) => laneAmts[i] ?? 0n);
  const args = settleCallArgs({
    fields: p.fields, chip: p.chip,
    lanes: lanes.map((r, i) => ({ leviedBy: r.leviedBy, laneKindByte: toBig(r.laneKindByte), amt: laneAmts[i] })),
    bps: { producer, ops, ld, dao }, amts: { producer: producerAmt, ops: opsAmt, ld: divAmt, dao: daoAmt },
    currentTime: p.currentTime,
  });
  return {
    args,
    split: { producer: producerAmt, ops: opsAmt, ld: divAmt, dao: daoAmt, lanes: lanesBy4 },
    bps: { producer, ops, ld, dao, lanes: lanes.map((r) => toBig(r.bpsShare)) },
  };
}

/**
 * The settle path's registry gate (fix #5; the default on the chain adapter,
 * so the Preprod settle path always runs it). Reads the TariffRegistry and
 * EBT; if EBT has synced fewer registry entries, calls `sync`
 * (syncRegistryRoot) and re-reads BOTH; then plans with the registry's ledger,
 * so the plan is refused on REGISTRY_AHEAD_OF_MIRROR (the sync did not catch
 * up, or the registry moved again), CLASS_MIRROR_BEHIND or LANE_MIRROR_BEHIND
 * (synced, not yet re-mirrored: re-mirroring stays an explicit step).
 * @param {{ readEbt: () => Promise<any>, readRegistry: () => Promise<any>, sync: () => Promise<unknown>,
 *           log?: { log: Function }, plan: any }} o  `plan`: planSettleArgs' input without the ledgers
 * @returns {Promise<any[]>} settle's arguments
 */
export async function syncCheckAndPlan(/** @type {any} */ o) {
  return (await syncCheckAndPlanSettle(o)).args;
}

/**
 * syncCheckAndPlan, returning planSettle's { args, split, bps }.
 * @param {{ readEbt: () => Promise<any>, readRegistry: () => Promise<any>, sync: () => Promise<unknown>,
 *           log?: { log: Function }, plan: any }} o
 */
export async function syncCheckAndPlanSettle({ readEbt, readRegistry, sync, log = console, plan }) {
  let R = await readRegistry();
  let L = await readEbt();
  if (toBig(R._actionSeq) > toBig(L._registryActionLogCountMirror)) {
    log.log(`[settle] EBT has synced ${L._registryActionLogCountMirror} of ${R._actionSeq} registry entries: syncRegistryRoot`);
    await sync();
    R = await readRegistry();
    L = await readEbt();
  }
  return planSettle({ ...plan, ledger: L, registryLedger: R });
}
