// @ts-check
// G16 steps that need no ring approval, and the status of every step. The
// order is G16_SETUP (tooling/devnet/setup-order.mjs); the council steps go
// through tooling/council/council-approve.mjs (tr-charter, tr-schedule,
// tr-lane, tr-advance).
//
//   status      read-only: every G16_SETUP step, done / NEXT / waiting (indexer only)
//   bootstrap   TR bootstrapActionLog(24)                          no key
//   retune      TR retuneClass (statutory share = the live lane total) operator key
//   ebt-mirror  EBT syncRegistryRoot + mirror schedule/lanes/class  no key
//   k5-swap     EBT execOwnerOp(1) = setMeterAuthority              owner key (K4)
//
// After G16 (per producer; not a G16_SETUP step):
//   attest-producer  EBT attestProducerOwnership --producer <file>  owner key (K4)
//      file: { producerKeyHex, meterKeyHashHex, reasonCode, evidenceHashHex }
//   (chip registration and the KES rate are council actions: council-approve
//    --action ebt-chip / ebt-kes-rate)
//
//   node tooling/g16/g16-step.mjs <step> --g16 <params.json> --inputs <inputs.json> [--record <ceremony record>]
//        [--key <file> (passphrase in G16_KEY_PASSPHRASE) | --dry-keys <file>]
//        (--i-have-garretts-go-ahead | --devnet-dry-run [--wallet-state <file>])
//   node tooling/g16/g16-step.mjs --devnet-dry-run --make-dry-params <dir> --inputs <dry-run inputs.json>
//
// Every step re-reads the chain, plans with tooling/g16/g16-lib.mjs, refuses
// anything out of order, does nothing if the chain already has it, and reads
// the result back. Preprod transactions need --i-have-garretts-go-ahead.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as RT from '@midnight-ntwrk/compact-runtime';
import { ROOT, loadModule } from '../deploy/network.mjs';
import { reader } from '../council/council-approve.mjs';
import { planBootstrap, planRetune, planEbtMirror, planK5Swap, g16Rows } from './g16-lib.mjs';
import { loadG16, trWitnesses, signer } from './g16-context.mjs';
import { parseProducer, planAttestProducer } from './post-g16-lib.mjs';
import { ActionLogTree } from '../../tests/contract/settle-world.mjs';
import { bytesToHex, hexToBytes } from '../bytes.mjs';
import { privateStatePassword } from '../wallet/private-state-password.mjs';

const STEPS = ['status', 'bootstrap', 'retune', 'ebt-mirror', 'k5-swap', 'attest-producer'];
const KEY_ROLE = /** @type {Record<string, string>} */ ({ retune: 'operator', 'k5-swap': 'owner', 'attest-producer': 'owner' });
const nowSec = () => BigInt(Math.floor(Date.now() / 1000) - 120);   // safely not ahead of block time, well inside TIME_SKEW

/** The JS action-log tree and entries, from a TR ledger. */
export function actionLogOf(/** @type {any} */ trL) {
  const tree = new ActionLogTree(), entries = [];
  for (let i = 0n; i < BigInt(trL._actionSeq); i++) { const e = trL._actionLog.lookup(i); entries.push(e); tree.append(e.payloadHash); }
  return { tree, entries };
}

/** Read-only: every G16_SETUP step's state, in order. */
export async function g16Status(/** @type {any} */ rd, /** @type {any} */ rec, /** @type {any} */ g) {
  const trP = (await loadModule('tariff-registry-v1')).pureCircuits;
  const trL = await rd.ledger('tariff-registry-v1', rec.tr);
  const eL = await rd.ledger('ebt-v8', rec.ebt);
  return g16Rows({ trP, tr: hexToBytes(rec.tr), trL, eL, g, t: nowSec(), actionLog: actionLogOf(trL) });
}

/** Dry run only: G16 params + throwaway keys for a dry-run deployment (devnet). */
export function makeDryParams(/** @type {string} */ dir, /** @type {any} */ dryInputs, /** @type {any} */ drySecrets) {
  const rnd = () => bytesToHex(RT.convertBigintToBytes(32, RT.jubjubSampleScalar()));
  const jub = () => { const sk = RT.jubjubSampleScalar(); const pk = RT.jubjubSchnorrVerifyingKey(sk); return { sk: String(sk), pk: { x: String(pk.x), y: String(pk.y) } }; };
  const operator = jub(), meter = jub();
  const nodes = [rnd(), rnd()];
  const statutory = rnd();
  const params = {
    note: 'DEVNET DRY RUN ONLY',
    charter: { nodeIds: nodes },
    refRateFiatPerKwh: String(dryInputs.tariff.refRateFiatPerKwh),
    schedule: { nodeId: nodes[1], scheduleHashHex: rnd(), operatorPk: operator.pk },
    class: { classPathHex: rnd(), rateFiatPerKwh: String(dryInputs.tariff.refRateFiatPerKwh),
      split: { producerShareBps: '5700', ldShareBps: '1000', opsShareBps: '2000', daoShareBps: '500', operatorMarginBps: '500', statutoryTotalBps: '300' } },
    statutoryAccounts: [statutory],
    lanes: [{ laneKindByte: '1', leviedByHex: rnd(), bpsShare: '300', remitAddressHex: statutory, basis: '0', applicabilityHashHex: rnd(), statuteRefHashHex: rnd(), remittanceMode: '1' }],
    meterAuthority: { newPk: meter.pk },
  };
  const keys = { note: 'DEVNET DRY RUN ONLY: throwaway keys, never used anywhere else', validator: drySecrets.validator, owner: drySecrets.owner, operator: operator.sk, meterAuthority: meter.sk };
  fs.mkdirSync(dir, { recursive: true });
  const pf = path.join(dir, 'g16-params.json'), kf = path.join(dir, 'g16-dry-keys.json');
  fs.writeFileSync(pf, JSON.stringify(params, null, 2), { flag: 'wx' });
  fs.writeFileSync(kf, JSON.stringify(keys, null, 2), { flag: 'wx', mode: 0o600 });
  return { params: pf, keys: kf };
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (/** @type {string} */ k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const has = (/** @type {string} */ k) => argv.includes(k);
  const dry = has('--devnet-dry-run');
  if (dry && has('--i-have-garretts-go-ahead')) throw new Error('refusing: --devnet-dry-run or --i-have-garretts-go-ahead, not both');
  const inputsFile = String(arg('--inputs') ?? '');
  if (!inputsFile) throw new Error('--inputs <inputs.json> is required (K3 and the record next to dry-run inputs)');
  const inputs = JSON.parse(fs.readFileSync(inputsFile, 'utf8'));
  if (arg('--make-dry-params')) {
    if (!dry) throw new Error('--make-dry-params is for the devnet dry run only');
    const secrets = JSON.parse(fs.readFileSync(inputsFile.replace(/[.]json$/, '') + '.secrets.json', 'utf8'));
    const r = makeDryParams(path.resolve(String(arg('--make-dry-params'))), inputs, secrets);
    console.log(`[g16:dry-run] params ${r.params}\n[g16:dry-run] throwaway keys ${r.keys}`);
    return;
  }
  const step = argv[0];
  if (!STEPS.includes(step)) throw new Error(`usage: g16-step.mjs ${STEPS.join('|')} ... (see the header)`);
  const { loadNetworkConfig, describeNetwork } = await import('../midnight-network.mjs');
  const net = loadNetworkConfig();
  if (dry && net.networkId !== 'undeployed') throw new Error(`refusing: the dry run is local devnet only, not ${net.networkId}`);
  if (!dry && net.networkId !== 'preprod') throw new Error(`refusing: network is ${net.networkId}, not preprod`);
  const tag = dry ? '[g16:dry-run]' : '[g16:preprod]';
  const recFile = path.resolve(String(arg('--record') ?? (dry ? `${path.resolve(inputsFile).replace(/[.]json$/, '')}.record.json` : path.join(ROOT, 'build', 'preprod', 'ceremony-record.json'))));
  const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
  for (const k of ['council', 'tr', 'ebt']) if (!rec[k] || !rec[`${k}Final`]) throw new Error(`record ${recFile}: ${k} is not deployed and finalized`);
  const g = loadG16(String(arg('--g16') ?? ''), inputs);
  const rd = reader(net);
  console.log(`${tag} ${describeNetwork(net)}; record ${recFile}`);

  if (step === 'status') {
    for (const r of await g16Status(rd, rec, g)) console.log(`${tag} ${r.id.padEnd(11)} ${r.state}\n${' '.repeat(tag.length + 13)}(${r.how}; ${r.who})`);
    return;
  }
  if (!dry && !has('--i-have-garretts-go-ahead')) throw new Error('refusing: a Preprod transaction; pass --i-have-garretts-go-ahead');

  const trMod = await loadModule('tariff-registry-v1');
  const ebtMod = await loadModule('ebt-v8');
  const tr = hexToBytes(rec.tr), ebt = hexToBytes(rec.ebt), t = nowSec();
  const trL = await rd.ledger('tariff-registry-v1', rec.tr);
  const eL = await rd.ledger('ebt-v8', rec.ebt);
  // Plan before opening the wallet: refusals and "already done" cost nothing.
  /** @type {{ build: string, address: string, circuit: string, args: any[] }[]} */
  let calls = [];
  const role = KEY_ROLE[step];
  const keys = role ? signer({ role, dry, keyFile: arg('--key'), dryKeys: arg('--dry-keys') }) : null;
  if (step === 'bootstrap') {
    const p = planBootstrap(trL);
    if (!p.done) calls = [{ build: 'tariff-registry-v1', address: rec.tr, circuit: /** @type {string} */ (p.circuit), args: /** @type {any[]} */ (p.args) }];
    else console.log(`${tag} ${p.done}`);
  } else if (step === 'retune') {
    const p = planRetune(trMod.pureCircuits, tr, trL, g, t);   // includes the statutory = live lane total pre-check
    if (p.done) console.log(`${tag} ${p.done}`);
    else {
      p.args[5] = /** @type {any} */ (keys).sign(p.signerMessage);
      calls = [{ build: 'tariff-registry-v1', address: rec.tr, circuit: p.circuit, args: p.args }];
    }
  } else if (step === 'ebt-mirror') {
    const { tree, entries } = actionLogOf(trL);
    calls = planEbtMirror(trL, eL, g, tree, entries).map((c) => ({ build: 'ebt-v8', address: rec.ebt, ...c }));
    if (!calls.length) console.log(`${tag} EBT mirrors are current`);
  } else if (step === 'attest-producer') {
    if (!arg('--producer')) throw new Error('--producer <file> is required ({ producerKeyHex, meterKeyHashHex, reasonCode, evidenceHashHex })');
    const p = planAttestProducer(eL, parseProducer(JSON.parse(fs.readFileSync(String(arg('--producer')), 'utf8'))), t);
    if (p.done) console.log(`${tag} ${p.done}`);
    else calls = [{ build: 'ebt-v8', address: rec.ebt, circuit: /** @type {string} */ (p.circuit), args: [.../** @type {any[]} */ (p.args), /** @type {any} */ (keys).signOwner(ebtMod, p.circuit, p.args, ebt, p.nonce)] }];
  } else if (step === 'k5-swap') {
    const p = planK5Swap(eL, g);
    if (p.done) console.log(`${tag} ${p.done}`);
    else calls = [{ build: 'ebt-v8', address: rec.ebt, circuit: /** @type {string} */ (p.circuit), args: [.../** @type {any[]} */ (p.args), /** @type {any} */ (keys).signOwner(ebtMod, p.circuit, p.args, ebt, p.nonce)] }];
  }
  if (!calls.length) return;
  for (const c of calls) console.log(`${tag} will call ${c.build === 'ebt-v8' ? 'EBT' : 'TR'} ${c.circuit}`);

  const psPassword = privateStatePassword(process.env, dry ? { devnetDefault: 'Local-Devnet-Only-1' } : {});   // never printed
  const { openPersistentWallet } = await import('../wallet/wallet-state.mjs');
  const { openNetwork, join } = await import('../deploy/network.mjs');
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
    const { deployWalletSeed, walletStateFile } = await import('../deploy/preprod-ceremony.mjs');
    wallet = await openPersistentWallet({ seedHex: deployWalletSeed(), net, stateFile: walletStateFile() });
  }
  try {
    const dn = await openNetwork({ net, ctx: wallet, storeName: dry ? 'pp-g16-dryrun' : 'pp-preprod-g16', password: psPassword });
    dn.bind(rec.council, 'multisig-v8');
    dn.bind(rec.tr, 'tariff-registry-v1');
    dn.bind(rec.ebt, 'ebt-v8');
    for (const c of calls) {
      const h = await join(dn, c.build, c.address, c.build === 'tariff-registry-v1' ? trWitnesses(g) : null);
      const t0 = Date.now();
      await h.callTx[c.circuit](...c.args);
      console.log(`${tag} ${c.circuit} landed in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    }
  } finally {
    if ('close' in wallet) { await wallet.close(); console.log(`${tag} wallet state saved`); }
  }
  // Read back: the step must now report done (the indexer can lag a block).
  if (step === 'attest-producer') {
    const prod = parseProducer(JSON.parse(fs.readFileSync(String(arg('--producer')), 'utf8')));
    let d;
    for (let i = 0; i < 20 && !d; i++) {
      d = planAttestProducer(await rd.ledger('ebt-v8', rec.ebt), prod, t).done;
      if (!d) await new Promise((r) => setTimeout(r, 6000));
    }
    console.log(`${tag} attest-producer: ${d ?? 'NOT attested'}`);
    if (!d) throw new Error('attest-producer does not read back as done');
    return;
  }
  let row;
  for (let i = 0; i < 20; i++) {
    row = (await g16Status(rd, rec, g)).find((r) => r.id === step);
    if (row?.state.startsWith('done')) break;
    await new Promise((r) => setTimeout(r, 6000));
  }
  console.log(`${tag} ${step}: ${row?.state}`);
  if (!row?.state.startsWith('done')) throw new Error(`${step} does not read back as done`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then(() => process.exit(0), (e) => { console.error(`[g16] ${String(e?.message ?? e)}`); process.exit(1); });
}
