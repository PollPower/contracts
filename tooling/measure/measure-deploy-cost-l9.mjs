// Ledger 9 port of midnightntwrk/servicedesk runbooks/contract-batched-deploy-runbook/
// scripts/measure-deploy-cost.mjs: prices a deploy carrying a chosen set of verifier keys
// with the ledger's own cost model. Offline; nothing is signed with a real key or submitted.
//
// usage: node measure-deploy-cost-l9.mjs <compiled-dir> [--only a,b,c] [--headroom 0.6] [--indexer <graphql url>]
//   --only     restrict the deploy to these circuits (e.g. the ceremony KEEP set)
//   --indexer  read the ledger parameters (cost model and every limit) from the chain's
//              latest block; default: ledger-v9's initial parameters.
// Changes from the ledger 8 original: @midnightntwrk/ledger-v9 1.0.2, verifier key version 'v4',
// prints per-circuit verifier and prover key sizes.
//
// 2026-12-01: no hard-coded limits (the old constants for read / compute time, block usage
// and bytes churned were stale); every limit comes from the ledger parameters, and the
// pricing is shared with tooling/deploy/block-weight.mjs.
// THIS IS A LOWER BOUND: the deploy here carries the verifier keys and an empty contract
// state, not the contract's constructor-initialized ledger state. The landed
// tariff-registry-v1-ceremony deploy measured 50.4% of block bytesWritten on the devnet
// where this estimates 40.7%. For the real figure, measure the landed transaction:
// tooling/deploy/block-weight.mjs.
import fs from 'node:fs';
import path from 'node:path';
import * as L from '@midnightntwrk/ledger-v9';
import { priceTransaction } from '../deploy/block-weight.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); if (i < 0) return dflt; const v = args[i + 1]; args.splice(i, 2); return v; };
const headroom = Number(opt('--headroom', '0.6'));
const only = opt('--only', undefined)?.split(',').filter(Boolean);
const indexer = opt('--indexer', undefined);
const dir = args[0];
const keysDir = path.join(dir, 'keys');

let vks = fs.readdirSync(keysDir).filter((f) => f.endsWith('.verifier')).map((f) => {
  const id = f.slice(0, -'.verifier'.length);
  const prover = path.join(keysDir, `${id}.prover`);
  return { id, vk: new Uint8Array(fs.readFileSync(path.join(keysDir, f))), proverBytes: fs.existsSync(prover) ? fs.statSync(prover).size : 0 };
});
if (only) vks = vks.filter((v) => only.includes(v.id));
vks.sort((a, b) => b.vk.length - a.vk.length);

let params = L.LedgerParameters.initialParameters();
let paramsFrom = 'ledger-v9 initial parameters';
if (indexer) {
  const r = await fetch(indexer, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: '{ block { height ledgerParameters } }' }) });
  const b = (await r.json()).data.block;
  params = L.LedgerParameters.deserialize(Uint8Array.from(Buffer.from(String(b.ledgerParameters).replace(/^0x/, ''), 'hex')));
  paramsFrom = `the chain's ledger parameters at block ${b.height}`;
}
const ttl = () => new Date(Date.now() + 3_600_000);
const deployTx = (subset) => {
  const state = new L.ContractState();
  for (const { id, vk } of subset) { const op = new L.ContractOperation(); op.verifierKey = vk; state.setOperation(id, op); }
  state.maintenanceAuthority = new L.ContractMaintenanceAuthority([L.signatureVerifyingKey(L.sampleSigningKey())], 1, 0n);
  return L.Transaction.fromParts('undeployed', undefined, undefined, L.Intent.new(ttl()).addDeploy(new L.ContractDeploy(state)));
};
const insertTx = (one) => {
  const sk = L.sampleSigningKey();
  let mu = new L.MaintenanceUpdate(L.sampleContractAddress(), [new L.VerifierKeyInsert(one.id, new L.ContractOperationVersionedVerifierKey('v4', one.vk))], 0n);
  mu = mu.addSignature(0n, L.signData(sk, mu.dataToSign));
  return L.Transaction.fromParts('undeployed', undefined, undefined, L.Intent.new(ttl()).addMaintenanceUpdate(mu));
};
const measure = (tx) => priceTransaction(tx, params);
const pct = (x) => x.toFixed(1);

const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
console.log(`circuits: ${vks.length}${only ? ' (--only)' : ''}`);
console.log('circuit'.padEnd(30), 'verifier', 'prover');
for (const v of vks) console.log(v.id.padEnd(30), String(v.vk.length).padStart(8), kb(v.proverBytes).padStart(12));
const vkTotal = vks.reduce((a, v) => a + v.vk.length, 0);
const pkTotal = vks.reduce((a, v) => a + v.proverBytes, 0);
console.log(`total verifier bytes: ${vkTotal}; total prover keys: ${kb(pkTotal)} (prover keys stay local, never on chain)`);

const full = measure(deployTx(vks));
console.log(`\ndeploy with these ${vks.length} verifier keys (limits: ${paramsFrom}; LOWER BOUND, no initial ledger state):`);
console.log(`  tx bytes      ${full.bytes} (${pct(full.bytesPct)}% of the ${full.byteLimit}-byte tx limit)`);
console.log(`  bytesWritten  ${pct(full.normalized.bytesWritten * 100)}% of block; heaviest ${full.maxDim} ${pct(full.maxPct)}% (single-tx ceiling ~${headroom * 100}%)`);
const fits = full.maxPct <= headroom * 100 && full.bytesPct <= 100;
console.log(`  RESULT: ${fits ? 'FITS in one deploy tx (lower bound; confirm on the landed tx)' : 'DOES NOT FIT in one tx at this headroom: needs fencing/batching'}`);
if (vks.length) {
  const ins = measure(insertTx(vks[0]));
  console.log(`  one vk-insert maintenance tx: ${pct(ins.normalized.bytesWritten * 100)}% of block bytesWritten (heaviest ${ins.maxDim} ${pct(ins.maxPct)}%)`);
}
