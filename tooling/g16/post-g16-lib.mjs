// @ts-check
// After G16: the per-producer and once-per-suite steps that make a producer
// settle and KES redemptions run, as pure planning code (no network, no key):
//
//   attest-producer  EBT attestProducerOwnership        owner K4         g16-step attest-producer --producer <file>
//   ebt-chip         EBT registerChip (schedule + class) council 2-of-3   council-approve --action ebt-chip --chip <file>
//   ebt-kes-rate     EBT setKesRedemptionRate            council 2-of-3   council-approve --action ebt-kes-rate --rate <n>
//
// The approval hashes are the compiled pure circuits councilChipHash (op 1)
// and councilKesRateHash, the same ones docs/hash-vectors.json pins for the
// admin app (tests/contract/post-g16.test.mjs PG-2).
import * as RT from '@midnight-ntwrk/compact-runtime';
import { bytesToHex as hex, eqBytes as eq } from '../bytes.mjs';
import { hex32 } from './g16-lib.mjs';
import { classKeyOf } from '../settle/settle-plan.mjs';

/** CAL-2 band (ebt-v8 CAL_2_FIAT_FLOOR / CEIL), which setKesRedemptionRate enforces (KES_RATE_OUT_OF_BAND). */
export const KES_RATE_FLOOR = 1n;
export const KES_RATE_CEIL = 1_000_000_000n;
const V2 = new RT.CompactTypeVector(2, new RT.CompactTypeBytes(32));

/** EBT's producer attestation key: persistentHash([producerKey, meterKeyHash]). */
export const attestationKeyOf = (/** @type {Uint8Array} */ producerKey, /** @type {Uint8Array} */ meterKeyHash) => RT.persistentHash(V2, [producerKey, meterKeyHash]);

const uint = (/** @type {unknown} */ v, /** @type {string} */ name, max = 2n ** 64n - 1n) => {
  if (!/^[0-9]+$/.test(String(v ?? ''))) throw new Error(`${name} must be a non-negative integer`);
  const x = BigInt(String(v));
  if (x > max) throw new Error(`${name} is too large (max ${max})`);
  return x;
};

/**
 * A chip binding file: { chipPubkeyHex, hwIdHex, meterKeyHashHex, producerKeyHex,
 * producerAddrHex, classPathHex? } (classPathHex defaults to the G16 class).
 */
export function parseChipBinding(/** @type {any} */ raw) {
  if (!raw || typeof raw !== 'object') throw new Error('chip binding: not a JSON object');
  return {
    chipPubkey: hex32(raw.chipPubkeyHex, 'chipPubkeyHex'), hwId: hex32(raw.hwIdHex, 'hwIdHex'), meterKeyHash: hex32(raw.meterKeyHashHex, 'meterKeyHashHex'),
    producerKey: hex32(raw.producerKeyHex, 'producerKeyHex'), producerAddr: hex32(raw.producerAddrHex, 'producerAddrHex'),
    classPath: raw.classPathHex ? hex32(raw.classPathHex, 'classPathHex') : null,
  };
}

/** A producer file: { producerKeyHex, meterKeyHashHex, reasonCode (0..255), evidenceHashHex }. */
export function parseProducer(/** @type {any} */ raw) {
  if (!raw || typeof raw !== 'object') throw new Error('producer: not a JSON object');
  return {
    producerKey: hex32(raw.producerKeyHex, 'producerKeyHex'), meterKeyHash: hex32(raw.meterKeyHashHex, 'meterKeyHashHex'),
    reasonCode: uint(raw.reasonCode ?? '1', 'reasonCode', 255n), evidenceHash: hex32(raw.evidenceHashHex, 'evidenceHashHex'),
  };
}

/** councilChipHash(self, 1 = register, ...): what the council approves for registerChip. */
export function chipApprovalHash(/** @type {any} */ ebtP, /** @type {Uint8Array} */ self, /** @type {any} */ b, /** @type {Uint8Array} */ scheduleId, /** @type {Uint8Array} */ classPath, /** @type {bigint} */ t) {
  return ebtP.councilChipHash(self, 1n, b.chipPubkey, b.hwId, b.meterKeyHash, b.producerKey, { bytes: b.producerAddr }, scheduleId, classPath, t);
}

/** councilKesRateHash(self, rate, currentTime). */
export const kesRateApprovalHash = (/** @type {any} */ ebtP, /** @type {Uint8Array} */ self, /** @type {bigint} */ rate, /** @type {bigint} */ t) => ebtP.councilKesRateHash(self, rate, t);

/** Whether EBT's chip record holds exactly this binding (and is active). */
export function chipMatches(/** @type {any} */ rec, /** @type {any} */ b, /** @type {Uint8Array} */ sid, /** @type {Uint8Array} */ classPath) {
  return !!rec && rec.active && eq(rec.hwId, b.hwId) && eq(rec.meterKeyHash, b.meterKeyHash) && eq(rec.producerKey, b.producerKey)
    && eq(rec.producerAddr, b.producerAddr) && eq(rec.scheduleId, sid) && eq(rec.classPath, classPath);
}

/**
 * registerChip for a binding, on the G16 schedule (the node's active schedule
 * in the registry) and class. Refused before G16 has a live schedule and a
 * class mirrored in EBT (a chip bound elsewhere could never settle), and for a
 * chip already bound differently (rebinding is revoke + register, a separate
 * decision). Done when the chip already has exactly this binding.
 */
export function planRegisterChip(/** @type {any} */ ebtP, /** @type {Uint8Array} */ ebt, /** @type {any} */ eL, /** @type {any} */ trL, /** @type {any} */ g, /** @type {any} */ b, /** @type {bigint} */ t) {
  if (!trL._activeScheduleByNode.member(g.schedule.nodeId)) throw new Error('REFUSED: the G16 schedule is not registered yet: run G16 first');
  const sid = trL._activeScheduleByNode.lookup(g.schedule.nodeId);
  const classPath = b.classPath ?? g.klass.classPath;
  if (!eL._classSplitMirror.member(classKeyOf(sid, classPath))) throw new Error(`REFUSED: class ${hex(classPath).slice(0, 12)}… is not mirrored in EBT (G16 ebt-mirror): a chip bound to it could not settle`);
  if (eL._chips.member(b.chipPubkey)) {
    const rec = eL._chips.lookup(b.chipPubkey);
    if (chipMatches(rec, b, sid, classPath)) return { done: `chip ${hex(b.chipPubkey).slice(0, 12)}… is registered with this binding` };
    throw new Error(`REFUSED: chip ${hex(b.chipPubkey).slice(0, 12)}… is already registered and bound differently${rec.active ? '' : ' (revoked)'}; rebinding is revoke + register`);
  }
  return {
    circuit: 'registerChip', args: [b.chipPubkey, b.hwId, b.meterKeyHash, b.producerKey, { bytes: b.producerAddr }, sid, classPath, t],
    actionHash: chipApprovalHash(ebtP, ebt, b, sid, classPath, t), scheduleId: sid, classPath,
  };
}

/** setKesRedemptionRate(rate, t); the CAL-2 band is checked before any approval. */
export function planKesRate(/** @type {any} */ ebtP, /** @type {Uint8Array} */ ebt, /** @type {any} */ eL, /** @type {bigint} */ rate, /** @type {bigint} */ t) {
  if (rate < KES_RATE_FLOOR || rate > KES_RATE_CEIL) throw new Error(`REFUSED: KES_RATE_OUT_OF_BAND: ${rate} is outside ${KES_RATE_FLOOR}..${KES_RATE_CEIL} (CAL-2)`);
  if (BigInt(eL._kesRedemptionRate) === rate) return { done: `the KES redemption rate is already ${rate}` };
  if (t <= BigInt(eL._kesRateSetAt)) throw new Error(`REFUSED: COUNCIL_ACTION_OUT_OF_ORDER pre-check: the last rate was set at ${eL._kesRateSetAt}`);
  return { circuit: 'setKesRedemptionRate', args: [rate, t], actionHash: kesRateApprovalHash(ebtP, ebt, rate, t) };
}

/** attestProducerOwnership, minus the owner signature (the caller appends it, signed at the current _ownerNonce). */
export function planAttestProducer(/** @type {any} */ eL, /** @type {ReturnType<typeof parseProducer>} */ p, /** @type {bigint} */ t) {
  const key = attestationKeyOf(p.producerKey, p.meterKeyHash);
  if (eL.producerAttestations.member(key)) {
    const a = eL.producerAttestations.lookup(key);
    if (a.active) return { done: `producer ${hex(p.producerKey).slice(0, 12)}… is attested (meter ${hex(p.meterKeyHash).slice(0, 12)}…)` };
    throw new Error('REFUSED: this producer attestation was revoked (OPERATOR_DEFEDERATED); re-attesting is a separate decision');
  }
  return { circuit: 'attestProducerOwnership', args: [key, p.producerKey, p.meterKeyHash, p.reasonCode, p.evidenceHash, t], nonce: BigInt(eL._ownerNonce), key };
}
