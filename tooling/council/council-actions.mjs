// @ts-check
// The council actions the rings approve (Multisig v8, 2-of-3), one entry per
// action: how to prepare it (the action hash, from the chain's current
// state), how to execute it once approved, and how to verify it afterwards.
// Used by council-approve.mjs (prepare/status/submit/execute) and
// council-action-check.mjs (read-only).
//
//   ld-bind      EBT execMultisigOp(0): bind Living Dividend v3 (once)
//   tr-charter   TR advanceEpoch to 1: install the charter root, re-pass K3   (G16 step charter)
//   tr-schedule  TR registerSchedule, effective epoch 2 (+ validator K1 signature at execute)  (G16 step schedule)
//   tr-lane      TR registerLane: one statutory lane (--lane <index> in the G16 params)     (G16 step lanes)
//   tr-advance   TR advanceEpoch to 2: the schedule and every lane go live    (G16 step advance)
//   ebt-chip     EBT registerChip: a chip bound to the G16 schedule and class (--chip <file>)   (after G16)
//   ebt-kes-rate EBT setKesRedemptionRate (--rate <KES per EBT>)                               (after G16)
//                NOT on the 2026-12-02 Preprod EBT: KES redemption stays off there (KES_REDEMPTION_OFF below)
//
// A pending file stores the action, the addresses, the time and epoch it was
// prepared at and the action hash. execute re-plans from the chain with the
// stored time and refuses unless it yields the same action hash (the chain
// moved: prepare again). prepare refuses an action the chain already has, so
// a resumed run never asks the rings to approve it twice. Nothing here holds a
// key: the validator signature is made by the caller's signer.
import { bytesToHex as hex, hexToBytes } from '../bytes.mjs';
import { planCharter, planSchedule, planLane, planAdvance, advanceChecks } from '../g16/g16-lib.mjs';
import { parseChipBinding, planRegisterChip, planKesRate, chipMatches } from '../g16/post-g16-lib.mjs';

/** @typedef {{ rec: any, inputs: any, g16: any, ledger: (build: string, addr: string) => Promise<any>, module: (build: string) => Promise<any> }} Ctx */

const sameHash = (/** @type {Uint8Array} */ h, /** @type {any} */ p) => {
  if (hex(h) !== String(p.actionHash)) throw new Error('REFUSED: the chain no longer yields the approved action hash (state moved since prepare): prepare again');
};
const needG16 = (/** @type {Ctx} */ c) => { if (!c.g16) throw new Error('--g16 <params.json> is required for this action'); return c.g16; };
const done = (/** @type {any} */ plan, /** @type {string} */ what) => { if (plan.done) throw new Error(`REFUSED: ${what}: ${plan.done}`); return plan; };
const TR = { key: 'tr', build: 'tariff-registry-v1', consumed: '_consumedFederationApprovals' };
const EBT = { key: 'ebt', build: 'ebt-v8', consumed: '_consumedCouncilActions' };
/** The chip binding from the pending file's fields (hex). */
const bindingOf = (/** @type {any} */ p) => parseChipBinding({ chipPubkeyHex: p.chipPubkey, hwIdHex: p.hwId, meterKeyHashHex: p.meterKeyHash,
  producerKeyHex: p.producerKey, producerAddrHex: p.producerAddr, classPathHex: p.classPath });

export const ACTIONS = {
  'ld-bind': {
    label: 'bind Living Dividend v3 in the EBT (EBT council op 0, once)',
    target: { key: 'ebt', build: 'ebt-v8', consumed: '_consumedCouncilActions' },
    needs: ['council', 'ebt', 'ld'],
    async prepare(/** @type {Ctx} */ c, /** @type {bigint} */ t) {
      const esc = c.inputs?.ebt?.escrowAttestorPk;
      if (!esc) throw new Error('--inputs: no ebt.escrowAttestorPk');
      const L = await c.ledger('ebt-v8', c.rec.ebt);
      if (L._livingDividendAddress.is_some) throw new Error('REFUSED: Living Dividend is already bound in this EBT');
      const ebtMod = await c.module('ebt-v8');
      const escrow = { x: BigInt(esc.x), y: BigInt(esc.y) };
      const actionHash = ebtMod.pureCircuits.councilActionHash(hexToBytes(c.rec.ebt), 0n, { bytes: hexToBytes(c.rec.ld) }, escrow, t);
      return { actionHash, fields: { ld: c.rec.ld, escrowAttestorPk: { x: String(escrow.x), y: String(escrow.y) } }, describe: `bind Living Dividend ${c.rec.ld} in EBT ${c.rec.ebt} (op 0, once)` };
    },
    async call(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const ebtMod = await c.module('ebt-v8');
      const esc = { x: BigInt(p.escrowAttestorPk.x), y: BigInt(p.escrowAttestorPk.y) };
      sameHash(ebtMod.pureCircuits.councilActionHash(hexToBytes(p.ebt), 0n, { bytes: hexToBytes(p.ld) }, esc, BigInt(p.time)), p);
      return { build: 'ebt-v8', address: p.ebt, circuit: 'execMultisigOp', args: [0n, { bytes: hexToBytes(p.ld) }, esc, BigInt(p.time)] };
    },
    async verify(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const L = await c.ledger('ebt-v8', p.ebt);
      const bound = L._livingDividendAddress.is_some ? hex(L._livingDividendAddress.value.bytes) : null;
      return [[bound === String(p.ld).toLowerCase(), `EBT _livingDividendAddress = ${bound ?? '(none)'}`]];
    },
  },

  'tr-charter': {
    label: 'install the charter root in the TariffRegistry (advanceEpoch; re-passes K3)',
    target: TR,
    needs: ['council', 'tr'],
    async prepare(/** @type {Ctx} */ c, /** @type {bigint} */ t) {
      const g = needG16(c);
      const plan = done(planCharter(hexToBytes(c.rec.tr), await c.ledger('tariff-registry-v1', c.rec.tr), g, t), 'charter');
      return { actionHash: plan.actionHash, fields: { newEpoch: String(plan.args[0]), refRate: String(g.refRate), charterRoot: hex(g.charterRoot), nodes: g.nodeIds.length },
        describe: `TariffRegistry ${c.rec.tr}: advanceEpoch to ${plan.args[0]}, charter root ${hex(g.charterRoot)} (${g.nodeIds.length} node${g.nodeIds.length === 1 ? '' : 's'}), reference rate ${g.refRate} (K3, unchanged)` };
    },
    async call(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const plan = done(planCharter(hexToBytes(p.tr), await c.ledger('tariff-registry-v1', p.tr), needG16(c), BigInt(p.time)), 'charter');
      sameHash(plan.actionHash, p);
      return { build: 'tariff-registry-v1', address: p.tr, circuit: plan.circuit, args: plan.args };
    },
    async verify(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const L = await c.ledger('tariff-registry-v1', p.tr);
      return [
        [hex(L._governanceRoot) === p.charterRoot, `TR _governanceRoot = ${hex(L._governanceRoot)}`],
        [BigInt(L._currentEpoch) >= BigInt(p.newEpoch), `TR epoch ${L._currentEpoch} (approved: ${p.newEpoch})`],
        [String(L._refRateFiatPerKwh) === p.refRate, `TR reference rate ${L._refRateFiatPerKwh} (K3 ${p.refRate})`],
      ];
    },
  },

  'tr-schedule': {
    label: 'register the first schedule in the TariffRegistry (registerSchedule; the validator key signs at execute)',
    target: TR,
    needs: ['council', 'tr'],
    signer: 'validator',
    async prepare(/** @type {Ctx} */ c, /** @type {bigint} */ t) {
      const g = needG16(c);
      const trP = (await c.module('tariff-registry-v1')).pureCircuits;
      const plan = done(planSchedule(trP, hexToBytes(c.rec.tr), await c.ledger('tariff-registry-v1', c.rec.tr), g, t), 'schedule');
      return { actionHash: plan.actionHash, fields: { nodeId: hex(g.schedule.nodeId), scheduleHash: hex(g.schedule.scheduleHash), refRate: String(g.refRate), effectiveEpoch: String(plan.args[4]), trEpoch: String(plan.epoch) },
        describe: `TariffRegistry ${c.rec.tr}: schedule for node ${hex(g.schedule.nodeId)}, schedule hash ${hex(g.schedule.scheduleHash)}, reference rate ${g.refRate}, effective epoch ${plan.args[4]}` };
    },
    async call(/** @type {Ctx} */ c, /** @type {any} */ p, /** @type {(msg: bigint) => any} */ sign) {
      const trP = (await c.module('tariff-registry-v1')).pureCircuits;
      const plan = done(planSchedule(trP, hexToBytes(p.tr), await c.ledger('tariff-registry-v1', p.tr), needG16(c), BigInt(p.time)), 'schedule');
      sameHash(plan.actionHash, p);
      if (!sign) throw new Error('tr-schedule needs the validator key (K1) at execute: --key <file> with G16_KEY_PASSPHRASE');
      plan.args[5] = sign(plan.signerMessage);
      return { build: 'tariff-registry-v1', address: p.tr, circuit: plan.circuit, args: plan.args };
    },
    async verify(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const L = await c.ledger('tariff-registry-v1', p.tr);
      const nid = hexToBytes(p.nodeId);
      const sid = L._activeScheduleByNode.member(nid) ? L._activeScheduleByNode.lookup(nid) : null;
      const rec = sid ? L._registeredSchedules.lookup(sid) : null;
      return [
        [!!rec, `schedule for node ${p.nodeId}: ${sid ? hex(sid) : '(none)'}`],
        [!!rec && hex(rec.scheduleHash) === p.scheduleHash && String(rec.refRateFiatPerKwh) === p.refRate && String(rec.effectiveEpoch) === p.effectiveEpoch,
          rec ? `schedule hash, rate ${rec.refRateFiatPerKwh}, effective epoch ${rec.effectiveEpoch} as approved` : 'schedule fields'],
      ];
    },
  },

  'tr-lane': {
    label: 'register a statutory lane in the TariffRegistry (registerLane, effective with the schedule; --lane <index>)',
    target: TR,
    needs: ['council', 'tr'],
    async prepare(/** @type {Ctx} */ c, /** @type {bigint} */ t, /** @type {{ lane?: number | string }} */ o = {}) {
      const g = needG16(c);
      const i = Number(o.lane ?? NaN);
      if (!Number.isInteger(i)) throw new Error('--lane <index> is required (0-based, in the G16 params lanes list)');
      const plan = done(planLane(hexToBytes(c.rec.tr), await c.ledger('tariff-registry-v1', c.rec.tr), g, i, t), `lane ${i}`);
      const l = plan.lane;
      return { actionHash: plan.actionHash, fields: { lane: i, scheduleId: hex(l.scheduleId), leviedBy: hex(l.leviedBy), laneKindByte: String(l.laneKindByte), bpsShare: String(l.bpsShare), remitAddress: hex(l.remitAddress), effectiveEpoch: String(l.effectiveEpoch) },
        describe: `TariffRegistry ${c.rec.tr}: lane ${i}: kind ${l.laneKindByte}, ${l.bpsShare} bps, levied by ${hex(l.leviedBy)}, remitted to ${hex(l.remitAddress)} (mode ${l.remittanceMode}), effective epoch ${l.effectiveEpoch}` };
    },
    async call(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const plan = done(planLane(hexToBytes(p.tr), await c.ledger('tariff-registry-v1', p.tr), needG16(c), Number(p.lane), BigInt(p.time)), `lane ${p.lane}`);
      sameHash(plan.actionHash, p);
      return { build: 'tariff-registry-v1', address: p.tr, circuit: plan.circuit, args: plan.args };
    },
    async verify(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const L = await c.ledger('tariff-registry-v1', p.tr);
      let rec = null;
      for (const [, r] of L._registeredLanes) if (hex(r.scheduleId) === p.scheduleId && hex(r.leviedBy) === p.leviedBy && String(r.laneKindByte) === p.laneKindByte) rec = r;
      return [[!!rec && String(rec.bpsShare) === p.bpsShare && hex(rec.remitAddress) === p.remitAddress && String(rec.retiredEpoch) === '0' && String(rec.effectiveEpoch) === p.effectiveEpoch,
        rec ? `lane registered: ${rec.bpsShare} bps to ${hex(rec.remitAddress)}, effective epoch ${rec.effectiveEpoch}` : 'lane not registered']];
    },
  },

  'tr-advance': {
    label: 'advance the TariffRegistry to the schedule\'s effective epoch (advanceEpoch; the schedule and every lane go live; re-passes K3 and the charter root)',
    target: TR,
    needs: ['council', 'tr'],
    async prepare(/** @type {Ctx} */ c, /** @type {bigint} */ t) {
      const g = needG16(c);
      const plan = done(planAdvance(hexToBytes(c.rec.tr), await c.ledger('tariff-registry-v1', c.rec.tr), g, t), 'advance');
      return { actionHash: plan.actionHash, fields: { newEpoch: String(plan.target), refRate: String(g.refRate), charterRoot: hex(g.charterRoot), lanes: g.lanes.length },
        describe: `TariffRegistry ${c.rec.tr}: advanceEpoch ${plan.epoch} -> ${plan.target}: the schedule and its ${g.lanes.length} lane${g.lanes.length === 1 ? '' : 's'} go live; reference rate ${g.refRate} (K3) and the charter root unchanged` };
    },
    async call(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const plan = done(planAdvance(hexToBytes(p.tr), await c.ledger('tariff-registry-v1', p.tr), needG16(c), BigInt(p.time)), 'advance');
      sameHash(plan.actionHash, p);
      return { build: 'tariff-registry-v1', address: p.tr, circuit: plan.circuit, args: plan.args };
    },
    async verify(/** @type {Ctx} */ c, /** @type {any} */ p) {
      return advanceChecks(await c.ledger('tariff-registry-v1', p.tr), needG16(c), BigInt(p.newEpoch));
    },
  },

  'ebt-chip': {
    label: 'register a HAT chip in the EBT, bound to the G16 schedule and class (registerChip; --chip <file>)',
    target: EBT,
    needs: ['council', 'tr', 'ebt'],
    async prepare(/** @type {Ctx} */ c, /** @type {bigint} */ t, /** @type {{ chip?: any }} */ o = {}) {
      const g = needG16(c);
      if (!o.chip) throw new Error('--chip <chip.json> is required ({ chipPubkeyHex, hwIdHex, meterKeyHashHex, producerKeyHex, producerAddrHex, classPathHex? })');
      const b = parseChipBinding(o.chip);
      const ebtP = (await c.module('ebt-v8')).pureCircuits;
      const plan = done(planRegisterChip(ebtP, hexToBytes(c.rec.ebt), await c.ledger('ebt-v8', c.rec.ebt), await c.ledger('tariff-registry-v1', c.rec.tr), g, b, t), 'chip');
      return { actionHash: plan.actionHash,
        fields: { chipPubkey: hex(b.chipPubkey), hwId: hex(b.hwId), meterKeyHash: hex(b.meterKeyHash), producerKey: hex(b.producerKey), producerAddr: hex(b.producerAddr),
          scheduleId: hex(plan.scheduleId), classPath: hex(plan.classPath) },
        describe: `EBT ${c.rec.ebt}: register chip ${hex(b.chipPubkey)} (hw ${hex(b.hwId).slice(0, 24)}…), producer ${hex(b.producerKey)}, payout ${hex(b.producerAddr)}, `
          + `bound to schedule ${hex(plan.scheduleId)} and class ${hex(plan.classPath)}` };
    },
    async call(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const ebtP = (await c.module('ebt-v8')).pureCircuits;
      const plan = done(planRegisterChip(ebtP, hexToBytes(p.ebt), await c.ledger('ebt-v8', p.ebt), await c.ledger('tariff-registry-v1', p.tr), needG16(c), bindingOf(p), BigInt(p.time)), 'chip');
      sameHash(plan.actionHash, p);
      if (hex(plan.scheduleId) !== p.scheduleId) throw new Error('REFUSED: the G16 schedule changed since prepare: prepare again');
      return { build: 'ebt-v8', address: p.ebt, circuit: plan.circuit, args: plan.args };
    },
    async verify(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const L = await c.ledger('ebt-v8', p.ebt);
      const b = bindingOf(p);
      const rec = L._chips.member(b.chipPubkey) ? L._chips.lookup(b.chipPubkey) : null;
      return [
        [chipMatches(rec, b, hexToBytes(p.scheduleId), hexToBytes(p.classPath)),
          rec ? `chip ${p.chipPubkey.slice(0, 12)}… active, bound to schedule ${hex(rec.scheduleId).slice(0, 12)}… class ${hex(rec.classPath).slice(0, 12)}…, payout ${hex(rec.producerAddr).slice(0, 12)}…` : 'chip not registered'],
        [!!rec && String(rec.setAt) === p.time, `chip setAt ${rec?.setAt} (approved at ${p.time})`],
      ];
    },
  },

  'ebt-kes-rate': {
    label: 'set the KES redemption rate in the EBT (setKesRedemptionRate; --rate <KES per EBT>)',
    target: EBT,
    needs: ['council', 'ebt'],
    async prepare(/** @type {Ctx} */ c, /** @type {bigint} */ t, /** @type {{ rate?: string | number }} */ o = {}) {
      if (o.rate === undefined || !/^[0-9]+$/.test(String(o.rate))) throw new Error('--rate <KES per EBT> (a positive integer) is required');
      const rate = BigInt(String(o.rate));
      const ebtP = (await c.module('ebt-v8')).pureCircuits;
      const plan = done(planKesRate(ebtP, hexToBytes(c.rec.ebt), await c.ledger('ebt-v8', c.rec.ebt), rate, t), 'kes rate');
      return { actionHash: plan.actionHash, fields: { rate: String(rate) }, describe: `EBT ${c.rec.ebt}: KES redemption rate ${rate} KES per EBT` };
    },
    async call(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const ebtP = (await c.module('ebt-v8')).pureCircuits;
      const plan = done(planKesRate(ebtP, hexToBytes(p.ebt), await c.ledger('ebt-v8', p.ebt), BigInt(p.rate), BigInt(p.time)), 'kes rate');
      sameHash(plan.actionHash, p);
      return { build: 'ebt-v8', address: p.ebt, circuit: plan.circuit, args: plan.args };
    },
    async verify(/** @type {Ctx} */ c, /** @type {any} */ p) {
      const L = await c.ledger('ebt-v8', p.ebt);
      return [
        [String(L._kesRedemptionRate) === p.rate, `EBT _kesRedemptionRate = ${L._kesRedemptionRate} (approved: ${p.rate})`],
        [String(L._kesRateSetAt) === p.time, `EBT _kesRateSetAt = ${L._kesRateSetAt} (approved at ${p.time})`],
      ];
    },
  },
};

/**
 * EBTs on which KES redemption stays OFF: ebt-kes-rate is refused against
 * them (council-approve prepare, submit and execute) unless the operator
 * passes --override-kes-redemption-off. Why: on ebt-v8 as deployed, any EBT
 * holder can halt every KES redemption by redeeming 1 base unit about once an
 * hour (each redeem moves _escrowLastRedeemAt, no snapshot is ever clean, and
 * _escrowRedeemedTotal grows until ESCROW_OUTSTANDING_EXCEEDED refuses
 * everyone). Without a rate, KES redeem fails KES_RATE_NOT_SET, so leaving it
 * unset keeps the path closed. The fix (an attestor-signed redemption
 * count/total) needs a new deployment: docs/STATUS.md.
 */
export const KES_REDEMPTION_OFF = Object.freeze(/** @type {Record<string, string>} */ ({
  eebfc9dc864989a05d8b8ac06ab9e613e33065e0c76e34a568faf34396b01347:
    'Preprod EBT v8, 2026-12-02 redeploy: the escrow running total can be held open by 1-unit hourly redemptions (review of af97f29..f3e716b)',
}));

/**
 * null when the action may run; a warning when it is overridden; throws when
 * it is ebt-kes-rate against an EBT listed in KES_REDEMPTION_OFF.
 * @returns {string | null}
 */
export function kesRateGuard(/** @type {string} */ name, /** @type {string | undefined} */ ebt, /** @type {{ override?: boolean }} */ o = {}) {
  if (name !== 'ebt-kes-rate') return null;
  const key = String(ebt ?? '').toLowerCase().replace(/^0x/, '');
  const why = KES_REDEMPTION_OFF[key];
  if (!why) return null;
  if (!o.override) {
    throw new Error(`REFUSED: KES_REDEMPTION_OFF: KES redemption stays off on EBT ${key} (${why}). `
      + 'Do not set the KES rate on this deployment (docs/runbooks/g16-setup.md); --override-kes-redemption-off only with an explicit go-ahead from Garrett');
  }
  return `WARNING: --override-kes-redemption-off: setting the KES rate turns KES redemption on for EBT ${key}, where it is meant to stay off (${why})`;
}

/** @returns {any} */
export function actionOf(/** @type {string} */ name) {
  const a = /** @type {Record<string, any>} */ (ACTIONS)[name];
  if (!a) throw new Error(`--action must be one of ${Object.keys(ACTIONS).join(', ')}`);
  return a;
}
