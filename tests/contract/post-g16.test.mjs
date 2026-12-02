// After G16, per producer and once per suite, three actions that previously
// had no ceremony tool (Garrett, 2026-12-01): the producer attestation (owner
// K4, g16-step attest-producer), council chip registration bound to the G16
// schedule and class (council-approve --action ebt-chip) and the council KES
// redemption rate (council-approve --action ebt-kes-rate). Run here exactly as
// the tools run them, on the compiled contracts after a full G16.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { b32, hex, loadContract } from '../parity/harness.mjs';
import { signOwnerAction } from './owner-signer.mjs';
import { newChipKey, chipHwId, signSettle, sessionFrom16 } from './hat-signer.mjs';
import { skip, T, preprodWorld, runAll } from './g16-world.mjs';
import { ACTIONS } from '../../tooling/council/council-actions.mjs';
import { planSettle } from '../../tooling/settle/settle-plan.mjs';
import {
  parseChipBinding, parseProducer, planAttestProducer, chipApprovalHash, kesRateApprovalHash, attestationKeyOf,
} from '../../tooling/g16/post-g16-lib.mjs';
import { OUT as VECTORS } from '../vectors/make-hash-vectors.mjs';
import { hexToBytes as bytes } from '../../tooling/bytes.mjs';

const PRODUCER = { producerKeyHex: hex(b32(0x63)), meterKeyHashHex: hex(b32(0x65)), reasonCode: '1', evidenceHashHex: hex(b32(0x53)) };
const chipFile = (chip, o = {}) => ({ chipPubkeyHex: hex(chip.pk), hwIdHex: hex(chipHwId(chip)), meterKeyHashHex: hex(b32(0x65)),
  producerKeyHex: hex(b32(0x63)), producerAddrHex: hex(b32(0x64)), ...o });

async function afterG16() {
  const w = await preprodWorld();
  await runAll(w);
  /** g16-step attest-producer, as the tool runs it. */
  w.attest = async (raw = PRODUCER) => {
    const p = planAttestProducer(w.ebt.ledger(), parseProducer(raw), T);
    if (p.done) return p;
    await w.ebt.call(p.circuit, ...p.args, signOwnerAction(w.ebtMod, w.ebt, p.circuit, p.args, { sk: w.keys.owner.sk }));
    return p;
  };
  return w;
}

test('PG-1: attestation, council chip registration and the KES rate through the tools; the chip then settles and the lane is paid', { skip }, async () => {
  const w = await afterG16();
  await w.attest();
  const ak = attestationKeyOf(bytes(PRODUCER.producerKeyHex), bytes(PRODUCER.meterKeyHashHex));
  assert.equal(w.ebt.ledger().producerAttestations.lookup(ak).active, true);
  const chip = newChipKey();
  const { checks } = await w.councilAction('ebt-chip', { chip: chipFile(chip) });
  assert.match(checks.map(([, m]) => m).join('\n'), /bound to schedule .* class/);
  const sid = w.tr.ledger()._activeScheduleByNode.lookup(b32(0x10));
  const rec = w.ebt.ledger()._chips.lookup(chip.pk);
  assert.equal(hex(rec.scheduleId), hex(sid));
  assert.equal(hex(rec.classPath), hex(w.g.klass.classPath), 'class defaults to the G16 class');
  await w.councilAction('ebt-kes-rate', { rate: '2' });
  assert.equal(w.ebt.ledger()._kesRedemptionRate, 2n);
  // The chip settles; the lane is paid.
  const amount = 10_000n;
  const f = { sessionID: sessionFrom16(b32(0x02).slice(0, 16)), amount, producerKey: b32(0x63), producerAddr: { bytes: b32(0x64) },
    meterKeyHash: b32(0x65), chipHwId: chipHwId(chip), chipSessionUwh: amount * 1000n, chipUptimeMs: 3_600_000n, chipNonce: 1n };
  const s = signSettle(w.ebtMod, w.ebt, f, { chip, hatSk: w.keys.newHat.sk });
  const { args, split } = planSettle({ ebtModule: w.ebtMod, ledger: w.ebt.ledger(), registryLedger: w.tr.ledger(), fields: f, chip: s, currentTime: T });
  assert.equal(split.lanes[0], 300n);
  await w.ebt.call('settle', ...args);
  assert.equal(w.ebt.ledger()._settledSessions.member(f.sessionID), true);
});

test('PG-2: the actions approve exactly the hashes in docs/hash-vectors.json (the admin app builds against the same file)', { skip }, async () => {
  const P = (await loadContract('ebt-v8')).pureCircuits;
  const v = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));
  const reg = v.councilChipHash.filter((c) => c.inputs.op === '1');
  assert.ok(reg.length >= 2);
  for (const c of reg) {
    const i = c.inputs;
    const b = { chipPubkey: bytes(i.chipPubkey), hwId: bytes(i.hwId), meterKeyHash: bytes(i.meterKeyHash), producerKey: bytes(i.producerKey), producerAddr: bytes(i.producerAddr) };
    assert.equal(hex(chipApprovalHash(P, bytes(i.self), b, bytes(i.scheduleId), bytes(i.classPath), BigInt(i.currentTime))), c.hash, c.name);
  }
  for (const c of v.councilKesRateHash) {
    assert.equal(hex(kesRateApprovalHash(P, bytes(c.inputs.self), BigInt(c.inputs.rate), BigInt(c.inputs.currentTime))), c.hash, c.name);
  }
});

test('PG-3 (negative): out of order, rebinding, bad values and replays are refused before any approval', { skip }, async () => {
  // Before G16: no schedule for the chip to bind to.
  const w0 = await preprodWorld();
  await assert.rejects(ACTIONS['ebt-chip'].prepare(w0.ctx, T, { chip: chipFile(newChipKey()) }), /REFUSED: .*G16/);
  const w = await afterG16();
  const chip = newChipKey();
  await w.councilAction('ebt-chip', { chip: chipFile(chip) });
  // Done: no second approval.
  await assert.rejects(ACTIONS['ebt-chip'].prepare(w.ctx, T, { chip: chipFile(chip) }), /REFUSED: chip: .*registered/);
  // The same chip to another payout: a rebinding is not this action.
  await assert.rejects(ACTIONS['ebt-chip'].prepare(w.ctx, T, { chip: chipFile(chip, { producerAddrHex: hex(b32(0x99)) }) }), /REFUSED: .*bound differently/);
  // A class EBT has not mirrored.
  await assert.rejects(ACTIONS['ebt-chip'].prepare(w.ctx, T, { chip: chipFile(newChipKey(), { classPathHex: hex(b32(0xc9)) }) }), /REFUSED: .*class .* not mirrored/);
  // Malformed binding.
  assert.throws(() => parseChipBinding({ ...chipFile(chip), hwIdHex: 'zz' }), /hwIdHex must be 32 bytes/);
  // KES rate: out of the CAL-2 band, or already this rate.
  await assert.rejects(ACTIONS['ebt-kes-rate'].prepare(w.ctx, T, { rate: '0' }), /KES_RATE_OUT_OF_BAND/);
  await assert.rejects(ACTIONS['ebt-kes-rate'].prepare(w.ctx, T, { rate: '1000000001' }), /KES_RATE_OUT_OF_BAND/);
  await w.councilAction('ebt-kes-rate', { rate: '3' });
  await assert.rejects(ACTIONS['ebt-kes-rate'].prepare(w.ctx, T + 10n, { rate: '3' }), /REFUSED: kes rate: .*already 3/);
  // Attestation: done once there; a malformed producer is refused.
  await w.attest();
  assert.match((await w.attest()).done, /attested/);
  assert.throws(() => parseProducer({ ...PRODUCER, reasonCode: '256' }), /reasonCode/);
});

test('PG-4 (negative): execute refuses when the chain moved since prepare (state changed, hash differs)', { skip }, async () => {
  const w = await afterG16();
  const a = ACTIONS['ebt-kes-rate'];
  const prep = await a.prepare(w.ctx, T, { rate: '4' });
  await w.approve(prep.actionHash);
  const p = { ...w.rec, ...prep.fields, time: String(T), actionHash: hex(prep.actionHash) };
  // Tampered pending file: another rate under the approved hash.
  await assert.rejects(a.call(w.ctx, { ...p, rate: '5' }), /no longer yields the approved action hash/);
  const call = await a.call(w.ctx, p);
  await w.ebt.call(call.circuit, ...call.args);
  assert.ok((await a.verify(w.ctx, p)).every(([ok]) => ok));
});
