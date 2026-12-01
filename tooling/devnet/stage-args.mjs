// @ts-check
// Argument builders the devnet stages spread into contract calls, kept here so
// tests/contract/stage-args.test.mjs can run each one on the compiled contracts
// (a signature drift then fails in the suite, not on the devnet), plus the
// static helpers that test uses to check every literal call in stack.mjs.
import fs from 'node:fs';
import path from 'node:path';
import * as RT from '@midnight-ntwrk/compact-runtime';
import { settleCallArgs, slicesFor, SETTLE_ARG } from '../settle/settle-plan.mjs';

const MSG1 = new RT.CompactTypeVector(1, RT.CompactTypeField);

/**
 * attacks SD-3: a settle for a chip the EBT has never registered, built
 * WITHOUT the planner (which refuses it before submit, CHIP_NOT_REGISTERED),
 * so the attempt reaches the contract and the contract refuses it. No lanes;
 * the producer takes the class's statutory share (the contract stops at the
 * chip check first).
 * @param {{ fields: any, chip: any, split: any, currentTime: bigint }} o
 */
export function unregisteredChipSettleArgs(o) {
  const s = o.split;
  const ld = BigInt(s.ldShareBps), ops = BigInt(s.opsShareBps), dao = BigInt(s.daoShareBps);
  const producer = 10000n - ld - ops - dao;
  const [p, op, l, d] = slicesFor(BigInt(o.fields.amount), [producer, ops, ld, dao]);
  return settleCallArgs({ fields: o.fields, chip: o.chip, lanes: [], bps: { producer, ops, ld, dao },
    amts: { producer: p, ops: op, ld: l, dao: d }, currentTime: o.currentTime });
}

/**
 * The gate's redeem arguments (EBT v8 redeem, 10): KWH (kind 1, no escrow
 * check) or KES (kind 0; the escrow attestor signs `att`).
 * @param {{ P: any, ebtAddress: Uint8Array, amount: bigint, kind: bigint, att: { float: bigint, outstanding: bigint, epoch: bigint },
 *           redeemer: Uint8Array, payoutRef: Uint8Array, tariffPath: any, escrowSk: bigint, currentTime: bigint }} o
 */
export function redeemCallArgs(o) {
  const sig = RT.jubjubSchnorrSign(MSG1, [o.P.escrowMessage(o.ebtAddress, o.att.float, o.att.outstanding, o.att.epoch)], o.escrowSk);
  return [o.amount, o.redeemer, o.payoutRef, o.kind, o.tariffPath, o.att.float, o.att.outstanding, o.att.epoch, sig, o.currentTime];
}

/**
 * demo-attack tampering on a planned settle, by name (the positions moved in
 * 6fb1a18; the old indices hit currentTime and were refused for the wrong reason).
 * @param {any[]} planned  planSettleArgs output
 * @param {'redirectDividend' | 'dropLanes'} how
 */
export function tamperSettle(planned, how) {
  const a = [...planned];
  const A = SETTLE_ARG;
  if (how === 'redirectDividend') {
    a[A.producerAmt] = a[A.producerAmt] + a[A.divAmt];
    a[A.divAmt] = 0n;
  } else if (how === 'dropLanes') {
    a[A.producerAmt] = a[A.producerAmt] + a[A.laneAmts].reduce((/** @type {bigint} */ x, /** @type {bigint} */ y) => x + y, 0n);
    a[A.leviedBys] = a[A.leviedBys].map(() => new Uint8Array(32));
    a[A.laneKindBytes] = a[A.laneKindBytes].map(() => 0n);
    a[A.laneAmts] = a[A.laneAmts].map(() => 0n);
  } else {
    throw new Error(`tamperSettle: unknown ${how}`);
  }
  return a;
}

/**
 * Each compiled circuit's argument count (excluding the context), per build:
 * { circuit: { build: n } }, from the compiled JS's own arity check.
 */
export function compiledArity(/** @type {string} */ buildRoot) {
  /** @type {Record<string, Record<string, number>>} */
  const out = {};
  for (const b of fs.readdirSync(buildRoot)) {
    const f = path.join(buildRoot, b, 'contract', 'index.js');
    if (!fs.existsSync(f)) continue;
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/`(\w+): expected (\d+) arguments?/g)) (out[m[1]] ??= {})[b] = Number(m[2]) - 1;
  }
  return out;
}

/** Top-level argument texts of the call whose '(' is at s[i]. */
function topArgs(/** @type {string} */ s, /** @type {number} */ i) {
  let d = 0, cur = '';
  /** @type {string[]} */ const out = [];
  /** @type {string | null} */ let q = null;
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (q) { cur += ch; if (ch === q && s[j - 1] !== '\\') q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) { if (d > 0) cur += ch; d++; continue; }
    if (')]}'.includes(ch)) { d--; if (d === 0) { if (cur.trim()) out.push(cur.trim()); return out; } cur += ch; continue; }
    if (ch === ',' && d === 1) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  return out;
}

/**
 * Contract calls in a source file: `x.callTx.name(...)` and
 * `(x.callTx)[name](...)` (dynamic). { line, circuit, args, spread, dynamic }.
 */
export function callSites(/** @type {string} */ src) {
  const out = [];
  for (const m of src.matchAll(/callTx\.(\w+)\(|callTx\)\[(\w+)\]\(/g)) {
    const idx = /** @type {number} */ (m.index);
    const args = topArgs(src, idx + m[0].length - 1);
    out.push({ line: src.slice(0, idx).split('\n').length, circuit: m[1] ?? m[2], args: args.length,
      spread: args.some((a) => a.startsWith('...')), dynamic: Boolean(m[2]) });
  }
  return out;
}

/** The argument text of every planSettle / planSettleArgs call in a source file: { line, text }. */
export function planCalls(/** @type {string} */ src) {
  return [...src.matchAll(/\bplanSettle(?:Args)?\(/g)].map((m) => {
    const idx = /** @type {number} */ (m.index);
    return { line: src.slice(0, idx).split('\n').length, text: topArgs(src, idx + m[0].length - 1).join(', ') };
  });
}
