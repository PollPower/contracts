# TariffRegistry operator runbook

> **Hard rule (Garrett 2026-12-02): KES redemption stays OFF on the 2026-12-02 Preprod
> suite. Do not set the EBT KES rate (`council-approve --action ebt-kes-rate`) on EBT
> `eebfc9dc...1347`.** Why: ebt-v8 as deployed lets any EBT holder halt every KES redemption by redeeming 1 base unit about
> once an hour: each redeem moves `_escrowLastRedeemAt`, so no snapshot is ever `TIME_SKEW` past it,
> `_escrowRedeemedTotal` never restarts, and once it reaches the attested outstanding every KES
> redeem fails `ESCROW_OUTSTANDING_EXCEEDED`. Without a rate, KES redeem fails `KES_RATE_NOT_SET`,
> so the path stays closed. kWh redemption is unaffected.
> `council-approve` refuses it (`KES_REDEMPTION_OFF`) unless `--override-kes-redemption-off`
> is passed, which needs Garrett's explicit go-ahead. Details: `docs/runbooks/g16-setup.md`.

Council-gated registry changes (lanes, epochs). Design: `tariff-registry/V1.1-DESIGN.md` §2.4a.

## Setting up a schedule: lanes live before the first retune

A new schedule's first class retune must come after its statutory lanes are
live, because `retuneClass` refuses a `statutoryTotalBps` that differs from the
schedule's live lane total (`RETUNE_STATUTORY_MISMATCH`), and a lane is live
only from its `effectiveEpoch`, which must be a future epoch when it is
registered. The order is:

1. council `registerSchedule` (effective at the next epoch);
2. council `registerLane` for every statutory lane, effective at the same epoch;
3. council `advanceEpoch` to that epoch: the schedule and the lanes go live;
4. operator `retuneClass` for every class, `statutoryTotalBps` = the live lane
   total;
5. EBT `syncRegistryRoot`, then mirror the schedule, each lane and each class
   retune.

Retuning first with `statutoryTotalBps` 0 and again once the lanes are live
also passes the contract check, but it is not used: it puts a class on chain
that pays no statutory share, and any settle in that window under-remits.
The Preprod G16 plan is this order (`tooling/devnet/setup-order.mjs`
`G16_SETUP`, printed by `preprod-ceremony.mjs` after the tariff step); the
devnet stack runs it too (`TARIFF_SETUP`). `tests/contract/setup-order.test.mjs`
replays both on the contracts and shows the old order refused.

## Registering lanes: one pending epoch per schedule

`registerLane` refuses with `LANE_PENDING_EPOCH_CONFLICT` when the schedule already has lanes waiting to take effect at a different epoch from the new lane's `effectiveEpoch` (ultrareview #5, accepted 2026-11-29). Why: settle requires the enumerated lanes to sum to the schedule's live lane total (`LANE_TOTAL_MISMATCH`). The registry keeps that total exact, without iterating lanes, as a live sum plus one pending slot (bps and effective epoch), which joins the live sum once the registry reaches that epoch. One slot means one pending epoch at a time. Lanes for the same pending epoch can be added freely, and retiring a lane that is still pending takes its bps out of the slot. To queue a change for a later epoch, first let the pending one go live (council `advanceEpoch` up to it), then register the new lanes. The next `registerLane` moves the now-live bps into the live sum and opens the slot for the new epoch.

## When a pending lane goes live: retune and mirror every class

`retuneClass` refuses a split whose `statutoryTotalBps` differs from the
schedule's live lane total (`RETUNE_STATUTORY_MISMATCH`; review 2026-11-29),
so a class can only carry lanes that are live. When an epoch advance makes a
pending lane live (or a lane is retired), every class of that schedule still
carries the old total: settle refuses each of them with `LANE_TOTAL_MISMATCH`
(retry-later for pp-settle-service) until the operator retunes the class to
the new total and EBT re-mirrors it. So, right after the `advanceEpoch` that
makes lanes live (or after a `retireLane`): (1) retune every class of the
schedule with `statutoryTotalBps` = the new live lane total (the producer
share absorbs the difference), (2) `syncRegistryRoot` on EBT, then mirror the
lane change(s) and each class retune (`mirrorRegisterLane` / `mirrorRetireLane`,
`mirrorClassStatutoryTotal`). Settles resume class by class as each mirror lands.

## Every retune: re-mirror it before that class settles again

EBT settle requires the class mirror to be at the class's last retune
(`CLASS_MIRROR_STALE`, retry-later; review 2026-11-29), rate-only retunes
included. After a `retuneClass`, `syncRegistryRoot` on EBT and run
`mirrorClassStatutoryTotal` for that retune; settles for the class wait until
then.

## Council actions run in proposal order

`setValidator`, `setNationalContext`, `registerLane` and `retireLane` refuse
an approval whose `currentTime` (the proposal time) is not after the last one
applied to the same setting or lane (`COUNCIL_ACTION_OUT_OF_ORDER`). Execute
approved actions oldest first; once a newer one has run, an older approved
one can never run and needs a fresh proposal.

EBT `manualReissue` works the same way (`_lastReissueApprovedAt`): execute
reissue approvals in proposal order, and two approved in the same second
collide (the second is refused and needs a fresh approval). An approved
reissue does not expire until a newer one runs (`docs/STATUS.md`).
