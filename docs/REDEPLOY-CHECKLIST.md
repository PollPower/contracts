# Redeploy checklist (EBT v8 / TariffRegistry v1 review fixes)

The 2026-11-26 Preprod suite (Multisig v8, TariffRegistry v1, EBT v8, Living
Dividend v3) is replaced by a redeploy carrying the internal review fixes on
`fix/ultrareview-ledger9`. The redeploy ceremony itself (devnet pass, deploy,
finalize, council binding, G16 setup) follows the usual runbooks. This list
covers what changes in public, and when.

## Before the redeploy

- [ ] **Devnet gate:** every entry in [`DEVNET-GATE.md`](./DEVNET-GATE.md)
      passes on a devnet pass with the exact builds to be deployed.
- [x] **Deploy weights measured on the landed transactions** (2026-12-01,
      ceremony dry run, `tooling/deploy/block-weight.mjs`; details in
      DEVNET-GATE "DG-6 measurements"). Share of one block, all
      `bytesWritten`, against the 60% single-tx ceiling: Council 50.1%
      (margin 9.9 pts), TariffRegistry 50.4% with `settleView` (9.6 pts),
      EBT 42.8% (17.2 pts), Living Dividend 47.4% (12.6 pts); key inserts
      3.4-5.3% each. Accepted as is (Garrett, 2026-12-01): precedent, the
      Council deploy landed on Preprod at 50.1% on 2026-11-26. Use landed
      measurements: the offline estimator (`measure-deploy-cost-l9.mjs`)
      under-reads by about 10 points.

## G16 post-deploy setup: additions for this build

On top of the existing G16 steps (TR bootstrap, charter root, schedule, lanes,
K5 swap), before the first settle or redemption:

- [ ] **Run the setup in the new order** (2026-12-01): the class retune now
      needs its lanes live (`RETUNE_STATUTORY_MISMATCH`), so the earlier plan
      (retune at step 4, lanes at step 5) is refused at the retune. Order, as
      `tooling/devnet/setup-order.mjs` `G16_SETUP` (printed by
      `preprod-ceremony.mjs` after the tariff step; replayed offline by
      `tests/contract/setup-order.test.mjs` SO-4, the old order refused in SO-5):
      1. TR `bootstrapActionLog(24)` (deploy wallet);
      2. TR `advanceEpoch(1, rate, charter root)` (ring 2-of-3);
      3. TR `registerSchedule`, effective epoch 2 (ring 2-of-3 + validator);
      4. TR `registerLane` per statutory lane, effective epoch 2 (ring 2-of-3 each);
      5. TR `advanceEpoch(2)`: schedule and lanes live (ring 2-of-3; one more
         ring round than the earlier plan, the same advance the next item
         needs anyway);
      6. TR `retuneClass` per class, statutory = the live lane total (operator);
      7. EBT `syncRegistryRoot` + mirror schedule, lanes, class retunes;
      8. EBT K5 swap (owner K4).
      The G16 tools are ported to this branch (2026-12-01) and run in this
      order from `G16_SETUP` itself: `tooling/g16/g16-step.mjs` (status,
      bootstrap, retune, ebt-mirror, k5-swap) and
      `tooling/council/council-approve.mjs` actions `tr-charter`,
      `tr-schedule`, `tr-lane`, `tr-advance` (new: advances to epoch 2 and
      verifies the epoch, the schedule and every lane live). The retune
      refuses before any signature unless the class's statutory share equals
      the live lane total. Steps: `docs/runbooks/g16-setup.md`. Still in the
      old order: the G16 plan in
      `pollpower-ops/contracts/preprod-ceremony-checklist.md` §5a. Reorder it
      before G16 runs.

- [ ] **Confirm `settleView` is installed** on the new TariffRegistry: it is
      in the ceremony registry deploy (not a later insert), so check the
      deployed state's operations include `settleView` with the build's key
      (`checkFinalized` against `build/l9/tariff-registry-v1` does this; record
      the result). Without it every settle fails.
- [ ] **Advance the registry to the schedule's effective epoch** (council
      `advanceEpoch`; step 5 of the order above). Settle now reads the
      registry's live epoch and refuses `SCHEDULE_NOT_LIVE` before it.
- [ ] **Register every chip with its schedule and class** (council):
      `registerChip(..., scheduleId, classPath, currentTime)`, approved as
      `councilChipHash(self, 1, chipPubkey, hwId, meterKeyHash, producerKey,
      producerAddr, scheduleId, classPath, currentTime)`. Settle takes the
      tariff from this binding only. Tools (2026-12-01): first
      `g16-step attest-producer --producer <file>` (owner) for each producer,
      then `council-approve --action ebt-chip --chip <file>` for each chip
      (`docs/runbooks/g16-setup.md`).
- [ ] **Mirror the class with its rate** (`mirrorClassStatutoryTotal`, which
      now also stores `_classRateMirror`) and every live lane, after the
      registry's lanes and retunes are in.
- [ ] ~~**Set the KES redemption rate via the council**~~ **HARD RULE
      (Garrett 2026-12-02): NOT on the 2026-12-02 suite (EBT
      `eebfc9dc...1347`). KES redemption stays OFF; do not run `ebt-kes-rate`.**
      Why: any EBT holder can halt every KES redemption by redeeming 1 base
      unit about once an hour (each redeem moves `_escrowLastRedeemAt`, the
      running total `_escrowRedeemedTotal` never restarts, and once it reaches
      the attested outstanding every KES redeem fails
      `ESCROW_OUTSTANDING_EXCEEDED`). Unset, KES redeem fails
      `KES_RATE_NOT_SET`. `council-approve` refuses it against this EBT
      (`KES_REDEMPTION_OFF`) unless `--override-kes-redemption-off` is passed.
      On the next deployment, only after the attestor-signed redemption
      count/total fix (`docs/STATUS.md`): `setKesRedemptionRate(rate,
      currentTime)`, approved as `councilKesRateHash(self, rate,
      currentTime)`; tool `council-approve --action ebt-kes-rate --rate <n>`.

## Redeploy day: the ceremony

- [ ] **A deploy refused for weight: wait and retry, never re-split.** Each
      deploy transaction takes a large share of one block (most of it
      `bytesWritten`) and lands only in a block with room for it. If the node
      refuses it for weight or it is not included, wait and resubmit the same
      step (`preprod-ceremony.mjs --step <name>` resumes from the run record)
      until a quieter block takes it. Never change on the day which keys go in
      the deploy and which are inserted after: that split is what the devnet
      pass and the dry run proved, and the ceremony refuses builds or deploy
      code that differ from the qualifying pass. Measure each landed deploy
      afterwards with `tooling/deploy/block-weight.mjs --record
      build/preprod/ceremony-record.json`; expect the dry-run figures
      (Council 50.1%, TariffRegistry 50.4%, EBT 42.8%, Living Dividend 47.4%).

## Redeploy day: public updates

Do these after the new suite is deployed, finalized and verified read-only.

- [ ] **Push `fix/ultrareview-ledger9`.** Only on redeploy day, not before:
      the fix commits describe the bugs in the 2026-11-26 deployment.
- [ ] **contracts README:** "Current deployment" section and the on-chain
      address table point at the new suite.
- [ ] **DEPLOYMENTS.md:** mark the 2026-11-26 suite superseded (replaced after
      an internal review; keep its addresses and explorer links as history) and
      add the new suite with addresses, explorer links, dates and the devnet
      pass record.
- [ ] **REVIEW.md:** update if it names the old addresses. (As of `6426de6`
      it doesn't; check again on the day.)
- [ ] **CROSS-APP-CONTRACTS.md (§A address table):** new addresses, and the
      2026-11-26 ones listed as superseded.
- [ ] **GitHub Release for the new deployment:** tag the deploy commit
      (`preprod-<deploy date>`). Adapt the notes from the 2026-11-26 draft
      (`release-preprod-2026-11-26.md`, kept off-repo with the council files)
      and add one line saying this deployment replaces the 2026-11-26 one after
      an internal review. Keep the `preprod-2026-11-26` tag as it is; it gets
      no release.
- [ ] **PollPower/whitepaper README:** change "live on Midnight Preprod since
      2026-11-26" to the new deploy date.
- [ ] **meter-authority-service:** re-vendor the new EBT v8 build
      (`contract/index.js`, `index.d.ts`) into `vendor/ebt-v8/`, copy its
      `keys/manualReissue.verifier` and `keys/settle.verifier` into
      `test/fixtures/`, and update the address, commit and hashes in
      `vendor/ebt-v8/SOURCE.md` (see its "After an EBT redeploy" section).
      Until then `void-reissue` refuses every void with `chain_unverified`.
- [ ] **Notify Joi:** new addresses plus the interface changes below
      (`notify-joi.ps1`, category contract, impacts on the API, apps and
      meter-authority-service).

## Before the first real settle (pp-settle-service)

From the pp-settle-service end-to-end run on the devnet, 2026-12-02. The
results are kept off-repo, with the run's keys. That run covered service
commits `55c8c6e` and `39ee015` on `fix/ul9-adapter` against this branch at
`639eae8`.

- [ ] **Separate wallets for pp-settle-service and the mirror daemon.** In the
      e2e both used one wallet. A settle retry can itself send a transaction
      (the adapter's registry gate submits `syncRegistryRoot` when EBT is
      behind the registry), so the service and the mirror daemon (or a council
      or G16 tool) can spend from the same wallet at the same time. Give each
      its own funded wallet with its own DUST.
- [ ] **Re-run E2E scenario b against the real meter-authority-service.** The
      e2e used a stub authority with no replay counter, so a resent settle
      for a settled session showed up only in the stub's log, not as a
      refusal. Against the real service, resend a settled session and confirm
      that pp-settle-service answers `already-settled` with no HAT
      attestation and no countersignature request, so the authority sees
      nothing (no `replayed_session` refusal, no wrongly held session).
- [ ] **Pre-live E2E run on a fresh devnet, with the real
      meter-authority-service.** This is the recheck of the devnet re-runs of
      2026-12-02 (results kept off-repo).
      1. **Repin the service to the redeploy commit.** Re-extract
         `vendor/error-codes.json` at the redeploy commit
         (`scripts/extract-error-codes.mjs`, then `--check`), so that
         `PINNED_CONTRACTS_SHA` is that commit. Point `EBT_CHAIN_MODULE` at a
         checkout of it. The startup banner must say `matches pinned … (OK)`,
         with no `PIN MISMATCH`.
      2. **Use the real meter-authority-service, not the stub.** Run scenarios
         a, b, c and d as in the 2026-12-02 runs.
         - b is the item above: a resend gets `already-settled` and the
           authority sees no request.
         - a countersignature is requested once per session, including
           across retries, a release and a restart.
      3. **Indexer drop with a service restart.**
         - With a session retrying, stop the indexer, restart pp-settle-service,
           and leave the indexer down for longer than
           `SETTLE_CHAIN_ALERT_AFTER_MS`. That is 15 min by default; it may be
           lowered for the run.
         - Expect "chain adapter open failed: timed out" transport retries
           every `SETTLE_CHAIN_OPEN_TIMEOUT_MS` (3 min). The wallet must be
           released between waits, so requests fail at the pre-check rather
           than getting 409 for the whole outage.
         - Expect one `[alert] … chain adapter has not opened for N min` with
           nothing else journaled.
         - Then start the indexer. Expect the `chain adapter recovered` line,
           and the retrying session landing from the journal with no restart
           and no new countersignature.
      4. **Separate wallets** for the service and the mirror daemon (the item
         above).

## Interface changes since the 2026-11-26 deployment

From `03c0763..fix/ultrareview-ledger9`; callers and off-chain mirrors must
match the new build.

EBT v8:

- **redeem** takes the caller's EBT (`receiveUnshielded`). The tokens stay
  locked in the EBT (no circuit sends EBT out) and `_totalSupply` drops.
  Before, it checked the EBT's own balance.
- **KES redemption rate** is set by the council: new
  `setKesRedemptionRate(rate, currentTime)` and `councilKesRateHash(self,
  rate, currentTime)`, CAL-2 band (`KES_RATE_OUT_OF_BAND`). A KES redemption
  fails `KES_RATE_NOT_SET` until the rate is set. `RedemptionEntry` gains
  `kesRate` (0 for kWh); `fiatValueAtMint` is audit-only.
- **manualReissue** gains `executedAt` (owner-signed, must be recent; drives
  the cooldown and is stored as `reissuedAt`). The owner digest changes, so
  owner-sign tooling must use the new build (`tooling/owner/owner-sign.mjs`).
- **Escrow attestation semantics changed** (review 2026-11-29, ultrareview
  2026-12-01; the attestor and its signed message are unchanged): redeem
  requires trustFloat (KES) >= attestedOutstandingEbt x `_kesRedemptionRate`
  (`SOLVENCY_GUARD_FAILED`). EBT redeemed for KES is ONE running total across
  epochs (`_escrowRedeemedTotal`), and total + amount may not exceed the
  attestedOutstandingEbt of the attestation used (`ESCROW_OUTSTANDING_EXCEEDED`).
  The total restarts at 0 only when a newer epoch is first used and that
  epoch is at or after `_escrowLastRedeemAt` (the latest KES redemption
  stamp) + `TIME_SKEW` (3600 s); otherwise it carries forward. So after
  redemptions, a fresh snapshot frees the full outstanding only if its epoch
  is an hour past the last redemption stamp; an earlier one still counts the
  earlier redemptions. The attestor's outstanding figure must count every
  unredeemed EBT, and its epoch must not be later than the newest block its
  snapshot covers. Also: `ESCROW_ATTESTATION_SUPERSEDED` (epoch below
  `_latestEscrowEpoch`), `ESCROW_ATTESTATION_FUTURE`, and age measured
  against block time.
- **Off-chain lane slices** (`remittanceMode != 1`) are excluded from
  `_totalSupply` and accrued per lane in `_offchainRemitAccrued`.
- **settle takes no tariff input** (ultrareview #6(a)/#7): `scheduleId`,
  `classPath`, `epoch` and `fiatValueAtMint` are gone from its arguments
  (25 now). The schedule and class come from the chip's council binding, the
  epoch from the registry (live, `TariffRegistry.settleView`), the rate from
  the new `_classRateMirror`. The settle record carries those values.
- **registerChip** gains `scheduleId, classPath` (before `currentTime`);
  `councilChipHash` covers them (11 fields). `ChipRecord` gains them too.
- **Lane freshness is per lane and exact** (ultrareview #4): each enumerated
  lane's mirror must be at the lane's last registry change
  (`LANE_MIRROR_STALE`). `CAL_MIRROR_STALE_TOLERANCE` is gone.
- **Lane completeness** (ultrareview #5): the enumerated lanes must sum to the
  schedule's live lane total in the registry (`LANE_TOTAL_MISMATCH`), on top
  of the class total (`LANE_SUM_MISMATCH`). After a lane change, settles for a
  class wait for the lane mirror and a class retune.
- **Class freshness is exact** (review 2026-11-29): the class mirror must be
  at the class's last retune (`_mirrorSeq[classKey]` == `settleView`'s
  `classSeq`), else `CLASS_MIRROR_STALE`. After any retune, re-mirror it
  before settles for that class resume.
- **Settle clients (pp-settle-service)** treat `LANE_MIRROR_*`,
  `CLASS_MIRROR_STALE`, `SCHEDULE_NOT_LIVE` and `LANE_TOTAL_MISMATCH` as
  retry-later (the mirrors or the registry epoch have not caught up), not as
  failures. The chain adapter (`tooling/settle/ebt-settle-chain.mjs`) takes no
  tariff input any more: `settle({ fields, chipPubkeyHex, chipSigHex, hatSig })`. `CLASS_NOT_LIVE` is
  a configuration error (a chip bound to a class or schedule EBT does not have).
- New ledger fields: `_rootSyncCount`, `_rootBySync`, `_syncOfRoot`,
  `_escrowRedeemedTotal`, `_escrowLastRedeemAt`, `_latestEscrowEpoch`,
  `_kesRedemptionRate`, `_offchainRemitAccrued`, `_classRateMirror`,
  `_kesRateSetAt`, `_escrowAttestorSetAt`, `_lastReissueApprovedAt`.
- **Council actions run in proposal order** (review 2026-11-29):
  `setKesRedemptionRate`, `registerChip`, `revokeChip`,
  `execMultisigOp` op 4 (setEscrowAttestor) and, since ultrareview
  2026-12-01, `manualReissue` refuse a `currentTime` at or before the last
  applied one for that action (`COUNCIL_ACTION_OUT_OF_ORDER`;
  `_kesRateSetAt`, `ChipRecord.setAt`, `_escrowAttestorSetAt`,
  `_lastReissueApprovedAt`). An approved-but-unexecuted older action is dead
  once a newer one runs. For `manualReissue` this is separate from the
  block-time cooldown, which does not order approvals.

EBT v8 and TariffRegistry v1:

- **Timestamps:** `TIME_SKEW` 300 -> 3600 s. Caller timestamps must not be in
  the future and must be newer than block time minus `TIME_SKEW`
  (`STALE_TIMESTAMP`). The manualReissue cooldown is measured in block time
  and can run up to `TIME_SKEW` past nominal (about 2 h).
- **Registry root window:** event proofs are accepted against any of the last
  `REGISTRY_ROOT_WINDOW` (64) synced roots, not only the latest mirror
  (`EVENT_PROOF_INVALID` otherwise).
- **retuneClass cooldown:** stamp >= previous stamp + 60 s, plus freshness.

TariffRegistry v1:

- **registerSchedule** refuses an existing `scheduleId`
  (`SCHEDULE_ALREADY_REGISTERED`).
- **retuneClass** requires `statutoryTotalBps` == the schedule's live lane
  total (`RETUNE_STATUTORY_MISMATCH`). After lanes go live or retire, retune
  and re-mirror every class of the schedule (operator runbook).
- **settleView(scheduleId, classPath, k0..k3)** (new, witness-free): the
  current epoch, the schedule's liveness at it, the schedule's live lane
  total, each lane's last change and (review 2026-11-29) the class's last
  retune seq (`classSeq`; new ledger `_classLastSeq`, written by retuneClass).
  In the ceremony deploy.
- **Council actions run in proposal order** (review 2026-11-29):
  `setValidator`, `setNationalContext`, `registerLane` and `retireLane` refuse
  a `currentTime` at or before the last applied one (`COUNCIL_ACTION_OUT_OF_ORDER`;
  `_validatorSetAt`, `_nationalContextSetAt`, `_laneSetAt` per lane).
  **setNationalContext's approval hash now binds `currentTime`** (appended:
  `[tag, self, epoch, ldFloor, opsFloor, band, currentTime]`), so admin tooling
  that builds it must add the time.
- **registerLane / retireLane** maintain `_laneLastSeq` and
  `_scheduleLaneTotals` (one pending effective epoch per schedule at a time:
  `LANE_PENDING_EPOCH_CONFLICT` for a second, different one until the first
  is live).

The new build has new verifier keys for every changed circuit, so tooling
that pins verifier-key hashes (ceremony `expectedVk`, `checkFinalized`,
meter-authority-service) must take them from the new build.
