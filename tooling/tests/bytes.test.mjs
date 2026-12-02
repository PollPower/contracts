// Ultrareview 2026-12-01 (#5): the shared byte helpers equal the Compact
// runtime's own encodings, so every key derivation built on them matches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as RT from '@midnight-ntwrk/compact-runtime';
import { bytes32, bytesToHex, eqBytes, hexToBytes, le32, leToBigint, pad32 } from '../bytes.mjs';

test('BY-1: le32 is the runtime\'s 32-byte little-endian encoding; leToBigint inverts it', () => {
  for (const x of [0n, 1n, 255n, 256n, 3600n, 2n ** 64n - 1n, 2n ** 128n + 7n, 2n ** 256n - 1n]) {
    assert.deepEqual(le32(x), new Uint8Array(RT.convertBigintToBytes(32, x, 'x')));
    assert.equal(leToBigint(le32(x)), x);
  }
});

test('BY-2 (negative): le32 refuses negatives and values over 32 bytes', () => {
  assert.throws(() => le32(-1n), /negative/);
  assert.throws(() => le32(2n ** 256n), /exceeds 32 bytes/);
});

test('BY-3: pad32 is Compact pad(32, tag); refuses a tag over 32 bytes', () => {
  const p = pad32('pp:tariff:v1:laneKey');
  assert.equal(p.length, 32);
  assert.equal(Buffer.from(p.subarray(0, 20)).toString(), 'pp:tariff:v1:laneKey');
  assert.ok(p.subarray(20).every((x) => x === 0));
  assert.throws(() => pad32('x'.repeat(33)), /max 32/);
});

test('BY-4: hex round trip, equality, 32-byte check', () => {
  const b = hexToBytes('0x00ff10');
  assert.equal(bytesToHex(b), '00ff10');
  assert.ok(eqBytes(b, Uint8Array.from([0, 255, 16])));
  assert.ok(!eqBytes(b, Uint8Array.from([0, 255])));
  assert.throws(() => hexToBytes('0xzz'), /not hex/);
  assert.throws(() => bytes32(b, 'k'), /k must be 32 bytes/);
  assert.equal(bytes32(le32(1n), 'k').length, 32);
});
