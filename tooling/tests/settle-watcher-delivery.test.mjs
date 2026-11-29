// Settle watcher delivery and scanning (ultrareview, 2026-11-29). Offline:
// alerts come from undecodable settleChip events, so no contract build is needed.
//
// One slow or dead channel must not delay the others or new-event checks:
//   - an alert goes to every channel at once, not one after another;
//   - a channel that failed once in a pass is not tried again in that pass,
//     so a backlog of pending alerts costs one timeout per channel per pass,
//     not one per alert;
//   - a pass checks new events BEFORE retrying old alerts.
// A pass reads only recent blocks and the EBT ledger at most once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWatcher } from '../watcher/settle-watcher-loop.mjs';
import { createSettleWatcherService, SCAN_REWIND_BLOCKS } from '../watcher/settle-watcher-service.mjs';

const quiet = { log() {}, warn() {}, error() {} };
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ppwd-')), 'watcher-state.json');
// A settleChip-named event with a payload that is not hex: always alerts ("undecodable").
const badEvent = (id, block = 1) => ({ id, block, eventType: 'Misc', name: Buffer.from('pp:ebt:v9:settleChip').toString('hex'), payload: 'zz', transactionId: id });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A sink that records each delivery and when it finished. */
function sink(member, { delayMs = 0, fail = false } = {}) {
  const s = {
    member, calls: 0, got: /** @type {any[]} */ ([]), doneAt: /** @type {number[]} */ ([]), fail,
    async send(a) {
      s.calls++;
      await sleep(delayMs);
      if (s.fail) throw new Error(`${member} timed out`);
      s.got.push(a); s.doneAt.push(Date.now());
    },
  };
  return s;
}
const noChip = async () => null;

test('WD-1: one alert goes to every channel at once; a slow failing channel does not delay the others', async () => {
  const smtp = sink('email:garrett', { delayMs: 300, fail: true });
  const tg = sink('telegram');
  const w = createWatcher({ chipLookup: noChip, sinks: [smtp, tg], stateFile: tmp(), log: quiet });
  const t0 = Date.now();
  const r = await w.process([badEvent(1)]);
  assert.equal(r.alerts, 1);
  assert.equal(tg.got.length, 1);
  assert.ok(tg.doneAt[0] - t0 < 150, `Telegram delivered after ${tg.doneAt[0] - t0} ms; must not wait for the SMTP timeout`);
  assert.deepEqual(w.state().pendingAlerts.map((a) => a.deliveredTo), [['telegram']]);
});

test('WD-2: a channel that failed in a pass is not retried for the rest of that pass; the others get every alert', async () => {
  const smtp = sink('email:garrett', { delayMs: 100, fail: true });
  const tg = sink('telegram');
  const w = createWatcher({ chipLookup: noChip, sinks: [smtp, tg], stateFile: tmp(), log: quiet });
  const t0 = Date.now();
  const r = await w.process([1, 2, 3, 4, 5].map((i) => badEvent(i)));
  const took = Date.now() - t0;
  assert.equal(r.alerts, 5);
  assert.equal(smtp.calls, 1, 'the dead channel is tried once in the pass, not once per alert');
  assert.equal(tg.got.length, 5);
  assert.ok(took < 400, `5 alerts took ${took} ms; the dead channel's timeout must be paid once`);
  assert.equal(w.state().pendingAlerts.length, 5, 'all five are still owed to the dead channel');
});

test('WD-3: the per-pass skip set is shared between process() and retryPending(); the next pass tries again and drains', async () => {
  const smtp = sink('email:garrett', { delayMs: 50, fail: true });
  const tg = sink('telegram');
  const w = createWatcher({ chipLookup: noChip, sinks: [smtp, tg], stateFile: tmp(), log: quiet });
  const down = new Set();
  await w.process([badEvent(1), badEvent(2)], { down });
  assert.equal(await w.retryPending({ down }), 2);
  assert.equal(smtp.calls, 1, 'retry in the same pass skips the channel that already failed');
  smtp.fail = false;
  assert.equal(await w.retryPending(), 0, 'a new pass tries the channel again; everything delivered');
  assert.equal(smtp.got.length, 2);
  assert.equal(tg.got.length, 2, 'Telegram never repeated');
});

/** A fake indexer: events carry a block height; queryContractEvents honours fromBlock. */
function fakeIndexer(events, tip) {
  const p = {
    tip, queries: /** @type {any[]} */ ([]), events,
    async queryBlock() { return { hash: 'h', height: p.tip }; },
    async queryContractEvents(filter, page) {
      p.queries.push(filter);
      const all = p.events.filter((e) => e.block >= (filter.fromBlock ?? 0)).map((e) => ({ ...e, maxId: Math.max(...p.events.map((x) => x.id)) }));
      return all.slice(page.offset, page.offset + page.limit);
    },
  };
  return p;
}

test('WD-4: a pass checks new events first, then retries; the old backlog never delays a new alert', async () => {
  const order = /** @type {string[]} */ ([]);
  const smtp = { member: 'email:garrett', fail: true, async send(a) { order.push(`smtp:${a.eventId}`); await sleep(50); if (this.fail) throw new Error('timeout'); } };
  const tg = { member: 'telegram', async send(a) { order.push(`tg:${a.eventId}`); } };
  const stateFile = tmp();
  const idx = fakeIndexer([badEvent(1, 10)], 10);
  const svc = await createSettleWatcherService({ publicDataProvider: idx, ebtAddress: 'aa', sinks: [smtp, tg], stateFile, readLedger: async () => ({}), log: quiet });
  await svc.pass();                               // event 1: Telegram ok, SMTP pending
  order.length = 0;
  idx.events.push(badEvent(2, 11)); idx.tip = 11;
  await svc.pass();
  assert.ok(order.includes('tg:2'), 'the new alert reached Telegram');
  const lastNew = Math.max(order.indexOf('tg:2'), order.indexOf('smtp:2'));
  const firstRetry = order.findIndex((x) => x.endsWith(':1'));
  assert.ok(firstRetry === -1 || lastNew < firstRetry, `the new event's alert goes out before the old retry; got ${order.join(', ')}`);
  assert.ok(!order.includes('smtp:1'), 'SMTP already failed in this pass (on event 2), so the retry skips it');
});

test('WD-5: a pass reads only recent blocks (rewound by SCAN_REWIND_BLOCKS) and never re-alerts', async () => {
  const tg = sink('telegram');
  const stateFile = tmp();
  const idx = fakeIndexer([badEvent(1, 5)], 100);
  const svc = await createSettleWatcherService({ publicDataProvider: idx, ebtAddress: 'aa', sinks: [tg], stateFile, readLedger: async () => ({}), log: quiet });
  await svc.pass();
  assert.equal(idx.queries[0].fromBlock ?? 0, 0, 'the first pass scans from genesis');
  idx.events.push(badEvent(2, 101)); idx.tip = 101;
  await svc.pass();
  assert.equal(idx.queries[1].fromBlock, 100 - SCAN_REWIND_BLOCKS, 'the second pass starts at the last tip minus the rewind');
  assert.deepEqual(tg.got.map((a) => a.eventId), [1, 2], 'each event alerted exactly once');
  await svc.pass();
  assert.equal(tg.got.length, 2, 'no re-alert');
});

test('WD-6: the EBT ledger is read at most once per pass, however many settles are checked', async () => {
  let reads = 0;
  const readLedger = async () => { reads++; return { _chips: { member: () => false, lookup: () => null } }; };
  const svc = await createSettleWatcherService({ publicDataProvider: fakeIndexer([], 1), ebtAddress: 'aa', sinks: [sink('telegram')], stateFile: tmp(), readLedger, log: quiet });
  const lookups = await svc.inPass(async () => [await svc.chipLookup(new Uint8Array(32)), await svc.chipLookup(new Uint8Array(32)), await svc.chipLookup(new Uint8Array(32))]);
  assert.deepEqual(lookups, [null, null, null]);
  assert.equal(reads, 1, 'one ledger read for the pass');
  await svc.inPass(() => svc.chipLookup(new Uint8Array(32)));
  assert.equal(reads, 2, 'a new pass reads the ledger again (chips may have changed)');
});
