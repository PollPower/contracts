# Devnet gate (before any redeploy)

Every entry must pass on a devnet pass (`tooling/devnet/stack.mjs`, real node,
indexer and proof server) with the exact builds that will be deployed, before
any Preprod redeploy. The in-memory harness (`npm test`) cannot prove these:
it does not balance transactions, price blocks or prove.

Record each result (pass record under `docs/devnet-passes/`, plus the tx hash
or the refusal) next to the entry on the day.

**One run covers the gate** (2026-11-29): `stack.mjs all` ends with the `gate`
stage (`tooling/devnet/gate-lib.mjs`), which runs DG-1, DG-1b, DG-3b, DG-4,
DG-3, DG-8 and DG-1c and writes each id's pass / fail / not-run, with its
steps, into the pass record (`gateResults`, `gate`). The run fails unless all
seven pass. A
negative step passes only when refused for the expected reason: the contract's
error code, or for DG-1 the wallet's insufficient-funds refusal for EBT's own
token type, or for DG-1c the node's refusal as unbalanced; any other failure
fails the step. The lane and escrow scenarios
run first on the in-memory contracts (`tests/contract/devnet-gate-scenario.test.mjs`).
DG-2 and DG-6 are covered by the existing stages (`settle`, `service`,
`tariff` / `ebt` / `attacks`). DG-5 and DG-7 stay manual. DG-8 on the devnet
uses the devnet attestor key, not the attestor service.

| # | Test | Pass condition | Why devnet |
|---|---|---|---|
| DG-1 | **redeem with no EBT supplied by the caller** | Refused: the transaction does not balance (the EBT `receiveUnshielded(amount)` input is not covered); no ledger change, `_totalSupply` and `_totalRedeemed` unchanged. | The harness only shows the call's effects (an unshielded input of `amount`, no outputs; `tests/contract/redeem-burn.test.mjs` RB-1-1); balancing is enforced by the ledger. |
| DG-1c | **redeem without tokens, past the wallet: the CHAIN refuses it** | The redeem is proven and its fee (DUST) balanced, but its EBT input is never added (`tokenKindsToBalance: ['dust']`); submitted straight to the node's RPC (`PolkadotNodeClient`, no wallet-side checks). Refused by the node's pool as `1010 Invalid Transaction, Custom error: 138` (midnight-node `MalformedError::BalanceCheckOverspend => 138` at 86774edf / toolkit-2.1.101: ledger-v9's well-formedness check, "invalid balance -N for token Unshielded(...) in segment 0; balance must be positive", shown offline in `tooling/tests/devnet-gate.test.mjs` DGL-11; the older `Unbalanced => 126` counts too); no ledger change. | DG-1 only shows our wallet refusing; this shows the node / ledger refusing a transaction that reached it. |
| DG-1b | **redeem with exactly `amount` EBT from the caller's wallet** | Succeeds. The caller's EBT balance drops by `amount`; the EBT contract's own unshielded EBT balance rises by `amount` (locked: no circuit sends EBT out) and equals `_totalRedeemed` over all redemptions; `_totalSupply` drops by `amount`. | As DG-1. |
| DG-2 | **settle with the live registry read** (`TariffRegistry.settleView`, cross-contract) | Lands; the transaction carries both proofs. Proof-server peak for settle stays under the 15 GiB cap (measure with `tooling/proving/measure-proof-peaks.mjs`; was ~10.2 GiB). Recorded TariffPath = the chip's schedule and class, the registry's epoch, the mirrored rate. | Cross-contract proving and block weight are only real on chain. |
| DG-3 | **settle with a lane mirror one change behind** | Refused `LANE_MIRROR_STALE`; after re-mirroring the change (and a class retune if the lane total moved), the next settle lands. | End-to-end path with real proofs and the registry's live `_laneLastSeq`. |
| DG-4 | **settle leaving out a live lane** | Refused `LANE_TOTAL_MISMATCH`. | As DG-3. |
| DG-5 | **Stamps fixed before proving** (retuneClass, redeem, manualReissue `executedAt`) on a busy host | Each lands when included within `TIME_SKEW` (3600 s) of its stamp. | Real proving time (5 to 15+ min). |
| DG-6 | **Ceremony deploys and finalize** | Each deploy fits one transaction under the 60% single-tx ceiling, measured on the LANDED transactions (`tooling/deploy/block-weight.mjs`; see "DG-6 measurements" below): the ceremony TariffRegistry deploy includes `settleView` (50.4%); `checkFinalized` passes for all four contracts against the deployed builds. **Passed 2026-12-01** (ceremony dry run, `preprod-ceremony.mjs --devnet-dry-run`, builds of `cb9171d`); **passed again 2026-12-01** after the ultrareview fixes (builds of `d765ee6`, fresh chain; record `docs/devnet-passes/2026-12-01-ceremony-dry-run.*`). | Deploy weight is only real on chain. |
| DG-3b | **settle after a retune not yet re-mirrored** | Refused `CLASS_MIRROR_STALE`; after `mirrorClassStatutoryTotal` for the retune, the next settle lands. | `settleView`'s `classSeq` read live, with real proofs. |
| DG-7 | **Council KES rate, then a KES redemption** | Before `setKesRedemptionRate`: `KES_RATE_NOT_SET`. After a 2-of-3 approval and the call: the redemption is priced at the rate (`RedemptionEntry.kesRate`). | Council approvals and the escrow attestation from the real services. |
| DG-8 | **KES redemptions against escrow attestation snapshots** | With the real attestor's snapshot (float, outstanding EBT): redemptions land while the running total (`_escrowRedeemedTotal`, one across epochs) stays within the attested outstanding, then `ESCROW_OUTSTANDING_EXCEEDED`. The float covers outstanding x rate. A new snapshot within `TIME_SKEW` of the last redemption carries the total forward (refused past outstanding minus the carried total, lands up to it). The older epoch is then `ESCROW_ATTESTATION_SUPERSEDED`. The clean restart (snapshot at least `TIME_SKEW` after the last redemption stamp) needs an hour of block time with no KES redemption, so it runs on the harness only (DGS-3). | The attestor service's outstanding figure must count every unredeemed EBT. |

## DG-6 measurements (2026-12-01)

Landed transactions, priced by ledger-v9's cost model against the limits in
the ledger parameters of the block that carried them
(`tooling/deploy/block-weight.mjs`, read-only). Share of one block; the
heaviest dimension is `bytesWritten` for every deploy. Ceiling: 60% for a
single transaction.

| Deploy tx | Devnet dry run, 2026-12-01 (builds of `cb9171d`) | Margin to 60% | Preprod, 2026-11-26 (landed) |
|---|---|---|---|
| Council (Multisig v8) | 23,171 B, 50.1% | 9.9 pts | 23,167 B, 50.1% |
| TariffRegistry v1 (ceremony, with `settleView`) | 22,417 B, 50.4% | 9.6 pts | 19,912 B, 42.9% (8 circuits, no `settleView`) |
| EBT v8 (ceremony) | 19,390 B, 42.8% | 17.2 pts | 20,373 B, 44.8% |
| Living Dividend v3 | 23,153 B, 47.4% | 12.6 pts | 23,150 B, 47.4% |

Verifier-key inserts and the lock update: 3.4% to 5.3% each, the same on both.

**After the ultrareview 2026-12-01 fixes (builds of `d765ee6`; dry run on a
fresh chain, landed, `block-weight.mjs`; record
`docs/devnet-passes/2026-12-01-ceremony-dry-run.block-weight.json`).** EBT gains
`_lastReissueApprovedAt`, `_escrowRedeemedTotal` and `_escrowLastRedeemAt` and
drops `_escrowRedeemedByEpoch`; its initial state grows from 1,348 to 1,358 B.

| Deploy tx | Landed | Margin to 60% | Change |
|---|---|---|---|
| Council (Multisig v8) | 23,171 B, 50.1% | 9.9 pts | none |
| TariffRegistry v1 (ceremony) | 22,418 B, 50.4% | 9.6 pts | none (source unchanged) |
| EBT v8 (ceremony) | 19,400 B, 43.7% | 16.3 pts | +0.9 pts (+10 B of state) |
| Living Dividend v3 | 23,154 B, 47.4% | 12.6 pts | none |

- **Inserts:** verifier-key inserts and the lock update are 3.4% to 5.3% each,
  as before.
- **Prediction held:** the offline prediction for the EBT ceremony deploy was
  about 43.8%. It priced the constructor-initialized state
  (`measure-deploy-cost-l9` alone uses an empty one) at 43.3%, plus the
  0.5 pts by which that method read under the previous landed 42.8%. It
  landed at 43.7%.
- **Keys:** the ceremony keys of both EBT and TariffRegistry are byte-identical
  to their full builds.

- **Accepted (Garrett, 2026-12-01):** the TariffRegistry deploy at 50.4%,
  `settleView` kept in the deploy. Precedent: the Council deploy landed on
  Preprod at 50.1% on 2026-11-26, so this size is proven on the real network.
- **Use landed measurements.** The offline estimator
  (`tooling/measure/measure-deploy-cost-l9.mjs`) prices the keys with an
  empty contract state and under-reads by about 10 points (TariffRegistry
  ceremony: 40.7% offline, 50.4% landed). The earlier "~38%" here appears to
  have been such an estimate, made before `settleView` joined the deploy.
- On redeploy day, measure each landed deploy again
  (`block-weight.mjs --record build/preprod/ceremony-record.json`).
