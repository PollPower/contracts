// @ts-check
// The order a schedule's tariff setup runs in. One list per flow, shared by
// the devnet stack (stack.mjs `tariff` stage runs TARIFF_SETUP), the Preprod
// ceremony (preprod-ceremony.mjs prints G16_SETUP after the tariff step) and
// the offline test that replays both on the compiled contracts
// (tests/contract/setup-order.test.mjs).
//
// Garrett, 2026-12-01: retuneClass requires statutoryTotalBps == the
// schedule's LIVE lane total (RETUNE_STATUTORY_MISMATCH, c15198b), and a lane
// is live only from its effectiveEpoch, which must be in the future when it is
// registered. A class with a statutory share is therefore retuned only after
// its lanes are registered AND the registry has advanced to their epoch:
//   registerSchedule -> registerLane (next epoch) -> advanceEpoch -> retuneClass.
// The alternative (retune with statutory 0 first, then again once the lanes
// are live) is not used: it puts a class on chain that pays no statutory share,
// and any settle in that window would under-remit.

/** The devnet stack's tariff stage (schedule and lane effective at epoch 1; registry at 0). */
export const TARIFF_SETUP = Object.freeze(['registerSchedule', 'registerLane', 'advanceEpoch', 'retuneClass']);

/**
 * The Preprod G16 setup after the deploy steps, in order. The first
 * advanceEpoch installs the charter root (Preprod deploys with an empty
 * charter), so the schedule and its lanes take effect at epoch 2.
 * `id` names the step for the G16 tools (tooling/g16/g16-lib.mjs G16_HANDLERS,
 * g16-step.mjs status): this list is the only copy of the order.
 */
export const G16_SETUP = Object.freeze([
  { id: 'bootstrap', op: 'bootstrapActionLog', what: 'TR bootstrapActionLog(24)', who: 'deploy wallet' },
  { id: 'charter', op: 'advanceEpoch', what: 'TR advanceEpoch(1, rate, charter root): installs the charter', who: 'ring 2-of-3' },
  { id: 'schedule', op: 'registerSchedule', what: 'TR registerSchedule, effective epoch 2', who: 'ring 2-of-3 + validator' },
  { id: 'lanes', op: 'registerLane', what: 'TR registerLane for every statutory lane, effective epoch 2 (one pending epoch)', who: 'ring 2-of-3 per lane' },
  { id: 'advance', op: 'advanceEpoch', what: 'TR advanceEpoch(2): the schedule and its lanes go live', who: 'ring 2-of-3' },
  { id: 'retune', op: 'retuneClass', what: 'TR retuneClass for every class: statutoryTotalBps = the live lane total', who: 'operator key' },
  { id: 'ebt-mirror', op: 'ebtMirror', what: 'EBT syncRegistryRoot, then mirror the schedule, each lane and each class retune', who: 'deploy wallet' },
  { id: 'k5-swap', op: 'k5Swap', what: "EBT execOwnerOp(1): meter-authority key to the relay's", who: 'owner K4' },
].map((s) => Object.freeze(s)));

/**
 * Order problems in a step list (empty = fine): every retuneClass must come
 * after a registerLane, and after an advanceEpoch that follows that lane.
 */
export function orderProblems(/** @type {readonly string[]} */ steps) {
  const problems = [];
  let lane = -1;
  let liveAfterLane = false;
  steps.forEach((s, i) => {
    if (s === 'registerLane') { lane = i; liveAfterLane = false; }
    if (s === 'advanceEpoch' && lane >= 0) liveAfterLane = true;
    if (s === 'retuneClass') {
      if (lane < 0) problems.push(`step ${i} retuneClass before any registerLane (RETUNE_STATUTORY_MISMATCH)`);
      else if (!liveAfterLane) problems.push(`step ${i} retuneClass before the advanceEpoch that makes the lane live (RETUNE_STATUTORY_MISMATCH)`);
    }
  });
  return problems;
}

/** Runs `steps` in order through `ops` (one async function per step name). */
export async function runSetup(/** @type {readonly string[]} */ steps, /** @type {Record<string, () => Promise<unknown>>} */ ops, log = (/** @type {string} */ _m) => {}) {
  for (const s of steps) {
    const f = ops[s];
    if (typeof f !== 'function') throw new Error(`setup step ${s}: no op`);
    log(`[setup] ${s}`);
    await f();
  }
}

/**
 * Where the setup's entries sit in the registry's action log, by kind (0
 * schedule registered, 1 lane registered, 2 class retune), first of each.
 * EBT mirrors them by these positions, not by fixed indices.
 */
export function setupSeqs(/** @type {readonly { kind: unknown }[]} */ entries) {
  const first = (/** @type {number} */ k, /** @type {string} */ what) => {
    const i = entries.findIndex((e) => Number(e.kind) === k);
    if (i < 0) throw new Error(`no ${what} entry (kind ${k}) in the registry's action log`);
    return i;
  };
  return { schedule: first(0, 'schedule'), lane: first(1, 'lane registered'), cls: first(2, 'class retune') };
}
