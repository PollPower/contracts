// Stage call shapes (Garrett, 2026-12-01). The second 2026-12-01 devnet pass
// failed in `attacks` SD-3: a settle meant to reach the contract was built by
// the settle planner, which since 6fb1a18 refuses an unregistered chip before
// submit. The circuits that changed since the last passing run (f4155d7) are
// settle (tariff inputs removed), registerChip / councilChipHash (schedule and
// class added), manualReissue (executedAt), setKesRedemptionRate (new).
//
// SA-0 checks every literal call in stack.mjs against the compiled circuits'
// arity. SA-1..6 run each argument builder the stages spread into a circuit
// (tooling/devnet/stage-args.mjs, settle-plan.mjs) on the compiled contracts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExists, b32 } from '../parity/harness.mjs';
import { settleWorld, SPLIT, T0 } from './settle-world.mjs';
import { signSettle, chipHwId, sessionFrom16, newChipKey } from './hat-signer.mjs';
import { signMessage } from './machine-signer.mjs';
import { planSettle, planSettleArgs, SETTLE_ARG } from '../../tooling/settle/settle-plan.mjs';
import { unregisteredChipSettleArgs, redeemCallArgs, tamperSettle, compiledArity, callSites, planCalls } from '../../tooling/devnet/stage-args.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const need = ['ebt-v8', 'ebt-v8-ceremony', 'tariff-registry-v1', 'multisig-v8', 'living-dividend-v3'];
const skip = need.every(buildExists) ? false : `builds missing: ${need.join(', ')}`;
const BASE = { ...SPLIT, producerShareBps: SPLIT.producerShareBps - 300n, statutoryTotalBps: 300n };
const LANE = (/** @type {any} */ w) => ({ scheduleId: w.scheduleId, laneKindByte: 1n, leviedBy: b32(0x71), bpsShare: 300n,
  remitAddress: b32(0x72), basis: 0n, applicabilityHash: b32(0x73), statuteRefHash: b32(0x74), effectiveEpoch: 0n, remittanceMode: 1n });
const fieldsFor = (/** @type {any} */ w, /** @type {any} */ chip, n = 1) => ({
  sessionID: sessionFrom16(new Uint8Array(16).fill(0x40 + n)), amount: 10_000n, producerKey: b32(0x63),
  producerAddr: { bytes: b32(0x64) }, meterKeyHash: b32(0x65), chipHwId: chipHwId(chip),
  chipSessionUwh: 10_000_000n + 9n, chipUptimeMs: 80_000n + BigInt(n), chipNonce: 7_000n + BigInt(n),
});
/** The world as the devnet has it at `attacks`: a live 300-bps lane, the class carrying it. */
async function liveWorld() {
  const w = await settleWorld({ split: BASE });
  await w.addLiveLane(LANE(w), BASE);
  return w;
}

test('SA-0: every literal contract call in stack.mjs has the compiled circuit\'s arity', { skip }, () => {
  const arity = compiledArity(path.join(ROOT, 'build', 'l9'));
  assert.equal(arity.settle['ebt-v8'], 25);
  const src = fs.readFileSync(path.join(ROOT, 'tooling', 'devnet', 'stack.mjs'), 'utf8');
  const bad = [];
  let checked = 0;
  for (const c of callSites(src)) {
    if (c.spread) continue;   // spread calls go through the builders SA-1..6 run
    const want = arity[c.circuit];
    if (!want) { if (c.dynamic) continue; bad.push(`line ${c.line} ${c.circuit}: no such circuit`); continue; }
    checked++;
    if (!Object.values(want).includes(c.args)) bad.push(`line ${c.line} ${c.circuit}: ${c.args} args, compiled ${JSON.stringify(want)}`);
  }
  assert.deepEqual(bad, []);
  assert.ok(checked > 20, `checked ${checked} literal calls`);
});

test('SA-0b: no settle plan in stack.mjs passes the removed tariff inputs (6fb1a18)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tooling', 'devnet', 'stack.mjs'), 'utf8');
  const calls = planCalls(src).filter((c) => c.text.startsWith('{'));   // skip the definitions' (p) parameter
  assert.ok(calls.length >= 5, `found ${calls.length} plan calls`);
  const stale = calls.flatMap((c) => [...c.text.matchAll(/(?:^\{|,)\s*(scheduleId|classPath|fiatValueAtMint)\s*:/g)].map((m) => `line ${c.line}: ${m[1]}`));
  assert.deepEqual(stale, []);
});

test('SA-1: SD-3 args reach the contract and are refused CHIP_NOT_REGISTERED (not by the planner)', { skip }, async () => {
  const w = await settleWorld({ registerChip: false });
  const chip = w.keys.chip;
  const f = fieldsFor(w, chip);
  const s = signSettle(w.ebtMod, w.ebt, f, { chip, hatSk: w.keys.hat.sk });
  assert.throws(() => planSettleArgs({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: 1n, currentTime: T0 }), /CHIP_NOT_REGISTERED: refusing before submit/);
  const args = unregisteredChipSettleArgs({ fields: f, chip: s, split: SPLIT, currentTime: T0 });
  assert.equal(args.length, 25);
  const supply = w.ebt.ledger()._totalSupply;
  await assert.rejects(w.ebt.call('settle', ...args), /CHIP_NOT_REGISTERED/);
  assert.equal(w.ebt.ledger()._totalSupply, supply);
});

test('SA-2: SETTLE_ARG names the planner\'s positions; a planned settle lands', { skip }, async () => {
  const w = await liveWorld();
  const f = fieldsFor(w, w.keys.chip, 2);
  const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  const { args, split } = planSettle({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: w.tr.ledger()._currentEpoch, currentTime: T0 });
  assert.equal(args[SETTLE_ARG.producerAmt], split.producer);
  assert.equal(args[SETTLE_ARG.divAmt], split.ld);
  assert.deepEqual(args[SETTLE_ARG.laneAmts], split.lanes);
  assert.equal(args[SETTLE_ARG.currentTime], T0);
  assert.equal(args.length, SETTLE_ARG.count);
  await w.ebt.call('settle', ...args);
});

test('SA-3: demo-attack tampering is refused for the policy reason, not a timestamp', { skip }, async () => {
  const w = await liveWorld();
  const f = fieldsFor(w, w.keys.chip, 3);
  const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  const plan = () => planSettleArgs({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: w.tr.ledger()._currentEpoch, currentTime: T0 });
  const supply = w.ebt.ledger()._totalSupply;
  await assert.rejects(w.ebt.call('settle', ...tamperSettle(plan(), 'redirectDividend')), (e) => !/STALE|TIME/.test(String(e)) && /SLICE|SPLIT|POLICY|DIV/.test(String(e)));
  await assert.rejects(w.ebt.call('settle', ...tamperSettle(plan(), 'dropLanes')), /LANE_(SUM|TOTAL)_MISMATCH|LANE/);
  assert.equal(w.ebt.ledger()._totalSupply, supply);
  await w.ebt.call('settle', ...plan());   // untampered, the same reading lands
});

test('SA-4: the watcher\'s forged settle (garbage chip signature, valid HAT) is accepted, as the chain does', { skip }, async () => {
  const w = await liveWorld();
  const f = fieldsFor(w, w.keys.chip, 4);
  const genuine = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  const P = w.ebtMod.pureCircuits;
  const chipSigR = new Uint8Array(32).fill(0x0b), chipSigS = new Uint8Array(32).fill(0x0d);
  const rd = P.settleRecordDigest(w.ebt.addressBytes, f.sessionID, f.amount, f.producerKey, f.producerAddr, f.meterKeyHash, f.chipHwId, f.chipSessionUwh, f.chipUptimeMs, f.chipNonce);
  const hatSig = signMessage(P.hatMessage(w.ebt.addressBytes, rd, genuine.chipPubkey, chipSigR, chipSigS), w.keys.hat.sk);
  const args = planSettleArgs({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: { chipPubkey: genuine.chipPubkey, chipSigR, chipSigS, hatSig }, epoch: w.tr.ledger()._currentEpoch, currentTime: T0 });
  await w.ebt.call('settle', ...args);
});

test('SA-5: the gate\'s redeem args: KWH (DG-1b) and KES with an escrow attestation (DG-8) land', { skip }, async () => {
  const w = await liveWorld();
  const NOW = T0 + 500n;
  w.ebt.setTime(NOW);
  const P = w.ebtMod.pureCircuits;
  // Supply to redeem from (a settle mints it).
  const f = fieldsFor(w, w.keys.chip, 5);
  const s = signSettle(w.ebtMod, w.ebt, f, { chip: w.keys.chip, hatSk: w.keys.hat.sk });
  await w.ebt.call('settle', ...planSettleArgs({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), fields: f, chip: s, epoch: w.tr.ledger()._currentEpoch, currentTime: T0 }));
  const common = { P, ebtAddress: w.ebt.addressBytes, redeemer: b32(0x51), payoutRef: b32(0x52), escrowSk: w.keys.escrow.sk,
    tariffPath: { scheduleId: w.scheduleId, classPath: b32(0xc1), epoch: 1n, fiatValueAtMint: 100n }, currentTime: NOW };
  const kwh = redeemCallArgs({ ...common, amount: 100n, kind: 1n, att: { float: 0n, outstanding: 0n, epoch: 0n } });
  assert.equal(kwh.length, 10);
  await w.ebt.call('redeem', ...kwh);
  await w.setKesRate(2n, NOW);
  const att = { float: 1_000n, outstanding: 400n, epoch: NOW };
  await w.ebt.call('redeem', ...redeemCallArgs({ ...common, amount: 100n, kind: 0n, att }));
  assert.equal(w.ebt.ledger()._totalRedeemed, 200n);
});

test('SA-6: the attack chip is unknown to the ceremony EBT too (SD-3 runs there)', { skip }, async () => {
  const w = await settleWorld({ registerChip: false, ebtName: 'ebt-v8-ceremony' });
  const chip = newChipKey();
  const f = fieldsFor(w, chip, 6);
  const s = signSettle(w.ebtMod, w.ebt, f, { chip, hatSk: w.keys.hat.sk });
  await assert.rejects(w.ebt.call('settle', ...unregisteredChipSettleArgs({ fields: f, chip: s, split: SPLIT, currentTime: T0 })), /CHIP_NOT_REGISTERED/);
});
