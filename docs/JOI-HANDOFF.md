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

<!-- BEGIN GENERATED settle-errors (tooling/docs/error-lists.mjs; do not edit by hand) -->
**Settle errors, retry-later.** Back off and retry; do not mark the request failed.

| Error | Raised by | Meaning |
|---|---|---|
| `timestamp cannot be in the future` | EBT settle | currentTime is ahead of block time; retry with a fresh time (the adapter uses now minus 120 s). |
| `SCHEDULE_NOT_LIVE` | EBT settle; settle-plan (before proving) | The registry epoch has not reached the schedule (or it was retired). |
| `CLASS_MIRROR_STALE` | EBT settle; settle-plan (before proving) | The class was retuned and the retune is not mirrored yet. |
| `LANE_MIRROR_STALE` | EBT settle; settle-plan (before proving) | A lane changed in the registry and is not re-mirrored yet. |
| `LANE_TOTAL_MISMATCH` | EBT settle; settle-plan (before proving) | Lanes went live or retired and the class is not retuned or mirrored yet. |
| `CLASS_MIRROR_BEHIND` | settle-plan (before proving) | EBT's class split or rate differs from the registry's (re-mirror). |
| `LANE_MIRROR_BEHIND` | settle-plan (before proving) | A lane in EBT differs from the registry (re-mirror). |
| `REGISTRY_AHEAD_OF_MIRROR` | settle-plan (before proving) | EBT has synced fewer registry entries than the registry has (sync, re-mirror). |

**Settle errors, other.** Configuration or invalid input: stop and alert; a retry will not help.

| Error | Raised by | Meaning |
|---|---|---|
| `Amount must be positive` | EBT settle | amount is 0. |
| `Session already settled` | EBT settle | This session landed already; treat as done, not as a failure. |
| `AMOUNT_NOT_CHIP_METERED` | EBT settle | amount is not floor(chipSessionUwh / 1000). |
| `Bad HAT signature` | EBT settle | The meter-authority countersignature does not verify (wrong key since a K5 swap, or altered fields). |
| `PRODUCER_NOT_ATTESTED` | EBT settle | The producer (and meter) has no owner attestation. |
| `OPERATOR_DEFEDERATED` | EBT settle | The producer attestation was revoked. |
| `CHIP_NOT_REGISTERED` | EBT settle; settle-plan (before proving) | The chip has no council registration. |
| `CHIP_REVOKED` | EBT settle | The chip was revoked by the council. |
| `CHIP_BINDING_MISMATCH` | EBT settle | The chip's fields differ from its council binding (hwId, meter, producer, payout). |
| `CHIP_NONCE_REPLAYED` | EBT settle | This chip nonce was used; a new reading needs a new nonce. |
| `CLASS_NOT_LIVE` | EBT settle; settle-plan (before proving) | EBT has no class mirror for the chip's schedule and class. |
| `SPLIT_OFF_CLASS` | EBT settle | The submitted ld/ops/dao bps differ from the class; should not occur with the plan. |
| `FIAT_VALUE_OUT_OF_BAND` | EBT settle | The coin's fiatValueAtMint is outside the CAL-2 band. |
| `LANE_DUP_KEY` | EBT settle | The same lane appears in two slots. |
| `LANE_RETIRED_AT_EPOCH` | EBT settle | A submitted lane is retired at this epoch (re-plan from the mirrors). |
| `LANE_NOT_EFFECTIVE` | EBT settle | A submitted lane is not live yet at this epoch (re-plan from the mirrors). |
| `LANE_REMIT_ADDR_ZERO_ON_CHAIN` | EBT settle | An on-chain-remit lane has a zero remit address. |
| `SCHEDULE_LANE_OVERFLOW` | EBT settle; settle-plan (before proving) | More than 4 live lanes on the schedule (settle has 4 slots). |
| `LANE_SUM_MISMATCH` | EBT settle; settle-plan (before proving) | The lanes submitted do not add up to the class's statutory share. |
| `WHOLE_CLASS_SUM_MISMATCH` | EBT settle | The submitted bps do not add up to 10000. |
| `SLICE_OFF_POLICY` | EBT settle | A submitted amount is not its bps share of the total; should not occur with the plan. |
| `lane amount on empty slot` | EBT settle | An unused lane slot carries an amount. |
| `slice sum mismatch` | EBT settle | The submitted amounts do not add up to amount. |
<!-- END GENERATED settle-errors -->

**Timestamps:** settle only refuses a `currentTime` ahead of block time
(`timestamp cannot be in the future`); it has no staleness check (no
`STALE_TIMESTAMP`, unlike redeem and retuneClass). The adapter defaults to
now minus 120 s.

### CROSS-APP-CONTRACTS change: the `POST /api/v8/settle` result (for Joi to apply)

From pp-settle-service `fix/ul9-adapter` (review 2026-12-02 #6). This
replaces the settle-result entry in `~/.claude/CROSS-APP-CONTRACTS.md`;
v2-api, and anything else that calls the endpoint, has to read it.

- The response is still an ndjson stream with HTTP 200 (409 when another
  settle holds the wallet). The outcome is on the last `{type:'result'}` line.
- **`ok:true` means the session is on chain, as before ul9.** The result now
  also carries `status` and `retryable`:

| status | ok | retryable | caller does |
|---|---|---|---|
| `submitted` | true | false | settled: `txHash`, `mintedBaseUnits` |
| `already-settled` | true | false | settled earlier: `txHash` of the original landing, or `null` if this service's journal does not know it |
| `retrying` | false | true | not settled yet; the service retries by itself. Wait for the `settled` event on `/api/v8/events`; don't mark the purchase paid |
| `pending` | false | true | same as `retrying` (a re-POST of a session already in the service's journal) |
| `held` | false | false | needs an operator (`release.mjs` / `abandon.mjs`); an alert went out |
| `refused` | false | false | abandoned by an operator (`reason`); will never settle |
| `failed` | false | absent | other errors (HAT unreachable, authority refusal, ...) |

- 409: `{ ok:false, retryable:true }`.
- New event kinds on `/api/v8/events`: `retrying`, `pending`, `held`,
  `refused`, `already-settled`, besides `settled`, `rejected` and `failed`.
  A session that lands from the retry loop emits `settled` with `txHash`,
  `amount` and `meteredUwh`, like a direct settle.
- Before ul9 every `ok:true` landed. The only change for a caller that keys
  on `ok` is that it may now see `ok:false` with `retryable:true` for a
  settle that lands later.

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

> **KES redemption is OFF on the 2026-12-02 Preprod suite (Garrett 2026-12-02).**
> The KES rate is never set on EBT `eebfc9dc...1347`, so every KES redeem fails
> `KES_RATE_NOT_SET`; only kWh redemption is open. Reason: a 1-base-unit KES
> redeem about once an hour keeps the escrow running total from restarting,
> which halts all KES redemptions. The fix (the attestor signs the redemption
> count/total its snapshot includes) is in the next deployment
> (`docs/STATUS.md`). Apps should not offer KES redemption on this suite.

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

<!-- BEGIN GENERATED redeem-errors (tooling/docs/error-lists.mjs; do not edit by hand) -->
**Redemption errors, retry-later.** Back off and retry; do not mark the request failed.

| Error | Raised by | Meaning |
|---|---|---|
| `timestamp cannot be in the future` | EBT redeem | currentTime is ahead of block time; retry with a fresh time (the adapter uses now minus 120 s). |
| `STALE_TIMESTAMP` | EBT redeem | currentTime is older than block time minus 3600 s; retry with a fresh time. |
| `ESCROW_ATTESTATION_SUPERSEDED` | EBT redeem | A newer attestation epoch was used; fetch the latest attestation. |
| `ESCROW_ATTESTATION_FUTURE` | EBT redeem | The attestation epoch is ahead of block time; retry shortly. |
| `ESCROW_ATTESTATION_STALE` | EBT redeem | The attestation is 3600 s old or more; fetch a new one. |
| `ESCROW_OUTSTANDING_EXCEEDED` | EBT redeem | Redemptions since the last clean snapshot would exceed its outstanding; wait for a new snapshot. |

**Redemption errors, other.** Configuration or invalid input: stop and alert; a retry will not help.

| Error | Raised by | Meaning |
|---|---|---|
| `Must redeem > 0` | EBT redeem | amount is 0. |
| `bad redemption kind` | EBT redeem | redemptionKind is not 0 (KES) or 1 (kWh). |
| `FIAT_VALUE_OUT_OF_BAND` | EBT redeem | The coin's fiatValueAtMint is outside the CAL-2 band. |
| `KES_RATE_NOT_SET` | EBT redeem | The council has not set the KES rate. |
| `ESCROW_ATTESTATION_SIG_INVALID` | EBT redeem | The escrow attestation is not signed by the attestor key EBT holds. |
| `SOLVENCY_GUARD_FAILED` | EBT redeem | The float does not cover outstanding EBT at the rate; escalate, do not retry. |
<!-- END GENERATED redeem-errors -->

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
