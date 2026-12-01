// @ts-check
// Read-only: the block weight of every transaction that touched the given
// contracts (deploys, verifier-key inserts, the authority lock, calls), from
// their landed bytes. Each transaction is priced by ledger-v9's own cost
// model against the ledger parameters of the block that carried it, as the
// chain reports them (no hard-coded limits), and normalized to that block's
// limits: the percentage of a block each dimension uses.
//
//   node tooling/deploy/block-weight.mjs --record <ceremony record.json> [--json <out>]
//   node tooling/deploy/block-weight.mjs --address council=<hex> --address tr=<hex> ... [--json <out>]
//
// Network from the environment (tooling/midnight-network.mjs): the devnet, or
// Preprod via MIDNIGHT_PROFILE=preprod-blockfrost (the project ID is redacted
// from all output). Indexer queries only: no wallet, no transaction.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import * as L from '@midnightntwrk/ledger-v9';

const DIMS = /** @type {const} */ (['readTime', 'computeTime', 'blockUsage', 'bytesWritten', 'bytesChurned']);

/** The parameters' per-transaction byte limit (TransactionLimits.transaction_byte_limit). */
export function txByteLimit(/** @type {any} */ params) {
  const m = /transaction_byte_limit:\s*([0-9]+)/.exec(String(params.toString()));
  if (!m) throw new Error('transaction_byte_limit not found in the ledger parameters');
  return Number(m[1]);
}

/**
 * A cost normalized to the parameters' block limits (fraction of a block per
 * dimension). normalizeFullness throws when a limit is exceeded, so an
 * oversized cost is scaled down by powers of two first and scaled back.
 */
function normalize(/** @type {any} */ params, /** @type {any} */ cost) {
  for (let shift = 0n; shift < 64n; shift++) {
    const scaled = Object.fromEntries(DIMS.map((d) => [d, BigInt(cost[d]) >> shift]));
    let n;
    try { n = params.normalizeFullness(scaled); } catch { continue; }
    const f = Number(1n << shift);
    return Object.fromEntries(DIMS.map((d) => [d, Number(n[d]) * f]));
  }
  throw new Error('cost cannot be normalized');
}

/** One transaction's weight: bytes, the normalized cost per dimension, the heaviest one. */
export function priceTransaction(/** @type {any} */ tx, /** @type {any} */ params) {
  const normalized = normalize(params, tx.cost(params));
  const [maxDim, maxFrac] = Object.entries(normalized).sort((a, b) => b[1] - a[1])[0];
  const bytes = tx.serialize().length;
  const byteLimit = txByteLimit(params);
  return { bytes, byteLimit, bytesPct: (bytes / byteLimit) * 100, normalized, maxDim, maxPct: maxFrac * 100, overLimit: maxFrac > 1 };
}

/** A landed transaction from its serialized bytes (whichever proof / binding markers it carries). */
export function decodeTransaction(/** @type {Uint8Array} */ bytes) {
  for (const s of ['signature', 'signature-erased']) {
    for (const p of ['proof', 'pre-proof', 'no-proof']) {
      for (const b of ['binding', 'pre-binding', 'no-binding']) {
        try { return /** @type {any} */ (L.Transaction).deserialize(s, p, b, bytes); } catch { /* next marker set */ }
      }
    }
  }
  throw new Error('cannot decode the transaction');
}

/**
 * Every transaction that touched `address`, oldest first, each once: the
 * indexer's Contract.actions (a contractAction block offset selects that
 * block only, so walking back by height does not work). Refuses a history
 * that does not start with the deploy (a truncated list).
 * `gql(query)` returns the response's data.
 */
export async function contractHistory(/** @type {(q: string) => Promise<any>} */ gql, /** @type {string} */ address, limit = 500) {
  if (!/^[0-9a-f]{64}$/i.test(address)) throw new Error(`contract address must be 32-byte hex: ${address}`);
  const q = `{ contract(address: "${address}") { actions(limit: ${limit}) { __typename transaction { hash raw block { height ledgerParameters } } } } }`;
  const actions = (await gql(q)).contract?.actions;
  if (!Array.isArray(actions) || !actions.length) throw new Error(`no actions for ${address}`);
  if (actions.length >= limit) throw new Error(`${address}: ${actions.length} actions, at the limit ${limit}; raise it`);
  const out = [];
  const seen = new Set();
  for (const a of actions) {
    const t = a?.transaction;
    if (!t || seen.has(t.hash)) continue;
    seen.add(t.hash);
    out.push({ height: Number(t.block.height), hash: t.hash, raw: t.raw, ledgerParameters: t.block.ledgerParameters,
      action: String(a.__typename).replace(/^Contract/, '') });
  }
  out.sort((x, y) => x.height - y.height);
  if (out[0].action !== 'Deploy') throw new Error(`${address}: history does not start with the deploy (got ${out[0].action})`);
  return out;
}

const hexBytes = (/** @type {string} */ h) => Uint8Array.from(Buffer.from(String(h).replace(/^0x/, ''), 'hex'));

/** Weights for each named contract: [{ contract, height, action, hash, ...priceTransaction }]. */
export async function measureContracts(/** @type {(q: string) => Promise<any>} */ gql, /** @type {Record<string, string>} */ contracts) {
  const rows = [];
  for (const [name, address] of Object.entries(contracts)) {
    for (const h of await contractHistory(gql, address)) {
      const params = L.LedgerParameters.deserialize(hexBytes(h.ledgerParameters));
      const w = priceTransaction(decodeTransaction(hexBytes(h.raw)), params);
      rows.push({ contract: name, height: h.height, action: h.action, hash: h.hash, ...w });
    }
  }
  return rows;
}

async function main() {
  const argv = process.argv.slice(2);
  const all = (/** @type {string} */ k) => argv.flatMap((a, i) => (a === k ? [argv[i + 1]] : []));
  const one = (/** @type {string} */ k) => all(k)[0];
  /** @type {Record<string, string>} */ let contracts = {};
  if (one('--record')) {
    const r = JSON.parse(fs.readFileSync(String(one('--record')), 'utf8'));
    contracts = Object.fromEntries([['council', r.council], ['tr', r.tr], ['ebt', r.ebt], ['ld', r.ld]].filter(([, a]) => a));
  }
  for (const a of all('--address')) { const [k, v] = String(a).split('='); contracts[k] = v; }
  if (!Object.keys(contracts).length) throw new Error('usage: block-weight.mjs --record <file> | --address name=<hex> ... [--json <out>]');
  const { loadNetworkConfig, describeNetwork } = await import('../midnight-network.mjs');
  const net = loadNetworkConfig();
  console.log(`[weight] ${describeNetwork(net)} (read-only)`);
  const gql = async (/** @type {string} */ query) => {
    const res = await fetch(net.indexer, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(30_000) });
    const body = /** @type {any} */ (await res.json().catch(() => ({})));
    if (!res.ok || body.errors) throw new Error(`indexer: HTTP ${res.status} ${JSON.stringify(body.errors ?? body).slice(0, 200)}`);
    return body.data;
  };
  const rows = await measureContracts(gql, contracts);
  const pct = (/** @type {number} */ x) => `${x.toFixed(1)}%`.padStart(7);
  console.log('contract  height     action  tx bytes  heaviest       % of block  bytesWritten');
  for (const r of rows) {
    console.log(`${r.contract.padEnd(8)}  ${String(r.height).padStart(8)}  ${r.action.padEnd(6)}  ${String(r.bytes).padStart(8)}  ${r.maxDim.padEnd(13)}  ${pct(r.maxPct)}     ${pct(r.normalized.bytesWritten * 100)}${r.overLimit ? '  OVER A BLOCK LIMIT' : ''}`);
  }
  if (one('--json')) fs.writeFileSync(String(one('--json')), `${JSON.stringify({ network: net.networkId, measuredAt: new Date().toISOString(), contracts, rows: rows.map(({ normalized, ...r }) => ({ ...r, normalized })) }, null, 2)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => { console.error(`[weight] ${String(/** @type {any} */ (e)?.message ?? e)}`); process.exit(1); });
}
