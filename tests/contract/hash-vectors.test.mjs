// docs/hash-vectors.json: golden vectors for the council approval hashes the
// admin app builds (councilChipHash, councilKesRateHash, setNationalContext).
// Each vector is checked three ways: the file equals what the generator builds
// from the compiled contracts; each hash equals the documented layout computed
// independently (so the app can implement it from `layouts`); and for
// setNationalContext, which has no pure circuit, the compiled TariffRegistry
// consumes exactly that layout's hash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildExists, loadContract, runtimePersistentHash } from '../parity/harness.mjs';
import { settleWorld } from './settle-world.mjs';
import { buildVectors, setNationalContextHash, OUT } from '../vectors/make-hash-vectors.mjs';
import { bytesToHex as hex, hexToBytes as bytes, le32, pad32 } from '../../tooling/bytes.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const file = () => JSON.parse(fs.readFileSync(OUT, 'utf8'));

test('HV-1: docs/hash-vectors.json is exactly what the generator builds from the compiled contracts', { skip }, async () => {
  assert.deepEqual(file(), JSON.parse(JSON.stringify(await buildVectors())), 'regenerate: node tests/vectors/make-hash-vectors.mjs');
  const f = file();
  for (const k of ['councilChipHash', 'councilKesRateHash', 'setNationalContextActionHash']) {
    assert.ok(f[k].length >= 3, k);
    for (const v of f[k]) assert.match(v.hash, /^[0-9a-f]{64}$/, `${k} ${v.name}`);
    assert.equal(new Set(f[k].map((/** @type {any} */ v) => v.hash)).size, f[k].length, `${k}: distinct inputs give distinct hashes`);
  }
});

test('HV-2: councilChipHash vectors = the compiled pure circuit = the documented layout', { skip }, async () => {
  const P = (await loadContract('ebt-v8')).pureCircuits;
  for (const v of file().councilChipHash) {
    const i = v.inputs;
    const compiled = P.councilChipHash(bytes(i.self), BigInt(i.op), bytes(i.chipPubkey), bytes(i.hwId), bytes(i.meterKeyHash), bytes(i.producerKey),
      { bytes: bytes(i.producerAddr) }, bytes(i.scheduleId), bytes(i.classPath), BigInt(i.currentTime));
    const layout = runtimePersistentHash([pad32('pp:ebt:v9:chip-council'), bytes(i.self), le32(BigInt(i.op)), bytes(i.chipPubkey), bytes(i.hwId),
      bytes(i.meterKeyHash), bytes(i.producerKey), bytes(i.producerAddr), bytes(i.scheduleId), bytes(i.classPath), le32(BigInt(i.currentTime))]);
    assert.equal(hex(compiled), v.hash, v.name);
    assert.equal(hex(layout), v.hash, `${v.name} (layout)`);
  }
});

test('HV-3: councilKesRateHash vectors = the compiled pure circuit = the documented layout', { skip }, async () => {
  const P = (await loadContract('ebt-v8')).pureCircuits;
  for (const v of file().councilKesRateHash) {
    const i = v.inputs;
    assert.equal(hex(P.councilKesRateHash(bytes(i.self), BigInt(i.rate), BigInt(i.currentTime))), v.hash, v.name);
    assert.equal(hex(runtimePersistentHash([pad32('pp:ebt:v9:kes-rate-council'), bytes(i.self), le32(BigInt(i.rate)), le32(BigInt(i.currentTime))])), v.hash, `${v.name} (layout)`);
  }
});

test('HV-4: setNationalContext vectors = the layout, and the compiled registry consumes exactly that hash', { skip }, async () => {
  for (const v of file().setNationalContextActionHash) {
    const i = v.inputs;
    assert.equal(hex(setNationalContextHash(bytes(i.self), BigInt(i.currentEpoch), BigInt(i.ldFloorBps), BigInt(i.opsFloorBps), BigInt(i.sanityBandPct), BigInt(i.currentTime))), v.hash, v.name);
  }
  const w = await settleWorld();
  const T = 2_000_000n;
  w.tr.setTime(T);
  const epoch = w.tr.ledger()._currentEpoch;
  const self = w.tr.addressBytes;
  // Any field off by one: refused.
  for (const wrong of [
    setNationalContextHash(self, epoch + 1n, 200n, 2000n, 20n, T), setNationalContextHash(self, epoch, 201n, 2000n, 20n, T),
    setNationalContextHash(self, epoch, 200n, 2000n, 20n, T + 1n), setNationalContextHash(new Uint8Array(32).fill(1), epoch, 200n, 2000n, 20n, T),
  ]) await w.approve(wrong);
  await assert.rejects(w.tr.call('setNationalContext', 200n, 2000n, 20n, T), /FEDERATION_APPROVAL_INVALID/);
  // The layout's hash: consumed.
  await w.approve(setNationalContextHash(self, epoch, 200n, 2000n, 20n, T));
  await w.tr.call('setNationalContext', 200n, 2000n, 20n, T);
  const L = w.tr.ledger();
  assert.equal(L._hasPendingContext, true);
  assert.equal(L._pendingLDFloorBps, 200n);
});
