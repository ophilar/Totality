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

Paris read-only replay of the recorded observation sequence: operator stop,
225 attempts, 212 resolved out of 282,052 coordinates (281,840 unscored).
The best recorded feasible p5 (94.83, HEVC CQ22) first appeared at resolved
observation 196. That hindsight cannot certify a decision at observation 196.

CLI coverage output and the desktop search terminal event now use the same
classifier for terminal evidence. Neither feeds a predictive bound. Probe-wall
history can support operational budget admission but does not establish the
cost of giving up unmeasured quality improvement. A future global bound must
cover the entire unresolved feasible catalogue, including unseen families:
50 independent 1% marginal improvement risks combine to about 39.5%, not 1%.

The existing GP acquisition model now reports its selected probe's estimated
VMAF p5, sampled video bytes per second, and wall-clock measurement cost. It
marks whether the full categorical combination was observed and always marks
these outputs unvalidated. These are marginal estimates, not a joint bound.
Untimed/coverage-only selections and warm-start replays do not supply forecasts.

Static Paris replay fit on the first 104 complete scored observations and
evaluated on the next 104 using the recorded coordinate range. All 104 held-out
settings had unseen categorical combinations. MAE: 1.264 VMAF p5 points,
64,094 bytes/s and 832 ms probe wall time. This is same-title temporal
validation, not held-out title or scene calibration; adaptive stopping remains
disabled. The point estimates do not authorize output or change proposal order.
