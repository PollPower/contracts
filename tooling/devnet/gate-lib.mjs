// @ts-check
// DEVNET-GATE inside `stack.mjs all` (Garrett, 2026-11-29): the gate's
// scenarios, the refusal matching and the per-DG record. The scenarios take
// an `ops` object so the SAME steps run on the in-memory harness
// (tests/contract/devnet-gate-scenario.test.mjs) and on the devnet (the
// `gate` stage of tooling/devnet/stack.mjs).
//
// Rule: a negative step passes ONLY when the transaction is refused for the
// expected reason (the error code matched). Any other failure, or an accepted
// transaction, fails the step.
import * as RT from '@midnight-ntwrk/compact-runtime';
import { le32, pad32 } from '../bytes.mjs';

/** The DEVNET-GATE entries the `gate` stage records, in run order. */
// DG-1c last: its rejected transaction leaves a DUST coin booked in the wallet until its TTL.
export const GATE_IDS = ['DG-1', 'DG-1b', 'DG-3b', 'DG-4', 'DG-3', 'DG-8', 'DG-1c'];

/**
 * `stack.mjs all`: a settle before LD (budget accrued with nobody registered
 * stays in EBT) and one after registration, so the claim has something to
 * mint; the gate last, so its registry and lane changes touch no other stage.
 */
export const ALL_STAGES = ['council', 'tariff', 'ebt', 'settle', 'ld', 'settle', 'claim', 'service', 'relay', 'watcher', 'attacks', 'rotation', 'gate'];

const big = (/** @type {any} */ x) => BigInt(x);
const jsonSafe = (/** @type {any} */ o) => {
  try { return JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? `${v}` : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v)); } catch { return ''; }
};

/**
 * Every node of an error's cause chain, outermost first: `cause`, `errors`,
 * and Effect's shapes (the wallet SDK's Effect.runPromise rejects with a
 * FiberFailure whose Cause sits under a Symbol key; a Cause holds the error
 * in `error`, composed causes in `left` / `right`).
 */
function errorNodes(/** @type {any} */ e) {
  const out = [];
  const seen = new Set();
  const walk = (/** @type {any} */ x, /** @type {number} */ depth) => {
    if (x === null || x === undefined || depth > 12 || seen.has(x)) return;
    if (typeof x !== 'object') { out.push(x); return; }
    seen.add(x);
    out.push(x);
    walk(x.cause, depth + 1);
    if (Array.isArray(x.errors)) for (const y of x.errors) walk(y, depth + 1);
    for (const k of ['error', 'left', 'right']) if (x[k] && typeof x[k] === 'object') walk(x[k], depth + 1);
    for (const s of Object.getOwnPropertySymbols(x)) if (x[s] && typeof x[s] === 'object') walk(x[s], depth + 1);
  };
  walk(e, 0);
  return out;
}

/** All the text an error carries: messages, tags and fields, through the cause chain. */
export function errorText(/** @type {any} */ e) {
  return errorNodes(e).map((x) => {
    if (typeof x !== 'object') return String(x);
    const { message, stack: _s, cause: _c, errors: _e, ...rest } = x;
    return [message, x._tag, jsonSafe(rest)].filter((s) => s && s !== '{}').join(' ');
  }).join(' | ');
}

/** Does the error carry exactly this error code (not a longer code containing it)? */
export function matchesRefusal(/** @type {any} */ e, /** @type {string} */ code) {
  return new RegExp(`(^|[^A-Za-z0-9_])${code}([^A-Za-z0-9_]|$)`).test(errorText(e));
}

/**
 * Runs `fn`, expecting a refusal with error code `code`.
 * @returns {Promise<{ ok: boolean, why: string }>}
 */
export async function expectRefusal(/** @type {() => Promise<any>} */ fn, /** @type {string} */ code) {
  let r;
  try {
    r = await fn();
  } catch (e) {
    if (matchesRefusal(e, code)) return { ok: true, why: `refused ${code}` };
    return { ok: false, why: `refused for another reason (expected ${code}): ${errorText(e).replace(/\s+/g, ' ').slice(0, 300)}` };
  }
  const status = r?.public?.status ?? r?.status;
  if (status && status !== 'SucceedEntirely') return { ok: false, why: `failed on chain (${status}) without the expected ${code}` };
  return { ok: false, why: `accepted (${status ?? 'no status'}): expected a refusal ${code}` };
}

const normHex = (/** @type {any} */ s) => String(s ?? '').toLowerCase().replace(/^0x/, '');

/**
 * DG-1: the wallet refused to balance because it holds none of the EBT the
 * redeem must supply: Wallet.InsufficientFunds for EBT's token type (not
 * NIGHT, not DUST for the fee).
 * @returns {{ ok: boolean, why: string }}
 */
export function insufficientFundsFor(/** @type {any} */ e, /** @type {string} */ tokenTypeHex) {
  const want = normHex(tokenTypeHex);
  for (const x of errorNodes(e)) {
    if (typeof x !== 'object') continue;
    if (x._tag === 'Wallet.InsufficientDustForFee') return { ok: false, why: 'refused for DUST (fee), not for the EBT input' };
    if (x._tag === 'Wallet.InsufficientFunds') {
      const got = normHex(x.tokenType);
      return got && (got.includes(want) || want.includes(got))
        ? { ok: true, why: `wallet refused to balance: insufficient funds of EBT (${got.slice(0, 16)}...), amount ${x.amount ?? '?'}` }
        : { ok: false, why: `insufficient funds of another token (${got || 'none named'}), not EBT` };
    }
  }
  const t = errorText(e);
  if (/insufficient funds/i.test(t) && normHex(t).includes(want)) return { ok: true, why: 'wallet refused to balance: insufficient funds of EBT (from the error text)' };
  return { ok: false, why: `not the wallet's insufficient-funds refusal for EBT: ${t.replace(/\s+/g, ' ').slice(0, 300)}` };
}

/**
 * The node's codes for the ledger refusing an unbalanced transaction, from
 * midnight-node ledger/src/ledger_9/types.rs at 86774edf (tag toolkit-2.1.101 /
 * runtime-2.1.100), returned by pallet-midnight's validate_unsigned as
 * InvalidTransaction::Custom(code):
 *   138 MalformedError::BalanceCheckOverspend: ledger-v9's well-formedness
 *       check ("invalid balance {v} for token {t} in segment {s}; balance must
 *       be positive"; what the ledger raises, tooling/tests DGL-11);
 *   126 MalformedError::Unbalanced: the older variant (the ledger source marks
 *       it "Think this is unused now?"), the same property if it ever fires.
 */
export const NODE_UNBALANCED_CODES = new Map([[138, 'BalanceCheckOverspend'], [126, 'Unbalanced']]);
/** Substrate's author RPC code for a transaction its pool refused as invalid (POOL_INVALID_TX). */
export const POOL_INVALID_TX = 1010;

/**
 * DG-1c: the NODE refused the transaction as unbalanced: its pool's invalid-
 * transaction refusal (1010) carrying a ledger balance-check code (Custom 138, or 126).
 * @returns {{ ok: boolean, why: string }}
 */
export function nodeRejectedUnbalanced(/** @type {any} */ e) {
  for (const x of errorNodes(e)) {
    if (typeof x !== 'object' || x.code !== POOL_INVALID_TX) continue;
    const t = `${x.message ?? ''} ${typeof x.data === 'string' ? x.data : jsonSafe(x.data)}`;
    const m = /Custom error: ([0-9]+)(?![0-9])/.exec(t);
    const name = m ? NODE_UNBALANCED_CODES.get(Number(m[1])) : undefined;
    if (name) return { ok: true, why: `node refused: ${POOL_INVALID_TX} Invalid Transaction, Custom error: ${m?.[1]} (ledger ${name})` };
    return { ok: false, why: `node refused as invalid, but not as unbalanced: ${t.replace(/\s+/g, ' ').slice(0, 200)}` };
  }
  return { ok: false, why: `not the node's unbalanced refusal: ${errorText(e).replace(/\s+/g, ' ').slice(0, 300)}` };
}

/**
 * The node's refusals of a maintenance update (midnight-node 86774edf,
 * ledger/src/ledger_9/types.rs MalformedError => Custom code): attacks SD-4..7
 * (outsider key: InvalidCommitteeSignature), SD-10..11 (deployer key after the
 * lock: KeyNotInCommittee), SD-12 (unsigned: ThresholdMissed).
 */
export const NODE_MAINTENANCE_CODES = new Map([[134, 'KeyNotInCommittee'], [135, 'InvalidCommitteeSignature'], [136, 'ThresholdMissed']]);
const NODE_CODE_NAMES = new Map([...NODE_MAINTENANCE_CODES, ...NODE_UNBALANCED_CODES]);

/**
 * The node pool's invalid-transaction refusal anywhere in `e`'s chain:
 * { custom, text } when one link is 1010 Invalid Transaction with "Custom
 * error: N", by its numeric code (raw Polkadot RpcError) or by its text
 * (midnight-js ProviderFailedError rebuilds each cause as a plain error whose
 * message keeps "1010: Invalid Transaction: Custom error: N" and nothing else).
 */
export function nodeCustomError(/** @type {any} */ e) {
  for (const x of errorNodes(e)) {
    if (typeof x !== 'object' || x === null) continue;
    const t = `${x.message ?? ''} ${typeof x.data === 'string' ? x.data : x.data === undefined ? '' : jsonSafe(x.data)}`;
    const pool = x.code === POOL_INVALID_TX || /(?<![0-9])1010: Invalid Transaction/.test(t);
    const m = /Custom error: ([0-9]+)(?![0-9])/.exec(t);
    if (pool && m) return { custom: Number(m[1]), text: t.replace(/\s+/g, ' ').trim() };
  }
  return null;
}

/**
 * Passes only when the node refused with exactly `custom` (a code the table
 * knows; an unknown one throws rather than guess its meaning).
 * @returns {{ ok: boolean, why: string }}
 */
export function nodeRefusedWith(/** @type {any} */ e, /** @type {number} */ custom) {
  const name = NODE_CODE_NAMES.get(custom);
  if (!name) throw new Error(`nodeRefusedWith: unknown node code ${custom}`);
  const got = nodeCustomError(e);
  if (got && got.custom === custom) return { ok: true, why: `node refused: ${POOL_INVALID_TX} Invalid Transaction, Custom error: ${custom} (${name})` };
  if (got) return { ok: false, why: `node refused with Custom error: ${got.custom} (${NODE_CODE_NAMES.get(got.custom) ?? 'unknown'}), not ${custom} (${name})` };
  return { ok: false, why: `not the node's ${custom} (${name}) refusal: ${errorText(e).replace(/\s+/g, ' ').slice(0, 300)}` };
}

/** EBT's unshielded token: tokenType(pad(32, "pollpower:ebt:v8:epoch1"), self) (ebtColor()). */
export const EBT_TOKEN_DOMAIN = 'pollpower:ebt:v8:epoch1';
export const ebtTokenTypeHex = (/** @type {string} */ ebtAddressHex) =>
  RT.rawTokenType(pad32(EBT_TOKEN_DOMAIN), normHex(ebtAddressHex));

/**
 * The unshielded amount of token `tokenTypeHex` in a balance: a contract's
 * (Map with { tag, raw } keys) or a wallet's (Record with hex keys).
 */
export function amountOfToken(/** @type {any} */ balance, /** @type {string} */ tokenTypeHex) {
  const want = normHex(tokenTypeHex);
  if (!balance) return 0n;
  const entries = balance instanceof Map ? [...balance.entries()] : Object.entries(balance);
  let sum = 0n;
  for (const [k, v] of entries) {
    if (typeof k === 'string' ? normHex(k) === want : k && k.tag === 'unshielded' && normHex(k.raw) === want) sum += big(v);
  }
  return sum;
}

/**
 * Per-DG results. A DG passes only when it has steps and every step passed;
 * a DG never reached is 'not-run' (and fails the gate). After an unexpected
 * error in `run`, later DGs are not run (the state they need is uncertain).
 */
export function createGateRecorder({ log = (/** @type {string} */ s) => console.log(s) } = {}) {
  /** @type {Map<string, { label: string, ok: boolean, detail: string, at: string }[]>} */
  const steps = new Map(GATE_IDS.map((id) => [id, []]));
  let halted = false;
  const step = (/** @type {string} */ id, /** @type {string} */ label, /** @type {boolean} */ ok, /** @type {string} */ detail = '') => {
    const s = steps.get(id);
    if (!s) throw new Error(`unknown gate id ${id}`);
    s.push({ label, ok: Boolean(ok), detail: String(detail), at: new Date().toISOString() });
    log(`[gate] ${ok ? 'PASS' : 'FAIL'} ${id}: ${label}${detail ? ` (${detail})` : ''}`);
  };
  const run = async (/** @type {string} */ id, /** @type {() => Promise<void>} */ fn) => {
    if (halted) { log(`[gate] SKIP ${id}: an earlier DG stopped with an unexpected error`); return; }
    try { await fn(); } catch (e) {
      halted = true;
      step(id, 'unexpected error (scenario stopped)', false, errorText(e).replace(/\s+/g, ' ').slice(0, 400));
    }
  };
  const summary = () => Object.fromEntries(GATE_IDS.map((id) => {
    const s = /** @type {any[]} */ (steps.get(id));
    return [id, { result: s.length === 0 ? 'not-run' : s.every((x) => x.ok) ? 'pass' : 'fail', steps: s }];
  }));
  const failedIds = () => Object.entries(summary()).filter(([, v]) => v.result !== 'pass').map(([k]) => k);
  return { step, run, summary, failedIds, ok: () => failedIds().length === 0, get halted() { return halted; } };
}

const V4 = new RT.CompactTypeVector(4, new RT.CompactTypeBytes(32));

/** TariffRegistry's retuneNonceKey(operatorId, scheduleId) at `epoch`. */
export const retuneNonceKeyOf = (/** @type {Uint8Array} */ operatorId, /** @type {Uint8Array} */ scheduleId, /** @type {bigint} */ epoch) =>
  RT.persistentHash(V4, [pad32('pp:tariff:v1:retuneNonce'), operatorId, scheduleId, le32(big(epoch))]);

/** The nonce retuneClass expects next: last + 1 per (operator, schedule, current epoch). */
export function nextRetuneNonce(/** @type {any} */ trLedger, /** @type {Uint8Array} */ operatorId, /** @type {Uint8Array} */ scheduleId) {
  const k = retuneNonceKeyOf(operatorId, scheduleId, big(trLedger._currentEpoch));
  return (trLedger._retuneNonces.member(k) ? big(trLedger._retuneNonces.lookup(k)) : 0n) + 1n;
}

/**
 * @typedef {object} LaneOps
 * @property {bigint} amount                     the settle amount (supply grows by exactly this)
 * @property {(split: any) => Promise<void>} retune   retune the chip's class (next nonce, recent stamp)
 * @property {() => Promise<void>} sync          EBT syncRegistryRoot
 * @property {() => Promise<void>} mirrorRetune  mirror the class's last retune into EBT
 * @property {() => Promise<void>} registerLane2 council registerLane, effective next epoch
 * @property {() => Promise<void>} advanceEpoch  council advanceEpoch
 * @property {() => Promise<void>} mirrorLane2   mirror lane 2's last change (register or retire)
 * @property {() => Promise<void>} retireLane2   council retireLane
 * @property {() => Promise<{ split: { lanes: bigint[] } }>} settle  a settle planned from EBT's mirrors alone, submitted
 * @property {() => Promise<bigint>} supply      EBT _totalSupply
 */

/** Settle; the step passes when it lands, minting exactly `amount`, paying `lanes` lanes. */
async function settleLands(/** @type {LaneOps} */ ops, /** @type {number} */ lanes) {
  const s0 = big(await ops.supply());
  const { split } = await ops.settle();
  const d = big(await ops.supply()) - s0;
  const paid = split.lanes.filter((x) => big(x) > 0n).length;
  return { ok: d === big(ops.amount) && paid === lanes, why: `supply +${d} (want +${ops.amount}), ${paid} lane slice(s) paid (want ${lanes})` };
}

/** A refused settle: the expected code, and no supply change. */
async function settleRefused(/** @type {LaneOps} */ ops, /** @type {string} */ code) {
  const s0 = big(await ops.supply());
  const r = await expectRefusal(() => ops.settle(), code);
  const d = big(await ops.supply()) - s0;
  return { ok: r.ok && d === 0n, why: `${r.why}; supply change ${d}` };
}

/**
 * DG-3b, DG-4, DG-3 on a schedule with one live lane, the class at `base`
 * (statutory = that lane). Lane 2 is registered, goes live (`wide`), then
 * retires; the state ends as it started (base split, one lane).
 * @param {LaneOps} ops
 * @param {ReturnType<typeof createGateRecorder>} g
 * @param {{ base: any, wide: any }} cfg
 */
export async function laneGates(ops, g, cfg) {
  await g.run('DG-3b', async () => {
    await ops.retune(cfg.base);   // same split: only the class's retune seq moves
    let r = await settleRefused(ops, 'CLASS_MIRROR_STALE');
    g.step('DG-3b', 'settle after a retune not yet re-mirrored is refused CLASS_MIRROR_STALE', r.ok, r.why);
    await ops.sync();
    await ops.mirrorRetune();
    r = await settleLands(ops, 1);
    g.step('DG-3b', 'after mirrorClassStatutoryTotal for the retune, the next settle lands', r.ok, r.why);
  });
  await g.run('DG-4', async () => {
    await ops.registerLane2();
    await ops.advanceEpoch();   // lane 2 is live in the registry; EBT has not mirrored it
    let r = await settleRefused(ops, 'LANE_TOTAL_MISMATCH');
    g.step('DG-4', 'settle leaving out a live lane (not yet mirrored) is refused LANE_TOTAL_MISMATCH', r.ok, r.why);
    await ops.retune(cfg.wide);
    await ops.sync();
    await ops.mirrorLane2();
    await ops.mirrorRetune();
    r = await settleLands(ops, 2);
    g.step('DG-4', 'lane mirrored and class retuned to the new total: settle lands paying both lanes', r.ok, r.why);
  });
  await g.run('DG-3', async () => {
    await ops.retireLane2();   // lane 2's last change moves; EBT's mirror of it is one change behind
    let r = await settleRefused(ops, 'LANE_MIRROR_STALE');
    g.step('DG-3', 'settle with a lane mirror one change behind is refused LANE_MIRROR_STALE', r.ok, r.why);
    await ops.retune(cfg.base);   // the lane total moved back
    await ops.sync();
    await ops.mirrorLane2();
    await ops.mirrorRetune();
    r = await settleLands(ops, 1);
    g.step('DG-3', 'after re-mirroring the change (and the class retune), the next settle lands', r.ok, r.why);
  });
}

/**
 * @typedef {object} EscrowOps
 * @property {(rate: bigint) => Promise<void>} setKesRate   council setKesRedemptionRate
 * @property {() => Promise<bigint>} epochNow   a fresh attestation epoch (strictly later than the last, not ahead of block time)
 * @property {(() => Promise<bigint>)} [epochAfterQuiet]  an epoch at least TIME_SKEW after the last redemption stamp (harness only: needs an hour of block time)
 * @property {(amount: bigint, att: { float: bigint, outstanding: bigint, epoch: bigint }) => Promise<any>} redeemKes  a KES redeem with the attestor's signature over `att`
 * @property {() => Promise<bigint>} redeemed   EBT _totalRedeemed
 * @property {() => Promise<bigint>} escrowTotal  EBT _escrowRedeemedTotal
 * @property {() => Promise<bigint>} lastRate   the last RedemptionEntry.kesRate
 */

/**
 * DG-8: KES redemptions against escrow attestation snapshots. One running
 * total across epochs (ultrareview 2026-12-01 #4): a newer snapshot taken
 * within TIME_SKEW of the last redemption carries the total forward; only one
 * at least TIME_SKEW after it restarts it.
 * @param {EscrowOps} ops
 * @param {ReturnType<typeof createGateRecorder>} g
 * @param {{ rate: bigint, outstanding: bigint, step: bigint }} cfg  outstanding > 4 x step
 */
export async function escrowGate(ops, g, cfg) {
  await g.run('DG-8', async () => {
    const { rate: R, outstanding: O, step: a } = cfg;
    if (!(O > 4n * a)) throw new Error('DG-8 needs outstanding > 4 x step');
    const e0 = await ops.epochNow();
    let r = await expectRefusal(() => ops.redeemKes(a, { float: O * R, outstanding: O, epoch: e0 }), 'KES_RATE_NOT_SET');
    g.step('DG-8', 'a KES redemption before the council rate is refused KES_RATE_NOT_SET', r.ok, r.why);
    await ops.setKesRate(R);
    const E1 = await ops.epochNow();
    const att1 = { float: O * R, outstanding: O, epoch: E1 };
    for (let i = 1n; i <= 2n; i++) {
      const before = big(await ops.redeemed());
      await ops.redeemKes(a, att1);
      const d = big(await ops.redeemed()) - before;
      const tot = big(await ops.escrowTotal());
      const kr = big(await ops.lastRate());
      g.step('DG-8', `redemption ${i} of ${a} against epoch 1 lands (within its outstanding ${O})`, d === a && tot === a * i && kr === R,
        `redeemed +${d}, running total ${tot}, priced at ${kr} KES/EBT`);
    }
    let before = big(await ops.redeemed());
    r = await expectRefusal(() => ops.redeemKes(O - 2n * a + 1n, att1), 'ESCROW_OUTSTANDING_EXCEEDED');
    g.step('DG-8', `${O - 2n * a + 1n} more against the same epoch is refused ESCROW_OUTSTANDING_EXCEEDED`, r.ok && big(await ops.redeemed()) === before, r.why);
    r = await expectRefusal(() => ops.redeemKes(1n, { ...att1, float: O * R - 1n }), 'SOLVENCY_GUARD_FAILED');
    g.step('DG-8', 'a float one KES short of outstanding x rate is refused SOLVENCY_GUARD_FAILED', r.ok, r.why);
    // Next snapshot, taken within TIME_SKEW of the last redemption: the 2a
    // already redeemed may not be in it, so they still count.
    const E2 = await ops.epochNow();
    const O2 = O - 2n * a;
    const att2 = { float: O2 * R, outstanding: O2, epoch: E2 };
    before = big(await ops.redeemed());
    r = await expectRefusal(() => ops.redeemKes(O2 - 2n * a + 1n, att2), 'ESCROW_OUTSTANDING_EXCEEDED');
    g.step('DG-8', `a new epoch within TIME_SKEW of the last redemption carries the total: ${O2 - 2n * a + 1n} refused ESCROW_OUTSTANDING_EXCEEDED`,
      r.ok && big(await ops.redeemed()) === before, r.why);
    await ops.redeemKes(O2 - 2n * a, att2);
    const d2 = big(await ops.redeemed()) - before;
    const t2 = big(await ops.escrowTotal());
    g.step('DG-8', `the carried total leaves ${O2 - 2n * a} of epoch 2's outstanding ${O2}: that lands`, d2 === O2 - 2n * a && t2 === O2,
      `redeemed +${d2}, running total ${t2}`);
    r = await expectRefusal(() => ops.redeemKes(1n, att1), 'ESCROW_ATTESTATION_SUPERSEDED');
    g.step('DG-8', 'the older epoch can no longer be used (ESCROW_ATTESTATION_SUPERSEDED)', r.ok, r.why);
    if (ops.epochAfterQuiet) {
      const E3 = await ops.epochAfterQuiet();
      const O3 = O2 - (O2 - 2n * a);
      const b3 = big(await ops.redeemed());
      await ops.redeemKes(O3, { float: O3 * R, outstanding: O3, epoch: E3 });
      const d3 = big(await ops.redeemed()) - b3;
      const t3 = big(await ops.escrowTotal());
      g.step('DG-8', `a snapshot TIME_SKEW after the last redemption restarts the total: all ${O3} outstanding redeems`, d3 === O3 && t3 === O3,
        `redeemed +${d3}, running total ${t3}`);
    }
  });
}
