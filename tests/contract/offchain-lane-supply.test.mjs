// Ultrareview #8 (2026-11-28): a statutory lane with remittanceMode != 1 (the
// off-chain / fiat-door remit) is part of the settled amount, but settle mints
// only mode-1 lanes and still added the whole amount to _totalSupply. Supply
// drifted above what was (or will be) minted, and the off-chain slice was not
// recorded anywhere for remittance.
//
// Fix: the off-chain slice is excluded from _totalSupply and accrued per lane
// in _offchainRemitAccrued (laneKey -> base units owed off-chain).
// Supply invariant checked here:
//   _totalSupply == minted to producer/lanes + _pendingOps + _pendingDao
//                   + (_dividendAccrued - _dividendMinted)
// (ops / dao / dividend are counted at settle and minted later by claimSplit
// and mintDividend; that part is unchanged.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExists, runtimePersistentHash, padTag } from '../parity/harness.mjs';
import { settleWorld, CLASS, T0, charterProof } from './settle-world.mjs';
import { signSettle, chipHwId, sessionFrom16 } from './hat-signer.mjs';
import { planSettleArgs } from '../../tooling/settle/settle-plan.mjs';
import { registerLaneActionHash, findLane } from '../../tooling/tariff/lane.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const b32 = (x) => new Uint8Array(32).fill(x);
const le32 = (n) => { const b = new Uint8Array(32); let x = BigInt(n); for (let i = 0; x > 0n; i++, x >>= 8n) b[i] = Number(x & 0xffn); return b; };

// Two lanes: 300 bps on-chain remit (mode 1) and 200 bps off-chain remit (mode 0).
const SPLIT = { producerShareBps: 5500n, ldShareBps: 1000n, opsShareBps: 2000n, daoShareBps: 500n, operatorMarginBps: 500n, statutoryTotalBps: 500n };
const lane = (w, o) => ({
  scheduleId: w.scheduleId, laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n, remitAddress: b32(0x72),
  basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: 2n, remittanceMode: 1n, ...o,
});
const laneArgs = (l) => [l.scheduleId, l.laneKindByte, l.leviedBy, l.bpsShare, l.remitAddress, l.basis,
  l.applicabilityHash, l.statuteRefHash, l.effectiveEpoch, l.remittanceMode];
const laneKey = (l) => runtimePersistentHash([padTag('pp:tariff:v1:laneKey'), l.scheduleId, l.leviedBy, le32(l.laneKindByte)]);

async function registerAndMirror(w, l) {
  await w.approve(registerLaneActionHash(w.tr.addressBytes, l, w.tr.ledger()._currentEpoch, T0));
  await w.tr.call('registerLane', ...laneArgs(l), charterProof, T0);
  w.syncTree();
  const seq = w.entries.length - 1;
  await w.sync();
  const rec = findLane(w.tr.ledger(), l.scheduleId, l.leviedBy, l.laneKindByte);
  await w.ebt.call('mirrorRegisterLane', w.entries[seq], rec, w.tree.proof(seq));
}
function settleArgs(w, amount, n) {
  const f = {
    sessionID: sessionFrom16(new Uint8Array(16).fill(0x30 + n)), amount, producerKey: b32(0x63),
    producerAddr: { bytes: b32(0x64) }, meterKeyHash: b32(0x65), chipHwId: chipHwId(w.keys.chip),
    chipSessionUwh: amount * 1000n + 1n, chipUptimeMs: 70_000n + BigInt(n), chipNonce: 7_000n + BigInt(n),
  };
  const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  return planSettleArgs({
    ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s,
    epoch: w.tr.ledger()._currentEpoch, currentTime: T0,
  });
}
async function world() {
  const w = await settleWorld({ split: SPLIT });
  const onChain = lane(w, {});
  const offChain = lane(w, { leviedBy: b32(0x81), bpsShare: 200n, remitAddress: b32(0x82), remittanceMode: 0n });
  await registerAndMirror(w, onChain);
  await registerAndMirror(w, offChain);
  await w.advanceEpoch();   // ultrareview #7: both lanes take effect at epoch 2
  w.syncTree();
  await w.sync();
  await w.retuneAndMirror(SPLIT);   // the class carries the live lanes (statutory 500)
  return { w, onChain, offChain };
}
// Minted so far by settle: producer slice + on-chain lane slices (from the plan's arguments).
const mintedBySettle = (args, laneModes) =>
  args[20] + args[15].reduce((a, amt, i) => a + (laneModes[i] === 1n ? amt : 0n), 0n);

test('LN-8-1: an off-chain-remit lane slice is not counted in _totalSupply', { skip }, async () => {
  const { w } = await world();
  const args = settleArgs(w, 10_000n, 1);
  const before = w.ebt.ledger()._totalSupply;
  await w.ebt.call('settle', ...args);
  const L = w.ebt.ledger();
  // 10000 settled; 200 (2%) is remitted off-chain in KES and never minted.
  assert.equal(L._totalSupply - before, 9_800n);
});

test('LN-8-2: the off-chain slice is recorded per lane as an owed remittance', { skip }, async () => {
  const { w, onChain, offChain } = await world();
  await w.ebt.call('settle', ...settleArgs(w, 10_000n, 1));
  await w.ebt.call('settle', ...settleArgs(w, 5_000n, 2));
  const L = w.ebt.ledger();
  assert.equal(L._offchainRemitAccrued.lookup(laneKey(offChain)), 300n, '2% of 10000 + 2% of 5000');
  assert.equal(L._offchainRemitAccrued.member(laneKey(onChain)), false, 'on-chain lane is minted, not accrued');
});

test('LN-8-3: supply equals minted + still-to-mint protocol slices after settles', { skip }, async () => {
  const { w } = await world();
  let minted = 0n;
  for (const [amount, n] of [[10_000n, 1], [7_777n, 2]]) {
    const args = settleArgs(w, amount, n);
    // Slot modes from the planned leviedBy: 0x71 = on-chain lane, 0x81 = off-chain lane.
    const modes = args[13].map((lb) => (lb[0] === 0x71 ? 1n : lb[0] === 0x81 ? 0n : -1n));
    minted += mintedBySettle(args, modes);
    await w.ebt.call('settle', ...args);
  }
  const L = w.ebt.ledger();
  const toMint = L._pendingOps + L._pendingDao + (L._dividendAccrued - L._dividendMinted);
  assert.equal(L._totalSupply, minted + toMint);
});

// Review 2026-11-29 (#4): lane-remittance reconciliation reads this map.
test('LN-8-4: reconciliation agrees with _offchainRemitAccrued on the real contract, and refuses a missing event', { skip }, async () => {
  const { laneAccrual, reconcileWithChain } = await import('../../tooling/tariff/lane-remittance.mjs');
  const { w, offChain } = await world();
  const events = [];
  let bps;
  for (const [amount, n] of [[10_000n, 1], [5_000n, 2]]) {
    const args = settleArgs(w, amount, n);
    await w.ebt.call('settle', ...args);
    events.push({ id: n, amount });
    // The plan's order: [producer, ops, ld, dao] at 16..19, lanes by slot (leviedBy at 13).
    const slots = args[13].map((lb, i) => ({ lb, i })).filter(({ lb }) => lb[0] !== 0);
    bps = { producer: args[16], ops: args[17], ld: args[18], dao: args[19],
      lanes: slots.map(({ lb }) => (lb[0] === 0x71 ? 300n : 200n)), index: slots.findIndex(({ lb }) => lb[0] === 0x81) };
  }
  const accrued = laneAccrual({ events, bps, laneIndex: bps.index });
  const r = reconcileWithChain({ ledger: w.ebt.ledger(), lane: offChain, laneKey: laneKey(offChain), accrued, records: [] });
  assert.equal(r.onChain, 300n);
  assert.equal(r.outstanding, 300n);
  const partial = laneAccrual({ events: events.slice(1), bps, laneIndex: bps.index });
  assert.throws(() => reconcileWithChain({ ledger: w.ebt.ledger(), lane: offChain, laneKey: laneKey(offChain), accrued: partial, records: [] }), /ACCRUAL_MISMATCH/);
});
