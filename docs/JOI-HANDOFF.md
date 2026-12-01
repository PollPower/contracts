# Interface changes on `fix/ultrareview-ledger9` (for Joi)

These apply to EBT v8 and TariffRegistry v1 as rebuilt on this branch,
compared with the 2026-11-26 Preprod deployment. They take effect at the
redeploy, when every caller has to match the new builds. New addresses follow
on redeploy day (`docs/REDEPLOY-CHECKLIST.md`). Integers in hashes are
`(x as Field) as Bytes<32>`, which is 32-byte little-endian.

## pp-settle-service

**EBT `settle` takes 25 arguments, and none of them is a tariff input.**
`scheduleId`, `classPath`, `epoch` and `fiatValueAtMint` are gone. The new
argument order is:

```
sessionID, amount, producerKey, producerAddr, meterKeyHash,
chipHwId, chipSessionUwh, chipUptimeMs, chipNonce,
chipPubkey, chipSigR, chipSigS, hatSig,
leviedBys[4], laneKindBytes[4], laneAmts[4],
producerBps, opsBps, ldBps, daoBps,
producerAmt, opsAmt, divAmt, daoAmt,
currentTime
```

**Chain adapter** (`tooling/settle/ebt-settle-chain.mjs`):
- The call is `chain.settle({ fields, chipPubkeyHex, chipSigHex, hatSig, currentTime? })`.
  Drop the `tariff` object, and drop it from the `createSettleV9` config too.
- It returns `{ status, attempts, txHash, amount, split }`, where `split` is
  `{ producer, ops, ld, dao, lanes[4] }` as decimal strings.

**Settle errors, retry-later.** Back off and retry. Don't mark the session
failed, and don't re-countersign it.

| Error | Meaning |
|---|---|
| `LANE_MIRROR_STALE` | A lane changed in the registry and hasn't been re-mirrored yet. |
| `CLASS_MIRROR_STALE` | The class was retuned and the retune hasn't been re-mirrored. |
| `LANE_TOTAL_MISMATCH` | Lanes went live or retired, and the class hasn't been retuned or mirrored. |
| `SCHEDULE_NOT_LIVE` | The registry epoch hasn't reached the schedule yet. |
| `REGISTRY_AHEAD_OF_MIRROR`, `CLASS_MIRROR_BEHIND`, `LANE_MIRROR_BEHIND` | Refused by the adapter before proving, for the same causes. |

**Settle errors, configuration.** Stop and alert. A retry won't help.

| Error | Meaning |
|---|---|
| `CLASS_NOT_LIVE` | The chip is bound to a class or schedule that EBT doesn't have. |
| `CHIP_NOT_REGISTERED`, `CHIP_REVOKED`, `CHIP_BINDING_MISMATCH` | The chip isn't registered, is revoked, or its fields don't match its council binding. |
| `SPLIT_OFF_CLASS`, `LANE_SUM_MISMATCH` | The submitted split doesn't match the class. These shouldn't occur when the plan is used. |

**Timestamps:** `currentTime` must not be in the future, and must be newer
than block time minus 3600 s (`STALE_TIMESTAMP`, retry with a fresh time).
The adapter defaults to now minus 120 s.

## Admin app (council approvals, chips, registry operations)

**Golden hash vectors: `docs/hash-vectors.json`.** Fixed inputs and the exact
32-byte hashes for `councilChipHash` (register op 1, revoke op 2),
`councilKesRateHash` and the TariffRegistry `setNationalContext` approval
hash, generated from the compiled contracts. The file also spells out each
layout (`layouts`: tag, field order, integer encoding). Build against these;
`tests/contract/hash-vectors.test.mjs` keeps them true to the contracts.

**Council actions run in proposal order.** Each setting stores the
`currentTime` (proposal time) of the change last applied to it, and refuses
an action whose time is at or before that (`COUNCIL_ACTION_OUT_OF_ORDER`).
Execute approved actions oldest first. Once a newer one has run, an older
approved one can never run; it needs a new proposal with a later time.

| Contract | Action | Ordered per | Ledger field |
|---|---|---|---|
| EBT | `setKesRedemptionRate` | contract | `_kesRateSetAt` |
| EBT | `registerChip`, `revokeChip` | chip | `ChipRecord.setAt` |
| EBT | `execMultisigOp` op 4 (setEscrowAttestor) | contract | `_escrowAttestorSetAt` |
| TariffRegistry | `setValidator` | contract | `_validatorSetAt` |
| TariffRegistry | `setNationalContext` | contract | `_nationalContextSetAt` |
| TariffRegistry | `registerLane`, `retireLane` | lane (laneKey) | `_laneSetAt` |

**Changed or new calls and approval hashes:**

- **EBT `registerChip`:**
  `registerChip(chipPubkey, hwId, meterKeyHash, producerKey, producerAddr, scheduleId, classPath, currentTime)`.
  Approval: `councilChipHash(self, 1, chipPubkey, hwId, meterKeyHash, producerKey, producerAddr, scheduleId, classPath, currentTime)`.
  Every chip must be registered again with its schedule and class.
- **EBT `revokeChip`:** `revokeChip(chipPubkey, currentTime)`.
  Approval: `councilChipHash(self, 2, chipPubkey, 0, 0, 0, {bytes: 0}, 0, 0, currentTime)`.
- **EBT `setKesRedemptionRate` (new):** `setKesRedemptionRate(rate, currentTime)`.
  Approval: `councilKesRateHash(self, rate, currentTime)`.
  - The rate is KES per EBT and must sit inside the CAL-2 band, else `KES_RATE_OUT_OF_BAND`.
  - KES redemptions fail with `KES_RATE_NOT_SET` until a rate is set.
- **EBT `manualReissue`:** gains `executedAt` after `currentTime`:
  `(producerKey, producerAddr, amount, reasonCode, evidenceHash, sourceTariffPath, currentTime, executedAt, authoritySig, ownerSig)`.
  - `executedAt` must be recent.
  - The council approval is unchanged: `councilReissueHash(..., currentTime)`.
  - Approvals run in proposal order (ultrareview 2026-12-01): `currentTime`
    must be later than the last executed reissue's (`_lastReissueApprovedAt`),
    else `COUNCIL_ACTION_OUT_OF_ORDER`. A superseded approval never runs.
  - The owner digest gains `executedAt`:
    `ownerDigest_manualReissue(producerKey, producerAddr, amount, reasonCode, evidenceHash, sourceTariffPath, currentTime, executedAt)`.
    Use `tooling/owner/owner-sign.mjs` from the new build.
- **TariffRegistry `setNationalContext`: the approval hash changes.** It now
  appends `currentTime`:
  `persistentHash([pad32("pp:tariff:v1:setNationalContext"), self, currentEpoch, ldFloorBps, opsFloorBps, sanityBandPct, currentTime])`.
- **TariffRegistry `registerSchedule`** refuses a `scheduleId` that already
  exists (`SCHEDULE_ALREADY_REGISTERED`).
- **TariffRegistry `retuneClass`:**
  - `statutoryTotalBps` must equal the schedule's live lane total, else
    `RETUNE_STATUTORY_MISMATCH`.
  - Its stamp must be at least 60 s after the previous retune of the class
    (`RETUNE_COOLDOWN`) and recent (`STALE_TIMESTAMP`).
- **TariffRegistry `registerLane`:** only one pending effective epoch per
  schedule; a second, different one is refused with
  `LANE_PENDING_EPOCH_CONFLICT` until the first is live.

**Operator sequence after registry changes** (settles for the class wait until
each step lands):
- **After any `retuneClass`,** including a same-split or rate-only one:
  `syncRegistryRoot` on EBT, then `mirrorClassStatutoryTotal` for that retune.
- **After the `advanceEpoch` that makes lanes live, or after a `retireLane`:**
  retune every class of the schedule to the new live lane total, then sync
  and mirror the lane change(s) and each retune.

**TariffRegistry `settleView` (new, witness-free):**
`settleView(scheduleId, classPath, k0, k1, k2, k3)` returns
`{ epoch, scheduleLive, laneTotalBps, seq0..seq3, classSeq }`. It must be
installed in the ceremony deploy.

## Escrow attestor

The signed message is unchanged:
`escrowMessage(self, trustFloat, outstandingEbt, attestationEpoch)`.
What the fields must mean, and what redeem checks:

- **`outstandingEbt`** is in EBT base units and must count every EBT not
  yet redeemed.
- **`trustFloat`** is in KES and must be at least `outstandingEbt × _kesRedemptionRate`,
  else `SOLVENCY_GUARD_FAILED`.
- **`attestationEpoch` is the snapshot time:** no later than the timestamp of
  the newest block the snapshot covers.
- **KES redemptions share one running total across epochs**
  (`_escrowRedeemedTotal`, ultrareview 2026-12-01). A redemption is refused
  with `ESCROW_OUTSTANDING_EXCEEDED` if total + amount would exceed the
  `outstandingEbt` of the attestation it uses.
  - The total restarts at 0 only when a newer epoch is first used and it is
    at least `TIME_SKEW` (3600 s) after the latest KES redemption stamp
    (`_escrowLastRedeemAt`). Only then is the snapshot certain to include
    every redemption counted.
  - A newer snapshot signed sooner than that carries the total forward, so
    redemptions it already excludes count twice. That is safe, but it frees
    less headroom.
  - When the headroom runs out, sign a snapshot with an epoch an hour past the
    last redemption stamp. Steady KES traffic with less than an hour between
    redemptions never restarts the total.
  - **Take snapshots during quiet periods.** Sign a new snapshot when no KES
    redemption has been stamped for at least an hour (for example, overnight
    in Kenya), so it restarts the total. A snapshot taken during traffic only
    carries the total forward. A signed redemption counter replaces this rule
    before mainnet (`docs/STATUS.md`, pre-mainnet list).
- **Epoch requirements:**
  - `attestationEpoch` must be at or after the newest epoch already used
    (`ESCROW_ATTESTATION_SUPERSEDED`), so epochs only move forward.
  - It must be no later than block time (`ESCROW_ATTESTATION_FUTURE`).
  - It must be less than 3600 s old at block time (`ESCROW_ATTESTATION_STALE`).

## Anyone building `redeem` (wallet or app)

- **The transaction must supply `amount` EBT** from the redeemer. The
  contract takes and locks it. An unbalanced transaction is refused by the
  ledger. The old `INSUFFICIENT_BALANCE` error is gone.
- **The signature is unchanged.** `currentTime` must be recent (`STALE_TIMESTAMP`).
- **KES redemptions are priced at `_kesRedemptionRate`;** `fiatValueAtMint`
  is recorded for audit only.

## Redemption errors

- **Retry-later** (fetch a new attestation, then retry):
  `ESCROW_ATTESTATION_STALE`, `ESCROW_ATTESTATION_SUPERSEDED`,
  `ESCROW_OUTSTANDING_EXCEEDED`, `STALE_TIMESTAMP`.
- **Configuration:** `KES_RATE_NOT_SET`, `ESCROW_ATTESTATION_SIG_INVALID`
  (wrong attestor key), `SOLVENCY_GUARD_FAILED` (the float doesn't cover
  outstanding at the rate; escalate, don't retry).

## New or renamed ledger fields (indexer and dashboard readers)

- **EBT:** `_kesRedemptionRate`, `_kesRateSetAt`, `_escrowAttestorSetAt`,
  `_escrowRedeemedTotal` (EBT redeemed for KES since the last clean
  snapshot), `_escrowLastRedeemAt` (latest KES redemption stamp),
  `_latestEscrowEpoch`, `_lastReissueApprovedAt`, `_classRateMirror`, `_offchainRemitAccrued`
  (laneKey → cumulative off-chain lane slice), `_rootSyncCount`,
  `_rootBySync` and `_syncOfRoot`.
  - `ChipRecord` gains `scheduleId`, `classPath` and `setAt`.
  - `RedemptionEntry` gains `kesRate`.
- **TariffRegistry:** `_laneLastSeq`, `_scheduleLaneTotals`, `_laneSetAt`,
  `_classLastSeq`, `_validatorSetAt` and `_nationalContextSetAt`.
- **Removed:** EBT `CAL_MIRROR_STALE_TOLERANCE`. There is no
  `_escrowRedeemedByAttestation` or `_escrowRedeemedByEpoch`; neither was
  deployed, and `_escrowRedeemedTotal` replaces both.
- **Verifier keys:** every changed circuit has a new one. Take expected-vk
  hashes (`checkFinalized`, meter-authority-service fixtures) from the new
  build.
