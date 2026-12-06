# OptimStream stopping contract

OptimStream must distinguish **search completion** from **optimality**.

`decideOptimizationStopping` is the shared decision contract:

- `catalogue-exhausted`: every coordinate in the pinned, legal catalogue has
  resolved evidence. This is complete coverage, not a proof of a global optimum.
- `operational-budget` / `no-probe-fits-remaining-budget`: the run stopped for
  measurement economics. The best observed candidate remains provisional.
- `unresolved-measurements`: the catalogue still contains coordinates without
  resolved evidence. No convergence claim is made.
- `near-optimal-certified`: permitted only when the caller supplies a calibrated
  upper bound on the remaining optimality gap and an explicit tolerance. The
  current VMAF v1 quality contract has no such calibrated bound, so this branch
  is intentionally not enabled for ordinary OS runs.

The contract never turns a plateau, a fixed probe count, or an observed frontier
into a fabricated certificate. Search reports must carry both the stopping
reason and `optimalityCertified`; consumers must not present catalogue or budget
termination as “best possible.” Quality remains the primary objective, followed
by source-size-constrained savings and encode effort. A later calibrated model
may provide the bound without changing the search or GPU-first capability
selection.

## Offline replay evidence

The existing Paris observations can compare stopping policies using
`scripts/optimization-replay.mjs`. Replay is evidence about recorded points only:
it must not claim an unmeasured candidate was evaluated or that a replayed policy
proved the global optimum. A cost-aware replay can report the first point at
which the recorded best was found, total recorded encode/probe-wall cost, and
whether the pinned catalogue was fully covered. It must retain the distinction
between `near-optimal-certified` and operational termination.
