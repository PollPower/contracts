// Block weight (Garrett, 2026-12-01): each landed deploy / maintenance
// transaction priced by ledger-v9's cost model against the limits in the
// chain's own ledger parameters (no hard-coded limits).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from '@midnightntwrk/ledger-v9';
import { priceTransaction, txByteLimit, contractHistory, decodeTransaction } from '../deploy/block-weight.mjs';

// Real verifier keys (the ledger only takes tagged keys), from the compiled builds.
const BUILD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'build', 'l9');
const keysOf = (/** @type {string} */ b) => {
  const dir = path.join(BUILD, b, 'keys');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.verifier')).sort().map((f) => ({ id: `${b}:${f}`, vk: new Uint8Array(fs.readFileSync(path.join(dir, f))) })) : [];
};
const ALL = [...keysOf('ebt-v8'), ...keysOf('tariff-registry-v1'), ...keysOf('living-dividend-v3')];
const skip = ALL.length > 40 ? false : 'compiled builds (build/l9) missing';
const ttl = () => new Date(Date.now() + 3_600_000);
const deployTx = (/** @type {number} */ n) => {
  const state = new L.ContractState();
  for (const k of ALL.slice(0, n)) { const op = new L.ContractOperation(); op.verifierKey = k.vk; state.setOperation(k.id, op); }
  state.maintenanceAuthority = new L.ContractMaintenanceAuthority([L.signatureVerifyingKey(L.sampleSigningKey())], 1, 0n);
  return L.Transaction.fromParts('undeployed', undefined, undefined, L.Intent.new(ttl()).addDeploy(new L.ContractDeploy(state)));
};

test('BW-1: the byte limit and block limits come from the parameters, not constants', { skip }, () => {
  const p = L.LedgerParameters.initialParameters();
  assert.equal(txByteLimit(p), 1048576);
  const tx = deployTx(5);
  const w = priceTransaction(tx, p);
  // bytesWritten normalized = cost.bytesWritten / the parameters' block limit (50000 initially)
  assert.ok(Math.abs(w.normalized.bytesWritten - Number(tx.cost(p).bytesWritten) / 50000) < 1e-9);
  assert.equal(w.bytes, tx.serialize().length);
  assert.ok(['readTime', 'computeTime', 'blockUsage', 'bytesWritten', 'bytesChurned'].includes(w.maxDim));
  assert.equal(w.maxPct, Math.max(...Object.values(w.normalized)) * 100);
});

test('BW-2: a bigger deploy weighs more; a tx over a block limit is reported, not thrown', { skip }, () => {
  const p = L.LedgerParameters.initialParameters();
  const small = priceTransaction(deployTx(2), p);
  const big = priceTransaction(deployTx(10), p);
  assert.ok(big.normalized.bytesWritten > small.normalized.bytesWritten);
  const over = priceTransaction(deployTx(ALL.length), p);
  assert.ok(over.maxPct > 100, `over: ${over.maxPct}`);
  assert.equal(over.overLimit, true);
});

test('BW-3: decodeTransaction reads a serialized landed transaction', { skip }, () => {
  const tx = deployTx(3);
  const back = decodeTransaction(tx.serialize());
  assert.equal(back.serialize().length, tx.serialize().length);
});

test('BW-4: contractHistory lists a contract\'s transactions from Contract.actions, oldest first, each tx once', async () => {
  // Fake indexer: newest first, one tx carrying two actions; the deploy at height 10.
  const act = (/** @type {number} */ height, /** @type {string} */ hash, /** @type {string} */ type) =>
    ({ __typename: type, transaction: { hash, raw: 'ff', block: { height, ledgerParameters: '00' } } });
  const queries = [];
  const gql = async (/** @type {string} */ q) => {
    queries.push(q);
    return { contract: { actions: [act(30, 'c', 'ContractUpdate'), act(20, 'b', 'ContractUpdate'), act(20, 'b', 'ContractCall'), act(10, 'a', 'ContractDeploy')] } };
  };
  const h = await contractHistory(gql, 'ab'.repeat(32));
  assert.deepEqual(h.map((x) => [x.height, x.hash, x.action]), [[10, 'a', 'Deploy'], [20, 'b', 'Update'], [30, 'c', 'Update']]);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /contract\(address: "(ab){32}"\) \{ actions\(limit: 500\)/);
});

test('BW-4b (negative): a truncated history (no deploy, or at the limit) is refused', async () => {
  const one = { __typename: 'ContractUpdate', transaction: { hash: 'c', raw: 'ff', block: { height: 30, ledgerParameters: '00' } } };
  await assert.rejects(contractHistory(async () => ({ contract: { actions: [one] } }), 'ab'.repeat(32)), /does not start with the deploy/);
  await assert.rejects(contractHistory(async () => ({ contract: { actions: [one, one] } }), 'ab'.repeat(32), 2), /at the limit/);
  await assert.rejects(contractHistory(async () => ({ contract: null }), 'ab'.repeat(32)), /no actions/);
});

test('BW-5: contractHistory refuses a malformed address before any request', async () => {
  await assert.rejects(contractHistory(async () => { throw new Error('no request expected'); }, 'xyz'), /address/);
});
