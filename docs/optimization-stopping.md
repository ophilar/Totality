# OptimStream stopping contract

## Local data directory

Set the environment variable TOTALITY_OPTIMSTREAM_DATA_DIR to an existing
absolute local directory and create its scratch subdirectory. The application
and standalone client share its observation database, reviewed samples,
encoder-capability snapshot, and calibration profile. Put standalone reports
and export targets under the same directory. Normal sample scratch follows
the setting and fails explicitly if unavailable. Isolated system-temp
diagnostics and atomic media-library replacement retain their own placement
requirements. This setting is separate from the general Totality profile.

## Comparing live searches

```sh
node scripts/optimization-replay.mjs --measure-file <absolute-source> --compare-solvers --timeout-seconds <seconds-per-arm> --trace-search
```

The comparison runs every registered solver serially with native sampling.
One additional Adaptive run uses equal-gap sampling as a separate control.
Each arm starts with isolated observations and the same time allowance.
Source hashing happens once before the searches. The runner checks source
metadata between arms and rejects changes to the ordered candidate catalogue
or native measurement scope. The common audit windows exclude both tuning plans.

All legal target codecs, verified hardware and software encoders, eligible
bit depths and controls enter the search. A solver may converge before testing
every candidate. Use the trace to distinguish eligibility from actual probes.
Single-point diagnostics and recorded replay subsets cannot establish a live winner.

Compare repeated runs with matched cache conditions. Check the same probe counts
and cumulative compute budgets as well as elapsed time. Require independent
quality and stream checks on full outputs, overall improvement across the suite
and no material regression on any title. Keep inconclusive results separate.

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


The CLI and desktop share a cancellable search without a default wall-clock deadline. An explicitly bounded CLI run reserves finalist validation time within its total budget. Benchmark captures retain their finite budgets. Clip-identification/tool preflight and subprocess inactivity watchdogs protect different operations. The byte ceiling is an acceptance criterion, not a clock.
For a pinned single-title benchmark, pass `--expected-source-sha256 <hex>` to
`--measure-file` using the digest in the benchmark manifest. The CLI checks it
against its existing full-file content hash before probing or reading observation
cache entries; a mismatch aborts rather than silently measuring a different
source. Ordinary interactive measurements do not require a manifest.

## Offline replay evidence

The existing benchmark E observations can compare stopping policies using
`scripts/optimization-replay.mjs`. Replay is evidence about recorded points only:
it must not claim an unmeasured candidate was evaluated or that a replayed policy
proved the global optimum. A cost-aware replay can report the first point at
which the recorded best was found, total recorded encode/probe-wall cost, and
whether the pinned catalogue was fully covered. It must retain the distinction
between `near-optimal-certified` and operational termination.

benchmark E read-only replay of the recorded observation sequence: operator stop,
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

Static benchmark E replay fit on the first 104 complete scored observations and
evaluated on the next 104 using the recorded coordinate range. All 104 held-out
settings had unseen categorical combinations. MAE: 1.264 VMAF p5 points,
64,094 bytes/s and 832 ms probe wall time. This is same-title temporal
validation, not held-out title or scene calibration; adaptive stopping remains
disabled. The point estimates do not authorize output or change proposal order.

Reproduce the benchmark E diagnostic without FFmpeg:
`node scripts/optimstream-forecast-replay.mjs <result.json> <trace.jsonl>`.

## Next calibration capture (not authorized by a readiness marker)

* Pin two non-overlapping three-second windows per title (benchmark A, animation benchmark B,
  animation benchmark D), near 25% and 75% of runtime. Inspect the actual frames before freezing
  the starts: avoid credits, black frames and cuts within windows; use distinct
  visual complexity. Store exact starts, frame rate and source fingerprint; run
  each scene separately so p5 and byte rates are scene-level, not averaged.
* Freeze the same small coordinate subset for both scenes before inspecting any
  outcomes. Take two separated legal quality coordinates per available hardware
  encoder from runtime capabilities, so capture work is proportional to verified
  hardware and does not assume a codec is present. Keep depth, metric basis,
  sample duration and measuring host fixed within a comparison. Record exclusions.
* Run all six captures serially, measurement-only, with an explicit timeout and
  stdout/stderr persisted independently. Treat deadline survivors as censored
  wall costs, not completed rows. No output option, and never replace a source.
* Rotate held-out title across the three titles. Train on both scenes from the
  other two titles only, leave both held-out scenes untouched, and report errors
  and feasibility misses by title, scene and hardware/control support. Separate
  outcome prediction from bound calibration; three titles cannot substantiate a
  long-tail joint error guarantee.

Canonical CLI pins positions and points through
`--measure-file <absolute> --benchmark-capture <plan.json> --timeout-seconds N`.
Use `{"metric":"v1","positions":[0.25],"durationSeconds":3,"points":[...]}`,
with one position per capture. To specify an exact unclamped scene start
`s`, set its position to `(s + 1.5) / sourceDurationSeconds`.
V1 capture uses the ordinary automatic SDR/HDR metric route and the runtime
catalogue, including legal explicit bit depth and encoder control keys.
`"metric":"legacy-audit"` is separate and remains native 8-bit SDR only:
legacy plans must now name it explicitly. Do not use the old scratch
no-deadline launcher, mix metric bases, or calibrate v1 on legacy measurements.

Live adaptive search does not accept a starting coordinate or a fixed preset.
Explicit coordinates are for isolated benchmark captures and decode diagnostics
only; neither path may export an optimized output.

Standalone export can try another independently qualified coordinate only
after a comparable matched-scene quality failure. It excludes the rejected
coordinate, reuses stable source packet evidence for the job, and charges all
attempts to the same encoding and verification allowances. A timeout remains
incomplete; a verified file does not certify that search converged.
Desktop activation still requires its own saved review; it never substitutes
an unapproved command.

Every file measurement binds its report to full source SHA-256 and byte
count. The measurement scope additionally captures windows, metric, tool and
hardware evidence; adding source reporting does not change existing cache
keys. A copied original can have the same byte digest without having the same
path. Historical reports without a digest stay unbound; a matching title,
byte count, timestamp or score is not proof of source identity.

## Windows device availability recovery (2026-12-06)

On benchmark workstation the first pinned benchmark A capture found no verified hardware. A direct synthetic A/B confirmed that DirectX adapter 0 is Intel and cannot frame-produce NVENC, while adapter 1 is NVIDIA and produced AV1. A fresh capability-service run in the same Windows desktop session found NVENC AV1/H.264/HEVC; QSV still failed its live probe. The old service persisted a matching software-only snapshot and could then skip the re-probe after a transient all-device failure.

When mapped GPUs exist, the app and CLI now neither persist nor reuse a snapshot with zero verified hardware encoders. Nonempty verified snapshots still reuse the same environment fingerprint; hardware changes do not rewrite previous scored observations. The in-process lifetime and explicit refresh controls are unchanged. This handles recovery from all-device unavailability; it does not reinterpret a failed QSV admission as success.

Offline regression covers an all-device failure, a matching old software-only record, subsequent NVENC recovery, and reuse of the repaired snapshot. This is separate from calibrated stopping: no capture profile is activated and no cutoff or readiness marker is inferred.

## Shared live solver (2026-12-08)

Desktop and CLI use the same adaptive engine and forward the source-constrained output byte-rate ceiling to the objective. This enables cost-aware proposal forecasts when comparable timed evidence exists; it is not a calibrated stopping certificate. Bounded searches retain GPU-first execution and reserve the final measurement slot for an eligible unobserved software candidate after hardware measurement, subject to the existing time budget. If that software proposal cannot fit, the ordinary objective can still consider hardware. Unbounded catalogue coverage and explicit single-device modes retain their existing contracts.

### Held-out title evaluation

Run `node scripts/optimstream-forecast-replay.mjs --held-out <manifest.json>` with a JSON array of six entries `{title, report, trace}` (two independently captured scenes per title, paths relative to the manifest). The evaluator requires exact report/trace binding, distinct source identities, disjoint windows, matching v1 metric/tool/hardware/policy and pinned coordinate sets. It trains on the other titles only, normalizes training byte rates by their source ceilings, and reports per-scene quality/rate/time errors, feasibility misses, false-feasible forecasts and pinned/observed coverage. Title labels and scene selection must be independently verified by the operator; filesystem identities do not establish distinct content. This evaluation cannot certify an optimum or activate a quality profile.

### Finite-sample upper-envelope calibration

`node scripts/optimstream-forecast-replay.mjs --calibrate-bound manifest.json` accepts `{captures, trainingTitles, alpha}`; captures have the held-out manifest format above. Fix the training split and risk tolerance before examining calibration results. Desktop, standalone search, and benchmark capture bind the source to the same streamed content SHA-256. File stat is only a stability guard. Earlier filesystem-key observations remain stored, but cannot be exact hits under the new scope or be relabeled as content evidence. The evaluator fits on the fixed training titles and takes one maximum positive P5 underprediction over every pinned coordinate and both scenes of each independent calibration title. The one-sided split-conformal order statistic `ceil((n+1)*(1-alpha))` provides a finite simultaneous upper envelope under exchangeability of independent title-level experiments; for 5% risk at least 19 calibration titles are required. Incomplete pinned coverage, duplicate content, unavailable forecasts or inadequate sample counts cannot produce a finite bound. Cross-validation MAE is still diagnostic. The scope is only the pinned experiment, not the full production catalogue, adaptive posterior or perceptual quality. No production stopping certificate is activated. Research: https://proceedings.nips.cc/paper_files/paper/2024/hash/b204de7078301292a8876a762eed3dcb-Abstract-Conference.html ; https://proceedings.mlr.press/v306/xie26c.html ; https://doi.org/10.1145/3736575.

### Device scheduling and isolated throughput experiments

The shared engine optionally leases a physical device around admission and candidate measurement, never around adaptive proposals or nested finalist validation. A folder run with `--parallel-devices` starts at most one file worker per verified physical GPU and allows one candidate per GPU at a time; software candidates are exclusive. The default folder mode and single-file solver comparison remain serial. The scheduler is process-local; do not launch independent optimizer processes against the same devices during a benchmark. To compare throughput on an identical pinned workload run `--measure-folder <folder> --throughput-capture <v1-plan.json> --timeout-seconds N` and repeat with `--parallel-devices`, using a plan supported on every source. Capture bypasses observation reuse for fair fresh encode timing. Compare completed coordinate counts and live candidates per wall-second before interpreting any speedup, and reject incomplete pairs. Reports identify throughput capture separately; forecast replay refuses throughput-contaminated timings. Normal exact-cache reuse remains enabled outside fixed captures. No concurrency increase beyond one per physical GPU is authorized by this implementation.

Exact measurement reuse remains ahead of live dispatch. Normal parallel searches tag their stored costs with the scheduling mode; cached VMAF/size remain reusable when exact scope and command match, but cross-mode encoding duration and probe costs are excluded from the current timing model. Isolated warm starts exclude parallel costs. Fixed throughput captures bypass this cache altogether. `--file-limit 10` explicitly selects up to ten supported files without changing the default folder cap.

### Shared desktop and CLI measurement scope (v27)

Both live clients now use the same CPU-budgeted FFmpeg execution (the standalone client retains its local-input restrictions), canonical exact observation identity, command fingerprint and SQLite observation store. Fixed captures retain their explicit single-thread measurement conditions and bypass cache reuse. Desktop writes complete, valid pathless observations to the same identity rather than a separate desktop-only warm-source scope. Desktop's independently verified review artifacts remain mandatory; a pathless observation does not establish a playable review or authorize publication. Desktop review wall costs are labelled separately from CLI and parallel timing. The desktop also uses the shared device scheduler for adaptive probes and held-out finalists. Measurement v27 isolates earlier single-thread live CLI results while preserving their stored historical evidence. Cross-client skipped encodes are possible on the CLI when command and exact scope match; desktop still needs matching verified artifacts for approval. Runtime verification of sharing and physical-device overlap remains required.

### Exact observation retention

The shared SQLite store retains distinct coordinate/command/timing observations by default. Its existing database keys are upgraded transactionally without deleting payloads. Updating a matching observation touches only that record instead of decoding, reserializing and trimming the whole source history. The 256-entry limit applies only to ranked cross-source warm starts; exact reuse is not capped. Explicit retention limits remain available for callers that deliberately request them. The CLI prefers the newest compatible timing record before using exact quality/size from a different timing context. Repeated measurements in the identical command and timing context retain the latest result, not a separate historical trial log; fixed benchmark captures remain independent.

### Ephemeral native reference reuse

Normal standalone and desktop searches now prepare lossless FFV1 scoring references once per exact source/window scope within a file operation. Each clip must preserve the complete native frame count, decoded timing and color/geometry evidence, and the full per-frame SHA-256 sequence from FFmpeg's native framehash muxer. A mismatch uses the original source explicitly. Raw and symmetric denoised scoring reuse the verified clip; encoder candidate inputs remain the original file, so hardware decode and encoder admission are unchanged. Private clip files are released at operation end, never serialized into the durable observation store; unconfirmed process termination preserves files. Fixed benchmark captures and calibration continue to use their original input route. Native FFmpeg 7.1.5 control checks on 8/10-bit CFR/VFR sources yielded identical frame hashes (41 CFR or 35 VFR frames per sampled window). Integration coverage exercises the shared service and memoized clip reuse; full VMAF equivalence and benchmark workstation throughput are still required. The extra lossless preparation cost is not a measured speedup.

### Rejected seeds and finalist alternatives (search v44)

Lexicographic excludes attempted coordinates before proposing a probe. A rejection without a score consumes a probe in its family, but is not a quality observation or proof about other coordinates. On independent validation, the existing frontier remains first; after definitive rejections, other eligible measured candidates may be audited in the remaining budget. Insufficient or rejected evidence still cannot authorize output.

### Target FFmpeg release verification

For final benchmark workstation evidence launch the existing CLI or desktop process with `TOTALITY_FFMPEG_REQUIRED_VERSION=9.1` (PowerShell: `$env:TOTALITY_FFMPEG_REQUIRED_VERSION='9.1'`). The shared measurement fingerprint probe checks the actual executable release before accepting measurement evidence; 9.1 patch and vendor builds are accepted, other releases and unidentified snapshots are rejected. CLI measurement reports include the exact FFmpeg build token alongside the existing binary fingerprint. Earlier FFmpeg 7.1.5 native controls remain preliminary. This guard does not install or replace FFmpeg and does not establish hardware throughput or publication calibration.

### Reference scoring authority (v28)

The transformed reference, not an encoded candidate's metadata, establishes the scoring basis across all tuning windows. Candidate validation checks the contract without replacing it; partial sample reuse additionally requires matching color and range provenance. Desktop receipt validation uses the shared metric-contract validator. Historical v27 observations remain stored. SQLite batch insertion uses the same atomic write path as single insertion, and the retention regression exercises over 256 coordinates in one transaction. Process cancellation tests publish the child PID atomically before attempting cancellation, eliminating the empty-file readiness race.

### Unbounded default search and consistent finalist ordering (search v46)

Normal desktop and standalone searches have no automatic wall-clock deadline. Explicit standalone `--timeout-seconds` and fixed benchmark capture budgets still apply, and desktop explicit candidate limits and cancellation remain authoritative. A finite configured catalogue is the current termination boundary; a repeated sample response is not a convergence certificate, and the calibrated upper bound is not yet available for production stopping. Held-out audit starts after tuning using the final complete canonical ranking, rather than interleaving audit work or comparing winners pairwise. A bounded run reserves its audit time inside the total budget. A validated finalist must still pass original-reference quality and size gates; insufficient evidence never promotes an unaudited candidate.

The live Lexicographic solver covers encoder/device/depth lanes before refinement and is not subject to the historical five-probe replay limit. Both bit-depth lanes are exposed immediately where supported, and attempted roots activate encoder controls. The adaptive objective maximizes bounded expected quality improvement per predicted wall-second, weighted by size feasibility and completion probability. It uses a common structural P5 only when every finalist has measured source-residual and denoised structural evidence on the same windows; raw acceptance remains unchanged and no grain-preservation claim is inferred. This is an acquisition heuristic, not a calibrated optimality certificate. Pareto reporting is independent of the acquisition heuristic.

The hierarchical solver restricts proposals to the least-explored family without restricting the shared coordinate evidence, and tries the next family if the first cannot fit. Structural quality training excludes incompatible quality scores while retaining their measured size and timing evidence. The tuning stop and elapsed-time receipt are recorded before independent audit; incomplete desktop searches cannot become completed-cache receipts.

The constrained-Pareto solver treats the observed frontier as a proposal preference, not a pruning proof, and retains shared evidence across all legal families. Complete untimed measurements establish the acquisition incumbent without supplying invented costs; forecast support refers to actual quality training coordinates.

An individual predicted dispatch overrun defers only that unattempted coordinate for the remaining bounded run; the engine reselects among other eligible coordinates without treating deferred points as observations. Lexicographic proposals respect the live size ceiling, eligibility, warm-start and bounded GPU/software selection policy.

Search v47 activates baseline and control coordinates per encoder/device/preset root, including roots with explicit depth only. Comparable uncalibrated v1 structural scores can inform diagnostic proposals, but mixed-model or uncalibrated evidence cannot produce an accepted frontier or finalist. The acceptance contract is unchanged.

Desktop review records the shared stopping receipt on measured checkpoints and the selected candidate. If a partial search has no qualifying observation, a quality or size miss is reported as insufficient evidence, rather than a conclusive rejection of the unmeasured catalogue. Metric incompatibility remains a separate acceptance failure.

### Search evidence versus perceptual acceptance (measurement 32 / search 48)

Resolution is model eligibility evidence, not perceptual calibration. Native SDR VMAF v1 measurements remain uncalibrated; held-out encoder observations retain that status and may seed compatible searches, never promote a measured candidate to an acceptance contract. Previous measurement/review identities are invalidated by the measurement revision. CLI reports and desktop stop logs expose up to three distinct diagnostic Pareto alternatives (highest measured quality, smallest projected file, fastest measured encode, then other frontier points if extrema coincide); they do not authorize publication. An independently established model-specific acceptance contract and runtime verification are still required. The GP now reuses completed Cholesky rows within one engine invocation, invalidating an affected suffix if the coordinate basis changes; no persistent or competing model cache is introduced.

### Search 49 — censored sampled-size feedback

A prefix whose bytes already exceed the full sampled size ceiling is a proven infeasible coordinate, not an exact rate or a quality observation. The shared acquisition objective now discounts local proposals using kernel-weighted feasibility evidence from these censored rejections, including during untimed coverage. The CLI passes its existing live rejection list through the shared engine; it may prune proven size failures even while quality acceptance is uncalibrated. No settings are removed based on neighboring rejections, no quality is imputed, and no calibrated stopping certificate is claimed. This is a first-pass acquisition heuristic; benchmark A trace replay and matched benchmark workstation runs must establish its effect on rejection rate and time to best observed candidate.

### Search 50 — feasibility-first transfer

Default CLI and desktop acquisition screen predicted oversized points, use nominal one-sided Gaussian size bounds, and rank quality improvement within the screened region. Cross-title observations come from the existing SQLite store. See the [mathematical specification](optimstream-mathematical-model.html) for equations, assumptions, stopping semantics and verification requirements.

### Search 51 — sign-checked soft compression trends

Higher native CQ/CRF/ICQ/CQP means stronger compression, so expected rate and fidelity slopes are negative and savings slope positive. The shared GP now fits channel-specific linear mean trends from within-family contrasts with a one-sided ridge penalty for contrary slopes; residual GP fitting remains authoritative and contradictory slopes remain possible. Local likelihood weights attenuate the directional feasibility extrapolation as live support grows. The prior is not a hard monotonicity assumption. See the MathJax specification for the sign conventions and equations. CI and held-out calibration are separate verification levels.

### Search 52 — hierarchical censored model and adaptive qualification

Production acquisition uses lane-specific hierarchical Gaussian processes with source-rate covariates, a shared cross-title kernel learned from historical marginal likelihood, soft signed mean slopes, and sequential Gaussian moment projection for censored log-rate lower bounds. Log-space constrained improvement preserves very small positive gains. The shared stopping path evaluates all unresolved coordinates before certification, not only screened proposals. The optional isolated CLI qualification mode `TOTALITY_OPTIMSTREAM_ADAPTIVE_QUALIFICATION=1` records complete live-route evidence; `node scripts/optimstream-forecast-replay.mjs --calibrate-adaptive manifest.json` computes a simultaneous title-level conformal envelope over the full adaptive replay. Manifest specifies captures, trainingTitles, alpha, toleranceP5 and historyLimit (1–512, at least one per training title). A finite receipt can be explicitly supplied through `TOTALITY_OPTIMSTREAM_ADAPTIVE_CALIBRATION` for a fresh, unbounded isolated CLI search with identical scope/catalogue. Qualification and runtime use frozen training history; ordinary runs continue dynamic learning. Desktop review requires separate timing qualification. No empirical receipt or runtime validation is asserted. See [MathJax specification](optimstream-mathematical-model.html).

### Revision 54: shared Pareto coverage and three roles

Inspired by [ε-PAL](https://jmlr.org/beta/papers/v17/15-047.html) and [adaptive Pareto active learning](https://arxiv.org/abs/2006.14061). The shared hierarchical GP now prioritizes optimistic uncovered quality/savings gap per predicted second, subject to the existing size-feasibility screen. The calibrated stopping statistic is the maximum of the additive epsilon-cover gap and the missing dominated hypervolume in the unit quality/savings square, expressed as percentage points; it is not scalar P5 regret. The independent-title receipt uses `toleranceParetoPercent` and revision 54; earlier receipts cannot certify this trajectory. The three diagnostic roles are highest quality, smallest file, and balanced (maximum product of gains from the two observed endpoints), with coincident winners merged. The same profile selection is used for qualified evidence with known size ceilings; publication remains independently gated. No nominal confidence interval, time cap, or plateau is a calibrated convergence certificate. Replay and held-out calibration are required before enabling a certified stop.

### Revision 55: nested quality-relative knees and whole-file economics

The shared selector uses the exact measured feasible quality maximum as its reference. Existing profile differences define provisional relative allowances (narrow: P5/mean 1/1, CAMBI +3; broad: P5/mean 5/3, CAMBI +7). High fidelity uses a narrow-band maximum chord-deviation knee; balanced uses a broader-band knee at least as small as high fidelity; space saver minimizes size inside the broad band. Repeated winners merge. Both diagnostic and qualified selection use this policy without changing the independent perceptual publication gate. Projected whole-file savings, original-file percentage when available, estimated encode seconds and break-even bytes per compute second are reported; the standalone report also includes search time. Explicit `transcoding.bytesPerComputeSecond` in defaults enables a prospective cost veto. Null leaves the veto unset, not a fixed default savings threshold. Unknown timing cannot justify encoding under a configured valuation. The joint calibrated Pareto criterion remains the convergence authority; future-search economic stopping and independent title calibration remain to be validated.

### Revision 56: economic exploration stop and adaptive knee prominence

Knee prominence adapts to distinct skyline resolution (half median normalized quality spacing times configured `transcoding.kneeSensitivity`, default unit multiplier); straight-line floating-point cancellation cannot create a knee. A positive explicit bytes-per-compute-second valuation enables a whole-catalogue model-based economic stop. It compares the largest optimistic incremental byte-equivalent gain at equal-or-better P5 against the cheapest predicted next probe, preserves exploration for possible peak-quality improvements and unknown timing, and reports `estimated-economic-stop` separately from calibrated convergence. It is disabled during qualification/calibrated replay; no unqualified stop becomes a certified optimum. The optional resource valuation remains unset by default; live benchmark A and independent title tuning remain required.

### Revision 57: ordinary-run economic convergence

Normal desktop and CLI runs automatically assess economic convergence, without loading a qualification receipt or separately scanning titles. Null `bytesPerComputeSecond` now means measured opportunity cost: take the highest-P5 positive-saving timed observation for each compatible title, and the median byte-saving productivity across those titles (the current file supplies cold-start evidence). Historical probe timing includes scoring overhead. This is an explicit resource-allocation heuristic, not a storage price or calibrated guarantee; a numeric override represents an actual compute valuation. Zero disables the economic cutoff. Compare full-file potential additional savings at equal-or-better P5 with the cheapest forecast probe. Preserve exploration for any possible higher P5, unknown probe costs, and incomplete evidence. A predicted oversize coordinate remains eligible for discovery when no nominal mean-feasible proposal exists. During ordinary runs, compare the chosen probe's raw nominal envelope to subsequently measured evidence and widen future economic envelopes by the largest observed miss. These residuals are adaptive observations, not independent calibration or certification; normal observations continue to feed the existing shared cross-title model. The optional independent-title qualification machinery is retained for research/replay, not required by normal optimization. Report the live economic assessment (including valuation basis, potential quality improvement, bytes and cost) with each modeled proposal. No quality acceptance/publication rules are relaxed. Multi-axis mean/CAMBI uncertainty, prospective holdout audit of every profile and empirical replay remain separate verification work.

### Revision 58: joint quality protection

The ordinary economic assessment learns mean VMAF and log(1+CAMBI) in the same hierarchical model as P5, rate and probe duration. An incumbent covers an optimistic untested coordinate only if its P5 and mean are at least as high and its CAMBI is at most as high, simultaneously. If no such incumbent exists, preserve exploration even when the estimated byte gain is small. Missing quality forecasts prevent economic stopping. Observed prequential envelope misses in all four response dimensions widen subsequent envelopes automatically. Transfer observations reuse already stored mean and CAMBI, without a separate calibration scan or schema migration. These bounds are empirical and may be conservative; they do not certify the entire untested search space.

### Shared independent profile panel

After tuning, desktop and CLI measure every distinct selected profile on the same independent windows. Coincident roles and subsequent publication audit reuse the panel's measured result, not a new encode. Report tuning picks, observed/rejected/insufficient holdout status and diagnostic re-selection among observed holdout finalists. The panel never promotes uncalibrated VMAF results to publication qualification. Short clips with overlapping windows cannot supply independent evidence. Existing selected-profile publication checks remain unchanged; holdout re-selection is diagnostic, not automatic replacement of a requested profile.

### Chronological economic stopping replay

Run `node scripts/optimization-replay.mjs --replay-stopping <report.json> <trace.jsonl>` on an existing, exactly source-bound isolated CLI measurement report and trace. No FFmpeg, separate capture, calibration or source modification is needed. Replay refits the canonical proposal and economic assessment at each chronological prefix of recorded tuning coordinates, supplying only then-available scores, censoring evidence and probe costs. It reports all three choices, stopping reason, forecast assessment, cumulative known probe work, first economic stop, and agreement with final recorded choices. This is a retrospective recorded-coordinate experiment, not the original production trajectory or full-domain evidence. Cached/cross-title observations and online residual state are explicitly excluded from this replay because historic traces do not preserve all their arrival/timing provenance. Missing quality evidence stays unresolved. The full legal catalogue count is retained for comparison, and no optimum certificate is emitted.

### Revision 59: explicit encoder capability rejection

An encoder smoke test's exact NVENC weighted-prediction capability refusal for a command requesting weighted prediction is a negative capability receipt, not a scored observation. Ordinary searches exclude its exact encoder/device/preset/depth/control/rate-control family across CQ values for this run; other controls, devices and presets remain eligible. No generic encoder initialization error, missing frame, timeout or resource error establishes unsupported capability. Unverified attempts remain unresolved and prevent an economic stop; log their coordinate keys and failure class together with the unsupported count. Resolved counts include explicit capability exclusions, without fabricating size or quality data. Negative receipts are intentionally run-local; an exhaustive desktop cache checkpoint is not persisted when its coverage depends on these receipts. Ordered qualification/capture retains its original pinned contract. Further explicit hardware rejection messages require evidence before extending the classifier.

### Revision 60: feature capability and dimensionally consistent uncertainty

An explicit NVENC weighted-prediction hardware refusal now excludes the requested feature across all presets, CQ values, depths and control combinations on the same encoder/device during the run. Other devices/codecs remain eligible. A conflicting previously verified positive feature observation prevents broad exclusion and is reported as unresolved. The learned economic envelope no longer shares one residual across log-rate, normalized P5, normalized mean and log-CAMBI: each response retains its own largest observed prequential miss. A rate or banding prediction miss must never inflate P5. Diagnostics identify the maximum feasible P5 bound's coordinate, nominal bound, model mean/SD and P5 residual, and report the count and highest-P5 joint-quality blockers with their metric bounds. The nominal Gaussian upper bound can still reach the physical maximum where evidence warrants it. No artificial quality ceiling or arbitrary early termination is introduced. This remains an empirical stopping heuristic, not a quality guarantee.


### Revision 61: Bayesian stopping-directed acquisition

Ordinary economic search prioritizes unresolved joint-quality corners, then unknown probe costs, then potential storage improvement. It ranks within each category using posterior binary decision entropy per predicted probe second (observed mean probe duration when the lane has no timing), accounting for deadline completion probability. Gaussian marginals and maximum single-incumbent coverage approximate feasible novelty; this is a local information-gain proxy, not full joint GP entropy search or a stopping certificate. The same joint quality/net-storage comparison is used for acquisition and stopping. Predicted oversize does not prevent probing a potentially feasible blocking corner. Unchanged encoder/device evidence reuses exact posterior predictions; a change to any fitted channel invalidates that lane. Measured Pareto evidence is reduced only by joint dominance. Measurement version remains unchanged; search and calibration revision advance. Validate against saved benchmark A trace and independent GPU finalists before relying on runtime performance.

The independent-Gaussian rectangle probability and decision entropy are supplied by the pinned FluxCommon optimization package. Media-specific incumbent rectangles, clipping and timing remain in the OptimStream adapter. Where measured wall time is unavailable, use measured encode duration rather than a fabricated time constant.


### Revision 62: one-step Bayesian decision utility

Supersedes the ordinary economic optimistic-corner veto and pointwise entropy acquisition. The terminal utility is the dominated volume of **measured** feasible points in the unit cube (sampled savings fraction, P5/100, mean/100, 1/(1+CAMBI)), scaled by whole-source bytes. This is an explicit byte-equivalent multiobjective preference model, not the independently calibrated publication contract. FluxCommon integrates expected incremental volume over the disjoint complement of the complete measured frontier under the independent marginal Gaussian surrogate. The next probe maximizes expected gain minus its own estimated compute cost; stop when all unresolved legal probes have nonpositive net value and evidence is complete. The entire remaining volume is a cheap upper bound on any probe's gain. Unknown lane timing uses observed comparable probe duration, or observed encode duration if wall timing is unavailable. Optimistic quality corners remain diagnostic only. The one-step Bellman rule does not solve the full multi-step knowledge-gradient problem or guarantee global optimality. No time cap, arbitrary quality ceiling, or change to final measured qualification. Offline replay and runtime qualification remain required.


The same adaptive residuals now widen their corresponding Gaussian standard deviations by the residual divided by the existing nominal normal quantile; this is a heuristic uncertainty correction, not calibrated coverage. `gainIsUpperBound` distinguishes volume screening from actual posterior expected gain. `search-choice.selectionTiming` and `economicAssessment.objectiveTiming` separate catalogue preparation, fitting, prediction, and utility evaluation wall time, with cache hits and misses. Traced CLI runs emit `search-replay-seed`, including the ordered catalogue, exact initial evidence, compatible timings and transfer observations, even when manually stopped. These are private trace inputs, not publication authorization.

### Full-domain offline replay

Run `node scripts/optimization-replay.mjs --measure-file <absolute-path> --replay-seed-only 2> seed.jsonl` to export the current source-bound cached state and full legal catalogue after preflight, without dispatching tuning or finalist probes. Then `node scripts/optimization-replay.mjs --replay-search seed.jsonl` evaluates the live production engine offline. With a complete trace, recorded measurements are revealed only when the engine asks for that exact coordinate. Missing outcomes stop replay explicitly; exit code 2 identifies incomplete counterfactual coverage. A seed-only snapshot of a later cache is not the original interrupted run's initial evidence. Ordinary unbounded isolated search only; other modes are rejected. Replay choices are diagnostic, not independent validation.

The fixed per-round frontier is compiled once by FluxCommon; each distinct marginal interval is integrated once per candidate, preserving the same Pareto box sum. Timing measurements remain required to quantify improvement on benchmark A.

### Endpoint reuse and matched-title qualification

The pinned FluxCommon 0.7.2 evaluator reuses Gaussian endpoint moments within each marginal and retains the last identical marginal between successive candidates. The same Pareto utility and stopping decision remain authoritative. Profile actual scoring wall time before claiming speedup.

Animation benchmark C's watchdog-limited full-title run (13 probes, 10 NVIDIA HEVC, best sampled P5 89.03) is not an estimate of attainable peak quality. For controlled qualification, freeze the full-title source identity, three production tuning windows, VMAF v1 model, bit depth, hardware and byte-rate ceiling. Capture the incumbent NVENC HEVC P6 CQ30 and higher-fidelity CQ28/26/24 anchors, plus NVENC AV1 P5 CQ30/28/26/24 anchors, where legal on the verified device and depth. This is a separate measurement-only comparison, not a new production acquisition schedule. Apply the same size ceiling to measured rates; compare only complete, matching scores. Independently audit the feasible quality/savings leaders on disjoint scenes using the existing finalist path. Report measured quality, size and timing alongside the adaptive run, and keep the source unchanged. No acceptance-floor calibration is implied by relative score comparison.

### Revision 63: cross-encoder title prior

Economic search no longer restricts a priced decision to an unseeded hardware lane or reserved software slot when measured feasible evidence exists. It ranks the legal domain using the same terminal utility and cost comparison. P5 and mean use empirical-Bayes prior moments from other encoder/device lanes of the current title, with equal lane weight and the weak bounded-quality variance divided by the number of represented lanes. Cold lanes receive the prior mean and variance; sparse fitted quality channels regularize residual variance by one prior residual degree of freedom. No CQ scale, slope or measured output is borrowed across encoder lanes. Unchanged predictions are cached only with matching prior moments. This is a modeling change, not independent calibration or a guarantee of improved exploration. Validate on matched-title replay and disjoint finalist scenes; retain the existing measurement version and final output gates.

### Revision 64: correlated two-step receding horizon

The ordinary unbounded economic solver evaluates the exact one-step utility across the full legal domain, then approximates the Bellman continuation option on a finite diverse shortlist: the two highest immediate net-value settings in each normalized compression tercile per encoder/device lane, and its cheapest setting. A first measurement whose cost exceeds all remaining hypervolume cannot have positive value even with a subsequent measurement. FluxCommon integrates first-probe gain analytically and evaluates 16 deterministic antithetic Halton normal fantasies for the conditional second-probe optimum, including the option to stop. The posterior covariance is conditioned on current observed evidence, not merely a prior kernel, for fitted channels; cold channels retain their weak prior, and independent lanes have zero covariance conditional on fixed empirical priors. Residual inflation contributes independent discrepancy. Oversize fantasies condition on a rate lower bound and reveal no other channels. Hyperparameters and expected probe costs are fixed within each fantasy. The approximate value of the two-step policy equals immediate expected gain minus first cost plus expected positive best conditional second net value; use it for acquisition and stopping. Recompute after every real measurement; never dispatch speculative measurements. Bounded comparison mode retains its existing one-step decision. This restricted quadrature is not a full-domain or arbitrary-horizon optimality certificate. Calibrated publication gates are unchanged. Measure shortlist coverage, timing, and recommendation quality before relying on this approximation; diagnostics report horizon, candidate count, fantasy count and estimated continuation net value.

### Revision 65: relative native-quality recommendations without calibration

Native VMAF v1 is usable for relative ranking directly on the current title: highest observed fidelity, measured quality/rate knee, and smallest feasible output. Legacy absolute thresholds and relative degradation bands are not transferred to native VMAF v1. Search, desktop and standalone share selection and comparable-score rules. Independent disjoint finalist measurements remain required and use the same selector; reports distinguish sampled relative recommendations from absolute perceptual acceptance. A small-file endpoint can have lower quality, explicitly reported with its metrics. Exact observation cache identity and measurement version are unchanged. No source replacement or full-output activation is authorized by a relative recommendation alone. The publication boundary is deliberately separate; the existing final-output verifier still requires a replacement contract, so app and CLI fail before an expensive encode rather than treating a relative score as authorization. Future publication must verify actual output quality, size, playback, and explicit approved tradeoff without reinstating an offline calibration prerequisite.

### Final-output verification without calibration

The actual staged output must reproduce or improve all three pooled finalist metrics (mean, P5 and CAMBI) on the exact approved held-out windows. This conservative zero-regression comparison is a deliberate policy choice rather than an absolute quality threshold; real whole-file encoder context can cause a rejection. A separate additional panel is measured and reported, with exact frame alignment and matching native scoring contract, without cross-scene score thresholds. Existing explicit review, stream, decode, savings, source identity and publication checks remain in force. Unsupported or missing finalist evidence fails closed. Native scores do not establish perceptual equivalence on all unseen scenes. Device execution remains to be qualified.

### Shared held-out selection

The common finalist panel now re-ranks its complete feasible observations with the same profile selector as tuning. Tuning order is not treated as held-out evidence. Incomplete panels cannot qualify a relative winner; if every measured finalist definitively fails, the existing alternate-candidate audit may continue. Both app and CLI consume the same helper. The held-out comparison remains restricted to tested finalists, not a global optimum. Metric-contract mismatch fails closed.

### Lookahead evaluation reuse

Pinned FluxCommon 0.9.1 reuses the measured incumbent box partition, subtracting only each feasible fantasy, and computes the continuation of a repeated censored first-probe event once. This preserves the fixed-count two-step policy. The shared library also offers experimental adaptive numerical refinement; its synthetic accuracy evidence is not an OptimStream-specific tolerance. A measured full-domain replay and an explicit consumer accuracy/cost budget are still required before adopting refinement as a production decision criterion. Fixed 16-fantasy sign decisions can be wrong near zero; they are model-based estimates, not global or numerical certificates.

### Experimental numerical refinement (opt-in replay)

Use the existing pinned FluxCommon JS 0.9.1 engine (`969e3617d7c61dd9c73de7fd7042e983199da1ed`). The ordinary fixed 16-fantasy search remains unchanged. To compare the production engine's acquisition path with experimental numerical refinement on the same source-bound recorded outcomes, run the existing `--replay-search trace.jsonl` once normally and once with `--lookahead-refinement options.json`. The options file contains exactly `initialFantasyCount`, `maxFantasyCount` (on the doubling schedule, at least four times the initial count), and positive `absoluteTolerance` in normalized hypervolume units. Example exploration values: 16, 1024, .001; these are NOT a production tolerance or user acceptance threshold. The experimental receipt records the options, actual resolution, refinement status, history and ranking stability. The unresolved sign blocks economic stopping; a supported negative sign remains a restricted model-based estimate rather than a mathematical certificate. Positive one-step/full-catalogue value still prevents stopping. Existing measurements, final-output gates, default solver, recorded results, and files are preserved. Missing counterfactual outcomes remain missing, as before. Actual matched-title replay and GPU timing are required before enabling refinement by default.

### Revision 66: production refinement before economic stopping

When the full-domain immediate net value is positive, the existing 16-fantasy two-step ranking remains in use: an immediate action already justifies continuation. When immediate net value is nonpositive and a second action is possible, the default solver uses FluxCommon's nested 16–256 fantasy refinement. The numerical tolerance is 1% of the smallest strictly positive shortlisted probe cost, expressed in normalized utility units; this is an explicit engineering resolution choice, not a VMAF threshold or an empirically certified error bound. The refinement receipt records the tolerance and its provenance. Unresolved estimates continue exploration; a supported negative sign remains only a restricted posterior decision. Exact no-action or whole-remaining-volume cost bounds still avoid unnecessary quadrature. Replay can override the numerical settings. Verify full-title search timing and recommendation quality before interpreting this as a production performance improvement. Existing score evidence and source protection are unchanged.

### Independent continuation pruning

FluxCommon JS 0.9.2 skips independent continuation actions whose unconditional one-step net value cannot exceed the current conditional best. A matched isolated execution of the previous and new JS sources used 16 actions in four independent lanes, correlated within each lane, 143 uncovered boxes, and 32 fantasies. Median of three alternating runs: 1138 ms before, 461 ms after (2.47x); all one-step, continuation and total values were bit-identical. This measures the lookahead kernel, not full-title throughput. Production refinement settings and measurement identity remain unchanged.

### Shortlist coverage bound (strict replay)

FluxCommon JS 0.9.3 exposes the optional-second-action ceiling. OptimStream reports `shortlistCoverage` when the full-catalogue immediate net estimate is nonpositive. It counts cost-admissible omitted coordinates and bounds the maximum two-step net value in each affected encoder/device lane using the largest expected first gain, smallest first cost and smallest possible second cost. Independent outside-lane second actions cannot improve a nonpositive immediate net estimate. `bounded-omissions` is conditional on the nominal posterior and cost inputs; it does not certify the approximate Gaussian integrals, moment matching, quadrature or global optimality. `enumerated` means all cost-admissible actions were included, not that all legal settings were measured. `unresolved-omissions` explicitly identifies that the shortlist cannot rule out further value. Replay may add `requireCoverage: true` to the existing refinement options. It expands each affected compression bin by one additional ranked candidate, then blocks economic stopping if omissions remain unresolved. This is deliberately opt-in because the bound can be loose and strict exploration may be much slower. Production acquisition and stop behavior are preserved apart from diagnostic reporting. The strict replay can stop at a missing recorded counterfactual; it cannot manufacture a measurement.

### Tighter shortlist diagnostic ceiling

FluxCommon 0.9.4 supplies the perfect-information payoff ceiling. For each encoder/device lane, maintain the sum of individual positive payoff ceilings and the maximum of immediate net minus its own ceiling. Their sum bounds the best first action plus the option over all other actions in the lane, conditional on the coherent joint model. Combine by minimum with the earlier remaining-volume ceiling. The reduction uses constant memory per lane and no additional fantasies. Conditional moment matching for oversize events is approximate, so this is not a certified bound on the numerical approximation. Strict replay remains experimental. In ten synthetic six-action, four-axis domains with two independent lanes and all first net values negative, the full 128-fantasy calculation favored stopping in every case. The previous volume ceiling failed to exclude omissions in all ten; the tighter per-action perfect-information bound reduced the maximum lane ceiling from a range of .5225–.6175 to -.00568–.07212 and excluded omissions in one case. The production aggregation is at least as conservative as the per-action calculation (using a separate maximum and sum, then the earlier lane volume bound); actual full-title applicability and runtime remain unmeasured. Do not change the production stop gate on this evidence alone.

### Box-decomposed payoff ceiling (strict replay only)

FluxCommon JS 0.9.5 tightens the perfect-information ceiling by allocating probe cost proportionally across the disjoint Pareto boxes and bounding each positive payoff using shifted marginal integrals. Strict coverage replay uses the minimum of this and the previous chord ceiling. Ordinary production retains the cheap chord diagnostic. On the same ten synthetic six-action domains used above, the sum of individual payoff ceilings was 6.2–10.2% smaller; the maximum lane upper bound narrowed to -.00965–.06681, permitting exclusion in two of ten cases rather than one. These are synthetic bound comparisons, not validated production search speedups. The extra marginal integrations are deliberately restricted to opt-in coverage replay until matched full-title timings and evidence are available.

### Matched recorded policy comparison

Run `node scripts/optimization-replay.mjs --compare-search trace.jsonl options.json` to compare ordinary production search with explicit refinement/coverage options against the same source-bound recorded outcome oracle. Both runs start from independent solver state. Report common decision prefix and separate preparation/objective timing receipts; the first divergence includes each decision (or null), and both full results preserve missing outcomes, choices and stop reasons. Subsequent different decisions are not a matched timing or quality comparison. Exit 2 if either trajectory lacks complete stopping evidence; no output is encoded. Timing is exploratory single-run timing, not a repeated benchmark or a device throughput claim. Seeded replay preserves the engine's actual stopping inputs, including a missing feasible proposal. Both standalone and matched replay use the same `replayComplete` outcome: exhaustive, calibrated or estimated economic termination with no missing requested observation. Other outcomes return exit 2. This is replay completion, not optimality or independent output qualification.

### Posterior cache invalidation from full benchmark A trace

The interrupted revision-66 full-episode run had 13 selection decisions, 336.14 s total selection time, 267.90 s posterior prediction and 0.96 s two-step lookahead; every decision reported zero fully cached predictions. Changing empirical quality priors invalidated unrelated rate, cost and banding channels. Cache entries now use separate signatures of actual model inputs per channel; unchanged predictions (including unavailable channels) survive another channel's update. `cachedChannels` and `freshChannels` expose partial reuse. The fitted models, scoring, measurement identity and search revision are unchanged. A cold-cache/warm-cache regression covers a changing other-lane prior. Full-title runtime improvement must be measured. The trace also has a different SHA-256 from the queue's expected source and contains only cross-source historical observations; do not weaken content identity to reuse them as exact measurements.

### Revision 67: seed hardware before economic refinement

The CLI now loads ranked warm-start parameters only for the exact source digest. Cross-source evidence is loaded once as hierarchical transfer observations, not as unused candidate-only suggestions. The existing `compatibleWarmStarts` trace count therefore counts same-source seeds for new CLI runs. Exact cached coordinates are excluded from fresh proposals.

The full benchmark A revision-66 run demonstrated that the initial hardware coverage condition stopped applying immediately after one feasible QSV observation. The remaining legal NVIDIA lanes received no measurements while software tuning continued. Revision 67 reuses the existing encoder/device/depth seed restriction until each eligible hardware lane has been attempted. During the restricted seed round the canonical hierarchical objective forecasts only eligible seed coordinates, uses the existing immediate acquisition, and cannot issue a global economic stop. Ordinary full-domain economic lookahead resumes after coverage. If the restricted objective has no proposal, existing unrestricted fallback remains. Explicit same-source warm starts still take precedence; cross-source measurements remain priors, not current incumbents. This intentionally spends one probe per eligible hardware depth lane even when the model predicts negative immediate gain. The change addresses coverage starvation, not guaranteed quality or speed. Measurement identity remains v32.

### Bounded economic stopping

The Lower Decks deadline-only comparison on `91d149c5` exposed a structural limitation: the hierarchical objective's former eligibility predicate required an unbounded run for both calibration and economic stopping. Keep calibrated convergence unavailable on bounded runs. For ordinary bounded economic search, permit the existing model-based stopping receipt only after full forecast coverage, resolved attempted coordinates, known costs, nonempty measured evidence and a positive compute valuation, when **every** first-probe estimated cost is at least the full remaining normalized Pareto utility volume converted to bytes. No continuation can add more than that volume, even with free perfect subsequent information. This is a sufficient cost-model bound, not a measured quality certificate; it does not authorize stop during initial hardware coverage or incomplete numerical lookahead. Strict replay coverage requirements are unchanged. Tests cover bounded high-cost, positive-value, unresolved-attempt, coverage-only and calibration cases. Actual stopping frequency on Windows is unverified.

Bounded finalist allocation retains the existing 20% share of the total budget (for budgets of at least 30 seconds), without the former fixed 60-second maximum. This prevents the reserve from remaining flat as the user increases the operational budget. A completed independent panel is still required; the revised allocation is not a guarantee that all three audits finish.

### Observed-cost finalist reservation

Bounded live CLI search starts with the existing provisional reserve, then increases it from completed, comparable tuning probes: one observed cold preparation cost plus the longest complete post-preparation probe times the number of objective roles, with conservative scaling for a longer audit panel. This is a measured planning estimate rather than a guaranteed bound on unseen scenes. Do not use truncated samples or old timing records for the estimate. The tuning deadline and cancellation timer share the same budget authority; the overall deadline never moves. Capture/calibration and unbounded desktop execution retain their existing contracts. Reserve adjustments are traced; all distinct finalists still require independent evidence. A shortfall remains explicit rather than promoting an unaudited result. Verify panel completion and wall time on the Windows test host.

### Dispatch-fit selection

The Lower Decks comparison recorded 64 predicted-no-fit dispatch rejections after solver selection (about 34 s of reported selection wall time). The live engine now passes the existing FluxCommon dispatch-budget admission rule into the shared objective. All forecasts still contribute to the full economic assessment; known non-fitting actions are excluded only from the dispatch ranking. Unknown timings remain eligible. The final dispatch gate still checks the actual remaining wall time, because selection and admission also consume time. The selection receipt records the number of screened coordinates and distinguishes an operational no-fit result from a model's lack of a feasible proposal. Economic and calibrated stop receipts retain precedence over an earlier dispatch deferral. Direct mathematical experiments can omit the live dispatch-fit constraint. No measurement identity, candidate domain, or publication gate changes; a matched hardware run is required to quantify saved time.

### Revision 69: bounded optional-continuation bound and truthful diagnostics

The previous bounded stopping rule required every first-probe cost to exceed the entire remaining utility, even if only one useful coordinate remained. Reuse the existing FluxCommon optional-continuation chord bound on the complete priced domain. For remaining utility U, first gain G in [0,U], first cost c and minimum possible continuation cost d, the conditional continuation is at most max(0,U-G-d); convexity gives expected total net at most E[G]-c+max(0,U-d)(1-E[G]/U). The maximum first expected gain and minimum first cost over all cost-admissible actions conservatively bound this expression. When only one action costs less than U, every distinct continuation costs at least U. This is a model-based bound using fixed predicted costs and approximate posterior marginal utility, not a calibrated or numerical optimality certificate. Use a negative floating-point margin, retain full forecast and resolved-trajectory gates and the previous direct volume-cost stop. Report the extrema and coverage in the existing assessment; a positive net-value estimate is no longer mislabeled as incomplete evidence merely because the run is bounded, while unresolved continuation is distinguished from missing evidence. Measurement identity stays unchanged; the search revision advances for changed acquisition/stopping behavior. Hardware validation and matched-title replay remain necessary.

### Revision 70: sparse log-rate uncertainty

The native Lower Decks adaptive trace at `c8b1ae63` had two initial NVENC HEVC CQ30 observations (P5/8-bit and P6/10-bit), with rates 182,057 and 168,495 B/s. These are different categorical settings, not a within-family compression contrast. The next native HEVC P6 CQ11.5 forecast had a nominal upper rate of 297,403 B/s; the observed rate was 1,382,382 B/s (4.65 times the upper forecast). The fit used the nonzero but tiny residual variance of two similar rates, falling back to unit log-rate variance only for exactly zero residual variance. This discontinuity made nearly identical sparse observations look much more informative than identical observations. Ordinary economic forecasts now retain the existing unit-scale log-rate prior with the same single prior residual degree of freedom already used for quality uncertainty. The prior participates in the rate-channel cache signature. No new numerical threshold, quality criterion, candidate restriction or publication rule is introduced. Independent calibration and non-economic forecast contracts remain unchanged; measurement identity remains v33 and the search revision advances. The revised rate forecast is still a surrogate, not calibrated coverage; verify prequential prediction errors and decision quality with matched title runs before claiming improved convergence.

### Revision 71: informative cold starts, staged control interactions and relative recommendations

Use the existing Lexicographic family midpoint for hardware coverage without compatible transfer history. Historical lanes retain their learned full-coordinate coverage. For ordinary economic acquisition, defer control changes until the same baseline family has two distinct comparable CQ observations; defer multi-control interactions until each constituent single-control family has comparable evidence. These are proposal restrictions based on identifiable contrasts, not capability or quality exclusions. Full economic forecast coverage and the unrestricted retry remain authoritative. Allocate Pareto axes only when the remaining-volume bound cannot already bound gain, and allocate full lookahead entries only when retained. The compact comparison serialization preserves the full JSON schema and exact per-family evidence; grouped report generation avoids repeated observation scans.

Native-profile selection now uses the existing configured profile differences only as relative losses from the measured size-feasible quality leader (default balanced allowance 1 P5/1 mean/+3 CAMBI; maximum savings 5 P5/3 mean/+7 CAMBI). The highest-fidelity role remains quality-first, and the balanced knee and smallest-size endpoint are selected within the allowed broad set. Primary and comparable structural evidence must both satisfy the relative loss allowance. This is an explicit recommendation policy change, not a calibrated absolute VMAF threshold; the full measured Pareto tradeoffs remain diagnostic. A wholly poor panel still cannot establish absolute equivalence. Verify the new ranking against the recorded Lower Decks panel and other source-bound captures. No artificial convergence threshold is introduced; matched-title and full-file verification remain required.

Trace `acquisitionScope` identifies the actual seed/control restriction, eligible and pending counts, and any unrestricted retry. Parse component controls with the existing registry authority. The stored 68.82 MB comparison receipt serializes to 19.82 MB in compact JSON without losing fields (71.2% reduction). Applying the relative primary-score allowances to the previous independent panels excludes the severe degradation examples; seven arms retain their quality leader as the smaller-file choice, while Hierarchical retains 91.92 P5 / 97.05 mean at 1,028,982 sample bytes. This is retrospective reranking, not a new tuning or audit run. Structural and economic checks remain part of actual selection.

CI regression in revision 71: restricting every hierarchical cold lane to its midpoint could skip an untried encoder when the nominated coordinate was unsuitable. Apply midpoint nominations only to ordinary economic acquisition; preserve the established non-economic coverage contract. Before lifting a failed economic seed restriction, retry the full unseeded domain with coverage-only semantics. The existing failing coverage regression remains unchanged, with the same cached-observation case added for economic acquisition. Trace receipts distinguish the seed-domain retry from a subsequent unrestricted retry. No quality or convergence gate is weakened.

## Protected pre-experiment baseline — 2026-12-11

User direction: improve **both Lexicographic and Hybrid** as our experimental algorithms; retain the other solver policies as comparison baselines, and borrow their techniques where justified. Preserve OptimStream and both owned solvers' existing functionality and measured performance. The implementation checkpoint is Totality [`b9432327`](https://github.com/ophilar/Totality/commit/b94323274c139d02ef2a06ad82adc2a98675fe4f), pinned to FluxCommon [`4a923970`](https://github.com/ophilar/FluxCommon/commit/4a923970bc4f953be5eee81f7d9341e8cb178433); [validation CI #293](https://github.com/ophilar/Totality/actions/runs/48849085341) passed. This checkpoint is retained in Git history, not as a second runnable solver or copied implementation.

The latest matched Windows evidence is Totality `ca77b065` (search revision 71, measurement revision 33): Lower Decks S05E01, 480 seconds per arm including independent audit. Lexico and Hybrid both attained independent VMAF mean 98.36 / P5 95.58 with 3,906,177 sample video bytes; search plus audit took 460.1 and 447.1 seconds respectively. Seven of eight arms finished validation. Neither owned solver demonstrated convergence; no full-file encoding was verified. The later reported QSV retest recovered the known 8-bit clip only. These observations are a historical control, not deterministic timing or quality guarantees.

Before changing either algorithm, characterize the existing proposal, legal-coordinate, warm-start, constraint, stopping, replay and final-selection behavior with reproducible tests. Use matched source, metric contract, tuning/audit windows, search budgets and cache regime to compare changes against the recorded baseline and unchanged competitors; distinguish quality, original-relative savings, actual encoding time, search time and convergence evidence. Keep absolute acceptance and source-protection gates intact. Do not promote a candidate change merely because it improves one metric or one title: investigate material regressions and retain the known-good revision until the new behavior is qualified. The generic acquisition/search machinery belongs in the existing FluxCommon optimization package; encoder-specific catalogue, evaluation, objective and hardware evidence remain OptimStream responsibilities. No new heuristic, numerical threshold, solver default or production behavior is introduced by this checkpoint.

### Automatic frontier contrast — first algorithm revision

Lexico automatically nominates a second coordinate in measured feasible frontier families that have exactly one attempted coordinate and remaining legal candidates. Once that contrast has been attempted, ordinary coverage resumes unless other measured frontier families still need a contrast. No setting, manifest property, or runtime feature flag is required. Hybrid automatically uses Lexico's nomination in its existing composition. Size-bracket competitors use the same underlying ordered coordinate ranking without the owned solver's frontier nomination, preserving their benchmark behavior. This is an information-allocation hypothesis, not a convergence certificate or a demonstrated performance gain.

Compare the candidate revision with the protected historical Git checkpoint using the existing solver selection and identical source SHA, sampling, independent audit, measurement contract, budgets and cache isolation. Inspect held-out quality, original-relative savings, estimated encode time, search time and stop reason. The current application default and independent benchmark policies remain unchanged; qualification gates still apply to promotion. The shared dependency requires its pending review before integration.

### Hybrid full-domain economic acquisition

The previous live comparison explicitly withheld the existing hierarchical economic policy from Hybrid, so its bounded comparison ranked only the two Lexico/bracket nominees in the legacy posterior unless that shortlist returned no point. This prevented the model from comparing those nominees with promising unmeasured settings elsewhere. Live Hybrid now automatically receives the same full-domain economic policy and measured opportunity-cost inputs as Current Adaptive, without a new option or independent calibration. Competitor policies are unchanged. In bounded economic runs the current shared objective is one-step, so skip the two unused nomination scans; unbounded economic runs continue to supply Lexico and bracket nominations to the shared two-step lookahead. The bounded path therefore shares Adaptive's acquisition rather than claiming a distinct Hybrid advantage. Extending budget-aware complementary acquisition is the next algorithm task. Replays lacking source duration retain their existing non-economic contract; real-media comparisons are required to establish performance and stopping behavior. The regression test checks that all unresolved legal coordinates are forecast in a bounded Hybrid economic round.

### Automatic bounded Hybrid lookahead

Hybrid now supplies its ordinary Lexico/bracket nominations under a deadline as well. The existing full-domain one-step pass retains the two strongest dispatch-admissible immediate actions and distinct nominees; two actions are the minimum for the existing two-step horizon. It admits a restricted shortlist only when the two longest estimated probe durations fit the remaining selection-plus-measurement budget. The existing FluxCommon two-step generator is advanced cooperatively while the estimated pair still fits; incomplete quadrature is discarded and the completed one-step ranking is retained. Completed versus interrupted optional lookahead is recorded in the economic assessment, with remaining time and estimated pair duration. This is an expected-cost scheduling heuristic, not a hard runtime bound or a convergence certificate. No new settings, changed competitor behavior, duplicate evaluator, or independent stop authority. The full-domain forecast and stopping checks remain in force; the restricted lookahead may improve the next proposal but cannot itself certify convergence. Real-media qualification must measure selection overhead, actual probe time and matched-budget held-out frontier quality against the protected checkpoint.

### Evidence-earned further Lexico refinement

The first contrast previously exhausted a family's refinement priority even when both observations remained useful tradeoffs. The shared nomination policy now lets a group earn additional refinement when each attempted coordinate has produced a distinct surviving frontier response and another group has been attempted since its last attempt. Failed, dominated and duplicate responses do not earn extra priority. OptimStream supplies exact primary quality, size-rate and banding response identities; encoding-time differences alone are deliberately excluded from the credit identity to avoid rewarding timing noise, while measured frontier membership still considers encoding effort. This is a conservative allocation heuristic, not a learned response-surface model. The ordered baseline remains available to all legal coordinates; no pruning, fixed patience, new setting or competitor change. The FluxCommon dependency is pinned to the corresponding PR revision, pending shared-package admission and matched-media verification.

### Hybrid terminal encoding effort

Hybrid now automatically specifies five normalized terminal objectives: retained-video savings, VMAF P5, VMAF mean, inverse CAMBI and inverse encoding effort. Encoding effort is actual encode seconds per media second, transformed by 1/(1+effort), with a separate log1p Gaussian channel; the real-time factor provides a dimensionless normalization without a user setting. Probe wall time remains the acquisition cost and deadline model, not a substitute for encoding time. The existing FluxCommon multidimensional Pareto integrals and lookahead apply unchanged. Current-title measured encode timing supplies the prior; historical probe durations are not relabeled as encode timing. Incomplete terminal timing cannot establish a five-dimensional measured incumbent or an economic stop. Forecasts expose a lower effort estimate for prequential residual tracking. The current Adaptive and independent comparison policies retain four axes. This changes the modeled utility, not output qualification or final profile acceptance. Equal normalized axes and the real-time transform are modeling choices requiring matched-budget qualification, including the added computational cost of a fifth axis. No new settings or measurement revision.

Hybrid's economic fallback uses observed probe wall time only. A measured terminal encoding duration without probe-wall evidence leaves acquisition cost unknown and cannot establish an economic stop. Four-axis comparison policies retain their existing behavior.

Hybrid retains immutable fitted posterior factors in its existing lane/channel cache. A channel is refitted only when its exact input signature changes, including the current-title encode-effort prior. Cached predictions and conditional covariance use the same model. The four-axis competitors retain their previous fit lifecycle. Receipts count reused and freshly fitted Hybrid factors separately; matched replay must establish the runtime benefit and memory cost.


### Exact continuation integration (FluxCommon 0.9.8)

Pin the admitted FluxCommon main merge `a36a6fb288d62a6897cd93d4d5b0fb460276da2c` (PR #4; package CI #71 at the identical JS blob). A deterministic synthetic comparison against the former pin `a972dd4dd73ffe51de47bb7c137f333a2b68acf4` used 48 panels: 4/12/24 actions, 4/5 objectives, exact/censored modes, four seeded trials each, 32 fantasies, within-group correlation .4 and independent groups. All returned action values were bit-for-bit identical. Aggregate single-process V8 elapsed time was 7,237 ms versus 4,898 ms (32.3% lower); by action count, 364/326, 1,875/1,427 and 4,998/3,145 ms. These exploratory timings are not GPU or full-title evidence. The shared numerical implementation is faster without changing competitor policy; preserve historical comparator revisions for fixed-baseline timing comparisons and separately report same-engine comparisons to isolate solver policy. Consumer CI and real matched-media performance qualification remain required.


### Hybrid coverage, adaptive lookahead and decision-cost receipts

Hybrid's baseline hardware exploration first covers encoder/device/depth lanes, then each remaining legal unattempted baseline preset family, using the existing midpoint proposal. Control interactions retain the measured contrast gate; no codec names or preset constants enter the optimizer. This coverage stage is acquisition-only and cannot issue an economic stop. Lexico allocates earned frontier contrasts among the least-attempted eligible families; the existing fallback preserves breadth. Full-domain forecasting continues outside coverage rounds. When immediate improvement is nonpositive, Hybrid expands the existing per-lane shortlist for unresolved continuation bounds and refuses to stop on unresolved omissions. A full-domain optional-continuation ceiling can justify avoiding numerical lookahead independently of the shortlist. Hybrid automatically refines the positive-action ranking or stopping sign, retaining completed stages and spending at most the cheapest predicted probe duration on optional lookahead (also respecting a finite deadline and pair reservation). The previous observed optimizer wall time prices only a future decision, not already-sunk computation. These are model-based allocation choices, not a global convergence certificate.

The existing search-choice event carries optimizerWallMs, acquisitionScope.hardwarePresets/controlContrast, lexicographicAllocation, objectiveTiming, lookahead.allocation (initial/expanded candidates, nominations, compute budget, interruption and continuation cost), refinement history and stopEvidence. No parallel logger or settings. Shared FluxCommon 0.9.9 provides the optional continuation surcharge and complete-stage callback; four-axis competitor defaults are unchanged. Matched replay and GPU performance qualification remain required.

Hybrid now uses the previous completed lookahead's actual elapsed time, candidate count and fantasy count to estimate affordable action pairs at the initial quadrature resolution. The capacity may add retained lane anchors or reduce repeated within-lane refinement, with the strongest immediate action and nomination/lane diversity prioritized. A retained shortlist is never the entire legal forecast space; a capacity-limited omission must still pass the existing continuation coverage gate before stopping. The estimate is a resource heuristic, not a proof of wall-time or optimality. The existing log includes candidateCapacity, removedCandidates, actual elapsed time, and each Hybrid nomination's strategy, candidate, timing, reason and Lexico allocation. Control readiness distinguishes coverage rounds from actual contrast evaluation.

### Persistent observations during export

Ordinary standalone searches, including encode-to, initialize the existing solver with compatible exact observations before the first decision. Command and metric contracts remain mandatory; exact censored size receipts also require their recorded command fingerprint and must prove infeasibility under the current rate ceiling. Older unbound size receipts remain historical transfer evidence. Fixed measurement experiments retain their isolation. Cache presence does not introduce a stopping rule. Independent finalist qualification remains mandatory, and completed-output quality verification precedes packet/decode verification. A confirmed export failure after staging returns the search report with an explicit not-qualified export outcome; uncertain process termination still aborts. No publication gate is removed. Windows runtime and cache-resume regression qualification are pending.
