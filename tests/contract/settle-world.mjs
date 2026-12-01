// A full settle path in memory: Multisig v8 council, TariffRegistry v1 with a
// registered schedule and a retuned class, EBT v8 mirroring both through real
// action-log Merkle proofs, an attested producer, and a meter-authority HAT.
//
// Used by the LD v3 tests (EBT must accrue a real dividend) and by the settle
// attack tests. Everything goes through the compiled contracts; the only JS
// logic is the action-log tree, which must reproduce TariffRegistry's root
// (checked against the ledger on every proof).
import { loadContract, deploy, createWorld, b32, runtimePersistentHash, padTag, hex } from '../parity/harness.mjs';
import { newCouncilKey, approvalDigest, signDigest } from './council-signer.mjs';
import { newOwnerKey, signOwnerAction } from './owner-signer.mjs';
import { newMachineKey, signMessage } from './machine-signer.mjs';
import { newChipKey, signSettle, settleHatArgs, chipHwId, sessionFrom16 } from './hat-signer.mjs';

const DEPTH = 24;
const NODE_TAG = padTag('pp:tariff:v1:actionLogNode');
const EMPTY_LEAF = padTag('pp:tariff:v1:actionLogEmpty');
const h3 = (a, b) => runtimePersistentHash([NODE_TAG, a, b]);

/** TariffRegistry's append-only action log as a sparse Merkle tree (leaves = payloadHash). */
export class ActionLogTree {
  constructor() {
    this.leaves = [];
    this.zeros = [EMPTY_LEAF];
    for (let i = 0; i < DEPTH; i++) this.zeros.push(h3(this.zeros[i], this.zeros[i]));
  }
  append(leaf) { this.leaves.push(leaf); }
  node(level, index) {
    if (level === 0) return index < this.leaves.length ? this.leaves[index] : EMPTY_LEAF;
    if (index * 2 ** level >= this.leaves.length) return this.zeros[level];
    return h3(this.node(level - 1, 2 * index), this.node(level - 1, 2 * index + 1));
  }
  root() { return this.node(DEPTH, 0); }
  /** EventProof for leaf `seq` (bits: true = this node is the right child). */
  proof(seq, actionSeq = BigInt(seq)) {
    const merkleProof = [];
    const merkleSiblings = [];
    for (let i = 0; i < DEPTH; i++) {
      const idx = Math.floor(seq / 2 ** i);
      const right = idx % 2 === 1;
      merkleSiblings.push(right);
      merkleProof.push(this.node(i, right ? idx - 1 : idx + 1));
    }
    return { actionSeq, payloadHash: this.leaves[seq], merkleProof, merkleSiblings };
  }
}

export const NODE = b32(0x0e);
const ZERO = b32(0);
export const charterProof = { siblings: Array(12).fill(ZERO), indices: Array(12).fill(false) };
export const charterRoot = (() => {
  let h = runtimePersistentHash([padTag('pp:fed:charter:leaf'), NODE]);
  for (let i = 0; i < 12; i++) h = runtimePersistentHash([padTag('pp:fed:charter:node'), h, ZERO]);
  return h;
})();
const pathBits = (seq) => Array.from({ length: DEPTH }, (_, i) => ((seq >> BigInt(i)) & 1n) === 1n);
export const le32 = (n) => { const b = new Uint8Array(32); let x = BigInt(n); for (let i = 0; x > 0n; i++, x >>= 8n) b[i] = Number(x & 0xffn); return b; };
/** TariffRegistry's (and EBT's) laneKey(scheduleId, leviedBy, kind). */
export const laneKeyOf = (scheduleId, leviedBy, kind) =>
  runtimePersistentHash([padTag('pp:tariff:v1:laneKey'), scheduleId, leviedBy, le32(kind)]);
/** registerLane's argument list (before charterProof, currentTime). */
export const laneArgs = (l) => [l.scheduleId, l.laneKindByte, l.leviedBy, l.bpsShare, l.remitAddress, l.basis,
  l.applicabilityHash, l.statuteRefHash, l.effectiveEpoch, l.remittanceMode];
const divmod = (_ctx, n, d) => ({ quotient: n / d, remainder: n % d });

export const CLASS = b32(0xc1);
// producer 6000 + margin 500 = producer slice 6500; ld 1000; ops 2000; dao 500; statutory 0.
export const SPLIT = { producerShareBps: 6000n, ldShareBps: 1000n, opsShareBps: 2000n, daoShareBps: 500n, operatorMarginBps: 500n, statutoryTotalBps: 0n };
export const T0 = 1000n;

/**
 * @param opts.ebtCtor (keys, council, tr) => EBT constructor args, for other ABIs in PoC runs.
 * @param opts.ebtName build name (default ebt-v8).
 */
export async function settleWorld(opts = {}) {
  const world = createWorld();
  const ms = await loadContract('multisig-v8');
  const trMod = await loadContract('tariff-registry-v1');
  const ebtMod = await loadContract(opts.ebtName ?? 'ebt-v8');
  const councilKeys = Array.from({ length: 7 }, newCouncilKey);
  const council = world.register(await deploy(ms, {}, [councilKeys.map((k) => k.point), 3n, 2n], {}, { world }), ms, 'multisig-v8');
  const approve = async (hash, slots = [0, 1]) => {
    for (const i of slots) {
      await council.call('approve', hash, BigInt(i), signDigest(approvalDigest(ms, council.addressBytes, hash, 0n), councilKeys[i].sk));
    }
  };

  // --- TariffRegistry: schedule + class ---------------------------------
  const validator = newMachineKey();
  const operator = newMachineKey();
  const tr = await deploy(trMod, {
    charter_membership_proof: (ctx) => [ctx.privateState, charterProof],
    witness_divmod: (ctx, n, d) => [ctx.privateState, divmod(ctx, n, d)],
    action_log_path_bits: (ctx, seq) => [ctx.privateState, pathBits(seq)],
  }, [{ bytes: council.addressBytes }, charterRoot, 100n, validator.pk], {}, { world });
  // Fix #5: EBT reads TR's action-log root through a cross-contract call.
  world.register(tr, trMod, 'tariff-registry-v1');
  await tr.call('bootstrapActionLog', BigInt(DEPTH));
  const P = trMod.pureCircuits;
  const opId = P.operatorKeyId(operator.pk);
  const regHash = P.registerScheduleActionHash(tr.addressBytes, NODE, b32(0x5c), opId, 100n, 1n, tr.ledger()._currentEpoch);
  await approve(regHash);
  await tr.call('registerSchedule', NODE, b32(0x5c), opId, 100n, 1n, signMessage(P.signerMessage(regHash), validator.sk), T0);
  const scheduleId = tr.ledger()._activeScheduleByNode.lookup(NODE);
  // Ultrareview #7: settle reads the registry's live epoch and the schedule is
  // effective at epoch 1, so the registry moves to epoch 1 before anything settles.
  const advanceEpoch = async (t = T0) => {
    const from = tr.ledger()._currentEpoch;
    const h = runtimePersistentHash([padTag('pp:tariff:v1:advanceEpoch'), tr.addressBytes, le32(from), le32(from + 1n), le32(100), tr.ledger()._governanceRoot]);
    await approve(h);
    await tr.call('advanceEpoch', from + 1n, 100n, tr.ledger()._governanceRoot, t);
  };
  if (opts.advanceEpoch !== false) await advanceEpoch();   // opts.advanceEpoch false: stay at epoch 0
  // retuneClass requires a recent currentTime (ultrareview #3): the registry's
  // block time is pinned to `blockTime` (default: the retune's own time).
  const nonceAt = new Map();   // epoch -> last retune nonce used through this helper
  let lastRetuneAt = 0n;
  const retune = async (split, rate, nonce, time, blockTime = time) => {
    tr.setTime(blockTime);
    nonceAt.set(tr.ledger()._currentEpoch, nonce);
    if (time > lastRetuneAt) lastRetuneAt = time;
    const auth = P.retuneAuthHash(tr.addressBytes, scheduleId, CLASS, split, rate, tr.ledger()._currentEpoch, nonce, time);
    await tr.call('retuneClass', scheduleId, CLASS, split, rate, operator.pk, signMessage(P.signerMessage(auth), operator.sk), nonce, time,
      { quotient: 20n, remainder: 0n }, { quotient: 20n, remainder: 0n });
  };
  // Review 2026-11-29: retuneClass requires statutoryTotalBps == the schedule's
  // live lanes, and there are none yet: a split with a statutory share starts
  // as its lane-free version (share given to the producer); addLiveLane then
  // retunes to the full split.
  const wanted = opts.split ?? SPLIT;
  const initialSplit = { ...wanted, producerShareBps: wanted.producerShareBps + wanted.statutoryTotalBps, statutoryTotalBps: 0n };
  // opts.initialClass false: no class yet (the setup-order tests retune it themselves).
  if (opts.initialClass !== false) await retune(initialSplit, 100n, 1n, T0);

  // --- the action log, mirrored in JS --------------------------------------
  const tree = new ActionLogTree();
  const entries = [];
  const syncTree = () => {
    const L = tr.ledger();
    for (let i = tree.leaves.length; i < Number(L._actionSeq); i++) {
      const e = L._actionLog.lookup(BigInt(i));
      entries.push(e);
      tree.append(e.payloadHash);
    }
    if (hex(tree.root()) !== hex(L.registryActionLogRoot)) throw new Error('JS action-log tree != TariffRegistry root');
  };
  syncTree();
  const classSeq = entries.length - 1;   // the initial retune (0 schedule, [1 epoch advance,] then the retune)

  // --- EBT -------------------------------------------------------------------
  const keys = { owner: newOwnerKey(), hat: newMachineKey(), escrow: newMachineKey(), chip: newChipKey() };
  const ctor = opts.ebtCtor
    ? opts.ebtCtor(keys, council, tr)
    : [keys.owner.pk, keys.hat.pk, { bytes: council.addressBytes },
       { bytes: b32(0x21) }, { bytes: b32(0x23) }, keys.escrow.pk, { bytes: tr.addressBytes }];
  const ebt = Object.assign(await deploy(ebtMod, {}, ctor, {}, { world }), { mod: ebtMod });
  // Anyone can sync EBT's root mirror with the registry (fix #5).
  const sync = () => ebt.call('syncRegistryRoot');
  await sync();
  const ownerCall = (circuit, args) =>
    ebt.call(circuit, ...args, signOwnerAction(ebtMod, ebt, circuit, args, { sk: keys.owner.sk }));

  const record = tr.ledger()._registeredSchedules.lookup(scheduleId);
  const mirrorSchedule = (seq = 0) => ebt.call('mirrorScheduleLifecycle', entries[seq], record, tree.proof(seq));
  const mirrorClass = (seq, split, rate = 100n, at = T0) =>
    ebt.call('mirrorClassStatutoryTotal', entries[seq], scheduleId, CLASS, split, rate, at, tree.proof(seq));
  await mirrorSchedule(0);
  if (opts.initialClass !== false) await mirrorClass(classSeq, initialSplit);

  // --- producer --------------------------------------------------------------
  const producerKey = b32(0x63);
  const meterKeyHash = b32(0x65);
  const attestationKey = runtimePersistentHash([producerKey, meterKeyHash]);
  await ownerCall('attestProducerOwnership', [attestationKey, producerKey, meterKeyHash, 1n, b32(0x53), T0]);

  // The HAT chip, registered on chain with council approval (WI-16).
  let regTime = T0;
  const registerChip = async (chip, binding = {}) => {
    // Ultrareview #6(a): the chip is bound to its schedule and class by the council.
    const b = { meterKeyHash, producerKey, producerAddr: { bytes: b32(0x64) }, scheduleId, classPath: CLASS, ...binding };
    const t = regTime++;
    const h = ebtMod.pureCircuits.councilChipHash(ebt.addressBytes, 1n, chip.pk, chipHwId(chip), b.meterKeyHash, b.producerKey, b.producerAddr, b.scheduleId, b.classPath, t);
    await approve(h);
    await ebt.call('registerChip', chip.pk, chipHwId(chip), b.meterKeyHash, b.producerKey, b.producerAddr, b.scheduleId, b.classPath, t);
  };
  const revokeChip = async (chip) => {
    const z = b32(0);
    const t = regTime++;
    await approve(ebtMod.pureCircuits.councilChipHash(ebt.addressBytes, 2n, chip.pk, z, z, z, { bytes: z }, z, z, t));
    await ebt.call('revokeChip', chip.pk, t);
  };
  if (opts.registerChip !== false) await registerChip(keys.chip);

  // Ultrareview #2: the council sets the KES redemption rate (KES per EBT).
  const setKesRate = async (rate, t) => {
    await approve(ebtMod.pureCircuits.councilKesRateHash(ebt.addressBytes, rate, t));
    await ebt.call('setKesRedemptionRate', rate, t);
  };

  let session = 0;
  /**
   * Settles `amount` with the given bps split (default: the class split) and
   * slice amounts computed by floor; the producer slice takes the rounding.
   */
  /** over: { chip, chipNonce, chipUptimeMs, session } override the chip key, its nonce or the session index. */
  const settle = async (amount, bps = {}, over = {}) => {
    const chipKey = over.chip ?? keys.chip;
    const sessionIndex = over.session ?? session;
    const s = ebt.ledger()._classSplitMirror.lookup(runtimePersistentHash([padTag('pp:ebt:v8:classKey'), scheduleId, CLASS]));
    const ld = bps.ld ?? s.ldShareBps;
    const ops = bps.ops ?? s.opsShareBps;
    const dao = bps.dao ?? s.daoShareBps;
    const prod = 10000n - ld - ops - dao - s.statutoryTotalBps;
    const opsAmt = (amount * ops) / 10000n;
    const divAmt = (amount * ld) / 10000n;
    const daoAmt = (amount * dao) / 10000n;
    const producerAmt = amount - opsAmt - divAmt - daoAmt;
    // The chip's native attestation: its own metered uWh (amount = floor(uWh / 1000)).
    const fields = {
      sessionID: sessionFrom16(new Uint8Array(16).fill(0x80 + (sessionIndex % 120))), amount, producerKey,
      producerAddr: { bytes: b32(0x64) }, meterKeyHash, chipHwId: chipHwId(chipKey),
      chipSessionUwh: amount * 1000n + 123n, chipUptimeMs: over.chipUptimeMs ?? 60_000n + BigInt(sessionIndex) * 1000n,
      chipNonce: over.chipNonce ?? BigInt(sessionIndex + 1),
    };
    if (over.session === undefined) session++;
    const chip = signSettle(ebtMod, ebt, fields, { chip: chipKey, hatSk: keys.hat.sk });
    // Ultrareview #6(a): no schedule / class / epoch / fiatValueAtMint input.
    await ebt.call('settle', ...settleHatArgs(fields, chip),
      [ZERO, ZERO, ZERO, ZERO], [0n, 0n, 0n, 0n], [0n, 0n, 0n, 0n],
      prod, ops, ld, dao, producerAmt, opsAmt, divAmt, daoAmt, T0);
    return { divAmt, producerAmt, chip, fields };
  };

  // Review 2026-11-29: a lane's changes run in proposal-time order
  // (COUNCIL_ACTION_OUT_OF_ORDER), so the helpers default to strictly
  // increasing times, below T0 (the registry's block time is at least T0).
  let laneT = T0 - 1000n;
  const nextLaneT = (t) => (laneT = t ?? laneT + 1n);
  /** Registers a lane in the registry (council-approved), syncs EBT's root; returns the entry seq. */
  const registerLane = async (l, t0) => {
    const t = nextLaneT(t0);
    const { registerLaneActionHash } = await import('../../tooling/tariff/lane.mjs');
    await approve(registerLaneActionHash(tr.addressBytes, l, tr.ledger()._currentEpoch, t));
    await tr.call('registerLane', ...laneArgs(l), charterProof, t);
    syncTree();
    await sync();
    return entries.length - 1;
  };
  /** Retires a lane in the registry (council-approved), syncs EBT's root; returns the entry seq. */
  const retireLane = async (l, t0) => {
    const t = nextLaneT(t0);
    const h = runtimePersistentHash([padTag('pp:tariff:v1:retireLane'), tr.addressBytes, l.scheduleId, l.leviedBy,
      le32(l.laneKindByte), le32(tr.ledger()._currentEpoch), le32(t)]);
    await approve(h);
    await tr.call('retireLane', l.scheduleId, l.leviedBy, l.laneKindByte, t);
    syncTree();
    await sync();
    return entries.length - 1;
  };
  /** Mirrors the registry entry `seq` (a lane register / retire) into EBT. */
  const mirrorLane = async (seq, l) => {
    const { findLane } = await import('../../tooling/tariff/lane.mjs');
    const rec = findLane(tr.ledger(), l.scheduleId, l.leviedBy, l.laneKindByte);
    const circuit = rec.retiredEpoch === 0n ? 'mirrorRegisterLane' : 'mirrorRetireLane';
    await ebt.call(circuit, entries[seq], rec, tree.proof(seq));
  };

  /** Retune CLASS to `split` with the next nonce of this epoch, sync, and mirror it into EBT. */
  const retuneAndMirror = async (split, t = lastRetuneAt + 100n) => {
    const e = tr.ledger()._currentEpoch;
    await retune(split, 100n, (nonceAt.get(e) ?? 0n) + 1n, t);
    syncTree();
    await sync();
    await mirrorClass(entries.length - 1, split, 100n, t);
  };
  /**
   * A lane that becomes live: register it for the next epoch, mirror it,
   * advance the registry, then retune + mirror the class to `split` (whose
   * statutoryTotalBps must equal the live lanes). Returns the lane's entry seq.
   */
  const addLiveLane = async (l, split = wanted) => {
    const seq = await registerLane({ ...l, effectiveEpoch: tr.ledger()._currentEpoch + 1n });
    await mirrorLane(seq, l);
    await advanceEpoch();
    syncTree();
    await sync();
    await retuneAndMirror(split);
    return seq;
  };

  return {
    retuneAndMirror, addLiveLane, initialSplit,
    world, ms, council, councilKeys, approve, tr, trMod, validator, operator, ebt, ebtMod, keys, ownerCall,
    scheduleId, record, tree, entries, syncTree, sync, retune, mirrorSchedule, mirrorClass, settle,
    registerChip, revokeChip, setKesRate, advanceEpoch, registerLane, retireLane, mirrorLane, classSeq,
  };
}
