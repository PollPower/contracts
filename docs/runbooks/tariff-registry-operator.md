# TariffRegistry operator runbook

Council-gated registry changes (lanes, epochs). Design: `tariff-registry/V1.1-DESIGN.md` §2.4a.

## Registering lanes: one pending epoch per schedule

`registerLane` refuses with `LANE_PENDING_EPOCH_CONFLICT` when the schedule already has lanes waiting to take effect at a different epoch from the new lane's `effectiveEpoch` (ultrareview #5, accepted 2026-11-29). Why: settle requires the enumerated lanes to sum to the schedule's live lane total (`LANE_TOTAL_MISMATCH`). The registry keeps that total exact, without iterating lanes, as a live sum plus one pending slot (bps and effective epoch), which joins the live sum once the registry reaches that epoch. One slot means one pending epoch at a time. Lanes for the same pending epoch can be added freely, and retiring a lane that is still pending takes its bps out of the slot. To queue a change for a later epoch, first let the pending one go live (council `advanceEpoch` up to it), then register the new lanes. The next `registerLane` moves the now-live bps into the live sum and opens the slot for the new epoch.
