// @ts-check
// Preprod deploy ceremony entry (manual; Garrett green-lights every deploy).
// It runs the SAME deploy suite the devnet pass ran (tooling/deploy/deploy-suite.mjs)
// and refuses unless:
//   - the network is Preprod (MIDNIGHT_NETWORK_ID=preprod);
//   - invoked by hand with --i-have-garretts-go-ahead and one --step;
//   - the on-chain builds AND the deploy code hash exactly as recorded in a
//     PASSING, fresh-state, clean-tree devnet pass (docs/devnet-passes/*-pass.json);
//   - no input is a devnet test key (marked council keys; any Jubjub key derived
//     from the devnet's public labels).
// Inputs: a JSON file of PUBLIC keys and parameters (--inputs). The deploy
// wallet seed comes from PREPROD_DEPLOY_WALLET_SEED_FILE (an owner-only file
// outside every repo, as tooling/wallet/new-deploy-wallet.mjs writes it) or
// PREPROD_DEPLOY_WALLET_SEED, and is never logged. The wallet's synced state is
// kept encrypted in PREPROD_DEPLOY_WALLET_STATE_FILE (default: next to the seed
// file) and every step resumes from it (G3b): one long sync, before the ceremony.
// Each step deploys + finalizes (authority locked) one contract. The setup
// after the deploys (G16) runs in the order G16_SETUP lists, which the tariff
// step prints: schedule and lanes registered for the next epoch, the epoch
// advanced so the lanes are live, and only then each class retuned (retuneClass
// requires statutoryTotalBps == the live lane total, RETUNE_STATUTORY_MISMATCH).
// tests/contract/setup-order.test.mjs replays this list on the contracts.
//
//   node tooling/deploy/preprod-ceremony.mjs --step council|tariff|ebt|ld \
//        --inputs preprod-inputs.json --i-have-garretts-go-ahead
//
// Devnet dry run of this same entry (local devnet only; never with the
// go-ahead flag): the same pass check, input guards and deploy suite, paid by
// the devnet genesis wallet, recorded under build/devnet/:
//   node tooling/deploy/preprod-ceremony.mjs --devnet-dry-run --make-inputs <file>
//   node tooling/deploy/preprod-ceremony.mjs --devnet-dry-run --step council|tariff|ebt|sd2-node|ld --inputs <file>
// (sd2-node: G9, the node itself rejects a raw call to a circuit whose key is
// not inserted yet; dry run only, see sd2-node-check.mjs)
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as RT from '@midnight-ntwrk/compact-runtime';
import { ROOT } from './network.mjs';
import { suiteManifest, manifestDiff } from './deploy-suite.mjs';
import { isDevnetCouncilPoint } from '../council/council-keys-guard.mjs';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { readSeedFile } from '../wallet/wallet-lib.mjs';
import { defaultStateFile } from '../wallet/wallet-state.mjs';
import { privateStatePassword } from '../wallet/private-state-password.mjs';
import { G16_SETUP } from '../devnet/setup-order.mjs';

export { G16_SETUP };

const PASSES = path.join(ROOT, 'docs', 'devnet-passes');
export const STEPS = ['council', 'tariff', 'ebt', 'ld'];
// Dry run only: SD-2 at the node (G9), after ebt (its control call needs the finalized EBT).
export const DRY_STEPS = ['council', 'tariff', 'ebt', 'sd2-node', 'ld'];

/** The newest passing devnet record whose manifest equals the current one, or the reasons none qualifies. */
export function qualifyingPass(/** @type {any} */ current, dir = PASSES) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('-pass.json')).sort().reverse() : [];
  const reasons = [];
  for (const f of files) {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (rec.result !== 'pass' || !rec.gitClean || rec.network !== 'undeployed') { reasons.push(`${f}: not a clean devnet pass`); continue; }
    const diff = manifestDiff(rec.manifest, current);
    if (diff.length) { reasons.push(`${f}: differs in ${diff.join(', ')}`); continue; }
    return { ok: true, file: f, record: rec };
  }
  return { ok: false, reasons: reasons.length ? reasons : ['no passing devnet record'] };
}

/** Jubjub public keys the devnet derives from public labels (never allowed off-devnet). */
export function devnetJubjubKeys() {
  const labels = ['tariff validator', 'schedule operator', 'ebt owner', 'meter authority', 'escrow attestor', 'ld member'];
  return labels.map((l) => {
    const d = createHash('sha256').update(`pollpower wi16 devnet ${l} (test key, not a secret)`).digest();
    const sk = RT.convertNumericToJubjubScalar(d.reduce((a, x) => (a << 8n) | BigInt(x), 0n));
    return RT.jubjubSchnorrVerifyingKey(sk);
  });
}

const point = (/** @type {any} */ p, /** @type {string} */ name) => {
  if (!p || !/^[0-9]{1,78}$/.test(String(p.x)) || !/^[0-9]{1,78}$/.test(String(p.y))) throw new Error(`${name} must be { x, y } decimal`);
  return { x: BigInt(p.x), y: BigInt(p.y) };
};
const hex32 = (/** @type {any} */ h, /** @type {string} */ name) => {
  if (!/^[0-9a-fA-F]{64}$/.test(String(h))) throw new Error(`${name} must be 32-byte hex`);
  return String(h).toLowerCase();
};

/**
 * Parses and checks the Preprod inputs file (public values only).
 * { council: { points: [{x,y}] (secp256k1, decimal or 0x-hex), threshold },
 *   tariff: { governanceRootHex, refRateFiatPerKwh, validatorPk: {x,y} },
 *   ebt: { ownerPk, meterAuthorityPk, escrowAttestorPk, operationsRecipientHex, daoRecipientHex } }
 */
export function parseInputs(/** @type {any} */ raw) {
  const big = (/** @type {any} */ v, /** @type {string} */ n) => { if (!/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(String(v))) throw new Error(`${n} must be an integer`); return BigInt(v); };
  const council = {
    points: (raw.council?.points ?? []).map((/** @type {any} */ p, /** @type {number} */ i) => ({ x: big(p.x, `council.points[${i}].x`), y: big(p.y, `council.points[${i}].y`), identity: false })),
    threshold: big(raw.council?.threshold, 'council.threshold'),
  };
  const tariff = {
    governanceRoot: Uint8Array.from(Buffer.from(hex32(raw.tariff?.governanceRootHex, 'tariff.governanceRootHex'), 'hex')),
    refRateFiatPerKwh: big(raw.tariff?.refRateFiatPerKwh, 'tariff.refRateFiatPerKwh'),
    validatorPk: point(raw.tariff?.validatorPk, 'tariff.validatorPk'),
  };
  const ebt = {
    ownerPk: point(raw.ebt?.ownerPk, 'ebt.ownerPk'), meterAuthorityPk: point(raw.ebt?.meterAuthorityPk, 'ebt.meterAuthorityPk'),
    escrowAttestorPk: point(raw.ebt?.escrowAttestorPk, 'ebt.escrowAttestorPk'),
    operationsRecipient: hex32(raw.ebt?.operationsRecipientHex, 'ebt.operationsRecipientHex'), daoRecipient: hex32(raw.ebt?.daoRecipientHex, 'ebt.daoRecipientHex'),
  };
  // Hard blocks: devnet test keys never reach Preprod.
  if (council.points.some(isDevnetCouncilPoint)) throw new Error('council includes a devnet test key (x starts 0xDE7E)');
  const dev = devnetJubjubKeys();
  for (const [name, pk] of [['tariff.validatorPk', tariff.validatorPk], ['ebt.ownerPk', ebt.ownerPk], ['ebt.meterAuthorityPk', ebt.meterAuthorityPk], ['ebt.escrowAttestorPk', ebt.escrowAttestorPk]]) {
    if (dev.some((d) => d.x === /** @type {any} */ (pk).x && d.y === /** @type {any} */ (pk).y)) throw new Error(`${name} is a devnet test key`);
  }
  return { council, tariff, ebt };
}

/**
 * The deploy wallet seed: PREPROD_DEPLOY_WALLET_SEED_FILE (preferred; checked
 * by readSeedFile: outside any repo, owner-only) or PREPROD_DEPLOY_WALLET_SEED.
 * Never both; never echoed.
 */
export function deployWalletSeed(/** @type {Record<string, string | undefined>} */ env = process.env) {
  const file = env.PREPROD_DEPLOY_WALLET_SEED_FILE, raw = env.PREPROD_DEPLOY_WALLET_SEED;
  if (file && raw) throw new Error('set PREPROD_DEPLOY_WALLET_SEED_FILE or PREPROD_DEPLOY_WALLET_SEED, not both');
  if (file) return readSeedFile(file);
  if (raw) { if (!/^[0-9a-fA-F]{64}$/.test(raw.trim())) throw new Error('PREPROD_DEPLOY_WALLET_SEED must be 64 hex'); return raw.trim().toLowerCase(); }
  throw new Error('PREPROD_DEPLOY_WALLET_SEED_FILE (or PREPROD_DEPLOY_WALLET_SEED) is required');
}

/**
 * The deploy wallet's persistent state file (G3b): PREPROD_DEPLOY_WALLET_STATE_FILE,
 * else next to the seed file (<seed name>.wallet-state). Encrypted with a key
 * derived from the seed, owner-only, outside every repo (tooling/wallet/wallet-state.mjs).
 */
export function walletStateFile(/** @type {Record<string, string | undefined>} */ env = process.env) {
  if (env.PREPROD_DEPLOY_WALLET_STATE_FILE) return path.resolve(env.PREPROD_DEPLOY_WALLET_STATE_FILE);
  if (env.PREPROD_DEPLOY_WALLET_SEED_FILE) return defaultStateFile(env.PREPROD_DEPLOY_WALLET_SEED_FILE);
  throw new Error('PREPROD_DEPLOY_WALLET_STATE_FILE is required when the seed does not come from a file');
}

/**
 * Dry-run inputs: fresh random keys in the Preprod input shape (never the
 * devnet's marked or label-derived keys, so the same guards apply). The
 * throwaway secrets are returned for the between-step rehearsal; devnet only.
 */
export function dryRunInputs() {
  const big = (/** @type {Uint8Array} */ b) => b.reduce((a, x) => (a << 8n) | BigInt(x), 0n);
  const council = [0, 1, 2].map(() => {
    const sk = secp256k1.utils.randomSecretKey();
    const raw = secp256k1.getPublicKey(sk, false);
    return { sk: Buffer.from(sk).toString('hex'), point: { x: String(big(raw.slice(1, 33))), y: String(big(raw.slice(33, 65))) } };
  });
  const jub = () => { const sk = RT.jubjubSampleScalar(); const pk = RT.jubjubSchnorrVerifyingKey(sk); return { sk: String(sk), pk: { x: String(pk.x), y: String(pk.y) } }; };
  const [validator, owner, meter, escrow] = [jub(), jub(), jub(), jub()];
  const rnd = () => Buffer.from(secp256k1.utils.randomSecretKey()).toString('hex');
  return {
    inputs: {
      council: { points: council.map((c) => c.point), threshold: '2' },
      tariff: { governanceRootHex: rnd(), refRateFiatPerKwh: '100', validatorPk: validator.pk },
      ebt: { ownerPk: owner.pk, meterAuthorityPk: meter.pk, escrowAttestorPk: escrow.pk, operationsRecipientHex: rnd(), daoRecipientHex: rnd() },
    },
    secrets: { note: 'DEVNET DRY RUN ONLY: throwaway keys, never used anywhere else', council: council.map((c) => c.sk), validator: validator.sk, owner: owner.sk, meterAuthority: meter.sk, escrowAttestor: escrow.sk },
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (/** @type {string} */ k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const dry = argv.includes('--devnet-dry-run');
  if (dry && argv.includes('--i-have-garretts-go-ahead')) throw new Error('refusing: --devnet-dry-run or --i-have-garretts-go-ahead, not both');
  if (dry && arg('--make-inputs')) {
    const out = path.resolve(String(arg('--make-inputs')));
    if (fs.existsSync(out)) throw new Error(`refusing: ${out} exists`);
    const d = dryRunInputs();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(d.inputs, null, 2));
    fs.writeFileSync(out.replace(/[.]json$/, '') + '.secrets.json', JSON.stringify(d.secrets, null, 2), { mode: 0o600 });
    console.log(`[dry-run] inputs ${out} (+ throwaway secrets next to it)`);
    process.exit(0);
  }
  if (!dry && !argv.includes('--i-have-garretts-go-ahead')) throw new Error('refusing: the Preprod deploy is a manual ceremony; pass --i-have-garretts-go-ahead');
  const step = arg('--step');
  const allowed = dry ? DRY_STEPS : STEPS;
  if (!step || !allowed.includes(step)) throw new Error(`--step must be one of ${allowed.join(', ')}`);
  const { loadNetworkConfig, describeNetwork } = await import('../midnight-network.mjs');
  const net = loadNetworkConfig();
  if (dry && net.networkId !== 'undeployed') throw new Error(`refusing: the dry run is local devnet only (undeployed), not ${net.networkId}`);
  if (!dry && net.networkId !== 'preprod') throw new Error(`refusing: network is ${net.networkId}, not preprod`);
  // Checked before anything else opens (never printed).
  const psPassword = privateStatePassword(process.env, dry ? { devnetDefault: 'Local-Devnet-Only-1' } : {});
  const q = qualifyingPass(suiteManifest());
  if (!q.ok) throw new Error(`refusing: no passing fresh devnet record matches these builds and this deploy code:\n  ${q.reasons.join('\n  ')}`);
  const inputs = parseInputs(JSON.parse(fs.readFileSync(String(arg('--inputs')), 'utf8')));
  const { openNetwork } = await import('./network.mjs');
  const suite = await import('./deploy-suite.mjs');
  const tag = dry ? '[dry-run]' : '[preprod]';
  console.log(`${tag} ${describeNetwork(net)}; step ${step}; builds match devnet pass ${q.file}`);
  const recFile = dry
    ? `${path.resolve(String(arg('--inputs'))).replace(/[.]json$/, '')}.record.json`   // next to the dry run's inputs
    : path.join(ROOT, 'build', 'preprod', 'ceremony-record.json');
  const rec = fs.existsSync(recFile) ? JSON.parse(fs.readFileSync(recFile, 'utf8')) : { devnetPass: q.file };
  const save = () => { fs.mkdirSync(path.dirname(recFile), { recursive: true }); fs.writeFileSync(recFile, JSON.stringify(rec, null, 2)); };
  // G3b: the deploy wallet resumes from its encrypted state file, so only the
  // first start ever syncs from genesis. The dry run does the same with the
  // devnet genesis wallet when given --wallet-state <file> (outside the repo).
  const { openPersistentWallet, closeWalletQuietly } = await import('../wallet/wallet-state.mjs');
  let wallet;
  if (dry) {
    const dw = await import('../devnet/devnet-wallet.mjs');
    if (arg('--wallet-state')) {
      wallet = await openPersistentWallet({ seedHex: dw.DEV_GENESIS_SEED, net, stateFile: String(arg('--wallet-state')) });
      await dw.ensureSpendableDust(wallet);
    } else {
      wallet = await dw.devnetMasterWallet(net);
    }
  } else {
    wallet = await openPersistentWallet({ seedHex: deployWalletSeed(), net, stateFile: walletStateFile() });
  }
  // Keep the wallet state however the step ends (a failed step resumes from
  // it). A failed save is a warning: it never replaces the step's own result.
  const keepState = () => closeWalletQuietly(wallet, { tag });
  const dn = await openNetwork({ net, ctx: wallet, storeName: dry ? 'pp-ceremony-dryrun' : 'pp-preprod-deploy',
    password: psPassword });   // Preprod: MIDNIGHT_PRIVATE_STATE_PASSWORD_FILE (owner-only); dry run: the devnet stack's local-only default
  if (rec.council) dn.bind(rec.council, 'multisig-v8');
  if (rec.tr) dn.bind(rec.tr, 'tariff-registry-v1');
  if (rec.ebt) dn.bind(rec.ebt, 'ebt-v8');
  const ctx = { dn, rec, save };
  // Witnesses are never executed by deploy/finalize; the compiled contract only needs their shape.
  const noop = (/** @type {any} */ c) => [c.privateState, undefined];
  try {
    if (step === 'council') await suite.deployCouncil(ctx, inputs.council);
    if (step === 'tariff') await suite.deployTariffRegistry(ctx, { ...inputs.tariff, witnesses: { charter_membership_proof: noop, witness_divmod: noop, action_log_path_bits: noop } });
    if (step === 'ebt') await suite.deployEbt(ctx, inputs.ebt);
    if (step === 'ld') await suite.deployLd(ctx, { witnesses: { witness_divmod: noop } });
    if (step === 'sd2-node') {
      const { sd2AtNode } = await import('./sd2-node-check.mjs');
      await sd2AtNode({ dn, rec, save, ebtInputs: inputs.ebt });
      console.log(`${tag} sd2-node: the node rejected the raw call; state unchanged; record ${recFile}`);
    } else {
      console.log(`${tag} ${step} deployed and finalized; record ${recFile}`);
      if (step === 'tariff') {
        console.log(`${tag} G16 setup order (after the deploys; a class is retuned only once its lanes are live):`);
        G16_SETUP.forEach((s, i) => console.log(`${tag}   ${i + 1}. ${s.what} (${s.who})`));
      }
    }
  } finally {
    await keepState();
  }
  process.exit(0);
}

if (process.argv[1]?.endsWith('preprod-ceremony.mjs')) {
  main().catch((e) => { console.error(`[preprod] ${String(e?.message ?? e)}`); process.exit(1); });
}
