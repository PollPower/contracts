// @ts-check
// Statutory lane remittance log and reconciliation (Garrett, 2026-11-25).
//
// On chain, every settle mints the lane's slice to PollPower's statutory
// account (council-approved remit address). Off chain, PollPower pays the
// authority in KES and records each payment here. The log is append-only
// JSONL, fsynced, and hash-chained (each record carries the previous record's
// hash), so any edit, removal or reordering is detected on read.
//
// laneAccrual recomputes what the lane has accrued from the public settle
// events with the contract's own apportionment (largest remainder over the
// class split + lanes), each event with the split, lane set and lane
// registration that settle actually used (ultrareview 2026-12-01 #2, #3);
// reconcile() reports accrued / remitted / outstanding and refuses a log that
// claims more than accrued. reconcileWithChain() also reads EBT's
// _offchainRemitAccrued and refuses if it disagrees with the recompute of the
// events settled while the lane was off-chain (review 2026-11-29).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { slicesFor } from '../settle/settle-plan.mjs';

const GENESIS = '0'.repeat(64);
const FIELDS = ['lane', 'authority', 'ebtAmount', 'kesAmount', 'reference', 'coversThroughEventId', 'recordedBy'];
const canonical = (/** @type {any} */ r) => JSON.stringify(Object.fromEntries([...FIELDS, 'seq', 'at', 'prevHash'].map((k) => [k, r[k]])));
const hashOf = (/** @type {any} */ r) => crypto.createHash('sha256').update(canonical(r)).digest('hex');

export function createRemittanceLog(/** @type {string} */ file) {
  const read = () => {
    if (!fs.existsSync(file)) return [];
    const out = [];
    let prev = GENESIS;
    for (const [i, line] of fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).entries()) {
      let r;
      try { r = JSON.parse(line); } catch { throw new Error(`remittance log tampered: line ${i + 1} is not JSON`); }
      if (r.seq !== i || r.prevHash !== prev || r.hash !== hashOf(r)) throw new Error(`remittance log tampered: hash chain broken at record ${i}`);
      prev = r.hash;
      out.push(r);
    }
    return out;
  };
  return {
    /** Every record, chain-verified. */
    records: read,
    /** Validates and appends one remittance. */
    append(/** @type {any} */ rec) {
      const recs = read();
      const int = (/** @type {string} */ k) => { if (!/^(0|[1-9][0-9]*)$/.test(String(rec[k]))) throw new Error(`${k} must be a non-negative integer string`); };
      int('ebtAmount'); int('kesAmount');
      for (const k of ['lane', 'authority', 'reference', 'recordedBy']) if (!String(rec[k] ?? '').trim()) throw new Error(`${k} is required`);
      if (!Number.isInteger(rec.coversThroughEventId) || rec.coversThroughEventId < 0) throw new Error('coversThroughEventId must be an event id');
      const last = recs.filter((r) => r.lane === rec.lane).at(-1);
      if (last && rec.coversThroughEventId < last.coversThroughEventId) throw new Error(`coversThroughEventId ${rec.coversThroughEventId} is before the last record's ${last.coversThroughEventId}`);
      if (recs.some((r) => r.reference === rec.reference)) throw new Error(`reference ${rec.reference} already recorded`);
      const r = { ...Object.fromEntries(FIELDS.map((k) => [k, rec[k]])), seq: recs.length, at: new Date().toISOString(), prevHash: recs.at(-1)?.hash ?? GENESIS };
      const full = { ...r, hash: hashOf(r) };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, 'a', 0o600);
      try { fs.writeSync(fd, `${JSON.stringify(full)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      return full;
    },
  };
}

/**
 * @typedef {{ producer: bigint, ops: bigint, ld: bigint, dao: bigint, lanes: bigint[] }} SettleBps
 * @typedef {{ id: number, amount: bigint, bps: SettleBps, laneIndex: number | null,
 *             remittanceMode: bigint | number, registration?: string | number }} LaneSettleEvent
 *   One settle, as that settle ran (ultrareview 2026-12-01 #2, #3):
 *   - amount: minted, floor(uWh / 1000);
 *   - bps: the class split and the live lanes' bps in that settle's slot order
 *     (from the settle transaction's arguments; they change with a retune or a
 *     lane add / retire);
 *   - laneIndex: this lane's slot in bps.lanes, or null when the lane was not
 *     in that settle (not yet live, or retired);
 *   - remittanceMode: the lane's mode under the registration that settle used
 *     (a retired lane key can be re-registered with another mode);
 *   - registration: an id for that registration (e.g. its registry action
 *     seq), for the per-registration breakdown.
 */

/**
 * The lane's accrued slice over settle events, apportioned as settle does:
 * slicesFor(amount, [producer, ops, ld, dao, ...lanes])[4 + laneIndex], with
 * each event's own vector. offchainTotal counts only events settled while the
 * lane was off-chain (remittanceMode != 1): what EBT accrues in
 * _offchainRemitAccrued.
 * @param {{ events: LaneSettleEvent[] }} p
 */
export function laneAccrual({ events }) {
  const byEvent = [...events].sort((a, b) => a.id - b.id).map((e) => {
    const bad = (/** @type {string} */ m) => { throw new Error(`event ${e.id}: ${m}`); };
    if (!e.bps || !Array.isArray(e.bps.lanes)) bad('bps (the split and lanes this settle used) is required');
    if (e.laneIndex === undefined) bad('laneIndex (this lane\'s slot in that settle, or null) is required');
    if (e.remittanceMode === undefined) bad('remittanceMode (the lane\'s mode under the registration that settle used) is required');
    if (e.laneIndex !== null && !(Number.isInteger(e.laneIndex) && e.laneIndex >= 0 && e.laneIndex < e.bps.lanes.length)) {
      bad(`laneIndex ${e.laneIndex} is not one of its ${e.bps.lanes.length} lanes`);
    }
    const vec = [e.bps.producer, e.bps.ops, e.bps.ld, e.bps.dao, ...e.bps.lanes];
    const lane = e.laneIndex === null ? 0n : slicesFor(BigInt(e.amount), vec)[4 + e.laneIndex];
    return { id: e.id, lane, offchain: BigInt(e.remittanceMode) !== 1n, registration: String(e.registration ?? '') };
  });
  /** @type {Record<string, { total: bigint, offchain: bigint }>} */
  const byRegistration = {};
  for (const e of byEvent) {
    const r = (byRegistration[e.registration] ??= { total: 0n, offchain: 0n });
    r.total += e.lane;
    if (e.offchain) r.offchain += e.lane;
  }
  return {
    byEvent,
    total: byEvent.reduce((s, e) => s + e.lane, 0n),
    offchainTotal: byEvent.reduce((s, e) => s + (e.offchain ? e.lane : 0n), 0n),
    byRegistration,
    throughEventId: byEvent.at(-1)?.id ?? -1,
  };
}

/**
 * Review 2026-11-29 (#4): reconcile against the chain. EBT's
 * _offchainRemitAccrued[laneKey] is the cumulative off-chain slice of every
 * settle while the lane was off-chain (remittanceMode != 1; VNEXT-DESIGN 2.3a),
 * across every registration of the key; it is never cleared. It must equal
 * the recompute's offchainTotal, or the event list is incomplete (indexer
 * lag, a missed event) or an event's split, lanes or mode are wrong: refused
 * (ACCRUAL_MISMATCH). A key that was never off-chain has no entry (onChain:
 * null). Remittance is owed on the whole accrual (both modes).
 * @param {{ ledger: any, laneKey: Uint8Array, accrued: ReturnType<typeof laneAccrual>, records: any[] }} p
 */
export function reconcileWithChain({ ledger, laneKey, accrued, records }) {
  const m = ledger._offchainRemitAccrued;
  const onChain = m.member(laneKey) ? BigInt(m.lookup(laneKey)) : null;
  if ((onChain ?? 0n) !== accrued.offchainTotal) {
    throw new Error(`ACCRUAL_MISMATCH: _offchainRemitAccrued has ${onChain ?? 'no entry'}, the off-chain settle events recompute to `
      + `${accrued.offchainTotal} (through event ${accrued.throughEventId}); refusing to reconcile`);
  }
  return { ...reconcile({ accrued, records }), onChain, offchainAccrued: accrued.offchainTotal, byRegistration: accrued.byRegistration };
}

/** Accrued vs remitted for one lane; refuses a log claiming more than accrued. */
export function reconcile(/** @type {{ accrued: { total: bigint, throughEventId: number }, records: any[] }} */ { accrued, records }) {
  const remitted = records.reduce((s, r) => s + BigInt(r.ebtAmount), 0n);
  if (remitted > accrued.total) throw new Error(`remittance log claims ${remitted} EBT remitted, more than accrued ${accrued.total}`);
  return { accrued: accrued.total, remitted, outstanding: accrued.total - remitted, throughEventId: accrued.throughEventId };
}

// --- Anchoring the log head (Garrett, 2026-11-25) ----------------------------
// The hash chain catches edits, removals and reordering, but dropping records
// from the END leaves a valid chain. So after every remittance the new head
// (seq + hash) is written to the ops log and posted to the council Telegram
// group; checkAnchors() then requires every anchored record to still be in the
// log with the same hash. (Later: an on-chain anchor.)

/**
 * Anchors `record` (as returned by append). The ops log write must succeed;
 * a Telegram failure is reported (repost by hand) but does not undo anything.
 * @param {any} record
 * @param {{ opsLogFile: string, telegram?: { token: string, chatId: string, fetchImpl?: typeof fetch } }} o
 */
export async function anchorHead(record, o) {
  const anchor = { kind: 'statutory-remittance-anchor', seq: record.seq, hash: record.hash, lane: record.lane, reference: record.reference, at: new Date().toISOString() };
  fs.mkdirSync(path.dirname(o.opsLogFile), { recursive: true });
  const fd = fs.openSync(o.opsLogFile, 'a', 0o600);
  try { fs.writeSync(fd, `${JSON.stringify(anchor)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  let telegram = 'not configured';
  if (o.telegram) {
    const { telegramPost } = await import('../watcher/alert-channels.mjs');
    const text = [
      `PollPower statutory remittance #${record.seq} recorded (${record.lane})`,
      `${record.ebtAmount} EBT / KES ${record.kesAmount} to ${record.authority}, ref ${record.reference}`,
      `Covers settle events through ${record.coversThroughEventId}`,
      `Remittance log head: ${record.hash}`,
    ].join('\n');
    try { await telegramPost(o.telegram, text); telegram = 'sent'; } catch (e) { telegram = `failed: ${String(/** @type {any} */ (e)?.message ?? e).slice(0, 160)}`; }
  }
  return { opsLog: 'written', telegram };
}

/** Anchors from the ops log (other ops-log lines are ignored). */
export function readAnchors(/** @type {string} */ opsLogFile) {
  if (!fs.existsSync(opsLogFile)) return [];
  return fs.readFileSync(opsLogFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((a) => a?.kind === 'statutory-remittance-anchor');
}

/** Every anchored record must still be in the log with the anchored hash. */
export function checkAnchors(/** @type {any[]} */ records, /** @type {any[]} */ anchors) {
  for (const a of anchors) {
    const r = records[a.seq];
    if (!r) throw new Error(`remittance log truncated: anchored record ${a.seq} is missing (anchored ${a.at})`);
    if (r.hash !== a.hash) throw new Error(`remittance log rewritten: anchored record ${a.seq} differs from its anchor (anchored ${a.at})`);
  }
}
