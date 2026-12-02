// @ts-check
// DEVNET DRY RUN ONLY: after G16, one settle on the set-up suite, to show the
// setup pays. Not a G16 step and not a ceremony tool. The per-producer steps it
// needs have real tools since 2026-12-01 (g16-step attest-producer;
// council-approve --action ebt-chip); this script does them inline with the dry
// run's throwaway keys so the dry run stays one command:
//   1. attestProducerOwnership   (owner K4, dry key)
//   2. registerChip              (council 2-of-3 with the dry-run council keys;
//                                 bound to the G16 schedule and class)
//   3. settle                    (HAT countersigned by the NEW meter-authority
//                                 key from the K5 swap; split planned from EBT's
//                                 live mirrors as pp-settle-service does)
// and checks the settle landed and its statutory lane slice is the lane's bps.
//
//   node tooling/g16/g16-dry-settle.mjs --devnet-dry-run --inputs <dry inputs.json> --g16 <g16-params.json> --dry-keys <g16-dry-keys.json>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadModule } from '../deploy/network.mjs';
import crypto from 'node:crypto';
import { reader } from '../council/council-approve.mjs';
import { checkRingResult, slotsFromLedger } from '../council/council-approval-lib.mjs';
import { drySign } from '../council/dry-ring-sign.mjs';
import { loadG16, signer } from './g16-context.mjs';
import { planSettle } from '../settle/settle-plan.mjs';
import { submitSettleWithRetry } from '../settle/submit-settle.mjs';
import { hexToBytes, bytesToHex } from '../bytes.mjs';
import { runtimePersistentHash } from '../../tests/parity/harness.mjs';
import { newChipKey, chipHwId, signSettle, sessionFrom16 } from '../../tests/contract/hat-signer.mjs';

const nowSec = () => BigInt(Math.floor(Date.now() / 1000) - 120);

async function main() {
  const argv = process.argv.slice(2);
  const arg = (/** @type {string} */ k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  if (!argv.includes('--devnet-dry-run')) throw new Error('refusing: g16-dry-settle is for the devnet dry run only (--devnet-dry-run)');
  const { loadNetworkConfig, describeNetwork } = await import('../midnight-network.mjs');
  const net = loadNetworkConfig();
  if (net.networkId !== 'undeployed') throw new Error(`refusing: the dry run is local devnet only, not ${net.networkId}`);
  const inputsFile = path.resolve(String(arg('--inputs')));
  const inputs = JSON.parse(fs.readFileSync(inputsFile, 'utf8'));
  const secrets = JSON.parse(fs.readFileSync(inputsFile.replace(/[.]json$/, '') + '.secrets.json', 'utf8'));
  if (!/DEVNET DRY RUN ONLY/.test(String(secrets.note))) throw new Error('not a dry-run secrets file');
  const rec = JSON.parse(fs.readFileSync(inputsFile.replace(/[.]json$/, '') + '.record.json', 'utf8'));
  const g = loadG16(String(arg('--g16')), inputs);
  const dryKeys = String(arg('--dry-keys'));
  const keys = JSON.parse(fs.readFileSync(dryKeys, 'utf8'));
  if (!/DEVNET DRY RUN ONLY/.test(String(keys.note))) throw new Error('not a dry-run key file');
  const owner = signer({ role: 'owner', dry: true, dryKeys });
  const tag = '[g16:dry-settle]';
  console.log(`${tag} ${describeNetwork(net)}`);

  const rd = reader(net);
  const ebtMod = await loadModule('ebt-v8');
  const ms = await loadModule('multisig-v8');
  const P = ebtMod.pureCircuits;
  const self = hexToBytes(rec.ebt);
  const trL0 = await rd.ledger('tariff-registry-v1', rec.tr);
  const sid = trL0._activeScheduleByNode.lookup(g.schedule.nodeId);

  const dw = await import('../devnet/devnet-wallet.mjs');
  const { openNetwork, join } = await import('../deploy/network.mjs');
  const wallet = await dw.devnetMasterWallet(net);
  try {
    const dn = await openNetwork({ net, ctx: wallet, storeName: 'pp-g16-dryrun', password: 'Local-Devnet-Only-1' });
    dn.bind(rec.council, 'multisig-v8');
    dn.bind(rec.tr, 'tariff-registry-v1');
    dn.bind(rec.ebt, 'ebt-v8');
    const ebt = await join(dn, 'ebt-v8', rec.ebt);
    const council = await join(dn, 'multisig-v8', rec.council);
    const waitFor = async (/** @type {string} */ what, /** @type {() => Promise<boolean>} */ f) => {
      for (let i = 0; i < 40; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 6000)); }
      throw new Error(`timed out waiting for ${what}`);
    };
    const eL = () => rd.ledger('ebt-v8', rec.ebt);

    // 1. Producer attested by the owner.
    const producer = { key: new Uint8Array(32).fill(0x63), meter: new Uint8Array(32).fill(0x65), payout: new Uint8Array(32).fill(0x64) };
    const attKey = runtimePersistentHash([producer.key, producer.meter]);
    if (!(await eL()).producerAttestations.member(attKey)) {
      const args = [attKey, producer.key, producer.meter, 1n, new Uint8Array(32).fill(0x53), nowSec()];
      const L = await eL();
      await ebt.callTx.attestProducerOwnership(...args, owner.signOwner(ebtMod, 'attestProducerOwnership', args, self, BigInt(L._ownerNonce)));
      console.log(`${tag} producer attested (owner key)`);
    }

    // 2. A chip bound to the G16 schedule and class, by 2-of-3 council approval.
    const chip = newChipKey();
    const t = nowSec();
    const h = P.councilChipHash(self, 1n, chip.pk, chipHwId(chip), producer.meter, producer.key, { bytes: producer.payout }, sid, g.klass.classPath, t);
    const msL = await rd.ledger('multisig-v8', rec.council);
    const digest = bytesToHex(ms.pureCircuits.approvalDigest(hexToBytes(rec.council), h, BigInt(msL._epoch)));
    const p = { network: 'undeployed', digest };
    const slots = slotsFromLedger(msL);
    for (const slot of [0, 1]) {
      const check = checkRingResult({ result: drySign(secrets, slot, p), digestHex: digest, slots, claimedSlot: slot });
      await council.callTx.approve(h, BigInt(check.slot), { r: check.r, s: check.s });
    }
    await ebt.callTx.registerChip(chip.pk, chipHwId(chip), producer.meter, producer.key, { bytes: producer.payout }, sid, g.klass.classPath, t);
    await waitFor('the chip in the indexer', async () => (await eL())._chips.member(chip.pk));
    console.log(`${tag} chip registered to the G16 schedule and class (council 2 of 3)`);

    // 3. Settle with the K5 meter-authority key; the lane must be paid.
    const amount = 10_000n;
    const f = { sessionID: sessionFrom16(crypto.randomBytes(16)), amount,
      producerKey: producer.key, producerAddr: { bytes: producer.payout }, meterKeyHash: producer.meter, chipHwId: chipHwId(chip),
      chipSessionUwh: amount * 1000n + 7n, chipUptimeMs: 3_600_000n, chipNonce: BigInt(Date.now()) };
    const s = signSettle(ebtMod, { addressBytes: self }, f, { chip, hatSk: BigInt(keys.meterAuthority) });
    const before = await eL();
    const { args, split } = planSettle({ ebtModule: ebtMod, ledger: before, registryLedger: await rd.ledger('tariff-registry-v1', rec.tr), fields: f, chip: s, currentTime: nowSec() });
    const want = (amount * g.lanes[0].bpsShare) / 10000n;
    console.log(`${tag} planned split: producer ${split.producer}, ops ${split.ops}, dividend ${split.ld}, dao ${split.dao}, lanes ${split.lanes.join('/')}`);
    if (split.lanes[0] !== want) throw new Error(`the plan does not pay the statutory lane ${want} (got ${split.lanes[0]})`);
    const t0 = Date.now();
    await submitSettleWithRetry({ args, submit: (/** @type {any[]} */ a) => ebt.callTx.settle(...a), alreadySettled: async () => (await eL())._settledSessions.member(f.sessionID) });
    await waitFor('the settle in the indexer', async () => (await eL())._settledSessions.member(f.sessionID));
    const after = await eL();
    const grew = BigInt(after._totalSupply) - BigInt(before._totalSupply);
    console.log(`${tag} settle landed in ${((Date.now() - t0) / 1000).toFixed(0)}s; lane paid ${split.lanes[0]} EBT to ${bytesToHex(g.lanes[0].remitAddress).slice(0, 16)}… (remit mode ${g.lanes[0].remittanceMode}); supply +${grew}`);
    if (grew !== amount) throw new Error(`supply grew by ${grew}, expected ${amount} (a mode-1 lane is minted on chain)`);
    const out = { at: new Date().toISOString(), amount: String(amount), split: Object.fromEntries(Object.entries(split).map(([k, v]) => [k, Array.isArray(v) ? v.map(String) : String(v)])), sessionID: bytesToHex(f.sessionID) };
    fs.writeFileSync(inputsFile.replace(/[.]json$/, '') + '.g16-settle.json', JSON.stringify(out, null, 2));
  } finally {
    if ('close' in wallet) await wallet.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then(() => process.exit(0), (e) => { console.error(`[g16:dry-settle] ${String(e?.message ?? e)}`); process.exit(1); });
}
