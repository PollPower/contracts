// @ts-check
// Byte helpers shared by the tooling and the tests (ultrareview 2026-12-01 #5).
// One copy, so off-chain key derivations (laneKeyOf, retuneNonceKeyOf, the
// advanceEpoch / registerLane action hashes, the watcher's settle digest)
// cannot drift apart. Every Compact integer encoded as Bytes<32> goes through
// le32: `(x as Field) as Bytes<32>`, little-endian.

/** A Compact integer as `(x as Field) as Bytes<32>`: 32 bytes, little-endian. Refuses negatives and > 32 bytes. */
export function le32(/** @type {bigint | number} */ n) {
  const b = new Uint8Array(32);
  let x = BigInt(n);
  if (x < 0n) throw new Error(`le32: negative integer ${x}`);
  for (let i = 0; x > 0n; i++, x >>= 8n) {
    if (i >= 32) throw new Error(`le32: ${n} exceeds 32 bytes`);
    b[i] = Number(x & 0xffn);
  }
  return b;
}

/** The integer of little-endian bytes (inverse of le32). */
export function leToBigint(/** @type {Uint8Array} */ b) {
  let x = 0n;
  for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]);
  return x;
}

/** A Compact `pad(32, "tag")`: the UTF-8 bytes of `s`, zero-padded to 32. Refuses > 32 bytes. */
export function pad32(/** @type {string} */ s) {
  const t = new TextEncoder().encode(s);
  if (t.length > 32) throw new Error(`pad32: "${s}" is ${t.length} bytes (max 32)`);
  const b = new Uint8Array(32);
  b.set(t);
  return b;
}

/** Byte-wise equality. */
export const eqBytes = (/** @type {Uint8Array} */ a, /** @type {Uint8Array} */ b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Hex (optional 0x) to bytes. */
export function hexToBytes(/** @type {string} */ h) {
  const s = String(h).replace(/^0x/, '');
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new Error(`hexToBytes: not hex: ${String(h).slice(0, 20)}`);
  return Uint8Array.from(Buffer.from(s, 'hex'));
}

/** Bytes to lowercase hex (no 0x). */
export const bytesToHex = (/** @type {Uint8Array} */ b) => Buffer.from(b).toString('hex');

/** `b` if it is a 32-byte Uint8Array, else throws naming `name`. */
export function bytes32(/** @type {Uint8Array} */ b, /** @type {string} */ name) {
  if (!(b instanceof Uint8Array) || b.length !== 32) throw new Error(`${name} must be 32 bytes`);
  return b;
}
