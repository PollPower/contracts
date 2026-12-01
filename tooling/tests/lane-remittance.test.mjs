// Statutory lane remittance (Garrett, 2026-11-25): the lane's slice is minted
// on chain to a council-approved statutory account controlled by PollPower;
// PollPower remits to the authority in KES off-chain and logs every
// remittance. Accrual is recomputed from public settle events; the log is
// hash-chained (tamper-evident) and can never claim more than accrued.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPollPowerRemit } from '../tariff/lane.mjs';
import { createRemittanceLog, laneAccrual, reconcile } from '../tariff/lane-remittance.mjs';

const b32 = (x) => new Uint8Array(32).fill(x);
const ACCOUNT = b32(0x72);
const lane = (o = {}) => ({ scheduleId: b32(1), laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n, remitAddress: ACCOUNT,
  basis: 0n, applicabilityHash: b32(3), statuteRefHash: b32(4), effectiveEpoch: 1n, remittanceMode: 1n, ...o });
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lr-')), 'remit.jsonl');
const REC = (o = {}) => ({ lane: 'kind1-71', authority: 'Kenya Revenue Authority', ebtAmount: '300', kesAmount: '4500',
  reference: 'MPESA-QX12AB34', coversThroughEventId: 10, recordedBy: 'ops', ...o });

test('LR-1: a lane remitting on chain to a PollPower statutory account passes', () => {
  assert.doesNotThrow(() => assertPollPowerRemit(lane(), [ACCOUNT]));
});

test('LR-2 (negative): any other remit address, off-chain mode, or an empty account list is refused', () => {
  assert.throws(() => assertPollPowerRemit(lane({ remitAddress: b32(0x99) }), [ACCOUNT]), /not a PollPower statutory account/);
  assert.throws(() => assertPollPowerRemit(lane({ remittanceMode: 0n }), [ACCOUNT]), /remittanceMode 1/);
  assert.throws(() => assertPollPowerRemit(lane(), []), /no PollPower statutory accounts/);
});

test('LR-3: accrual is the lane slice of every settle, apportioned exactly as the contract does', () => {
  // class: producer 6200 (incl. margin), ops 2000, ld 1000, dao 500, lane 300
  const bps = { producer: 6200n, ops: 2000n, ld: 1000n, dao: 500n, lanes: [300n] };
  const ev = (id, amount) => ({ id, amount, bps, laneIndex: 0, remittanceMode: 1n });
  const a = laneAccrual({ events: [ev(3, 10_000n), ev(7, 12_345n), ev(9, 7n)] });
  // 10000 -> 300; 12345 -> 370 or 371 by largest remainder; 7 -> 0 or 1
  assert.equal(a.byEvent.length, 3);
  assert.equal(a.byEvent[0].lane, 300n);
  assert.equal(a.total, a.byEvent.reduce((s, e) => s + e.lane, 0n));
  assert.equal(a.offchainTotal, 0n, 'mode 1: nothing accrues off chain');
  assert.equal(a.throughEventId, 9);
});

test('LR-3b (negative): an event without its own split, lane index or mode is refused', () => {
  const bps = { producer: 6200n, ops: 2000n, ld: 1000n, dao: 500n, lanes: [300n] };
  assert.throws(() => laneAccrual({ events: [{ id: 1, amount: 10n, laneIndex: 0, remittanceMode: 0n }] }), /event 1: bps/);
  assert.throws(() => laneAccrual({ events: [{ id: 1, amount: 10n, bps, remittanceMode: 0n }] }), /event 1: laneIndex/);
  assert.throws(() => laneAccrual({ events: [{ id: 1, amount: 10n, bps, laneIndex: 0 }] }), /event 1: remittanceMode/);
  assert.throws(() => laneAccrual({ events: [{ id: 1, amount: 10n, bps, laneIndex: 1, remittanceMode: 0n }] }), /event 1: laneIndex 1/);
});

test('LR-4: the log is append-only and hash-chained; reconcile reports what is still owed', () => {
  const f = tmp();
  const log = createRemittanceLog(f);
  log.append(REC({ ebtAmount: '300', coversThroughEventId: 3 }));
  log.append(REC({ ebtAmount: '200', reference: 'BANK-0042', coversThroughEventId: 7 }));
  const recs = createRemittanceLog(f).records();
  assert.equal(recs.length, 2);
  assert.equal(recs[1].prevHash, recs[0].hash);
  const r = reconcile({ accrued: { total: 671n, throughEventId: 9 }, records: recs });
  assert.deepEqual(r, { accrued: 671n, remitted: 500n, outstanding: 171n, throughEventId: 9 });
});

test('LR-5 (negative): edited, removed or reordered records break the chain', () => {
  const f = tmp();
  const log = createRemittanceLog(f);
  log.append(REC({ coversThroughEventId: 3 }));
  log.append(REC({ reference: 'BANK-2', coversThroughEventId: 7 }));
  log.append(REC({ reference: 'BANK-3', coversThroughEventId: 9 }));
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  fs.writeFileSync(f, `${lines[0].replace('"300"', '"30"')}\n${lines[1]}\n${lines[2]}\n`);
  assert.throws(() => createRemittanceLog(f).records(), /tampered|chain/);
  fs.writeFileSync(f, `${lines[0]}\n${lines[2]}\n`);
  assert.throws(() => createRemittanceLog(f).records(), /tampered|chain/);
  fs.writeFileSync(f, `${lines[1]}\n${lines[0]}\n${lines[2]}\n`);
  assert.throws(() => createRemittanceLog(f).records(), /tampered|chain/);
});

test('LR-6 (negative): malformed records are refused before they are written', () => {
  const log = createRemittanceLog(tmp());
  assert.throws(() => log.append(REC({ reference: '' })), /reference/);
  assert.throws(() => log.append(REC({ kesAmount: '-5' })), /kesAmount/);
  assert.throws(() => log.append(REC({ ebtAmount: '1.5' })), /ebtAmount/);
  log.append(REC({ coversThroughEventId: 7 }));
  assert.throws(() => log.append(REC({ coversThroughEventId: 5 })), /coversThroughEventId/);
  assert.throws(() => log.append(REC({ reference: 'MPESA-QX12AB34', coversThroughEventId: 8 })), /reference.*already/);
});

test('LR-7 (negative): a log that claims more remitted than accrued is refused', () => {
  const f = tmp();
  createRemittanceLog(f).append(REC({ ebtAmount: '900', coversThroughEventId: 9 }));
  assert.throws(() => reconcile({ accrued: { total: 671n, throughEventId: 9 }, records: createRemittanceLog(f).records() }), /more than accrued/);
});

// --- anchoring the log head (Garrett, 2026-11-25): after every remittance the
// latest hash goes to the ops log and the council Telegram group, so dropping
// records from the end (which leaves a valid chain) is caught.
import { anchorHead, checkAnchors, readAnchors } from '../tariff/lane-remittance.mjs';

const TG_TOKEN = '999:AAFAKE-not-a-real-token';
const tgOk = (calls) => async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ ok: true }) }; };

test('LR-8: each remittance anchors the log head in the ops log and the council Telegram group', async () => {
  const f = tmp(); const ops = path.join(path.dirname(f), 'ops-log.jsonl');
  const log = createRemittanceLog(f);
  const rec = log.append(REC({ coversThroughEventId: 3 }));
  const calls = [];
  const r = await anchorHead(rec, { opsLogFile: ops, telegram: { token: TG_TOKEN, chatId: '-100', fetchImpl: tgOk(calls) } });
  assert.deepEqual(r, { opsLog: 'written', telegram: 'sent' });
  const a = readAnchors(ops);
  assert.deepEqual(a.map((x) => [x.seq, x.hash]), [[0, rec.hash]]);
  assert.ok(calls[0].body.text.includes(rec.hash) && calls[0].body.text.includes('MPESA-QX12AB34'));
  assert.doesNotThrow(() => checkAnchors(createRemittanceLog(f).records(), a));
});

test('LR-9 (negative): records dropped from the end of the log are caught by the anchors', async () => {
  const f = tmp(); const ops = path.join(path.dirname(f), 'ops-log.jsonl');
  const log = createRemittanceLog(f);
  for (const [i, ev] of [[1, 3], [2, 7], [3, 9]]) await anchorHead(log.append(REC({ reference: `BANK-${i}`, coversThroughEventId: ev })), { opsLogFile: ops });
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  fs.writeFileSync(f, `${lines[0]}\n${lines[1]}\n`);   // still a valid chain
  const recs = createRemittanceLog(f).records();
  assert.equal(recs.length, 2);
  assert.throws(() => checkAnchors(recs, readAnchors(ops)), /anchored record 2 is missing/);
});

test('LR-10 (negative): a Telegram failure still writes the ops log, reports the failure, and never shows the token', async () => {
  const f = tmp(); const ops = path.join(path.dirname(f), 'ops-log.jsonl');
  const rec = createRemittanceLog(f).append(REC());
  const down = async (url) => { throw new Error(`ECONNRESET ${url}`); };
  const r = await anchorHead(rec, { opsLogFile: ops, telegram: { token: TG_TOKEN, chatId: '-100', fetchImpl: down } });
  assert.equal(r.opsLog, 'written');
  assert.match(r.telegram, /^failed/);
  assert.ok(!r.telegram.includes('AAFAKE'));
  assert.equal(readAnchors(ops).length, 1);
});

test('LR-11 (negative): an anchor whose hash differs from the log (record rewritten and chain rebuilt) is caught', async () => {
  const f = tmp(); const ops = path.join(path.dirname(f), 'ops-log.jsonl');
  await anchorHead(createRemittanceLog(f).append(REC()), { opsLogFile: ops });
  // Rebuild the whole log with different content: a valid chain, different hashes.
  fs.unlinkSync(f);
  createRemittanceLog(f).append(REC({ ebtAmount: '1' }));
  assert.throws(() => checkAnchors(createRemittanceLog(f).records(), readAnchors(ops)), /anchored record 0 differs/);
});

// Review 2026-11-29 (#4): reconciliation reads EBT's _offchainRemitAccrued
// (cumulative, per laneKey) and refuses if it disagrees with the recompute
// from settle events.
import { reconcileWithChain } from '../tariff/lane-remittance.mjs';

const KEY = b32(0x5a);
const ledgerWith = (/** @type {bigint | null} */ v) => ({
  _offchainRemitAccrued: { member: (k) => v !== null && k.every((x, i) => x === KEY[i]), lookup: () => v },
});
// Ultrareview 2026-12-01 (#2, #3): every event carries the split and lane set
// its settle used (from the settle transaction's arguments) and the lane's
// remittanceMode under the registration that settle used.
const BPS = { producer: 6200n, ops: 2000n, ld: 1000n, dao: 500n, lanes: [300n] };
const off = (id, amount) => ({ id, amount, bps: BPS, laneIndex: 0, remittanceMode: 0n, registration: 'r1' });
const EVENTS = [off(1, 10_000n), off(2, 5_000n)];   // 300 + 150

test('LR-12: an off-chain lane reconciles against the chain total when the recompute agrees', () => {
  const accrued = laneAccrual({ events: EVENTS });
  const r = reconcileWithChain({ ledger: ledgerWith(450n), laneKey: KEY, accrued, records: [{ ebtAmount: '100' }] });
  assert.deepEqual([r.onChain, r.accrued, r.remitted, r.outstanding], [450n, 450n, 100n, 350n]);
});

test('LR-13 (negative): a recompute that disagrees with _offchainRemitAccrued is refused', () => {
  const missing = laneAccrual({ events: EVENTS.slice(0, 1) });   // an event not yet indexed
  assert.throws(() => reconcileWithChain({ ledger: ledgerWith(450n), laneKey: KEY, accrued: missing, records: [] }), /ACCRUAL_MISMATCH/);
  const all = laneAccrual({ events: EVENTS });
  assert.throws(() => reconcileWithChain({ ledger: ledgerWith(null), laneKey: KEY, accrued: all, records: [] }), /ACCRUAL_MISMATCH/);
});

test('LR-14 (negative): an on-chain-remit lane with an _offchainRemitAccrued entry is refused', () => {
  const accrued = laneAccrual({ events: EVENTS.map((e) => ({ ...e, remittanceMode: 1n })) });
  assert.throws(() => reconcileWithChain({ ledger: ledgerWith(450n), laneKey: KEY, accrued, records: [] }), /ACCRUAL_MISMATCH/);
  // No entry: the lane is minted on chain, and reconcile runs on the recompute.
  const r = reconcileWithChain({ ledger: ledgerWith(null), laneKey: KEY, accrued, records: [] });
  assert.deepEqual([r.onChain, r.accrued], [null, 450n]);
});

// #2: the slice of each settle depends on the whole vector (largest remainder),
// and the lane's index moves when lanes are added or retired. Amounts chosen
// so a single fixed vector gets them wrong (17 and 19 give 0 under A).
const A = { producer: 6200n, ops: 2000n, ld: 1000n, dao: 500n, lanes: [300n] };
const B = { producer: 6151n, ops: 2003n, ld: 1029n, dao: 517n, lanes: [300n] };              // after a class retune
const C = { producer: 5951n, ops: 2003n, ld: 1029n, dao: 517n, lanes: [200n, 300n] };        // a lane added ahead of ours
const ACROSS = [
  { id: 1, amount: 41n, bps: A, laneIndex: 0, remittanceMode: 0n },
  { id: 2, amount: 17n, bps: B, laneIndex: 0, remittanceMode: 0n },
  { id: 3, amount: 19n, bps: C, laneIndex: 1, remittanceMode: 0n },
  { id: 4, amount: 50n, bps: { ...B, lanes: [] }, laneIndex: null, remittanceMode: 0n },    // our lane retired
];

test('LR-15: accrual across a retune, a lane add and a lane retire uses each settle\'s own split and lane set', () => {
  const a = laneAccrual({ events: ACROSS });
  assert.deepEqual(a.byEvent.map((e) => e.lane), [1n, 1n, 1n, 0n]);
  assert.equal(a.offchainTotal, 3n);
  assert.equal(a.throughEventId, 4);
  const r = reconcileWithChain({ ledger: ledgerWith(3n), laneKey: KEY, accrued: a, records: [] });
  assert.deepEqual([r.onChain, r.accrued, r.outstanding], [3n, 3n, 3n]);
  // The old recompute (event 1's vector and lane index for all) gives 1 + 0 + 0 + 1 = 2.
  const fixed = laneAccrual({ events: ACROSS.map((e) => ({ ...e, bps: A, laneIndex: 0 })) });
  assert.equal(fixed.offchainTotal, 2n);
  assert.throws(() => reconcileWithChain({ ledger: ledgerWith(3n), laneKey: KEY, accrued: fixed, records: [] }), /ACCRUAL_MISMATCH/);
});

// #3: retire an off-chain lane and re-register the same key on chain (or the
// reverse). _offchainRemitAccrued keeps the off-chain registration's total;
// only events settled under an off-chain registration count against it.
test('LR-16: a lane key re-registered from off-chain to on-chain still reconciles', () => {
  const events = [
    { id: 1, amount: 41n, bps: A, laneIndex: 0, remittanceMode: 0n, registration: 'r1' },
    { id: 2, amount: 46n, bps: A, laneIndex: 0, remittanceMode: 0n, registration: 'r1' },
    { id: 3, amount: 47n, bps: A, laneIndex: 0, remittanceMode: 1n, registration: 'r2' },
  ];
  const a = laneAccrual({ events });
  assert.deepEqual([a.total, a.offchainTotal], [4n, 2n]);
  assert.deepEqual(a.byRegistration, { r1: { total: 2n, offchain: 2n }, r2: { total: 2n, offchain: 0n } });
  const r = reconcileWithChain({ ledger: ledgerWith(2n), laneKey: KEY, accrued: a, records: [{ ebtAmount: '1' }] });
  // Remittance is owed for both registrations (the same authority and kind).
  assert.deepEqual([r.onChain, r.accrued, r.remitted, r.outstanding], [2n, 4n, 1n, 3n]);
});

test('LR-17: a lane key re-registered from on-chain to off-chain still reconciles; a missing event is still refused', () => {
  const events = [
    { id: 1, amount: 41n, bps: A, laneIndex: 0, remittanceMode: 1n, registration: 'r1' },
    { id: 2, amount: 46n, bps: A, laneIndex: 0, remittanceMode: 1n, registration: 'r1' },
    { id: 3, amount: 47n, bps: A, laneIndex: 0, remittanceMode: 0n, registration: 'r2' },
  ];
  const r = reconcileWithChain({ ledger: ledgerWith(2n), laneKey: KEY, accrued: laneAccrual({ events }), records: [] });
  assert.deepEqual([r.onChain, r.accrued], [2n, 4n]);
  assert.throws(() => reconcileWithChain({ ledger: ledgerWith(2n), laneKey: KEY, accrued: laneAccrual({ events: events.slice(0, 2) }), records: [] }),
    /ACCRUAL_MISMATCH/);
});
