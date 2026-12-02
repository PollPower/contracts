// @ts-check
// Generates the error lists in docs/JOI-HANDOFF.md from the code, so the
// handoff never names an error that does not exist (Garrett, 2026-12-01):
//   - the contract's own assert strings, for every circuit reachable from the
//     entry circuit (settle, redeem) in ebt/ebt-v8.compact, in source order;
//   - the settle planner's refusals (tooling/settle/settle-plan.mjs: the code
//     before ':' of each thrown message), raised before proving.
// The only hand-kept parts are which errors are retry-later and a one-line
// meaning; both refuse to name an error the code does not raise.
//
//   node tooling/docs/error-lists.mjs           rewrite the generated blocks
//   node tooling/docs/error-lists.mjs --check   exit 1 if the doc differs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DOC = path.join(ROOT, 'docs', 'JOI-HANDOFF.md');
const EBT = path.join(ROOT, 'ebt', 'ebt-v8.compact');
const PLAN = path.join(ROOT, 'tooling', 'settle', 'settle-plan.mjs');

/** Source without // and /* *\/ comments (string literals kept). */
function stripComments(/** @type {string} */ src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^([^"\n]*?)\/\/.*$/gm, '$1');
}

/** Index just past the bracket matching the one at `open` (string literals skipped). */
function matchClose(/** @type {string} */ s, /** @type {number} */ open) {
  const o = s[open], c = o === '(' ? ')' : '}';
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '"') { i = s.indexOf('"', i + 1); continue; }
    if (s[i] === o) depth++;
    else if (s[i] === c && --depth === 0) return i + 1;
  }
  throw new Error(`unbalanced ${o} at ${open}`);
}

/** name -> body of every circuit (exported, pure or not) in a .compact source. */
export function circuitsOf(/** @type {string} */ src) {
  const s = stripComments(src);
  /** @type {Map<string, string>} */
  const out = new Map();
  const re = /(?:^|\n)\s*(?:export\s+)?(?:pure\s+)?circuit\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/g;
  let m;
  while ((m = re.exec(s))) {
    const paramsEnd = matchClose(s, m.index + m[0].length - 1);
    const open = s.indexOf('{', paramsEnd);
    out.set(m[1], s.slice(open, matchClose(s, open)));
  }
  return out;
}

/** The message of every assert(cond, "message") in `body`, in order. */
function assertsIn(/** @type {string} */ body) {
  const out = [];
  const re = /\bassert\s*\(/g;
  let m;
  while ((m = re.exec(body))) {
    const inner = body.slice(m.index + m[0].length - 1, matchClose(body, m.index + m[0].length - 1));
    const lits = [...inner.matchAll(/"([^"]*)"/g)];
    if (lits.length) out.push(lits[lits.length - 1][1]);
  }
  return out;
}

/** Assert messages reachable from `entry` (its body, then each called circuit, depth first, once each). */
export function reachableAsserts(/** @type {Map<string, string>} */ circuits, /** @type {string} */ entry) {
  if (!circuits.has(entry)) throw new Error(`no circuit ${entry}`);
  const seen = new Set(), msgs = [];
  const visit = (/** @type {string} */ name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const body = /** @type {string} */ (circuits.get(name));
    const events = [];
    for (const a of body.matchAll(/\bassert\s*\(/g)) events.push({ at: a.index ?? 0, kind: 'assert' });
    for (const c of body.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/g)) {
      if (c[1] !== name && circuits.has(c[1])) events.push({ at: c.index ?? 0, kind: 'call', name: c[1] });
    }
    events.sort((a, b) => a.at - b.at);
    const asserts = assertsIn(body);
    let k = 0;
    for (const e of events) {
      if (e.kind === 'assert') msgs.push(asserts[k++]);
      else visit(/** @type {string} */ (e.name));
    }
  };
  visit(entry);
  return [...new Set(msgs)];
}

/** The planner's refusal codes (the leading CODE of each thrown message), in source order. */
export function planThrows(/** @type {string} */ src) {
  const codes = [];
  for (const m of src.matchAll(/throw new Error\([`'"]([A-Z][A-Z0-9_]{3,})\b/g)) codes.push(m[1]);
  return [...new Set(codes)];
}

// Hand-kept: retry-later errors and one-line meanings. Every key must be an
// error the code raises (the generator refuses otherwise).
export const RETRY = {
  settle: ['timestamp cannot be in the future', 'SCHEDULE_NOT_LIVE', 'CLASS_MIRROR_STALE', 'LANE_MIRROR_STALE', 'LANE_TOTAL_MISMATCH',
    'REGISTRY_AHEAD_OF_MIRROR', 'CLASS_MIRROR_BEHIND', 'LANE_MIRROR_BEHIND'],
  redeem: ['STALE_TIMESTAMP', 'timestamp cannot be in the future', 'ESCROW_ATTESTATION_SUPERSEDED', 'ESCROW_ATTESTATION_FUTURE',
    'ESCROW_ATTESTATION_STALE', 'ESCROW_OUTSTANDING_EXCEEDED'],
};
export const MEANING = /** @type {Record<string, string>} */ ({
  'Amount must be positive': 'amount is 0.',
  'Must redeem > 0': 'amount is 0.',
  'bad redemption kind': 'redemptionKind is not 0 (KES) or 1 (kWh).',
  LANE_DUP_KEY: 'The same lane appears in two slots.',
  LANE_RETIRED_AT_EPOCH: 'A submitted lane is retired at this epoch (re-plan from the mirrors).',
  LANE_NOT_EFFECTIVE: 'A submitted lane is not live yet at this epoch (re-plan from the mirrors).',
  LANE_REMIT_ADDR_ZERO_ON_CHAIN: 'An on-chain-remit lane has a zero remit address.',
  WHOLE_CLASS_SUM_MISMATCH: 'The submitted bps do not add up to 10000.',
  SLICE_OFF_POLICY: 'A submitted amount is not its bps share of the total; should not occur with the plan.',
  'lane amount on empty slot': 'An unused lane slot carries an amount.',
  'slice sum mismatch': 'The submitted amounts do not add up to amount.',
  'timestamp cannot be in the future': 'currentTime is ahead of block time; retry with a fresh time (the adapter uses now minus 120 s).',
  'Session already settled': 'This session landed already; treat as done, not as a failure.',
  'Bad HAT signature': 'The meter-authority countersignature does not verify (wrong key since a K5 swap, or altered fields).',
  AMOUNT_NOT_CHIP_METERED: 'amount is not floor(chipSessionUwh / 1000).',
  PRODUCER_NOT_ATTESTED: 'The producer (and meter) has no owner attestation.',
  OPERATOR_DEFEDERATED: 'The producer attestation was revoked.',
  CHIP_NOT_REGISTERED: 'The chip has no council registration.',
  CHIP_REVOKED: 'The chip was revoked by the council.',
  CHIP_BINDING_MISMATCH: 'The chip\'s fields differ from its council binding (hwId, meter, producer, payout).',
  CHIP_NONCE_REPLAYED: 'This chip nonce was used; a new reading needs a new nonce.',
  CLASS_NOT_LIVE: 'EBT has no class mirror for the chip\'s schedule and class.',
  SPLIT_OFF_CLASS: 'The submitted ld/ops/dao bps differ from the class; should not occur with the plan.',
  SCHEDULE_NOT_LIVE: 'The registry epoch has not reached the schedule (or it was retired).',
  CLASS_MIRROR_STALE: 'The class was retuned and the retune is not mirrored yet.',
  LANE_MIRROR_STALE: 'A lane changed in the registry and is not re-mirrored yet.',
  LANE_TOTAL_MISMATCH: 'Lanes went live or retired and the class is not retuned or mirrored yet.',
  LANE_SUM_MISMATCH: 'The lanes submitted do not add up to the class\'s statutory share.',
  REGISTRY_AHEAD_OF_MIRROR: 'EBT has synced fewer registry entries than the registry has (sync, re-mirror).',
  CLASS_MIRROR_BEHIND: 'EBT\'s class split or rate differs from the registry\'s (re-mirror).',
  LANE_MIRROR_BEHIND: 'A lane in EBT differs from the registry (re-mirror).',
  SCHEDULE_LANE_OVERFLOW: 'More than 4 live lanes on the schedule (settle has 4 slots).',
  STALE_TIMESTAMP: 'currentTime is older than block time minus 3600 s; retry with a fresh time.',
  KES_RATE_NOT_SET: 'The council has not set the KES rate.',
  ESCROW_ATTESTATION_SIG_INVALID: 'The escrow attestation is not signed by the attestor key EBT holds.',
  ESCROW_ATTESTATION_SUPERSEDED: 'A newer attestation epoch was used; fetch the latest attestation.',
  ESCROW_ATTESTATION_FUTURE: 'The attestation epoch is ahead of block time; retry shortly.',
  ESCROW_ATTESTATION_STALE: 'The attestation is 3600 s old or more; fetch a new one.',
  SOLVENCY_GUARD_FAILED: 'The float does not cover outstanding EBT at the rate; escalate, do not retry.',
  ESCROW_OUTSTANDING_EXCEEDED: 'Redemptions since the last clean snapshot would exceed its outstanding; wait for a new snapshot.',
  FIAT_VALUE_OUT_OF_BAND: 'The coin\'s fiatValueAtMint is outside the CAL-2 band.',
});

const code = (/** @type {string} */ e) => `\`${e}\``;

/** The generated blocks: { settle, redeem } (markdown). */
export function buildLists() {
  const circuits = circuitsOf(fs.readFileSync(EBT, 'utf8'));
  const plan = planThrows(fs.readFileSync(PLAN, 'utf8'));
  const settle = reachableAsserts(circuits, 'settle').map((e) => ({ e, by: 'EBT settle' }));
  for (const e of plan) if (!settle.some((x) => x.e === e)) settle.push({ e, by: 'settle-plan (before proving)' });
  for (const e of plan) { const x = settle.find((y) => y.e === e); if (x && x.by === 'EBT settle') x.by = 'EBT settle; settle-plan (before proving)'; }
  const redeem = reachableAsserts(circuits, 'redeem').map((e) => ({ e, by: 'EBT redeem' }));
  const all = new Set([...settle, ...redeem].map((x) => x.e));
  for (const k of [...RETRY.settle, ...RETRY.redeem, ...Object.keys(MEANING)]) {
    if (!all.has(k)) throw new Error(`error-lists: "${k}" is listed by hand but the code does not raise it`);
  }
  const table = (/** @type {{ e: string, by: string }[]} */ rows) => ['| Error | Raised by | Meaning |', '|---|---|---|',
    ...rows.map((r) => `| ${code(r.e)} | ${r.by} | ${MEANING[r.e] ?? ''} |`)].join('\n');
  const block = (/** @type {string} */ name, /** @type {{ e: string, by: string }[]} */ rows, /** @type {string[]} */ retry, /** @type {string} */ what) => [
    `**${what} errors, retry-later.** Back off and retry; do not mark the request failed.`, '', table(rows.filter((r) => retry.includes(r.e))), '',
    `**${what} errors, other.** Configuration or invalid input: stop and alert; a retry will not help.`, '', table(rows.filter((r) => !retry.includes(r.e))),
  ].join('\n');
  return {
    settle: block('settle', settle, RETRY.settle, 'Settle'),
    redeem: block('redeem', redeem, RETRY.redeem, 'Redemption'),
  };
}

const marks = (/** @type {string} */ n) => [`<!-- BEGIN GENERATED ${n}-errors (tooling/docs/error-lists.mjs; do not edit by hand) -->`, `<!-- END GENERATED ${n}-errors -->`];

/** The doc with each generated block replaced. */
export function render(/** @type {string} */ doc) {
  const lists = buildLists();
  let out = doc;
  for (const [n, body] of Object.entries(lists)) {
    const [b, e] = marks(n);
    const i = out.indexOf(b), j = out.indexOf(e);
    if (i < 0 || j < i) throw new Error(`${DOC}: markers for ${n}-errors not found`);
    out = `${out.slice(0, i + b.length)}\n${body}\n${out.slice(j)}`;
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const doc = fs.readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n');
  const next = render(doc);
  if (process.argv.includes('--check')) {
    if (next !== doc) { console.error('docs/JOI-HANDOFF.md error lists are out of date: node tooling/docs/error-lists.mjs'); process.exit(1); }
    console.log('error lists up to date');
  } else {
    fs.writeFileSync(DOC, next);
    console.log(`wrote ${DOC}`);
  }
}
