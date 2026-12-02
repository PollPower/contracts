// docs/JOI-HANDOFF.md error lists are generated from the code
// (tooling/docs/error-lists.mjs), and the handoff names no error the code does
// not raise (Garrett, 2026-12-01).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DOC, render, buildLists, circuitsOf, reachableAsserts, planThrows, RETRY } from '../docs/error-lists.mjs';

const ROOT = path.resolve(path.dirname(DOC), '..');
const read = (/** @type {string} */ f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
// Named in the handoff only as removed; they must stay absent from the code.
const REMOVED = ['INSUFFICIENT_BALANCE', 'CAL_MIRROR_STALE_TOLERANCE'];

/** Every .compact contract and tooling .mjs (where errors are raised or defined). */
function codeText() {
  const out = [];
  for (const d of ['ebt', 'tariff-registry', 'multisig', 'living-dividend']) {
    for (const f of fs.readdirSync(path.join(ROOT, d))) if (f.endsWith('.compact')) out.push(read(path.join(d, f)));
  }
  const walk = (/** @type {string} */ d) => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'tests') walk(p); } else if (e.name.endsWith('.mjs')) out.push(read(p));
    }
  };
  walk('tooling');
  return out.join('\n');
}

test('EL-1: the generated error lists in the handoff are up to date', () => {
  const doc = fs.readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(render(doc), doc, 'run: node tooling/docs/error-lists.mjs');
});

test('EL-2: every error name in the handoff exists in the code (removed ones are named as removed and stay absent)', () => {
  const doc = fs.readFileSync(DOC, 'utf8');
  const code = codeText();
  const names = [...new Set([...doc.matchAll(/`([A-Z][A-Z0-9_]{4,})`/g)].map((m) => m[1]))];
  assert.ok(names.length > 30);
  const missing = names.filter((n) => !REMOVED.includes(n) && !code.includes(n));
  assert.deepEqual(missing, []);
  for (const n of REMOVED) {
    assert.equal(code.includes(n), false, `${n} is back in the code: drop it from REMOVED`);
    const line = doc.split('\n').find((l) => l.includes(n)) ?? '';
    assert.match(line, /gone|[Rr]emoved/, `${n} must be named as removed`);
  }
});

test('EL-3: settle and redeem lists come from the contract and the planner', () => {
  const c = circuitsOf(read('ebt/ebt-v8.compact'));
  const settle = reachableAsserts(c, 'settle');
  assert.ok(settle.includes('timestamp cannot be in the future'));
  assert.ok(settle.includes('CHIP_BINDING_MISMATCH'));
  assert.ok(settle.includes('LANE_NOT_EFFECTIVE'), 'asserts inside helper circuits settle calls are included');
  assert.equal(settle.includes('STALE_TIMESTAMP'), false, 'settle has no staleness check');
  assert.ok(reachableAsserts(c, 'redeem').includes('STALE_TIMESTAMP'));
  assert.ok(planThrows(read('tooling/settle/settle-plan.mjs')).includes('REGISTRY_AHEAD_OF_MIRROR'));
  const lists = buildLists();
  assert.match(lists.settle, /`REGISTRY_AHEAD_OF_MIRROR` \| settle-plan \(before proving\)/);
});

test('EL-4 (negative): a hand-kept retry-later name the code does not raise is refused', () => {
  RETRY.settle.push('NOT_A_REAL_ERROR');
  try {
    assert.throws(() => buildLists(), /"NOT_A_REAL_ERROR" is listed by hand but the code does not raise it/);
  } finally {
    RETRY.settle.pop();
  }
});
