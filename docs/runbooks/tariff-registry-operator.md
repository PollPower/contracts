# TariffRegistry operator runbook

Council-gated registry changes (lanes, epochs). Design: `tariff-registry/V1.1-DESIGN.md` §2.4a.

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
