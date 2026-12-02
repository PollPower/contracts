// Golden vectors (fixed inputs -> exact hash bytes) for the council approval
// hashes the admin app builds: EBT councilChipHash and councilKesRateHash
// (computed by the COMPILED EBT v8 pure circuits) and the TariffRegistry
// setNationalContext approval hash (the registry has no pure circuit for it:
// computed from the layout below; tests/contract/hash-vectors.test.mjs shows
// the compiled registry consumes exactly that hash).
// Regenerate after any change to these hashes:
//   node tests/vectors/make-hash-vectors.mjs
// The test fails if docs/hash-vectors.json differs from what this builds.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContract, runtimePersistentHash } from '../parity/harness.mjs';
import { bytesToHex as hex, le32, pad32 } from '../../tooling/bytes.mjs';

const fill = (b) => new Uint8Array(32).fill(b);
const seq = (start) => Uint8Array.from({ length: 32 }, (_, i) => (start + i) & 0xff);
const U64_MAX = 2n ** 64n - 1n;

export const LAYOUTS = {
  encoding: 'persistentHash<Vector<N, Bytes<32>>>(fields) (Compact persistentHash: SHA-256 over the fields\' 32-byte encodings, as compact-runtime persistentHash with CompactTypeVector(N, CompactTypeBytes(32))). '
    + 'Tags are pad(32, "<tag>"): the ASCII bytes then zeros. Integers are (x as Field) as Bytes<32>: little-endian, zero-padded to 32 bytes. Bytes<32> fields as is. Hex below is lowercase, no 0x.',
  councilChipHash: {
    contract: 'EBT v8 (ebt/ebt-v8.compact), pure circuit councilChipHash',
    fields: ['pad(32, "pp:ebt:v9:chip-council")', 'self (EBT contract address, 32 bytes)', 'op as Field (1 = registerChip, 2 = revokeChip)', 'chipPubkey', 'hwId', 'meterKeyHash',
      'producerKey', 'producerAddr.bytes', 'scheduleId', 'classPath', 'currentTime as Field'],
    note: 'revokeChip approves op 2 with hwId, meterKeyHash, producerKey, producerAddr, scheduleId and classPath all 32 zero bytes.',
  },
  councilKesRateHash: {
    contract: 'EBT v8, pure circuit councilKesRateHash',
    fields: ['pad(32, "pp:ebt:v9:kes-rate-council")', 'self (EBT contract address)', 'rate as Field (KES per EBT)', 'currentTime as Field'],
  },
  setNationalContextActionHash: {
    contract: 'TariffRegistry v1 (tariff-registry/tariff-registry-v1.compact), setNationalContext (no pure circuit)',
    fields: ['pad(32, "pp:tariff:v1:setNationalContext")', 'self (TariffRegistry contract address)', 'the registry\'s current epoch as Field',
      'newLDFloorBps as Field', 'newOpsFloorBps as Field', 'newSanityBandPct as Field', 'currentTime as Field'],
    note: 'The current epoch is the registry\'s _currentEpoch when setNationalContext executes; an approval for epoch e is consumed only at epoch e.',
  },
};

/** setNationalContext's approval hash (the registry's own layout). */
export const setNationalContextHash = (self, epoch, ld, ops, band, time) =>
  runtimePersistentHash([pad32('pp:tariff:v1:setNationalContext'), self, le32(epoch), le32(ld), le32(ops), le32(band), le32(time)]);

export async function buildVectors() {
  const P = (await loadContract('ebt-v8')).pureCircuits;
  const chip = [
    { name: 'register, distinct bytes', self: seq(0x00), op: 1n, chipPubkey: seq(0x20), hwId: seq(0x40), meterKeyHash: seq(0x60), producerKey: seq(0x80),
      producerAddr: seq(0xa0), scheduleId: seq(0xc0), classPath: seq(0xe0), currentTime: 1_795_000_000n },
    { name: 'register, filled bytes', self: fill(0x11), op: 1n, chipPubkey: fill(0x22), hwId: fill(0x33), meterKeyHash: fill(0x44), producerKey: fill(0x55),
      producerAddr: fill(0x66), scheduleId: fill(0x77), classPath: fill(0x88), currentTime: 1n },
    { name: 'revoke (op 2, zero fields)', self: fill(0x11), op: 2n, chipPubkey: fill(0x22), hwId: fill(0), meterKeyHash: fill(0), producerKey: fill(0),
      producerAddr: fill(0), scheduleId: fill(0), classPath: fill(0), currentTime: U64_MAX },
  ].map((c) => ({
    name: c.name,
    inputs: { self: hex(c.self), op: c.op.toString(), chipPubkey: hex(c.chipPubkey), hwId: hex(c.hwId), meterKeyHash: hex(c.meterKeyHash),
      producerKey: hex(c.producerKey), producerAddr: hex(c.producerAddr), scheduleId: hex(c.scheduleId), classPath: hex(c.classPath), currentTime: c.currentTime.toString() },
    hash: hex(P.councilChipHash(c.self, c.op, c.chipPubkey, c.hwId, c.meterKeyHash, c.producerKey, { bytes: c.producerAddr }, c.scheduleId, c.classPath, c.currentTime)),
  }));
  const kes = [
    { name: 'typical', self: seq(0x00), rate: 2n, currentTime: 1_795_000_000n },
    { name: 'rate 0, time 0', self: fill(0x11), rate: 0n, currentTime: 0n },
    { name: 'u64 max', self: fill(0xfe), rate: U64_MAX, currentTime: U64_MAX },
  ].map((c) => ({
    name: c.name, inputs: { self: hex(c.self), rate: c.rate.toString(), currentTime: c.currentTime.toString() },
    hash: hex(P.councilKesRateHash(c.self, c.rate, c.currentTime)),
  }));
  const nat = [
    { name: 'typical', self: seq(0x00), currentEpoch: 2n, ldFloorBps: 200n, opsFloorBps: 2000n, sanityBandPct: 20n, currentTime: 1_795_000_000n },
    { name: 'zeros', self: fill(0x11), currentEpoch: 0n, ldFloorBps: 0n, opsFloorBps: 0n, sanityBandPct: 0n, currentTime: 0n },
    { name: 'maxima', self: fill(0xfe), currentEpoch: U64_MAX, ldFloorBps: 10000n, opsFloorBps: 10000n, sanityBandPct: 100n, currentTime: U64_MAX },
  ].map((c) => ({
    name: c.name,
    inputs: { self: hex(c.self), currentEpoch: c.currentEpoch.toString(), ldFloorBps: c.ldFloorBps.toString(), opsFloorBps: c.opsFloorBps.toString(),
      sanityBandPct: c.sanityBandPct.toString(), currentTime: c.currentTime.toString() },
    hash: hex(setNationalContextHash(c.self, c.currentEpoch, c.ldFloorBps, c.opsFloorBps, c.sanityBandPct, c.currentTime)),
  }));
  return {
    description: 'Golden vectors for the council approval hashes the admin app builds. Fixed inputs -> exact 32-byte hash (hex). '
      + 'Generated by tests/vectors/make-hash-vectors.mjs from the compiled contracts; checked by tests/contract/hash-vectors.test.mjs.',
    contracts: { ebt: 'ebt-v8', tariffRegistry: 'tariff-registry-v1', compiler: '0.36.1', language: '0.28.0', runtime: '0.21.0' },
    layouts: LAYOUTS,
    councilChipHash: chip,
    councilKesRateHash: kes,
    setNationalContextActionHash: nat,
  };
}

export const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'hash-vectors.json');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.writeFileSync(OUT, `${JSON.stringify(await buildVectors(), null, 2)}\n`);
  console.log(`wrote ${OUT}`);
}
