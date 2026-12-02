// /code-review findings (2026-11-29):
//   A. settle dropped its four tariff arguments (ultrareview #6a), but the
//      chain adapter still read p.tariff.* (pp-settle-service no longer has
//      them) and reported the split from args[24..27] / args[19], positions
//      that moved: it crashed or reported garbage after a settle had landed.
//      Fix: the plan returns the split by name; the adapter takes no tariff.
//   B. settle-plan's assertLanesCurrent matched lanes with `r === m.record`,
//      which never holds (each ledger read builds new objects), so the
//      LANE_MIRROR_STALE pre-check never ran. Fix: match by laneKey.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildExists, BUILD } from '../parity/harness.mjs';
import { settleWorld, T0 } from './settle-world.mjs';
import { signSettle, chipHwId, sessionFrom16 } from './hat-signer.mjs';
import { createEbtSettleChain } from '../../tooling/settle/ebt-settle-chain.mjs';
import { planSettleArgs } from '../../tooling/settle/settle-plan.mjs';

const need = ['ebt-v8', 'tariff-registry-v1', 'multisig-v8'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const b32 = (x) => new Uint8Array(32).fill(x);
const hex = (u) => Buffer.from(u).toString('hex');

function bundle(w, amount, n) {
  const f = {
    sessionID: sessionFrom16(new Uint8Array(16).fill(0x60 + n)), amount, producerKey: b32(0x63),
    producerAddr: { bytes: b32(0x64) }, meterKeyHash: b32(0x65), chipHwId: chipHwId(w.keys.chip),
    chipSessionUwh: amount * 1000n + 999n, chipUptimeMs: 95_000n + BigInt(n), chipNonce: 8_000n + BigInt(n),
  };
  return { f, s: signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk }) };
}

/** The adapter against the in-memory contracts: indexer reads and callTx go to the harness. */
async function chainFor(w) {
  const state = (c, build) => ({ contractState: { deserialize: () => c.contractState(build) } });
  const providers = {
    publicDataProvider: {
      queryContractState: async (addr) => (addr === 'ebt' ? state(w.ebt, 'ebt-v8') : state(w.tr, 'tariff-registry-v1')),
    },
  };
  const contract = {
    callTx: {
      syncRegistryRoot: () => w.ebt.call('syncRegistryRoot'),
      settle: async (...a) => { await w.ebt.call('settle', ...a); return { public: { txHash: 'aa'.repeat(32) } }; },
    },
  };
  return createEbtSettleChain({
    providers, ebtAddress: 'ebt', registryAddress: 'tr',
    ebtBuildDir: path.join(BUILD, 'ebt-v8'), registryBuildDir: path.join(BUILD, 'tariff-registry-v1'),
    join: async () => contract, log: { log() {} }, retry: { attempts: 1, baseDelayMs: 0 },
  });
}

test('SC-A: a successful settle through the adapter returns submitted with the planned split', { skip }, async () => {
  const w = await settleWorld();
  const chain = await chainFor(w);
  const { f, s } = bundle(w, 10_000n, 1);
  const wire = {
    sessionId: hex(f.sessionID), amount: String(f.amount), producerKey: hex(f.producerKey), producerAddr: hex(f.producerAddr.bytes),
    meterKeyHash: hex(f.meterKeyHash), chipHwId: hex(f.chipHwId), chipSessionUwh: String(f.chipSessionUwh),
    chipUptimeMs: String(f.chipUptimeMs), chipNonce: String(f.chipNonce),
  };
  const before = w.ebt.ledger()._totalSupply;
  // No tariff input: the schedule and class are the chip's council binding.
  const r = await chain.settle({
    fields: wire, chipPubkeyHex: hex(s.chipPubkey), chipSigHex: hex(s.chipSigR) + hex(s.chipSigS), hatSig: s.hatSig, currentTime: T0,
  });
  assert.equal(r.status, 'submitted');
  assert.equal(r.amount, 10_000n);
  // Class: ld 1000, ops 2000, dao 500, no lanes; producer = 10000 - 3500 = 6500 bps.
  assert.deepEqual(r.split, { producer: '6500', ops: '2000', ld: '1000', dao: '500', lanes: ['0', '0', '0', '0'] });
  assert.equal(w.ebt.ledger()._totalSupply - before, 10_000n);
  assert.equal((await chain.settle({
    fields: wire, chipPubkeyHex: hex(s.chipPubkey), chipSigHex: hex(s.chipSigR) + hex(s.chipSigS), hatSig: s.hatSig, currentTime: T0,
  })).status, 'already-settled');
});

test('SC-B (negative): a lane mirror one change behind is caught by the plan before proving', { skip }, async () => {
  const w = await settleWorld({ split: { producerShareBps: 5700n, ldShareBps: 1000n, opsShareBps: 2000n, daoShareBps: 500n, operatorMarginBps: 500n, statutoryTotalBps: 300n } });
  const l = {
    scheduleId: w.scheduleId, laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n, remitAddress: b32(0x72),
    basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: 2n, remittanceMode: 1n,
  };
  // Registered and mirrored; then retired and re-registered with the same
  // fields in the registry, neither mirrored: EBT's record still matches field
  // for field (so CLASS/LANE_MIRROR_BEHIND does not fire) but is two changes old.
  const seq = await w.registerLane(l, T0 - 300n);
  await w.mirrorLane(seq, l);
  await w.retireLane(l, T0 - 200n);
  await w.registerLane(l, T0 - 100n);
  await w.advanceEpoch();
  w.syncTree();
  await w.sync();
  await w.retuneAndMirror({ producerShareBps: 5700n, ldShareBps: 1000n, opsShareBps: 2000n, daoShareBps: 500n, operatorMarginBps: 500n, statutoryTotalBps: 300n });
  const { f, s } = bundle(w, 1_000n, 2);
  const plan = () => planSettleArgs({
    ebtModule: w.ebtMod, ledger: w.ebt.ledger(), registryLedger: w.tr.ledger(), fields: f, chip: s, currentTime: T0,
  });
  // Before: the pre-check matched no lane, the plan went through and only the
  // contract refused it (after proving).
  assert.throws(plan, /LANE_MIRROR_STALE/);
  await assert.rejects(w.ebt.call('settle', ...planSettleArgs({
    ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: w.tr.ledger()._currentEpoch, currentTime: T0,
  })), /LANE_MIRROR_STALE/, 'the contract agrees');
});
