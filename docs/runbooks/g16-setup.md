# G16: post-deploy setup

The setup that makes a freshly deployed suite settle. The order is `G16_SETUP`
in `tooling/devnet/setup-order.mjs`, the only copy; the tools read it.
Planning code: `tooling/g16/g16-lib.mjs`. Replayed on the compiled contracts by
`tests/contract/g16-setup.test.mjs`.

| # | Step id | What | Who | Command |
|---|---|---|---|---|
| 1 | `bootstrap` | TR `bootstrapActionLog(24)` | deploy wallet | `g16-step bootstrap` |
| 2 | `charter` | TR `advanceEpoch` 0 → 1: installs the charter root, re-passes K3 | ring 2-of-3 | `council-approve --action tr-charter` |
| 3 | `schedule` | TR `registerSchedule`, effective epoch 2 | ring 2-of-3 + validator K1 | `council-approve --action tr-schedule` |
| 4 | `lanes` | TR `registerLane` per lane, effective epoch 2 | ring 2-of-3 per lane | `council-approve --action tr-lane --lane <i>` |
| 5 | `advance` | TR `advanceEpoch` 1 → 2: schedule and lanes live | ring 2-of-3 | `council-approve --action tr-advance` |
| 6 | `retune` | TR `retuneClass`: statutory share = the live lane total | operator key | `g16-step retune` |
| 7 | `ebt-mirror` | EBT `syncRegistryRoot`, mirror schedule, lanes, class | deploy wallet | `g16-step ebt-mirror` |
| 8 | `k5-swap` | EBT `execOwnerOp(1)`: meter-authority key | owner K4 | `g16-step k5-swap` |

Commands are `node tooling/g16/g16-step.mjs ...` and
`node tooling/council/council-approve.mjs ...`. Each needs `--g16 <params.json>`
and `--inputs <inputs.json>`, and either `--i-have-garretts-go-ahead`
(Preprod) or `--devnet-dry-run`.

## Council steps (2 to 5)

Each council step goes through `council-approve`, one action at a time:

1. `prepare --action <name> --out <pending.json>` (read-only). It prints the
   digest the rings sign.
2. Two members sign the digest on the ring-check screen. For each one, run
   `submit --pending <pending.json> --result <ring-result.json>`.
3. `execute --pending <pending.json>` runs the action, then reads it back.
   - `tr-schedule` needs the validator key (`--key`).
   - `tr-advance` reads back the epoch, the schedule live, every lane live,
     and the live lane total equal to the class's statutory share.

## Before you start and when resuming

- Run `g16-step status` first, and again whenever you resume. It lists each
  step as `done`, `NEXT` or `waiting: <why>`, read from the chain.
- Run only the `NEXT` step. Every tool refuses a step that is out of order or
  already done.
- `prepare` refuses an action the chain already has, so the rings are never
  asked to approve it twice.
- An approved but unexecuted action: run `execute` with its pending file.
  `council-approve status --pending <file>` shows the approvals so far.

## Not G16 (per producer, after G16)

These have no ceremony tool yet:

- `attestProducerOwnership` (owner).
- `registerChip` (council approval of `councilChipHash`, bound to the schedule
  and class).
- `setKesRedemptionRate` (council).

The devnet dry run does the first two in `tooling/g16/g16-dry-settle.mjs`,
then settles once to show the lane is paid.

## Devnet dry run

`tooling/g16/g16-dry-run.sh <work dir>` runs it all through the real tools on
a fresh devnet. Phase 1: the ceremony dry run, then G16 up to the advance.
Phase 2 (`--resume`): the resume check, the remaining steps, then
`g16-dry-settle.mjs`.

Passed 2026-12-01: record `docs/devnet-passes/2026-12-01-g16-dry-run.json`.
- The resume check after the advance: every earlier step read `done`, and
  every earlier council action refused to prepare again.
- The settle paid the lane 300 of 10,000 EBT.
