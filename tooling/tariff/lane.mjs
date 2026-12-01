// @ts-check
// TariffRegistry v1 statutory lanes, tooling side.
//
// registerLaneActionHash: the federation action hash registerLane asks the
// council to have approved (tariff-registry-v1.compact registerLane step d):
//   persistentHash<Vector<14, Bytes<32>>>([pad("pp:tariff:v1:registerLane"), self,
//     scheduleId, kind, leviedBy, bpsShare, remitAddress, basis, applicabilityHash,
//     statuteRefHash, effectiveEpoch, remittanceMode, currentEpoch, currentTime])
// with every integer as (x as Field) as Bytes<32> (little-endian). The contract
// has no pure circuit for it; tests/contract/statutory-lane.test.mjs pins this
// against the compiled registry (a hash over any other field is refused).
import * as RT from '@midnight-ntwrk/compact-runtime';
import { bytes32, bytesToHex, eqBytes, le32, pad32 } from '../bytes.mjs';

const V14 = new RT.CompactTypeVector(14, new RT.CompactTypeBytes(32));

/**
 * @typedef {{ scheduleId: Uint8Array, laneKindByte: bigint, leviedBy: Uint8Array, bpsShare: bigint,
 *   remitAddress: Uint8Array, basis: bigint, applicabilityHash: Uint8Array, statuteRefHash: Uint8Array,
 *   effectiveEpoch: bigint, remittanceMode: bigint }} LaneInput
 */

/** The action hash the council approves for TariffRegistry.registerLane. */
export function registerLaneActionHash(/** @type {Uint8Array} */ trAddress, /** @type {LaneInput} */ l, /** @type {bigint} */ currentEpoch, /** @type {bigint} */ currentTime) {
  return RT.persistentHash(V14, [
    pad32('pp:tariff:v1:registerLane'), bytes32(trAddress, 'trAddress'),
    bytes32(l.scheduleId, 'scheduleId'), le32(l.laneKindByte), bytes32(l.leviedBy, 'leviedBy'), le32(l.bpsShare),
    bytes32(l.remitAddress, 'remitAddress'), le32(l.basis), bytes32(l.applicabilityHash, 'applicabilityHash'),
    bytes32(l.statuteRefHash, 'statuteRefHash'), le32(l.effectiveEpoch), le32(l.remittanceMode),
    le32(currentEpoch), le32(currentTime),
  ]);
}

/** registerLane's argument list (before charterProof, currentTime). */
export const registerLaneArgs = (/** @type {LaneInput} */ l) => [l.scheduleId, l.laneKindByte, l.leviedBy, l.bpsShare,
  l.remitAddress, l.basis, l.applicabilityHash, l.statuteRefHash, l.effectiveEpoch, l.remittanceMode];

/** The registry's LaneRecord for (scheduleId, leviedBy, kind), or throws. */
export function findLane(/** @type {any} */ trLedger, /** @type {Uint8Array} */ scheduleId, /** @type {Uint8Array} */ leviedBy, /** @type {bigint} */ kind) {
  for (const [, r] of trLedger._registeredLanes) {
    if (eqBytes(r.scheduleId, scheduleId) && eqBytes(r.leviedBy, leviedBy) && BigInt(r.laneKindByte) === BigInt(kind)) return r;
  }
  throw new Error('lane not registered in the TariffRegistry');
}

/**
 * Preprod lane policy (Garrett, 2026-11-25): the lane's slice is minted on
 * chain (remittanceMode 1) to a statutory account controlled by PollPower,
 * which remits to the authority in KES off-chain and logs each remittance
 * (tooling/tariff/lane-remittance.mjs). Call before building the council
 * approval for registerLane.
 */
export function assertPollPowerRemit(/** @type {LaneInput} */ l, /** @type {Uint8Array[]} */ statutoryAccounts) {
  if (!statutoryAccounts.length) throw new Error('no PollPower statutory accounts configured');
  if (BigInt(l.remittanceMode) !== 1n) throw new Error('statutory lanes must use remittanceMode 1 (minted on chain to the PollPower statutory account)');
  if (!statutoryAccounts.some((a) => bytesToHex(a) === bytesToHex(l.remitAddress))) throw new Error(`remit address ${bytesToHex(l.remitAddress)} is not a PollPower statutory account`);
}
