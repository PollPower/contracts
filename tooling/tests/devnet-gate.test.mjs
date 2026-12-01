// DEVNET-GATE in `stack.mjs all` (Garrett, 2026-11-29): one run covers the
// gate, every DG id is recorded pass/fail in the pass file, and a negative
// step passes ONLY when the transaction is refused for the expected reason
// (the error matched), never on any failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GATE_IDS, ALL_STAGES, errorText, matchesRefusal, expectRefusal, insufficientFundsFor,
  createGateRecorder, laneGates, escrowGate, amountOfToken, nodeRejectedUnbalanced,
  nodeRefusedWith, nodeCustomError, NODE_MAINTENANCE_CODES,
} from '../devnet/gate-lib.mjs';
import { RpcCoder } from '@polkadot/rpc-provider/coder';

class TaggedInsufficient extends Error {
  constructor(tokenType) { super('Insufficient funds'); this._tag = 'Wallet.InsufficientFunds'; this.tokenType = tokenType; this.amount = 5n; }
}

test('DGL-1: the gate ids, and `all` ends with the gate stage', () => {
  assert.deepEqual(GATE_IDS, ['DG-1', 'DG-1b', 'DG-3b', 'DG-4', 'DG-3', 'DG-8', 'DG-1c']);
  assert.equal(ALL_STAGES.at(-1), 'gate');
  assert.equal(ALL_STAGES.filter((s) => s === 'gate').length, 1);
  for (const s of ['council', 'tariff', 'ebt', 'settle', 'ld', 'claim', 'service', 'relay', 'watcher', 'attacks', 'rotation']) {
    assert.ok(ALL_STAGES.includes(s), `all still runs ${s}`);
  }
});

test('DGL-2: errorText reads messages, tags and fields through the cause chain', () => {
  const inner = new TaggedInsufficient('ab12');
  const outer = new Error('callTx failed', { cause: new Error('balancing failed', { cause: inner }) });
  const t = errorText(outer);
  for (const s of ['callTx failed', 'balancing failed', 'Insufficient funds', 'Wallet.InsufficientFunds', 'ab12']) assert.ok(t.includes(s), s);
  assert.equal(errorText('plain'), 'plain');
});

test('DGL-3: matchesRefusal matches the exact error code only', () => {
  assert.ok(matchesRefusal(new Error('failed assert: LANE_MIRROR_STALE'), 'LANE_MIRROR_STALE'));
  assert.ok(matchesRefusal(new Error('x', { cause: new Error('CLASS_MIRROR_STALE') }), 'CLASS_MIRROR_STALE'));
  assert.ok(!matchesRefusal(new Error('failed assert: CLASS_MIRROR_STALE'), 'LANE_MIRROR_STALE'));
  assert.ok(!matchesRefusal(new Error('KES_RATE_NOT_SET_YET'), 'KES_RATE_NOT_SET'));
  assert.ok(!matchesRefusal(new Error('XKES_RATE_NOT_SET'), 'KES_RATE_NOT_SET'));
});

test('DGL-4: expectRefusal passes only on a refusal with the expected code', async () => {
  const ok = await expectRefusal(async () => { throw new Error('failed assert: LANE_TOTAL_MISMATCH'); }, 'LANE_TOTAL_MISMATCH');
  assert.equal(ok.ok, true);
  const other = await expectRefusal(async () => { throw new Error('proof server unreachable'); }, 'LANE_TOTAL_MISMATCH');
  assert.equal(other.ok, false, 'any other failure is NOT a pass');
  assert.match(other.why, /another reason/);
  const accepted = await expectRefusal(async () => ({ public: { status: 'SucceedEntirely' } }), 'LANE_TOTAL_MISMATCH');
  assert.equal(accepted.ok, false, 'an accepted transaction fails the step');
  assert.match(accepted.why, /accepted/);
  const failedOnChain = await expectRefusal(async () => ({ public: { status: 'FailFallible' } }), 'LANE_TOTAL_MISMATCH');
  assert.equal(failedOnChain.ok, false, 'an on-chain failure without the code is not the expected refusal');
});

test('DGL-5: insufficientFundsFor needs the wallet refusal for the EBT token type', () => {
  const ebt = 'AB'.repeat(32);
  assert.equal(insufficientFundsFor(new Error('wrap', { cause: new TaggedInsufficient(`0x${ebt.toLowerCase()}`) }), ebt).ok, true);
  assert.equal(insufficientFundsFor(new Error('wrap', { cause: new TaggedInsufficient('00'.repeat(32)) }), ebt).ok, false, 'another token (NIGHT)');
  const dust = new Error('x'); /** @type {any} */ (dust)._tag = 'Wallet.InsufficientDustForFee';
  assert.equal(insufficientFundsFor(dust, ebt).ok, false, 'no DUST for the fee is not the EBT refusal');
  assert.equal(insufficientFundsFor(new Error('proof server unreachable'), ebt).ok, false);
  // Wrapped as text only: still the refusal when the text names the EBT token.
  assert.equal(insufficientFundsFor(new Error(`Insufficient funds {"tokenType":"${ebt.toLowerCase()}"}`), ebt).ok, true);
  assert.equal(insufficientFundsFor(new Error('Insufficient funds'), ebt).ok, false, 'text without the token type');
});

test('DGL-5b: the wallet error as Effect.runPromise rejects it (FiberFailure, cause behind a Symbol)', () => {
  const ebt = 'cd'.repeat(32);
  const fiberFailure = (/** @type {any} */ error) => {
    const f = new Error('Insufficient funds');
    f.name = '(FiberFailure) InsufficientFundsError';
    /** @type {any} */ (f)[Symbol.for('effect/Runtime/FiberFailure/Cause')] = { _tag: 'Sequential', left: { _tag: 'Empty' }, right: { _tag: 'Fail', error } };
    return f;
  };
  assert.equal(insufficientFundsFor(fiberFailure(new TaggedInsufficient(ebt)), ebt).ok, true);
  assert.equal(insufficientFundsFor(new Error('callTx', { cause: fiberFailure(new TaggedInsufficient(ebt)) }), ebt).ok, true);
  assert.equal(insufficientFundsFor(fiberFailure(new TaggedInsufficient('00'.repeat(32))), ebt).ok, false);
});

test('DGL-5c: amountOfToken reads a contract balance (Map, TokenType keys) and a wallet balance (Record, hex keys)', () => {
  const ebt = 'ef'.repeat(32);
  const m = new Map([[{ tag: 'unshielded', raw: '00'.repeat(32) }, 7n], [{ tag: 'unshielded', raw: ebt }, 42n]]);
  assert.equal(amountOfToken(m, ebt), 42n);
  assert.equal(amountOfToken(m, `0x${ebt.toUpperCase()}`), 42n);
  assert.equal(amountOfToken({ [ebt]: 5n, ['00'.repeat(32)]: 9n }, ebt), 5n);
  assert.equal(amountOfToken(new Map(), ebt), 0n);
  assert.equal(amountOfToken(undefined, ebt), 0n);
  assert.equal(amountOfToken(new Map([[{ tag: 'shielded', raw: ebt }, 3n]]), ebt), 0n, 'a shielded token of the same raw type is not unshielded EBT');
});

/** A polkadot.js RpcError as the node's author RPC returns a pool refusal. */
const rpcError = (/** @type {number} */ code, /** @type {string} */ msg, /** @type {string} */ data) => Object.assign(new Error(`${code}: ${msg}: ${data}`), { code, data });
/** As PolkadotNodeClient rejects: SubmissionError (cause: the RPC error) inside Effect's FiberFailure. */
const viaNodeClient = (/** @type {any} */ cause) => {
  const sub = Object.assign(new Error('Transaction submission failed'), { _tag: 'SubmissionError', cause });
  const f = new Error('Transaction submission failed');
  /** @type {any} */ (f)[Symbol.for('effect/Runtime/FiberFailure/Cause')] = { _tag: 'Fail', error: sub };
  return f;
};

test('DGL-5d: nodeRejectedUnbalanced needs the pool refusal 1010 with the ledger balance-check code (Custom 138; legacy 126)', () => {
  const r = nodeRejectedUnbalanced(viaNodeClient(rpcError(1010, 'Invalid Transaction', 'Custom error: 138')));
  assert.equal(r.ok, true);
  assert.match(r.why, /BalanceCheckOverspend/);
  assert.equal(nodeRejectedUnbalanced(rpcError(1010, 'Invalid Transaction', 'Custom error: 138')).ok, true);
  assert.equal(nodeRejectedUnbalanced(viaNodeClient(rpcError(1010, 'Invalid Transaction', 'Custom error: 126'))).ok, true, 'legacy Unbalanced');
  for (const [why, e] of /** @type {[string, any][]} */ ([
    ['another ledger error (125 UnclaimedNullifier)', viaNodeClient(rpcError(1010, 'Invalid Transaction', 'Custom error: 125'))],
    ['another ledger error (137 TooManyZswapEntries)', viaNodeClient(rpcError(1010, 'Invalid Transaction', 'Custom error: 137'))],
    ['a longer code', viaNodeClient(rpcError(1010, 'Invalid Transaction', 'Custom error: 1380'))],
    ['not a pool refusal', viaNodeClient(rpcError(1012, 'Transaction is temporarily banned', 'Custom error: 126'))],
    ['invalid later, no code', Object.assign(new Error('Transaction is invalid'), { _tag: 'TransactionInvalidError' })],
    ['no connection', Object.assign(new Error('Could not connect'), { _tag: 'ConnectionError' })],
    ['the wallet, not the node', Object.assign(new Error('Insufficient funds'), { _tag: 'Wallet.InsufficientFunds' })],
  ])) assert.equal(nodeRejectedUnbalanced(e).ok, false, why);
});

test('DGL-6: the recorder: a DG passes only when it has steps and all pass; unreached ids are not-run', async () => {
  const g = createGateRecorder({ log: () => {} });
  g.step('DG-1', 'refused', true, 'ok');
  g.step('DG-1b', 'lands', true, '');
  g.step('DG-1b', 'balance', false, 'off by one');
  await g.run('DG-3b', async () => { throw new Error('node went away'); });
  const s = g.summary();
  assert.equal(s['DG-1'].result, 'pass');
  assert.equal(s['DG-1b'].result, 'fail');
  assert.equal(s['DG-3b'].result, 'fail');
  assert.match(s['DG-3b'].steps[0].detail, /node went away/);
  assert.equal(s['DG-8'].result, 'not-run');
  assert.deepEqual(Object.keys(s), GATE_IDS);
  assert.equal(g.ok(), false);
  assert.deepEqual(g.failedIds(), ['DG-1b', 'DG-3b', 'DG-4', 'DG-3', 'DG-8', 'DG-1c']);
  assert.throws(() => g.step('DG-9', 'x', true, ''), /unknown gate id/);
});

test('DGL-7: after an unexpected error the scenario stops: later DGs are not-run', async () => {
  const g = createGateRecorder({ log: () => {} });
  const ran = [];
  await g.run('DG-3b', async () => { ran.push('3b'); throw new Error('boom'); });
  await g.run('DG-4', async () => { ran.push('4'); });
  assert.deepEqual(ran, ['3b']);
  assert.equal(g.summary()['DG-4'].result, 'not-run');
});

test('DGL-11: the ledger (ledger-v9, the code the node runs) refuses an unshielded-unbalanced transaction as BalanceCheckOverspend, and only for the balance', async () => {
  const L = await import('@midnightntwrk/ledger-v9');
  const token = 'ef'.repeat(32);
  // An unshielded output of 500 with no input: the shape of a redeem whose EBT input was never added.
  const intent = L.Intent.new(new Date(Date.now() + 600_000));
  intent.guaranteedUnshieldedOffer = L.UnshieldedOffer.new([], [{ value: 500n, owner: 'ab'.repeat(32), type: token }], []);
  const tx = L.Transaction.fromParts('undeployed', undefined, undefined, intent).eraseProofs();
  assert.equal([...tx.imbalances(0).values()][0], -500n);
  const strict = new L.WellFormedStrictness();
  strict.verifySignatures = false; strict.enforceLimits = false;
  strict.enforceBalancing = true;
  assert.throws(() => tx.wellFormed(L.LedgerState.blank('undeployed'), strict, new Date()),
    (e) => /invalid balance -500 for token Unshielded\(UnshieldedTokenType\((?:ef){32}\)\) in segment 0; balance must be positive/.test(String(e?.message ?? e)));
  strict.enforceBalancing = false;
  tx.wellFormed(L.LedgerState.blank('undeployed'), strict, new Date());   // the same transaction passes once balancing is not enforced
});

/** Fake lane ops: a settle that never refuses (so every negative step must FAIL). */
const permissiveLaneOps = () => {
  let supply = 0n;
  const ops = {
    amount: 10n, retune: async () => {}, sync: async () => {}, mirrorRetune: async () => {},
    registerLane2: async () => {}, advanceEpoch: async () => {}, mirrorLane2: async () => {}, retireLane2: async () => {},
    settle: async () => { supply += 10n; return { split: { lanes: [1n, 1n, 0n, 0n] } }; },
    supply: async () => supply,
  };
  return ops;
};

test('DGL-8 (negative): lane gates fail when settle is never refused', async () => {
  const g = createGateRecorder({ log: () => {} });
  await laneGates(permissiveLaneOps(), g, { base: {}, wide: {} });
  const s = g.summary();
  for (const id of ['DG-3b', 'DG-4', 'DG-3']) assert.equal(s[id].result, 'fail', id);
});

test('DGL-9 (negative): lane gates fail when settle is refused for the WRONG reason', async () => {
  const ops = { ...permissiveLaneOps(), settle: async () => { throw new Error('failed assert: SCHEDULE_NOT_LIVE'); } };
  const g = createGateRecorder({ log: () => {} });
  await laneGates(ops, g, { base: {}, wide: {} });
  assert.equal(g.summary()['DG-3b'].result, 'fail');
  assert.match(g.summary()['DG-3b'].steps[0].detail, /another reason/);
});

test('DGL-10 (negative): the escrow gate fails when redeem never refuses', async () => {
  let redeemed = 0n;
  const ops = {
    setKesRate: async () => {}, epochNow: (() => { let t = 100n; return async () => (t += 10n); })(),
    redeemKes: async (/** @type {bigint} */ a) => { redeemed += a; },
    redeemed: async () => redeemed, epochTotal: async () => 0n, lastRate: async () => 2n,
  };
  const g = createGateRecorder({ log: () => {} });
  await escrowGate(ops, g, { rate: 2n, outstanding: 250n, step: 100n });
  assert.equal(g.summary()['DG-8'].result, 'fail');
});

// Attacks SD-4..7, SD-10..12 (Garrett, 2026-12-01): a refused maintenance
// update passes only with the node's exact code, as the gate's negatives do.
// Codes (midnight-node 86774edf, ledger/src/ledger_9/types.rs MalformedError):
// 134 KeyNotInCommittee, 135 InvalidCommitteeSignature, 136 ThresholdMissed.
// Shapes: the node's JSON-RPC error decoded by Polkadot's own RpcCoder (its
// message is exactly the devnet log line recorded 2026-12-01, "1010: Invalid
// Transaction: Custom error: 135"), raw, and as midnight-js ProviderFailedError
// carries it: each cause rebuilt as a plain "ClassName: redacted message" error
// with no own properties (sanitizeProviderCause, not exported).
const RECORDED = (/** @type {number} */ n) => `1010: Invalid Transaction: Custom error: ${n}`;
const nodeError = (/** @type {number} */ code, /** @type {string} */ data) => {
  try { new RpcCoder().decodeResponse({ id: 1, jsonrpc: '2.0', error: { code, message: code === 1010 ? 'Invalid Transaction' : 'Transaction is temporarily banned', data } }); } catch (e) { return /** @type {any} */ (e); }
  throw new Error('decodeResponse did not throw');
};
const sanitized = (/** @type {any} */ e) => new Error(`${e.constructor.name}: ${e.message}`);
const providerFailed = (/** @type {any} */ inner) => {
  const rpc = typeof inner === 'string' ? new Error(`RpcError: ${inner}`) : sanitized(inner);
  const sub = new Error('SubmissionError: Transaction submission error', { cause: rpc });
  return new Error('submitTx rejected the transaction. The provider\'s own failure is on `cause`, with its message redacted of anything that could carry transaction or witness material; read the provider\'s own logs for the unredacted detail.', { cause: sub });
};

test('DGL-12b: the decoded node error is the recorded log line', () => {
  const e = nodeError(1010, 'Custom error: 135');
  assert.equal(e.message, RECORDED(135));
  assert.equal(e.code, 1010);
});

test('DGL-12: the maintenance codes are the node\'s', () => {
  assert.deepEqual([...NODE_MAINTENANCE_CODES], [[134, 'KeyNotInCommittee'], [135, 'InvalidCommitteeSignature'], [136, 'ThresholdMissed']]);
});

test('DGL-13: each recorded refusal matches its own code, through the redacted provider chain and raw', () => {
  for (const [n, name] of NODE_MAINTENANCE_CODES) {
    const real = nodeError(1010, `Custom error: ${n}`);
    const r = nodeRefusedWith(providerFailed(real), n);
    assert.equal(r.ok, true, r.why);
    assert.ok(r.why.includes(`Custom error: ${n} (${name})`), r.why);
    assert.equal(nodeRefusedWith(real, n).ok, true, 'raw RpcError');
    assert.equal(nodeCustomError(providerFailed(real))?.custom, n);
  }
});

test('DGL-14 (negative): any other refusal fails the step', () => {
  // another maintenance code
  assert.equal(nodeRefusedWith(providerFailed(RECORDED(134)), 135).ok, false);
  assert.equal(nodeRefusedWith(providerFailed(RECORDED(136)), 134).ok, false);
  // a longer number, a non-pool code, no 1010 at all
  assert.equal(nodeRefusedWith(providerFailed(RECORDED(1350)), 135).ok, false);
  assert.equal(nodeRefusedWith(providerFailed(nodeError(1012, 'Custom error: 135')), 135).ok, false);
  assert.equal(nodeRefusedWith(nodeError(1012, 'Custom error: 135'), 135).ok, false);
  assert.equal(nodeRefusedWith(new Error('Custom error: 135'), 135).ok, false);
  // the wrapper alone (what the old check accepted), a connection error, a contract refusal
  assert.equal(nodeRefusedWith(new Error('submitTx rejected the transaction.'), 135).ok, false);
  assert.equal(nodeRefusedWith(providerFailed('WebSocket is not connected'), 135).ok, false);
  assert.equal(nodeRefusedWith(new Error('failed assert: CHIP_NOT_REGISTERED'), 135).ok, false);
  assert.equal(nodeRefusedWith(undefined, 135).ok, false);
  // a code the table does not know is refused, not guessed
  assert.throws(() => nodeRefusedWith(providerFailed(RECORDED(137)), 137), /unknown/);
});
