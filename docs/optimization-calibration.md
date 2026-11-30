# Calibration: optimization profile and runtime acceptance

> Current contract: see **Pareto calibration revision** and its implementation checkpoint below. Earlier sections are dated implementation history; balanced-only and two-probe calibration have been superseded.

The active learned profile is `optimization-profile.json` under the Electron user-data directory. Packaged quality gates, quality domains and sampling configuration remain authoritative in `src/main/config/defaults.json`. The learned profile is a versioned JSON snapshot of scoped candidate priors; database settings are used for task diagnostics, not active calibration. Old database calibration is not consumed.

Each prior records source/library/type, actual codec/HDR/bit depth, playback policy and full target profile, encoder capability fingerprint, measurement/search versions and fingerprint, sampling windows, quality policy, container and video transformation in its scope key. An exact match can seed bounded candidate search. Final choice must pass current-file measured quality, playback and positive savings checks. Calibration measures using production sample windows and the configured calibration candidate budget; holdouts are distinct titles sampled across technical strata. An eligible prior requires at least one matching passing holdout from a distinct title and no observed matching failing holdout. Completed measurement evidence is retained even when the overall representative preflight fails, so rejected holdouts cannot be discarded.

Starting recalibration publishes an empty profile before inventory. The complete validated result is published by flushed same-directory temporary-file rename after checkpoint cleanup. An interrupted task remeasures from scratch rather than activating unverifiable checkpoint evidence. An empty/failed run leaves no active priors. Existing source files are not modified by calibration.

## Acceptance
- Confirm deterministic representative selection on reversed inventory; verify different libraries, HDR, playback definitions, GPU snapshots, metric versions and sample settings cannot share evidence.
- On real library and GPU, record baseline first probes, calibrate, verify changed initial probes for a matching scope and unchanged final safety gates. Verify exact scope mismatch retains ordinary search.
- Check empty inventory, failed probes, cancellation and process interruption before and after profile publication; inspect JSON and restart the task.
- Verify real playback target, GPU encoding and output quality on representative files. Record device, library, candidate outcomes and timings.
- Status: implementation and regression tests authored; real-library/GPU execution, interruption recovery and test execution remain pending.


## Living implementation and acceptance plan — 2026-11-28

Objective: address all six user-reported calibration gaps on `0.9.0`, preserving measured quality and playback safety. Baseline: `62fd2830d073dfb3dd9a19f3e19df09214a571f0`. Scope: measured optimization policy, calibration queue, transcoding integration, configuration, profile persistence and tests. Release, unrelated maintenance and changes to media files are outside this task.

| Work unit | Dependencies | Acceptance | Evidence / state |
| --- | --- | --- | --- |
| C1: representative selection and activation invalidation | Baseline inspection | Reversed inventory produces identical distinct-title selection; old priors inactive before inventory, including empty/failed runs | [f477491](https://github.com/ophilar/Totality/commit/f4774913776e7bd4efb3cba6d3d83821432d5c11), source-reconciled |
| C2: scoped search prior and JSON ownership | C1 | Exact context matches change first probe under bounded search; mismatches use ordinary search; current-file gates remain decisive; changes invalidate search cache identity | [cbcd823](https://github.com/ophilar/Totality/commit/cbcd82395234a8ccc6d846a168c8e5f7cf7d26b2), source-reconciled |
| C3: holdout veto and profile publication | C2 | Independent passing holdout required; matching observed failure vetoes; staged files never become active | [5ca0e84](https://github.com/ophilar/Totality/commit/5ca0e8436b8f40a41662d83ce3db0d12f452ff55), source-reconciled |
| C4: executable verification | C1–C3 | Targeted regressions, typecheck, lint and full suite pass at exact revision | Pending |
| C5: runtime acceptance | C4 | Real Electron, target playback, GPU/software encode, interruption/restart and matched baseline comparison | Pending; [#164](https://github.com/ophilar/Totality/issues/164), [#165](https://github.com/ophilar/Totality/issues/165) remain open |

### Decisions and risks

- Reject historical output-size tie-breaking: use calibration to initialize the bounded search, never to override measured output-quality or playback gates. The effect on actual selected quality, storage savings and elapsed time is a hypothesis until measured.
- Reject reuse of unscoped database records and resume from unverifiable calibration checkpoints. A resumed calibration remeasures. This deliberately trades additional encoding work for evidence validity; old database records are not authoritative.
- Use production sample windows to make scope comparison exact. Retain the configured two-candidate calibration budget. Its adequacy, the fraction of scopes receiving an eligible prior, and calibration cost require runtime evidence.
- Quality domains and gates are packaged policy; learned entries are user-data JSON. They are distinct owners, not two writable sources of the same parameters. Profile activation is a flushed temporary write and rename, not proof of power-loss durability.
- Current calibration is balanced/automatic and the configured playback policy; it does not train all quality profiles or playback modes. A different profile must not borrow the evidence.
- Review finding corrected in C3: a representative preflight failure could discard completed rejection evidence. Incomplete or unavailable holdouts may still reduce coverage; report them separately and do not imply exhaustive generalization.

### Exact restart

On the supported local Totality checkout, update `0.9.0` and record the actual revision. Run:

```sh
git switch 0.9.0
git pull --ff-only
git rev-parse HEAD
npx vitest run tests/unit/services/MeasuredOptimizationPolicy.test.ts tests/unit/services/OptimizationCalibrationProfile.test.ts
npm run typecheck
npm run lint
npm run test:run
npm run electron:dev
```

Use the installed repository dependencies and the supported FFmpeg/FFprobe toolchain. Record OS, GPU/device fingerprint, FFmpeg and measurement fingerprints, playback profile, source/library scope, sample settings, candidate sequence, measured quality, savings and timing. Do not transcode/replace source media merely to calibrate. Exercise the existing calibration task with an empty active profile, then compare fresh preflights on matching and nonmatching scopes. Confirm rejection gates and real target playback. Cancel and terminate/restart Electron before publication and after publication; inspect the active JSON and verify the recovered task's behavior. Include a failing holdout, empty inventory and incompatible target. Record coverage and failures, open narrowly scoped defects if reproduced, and rerun invalidated checks. Preserve the existing safe-operation and historical-report acceptance work.

At this checkpoint no new automated-test or runtime/device evidence has been obtained for C1–C3. GitHub source inspection and branch readback are the only verified evidence; prior test results on other revisions do not transfer. Product acceptance is open. No release or upstream merge is implied.


## 2026-11-28 — Pareto calibration revision (approved)

Supersedes balanced-only calibration and independent holdout searches above. Baseline `d751cdb53ab8b51719088af2703a7a77a4603114`; prior source audit establishes defects, not runtime reproduction. User requires all quality profiles as choice points on a common measured Pareto frontier.

Design: measure the same configured candidate catalogue on distinct training and holdout titles, with full quality metrics rather than profile-specific early rejection. For each context and candidate, require complete evidence on every selected representative in that context, including independent training and holdout titles. Aggregate rates and quality conservatively across titles, retain non-dominated choices, and choose the smallest validated rate satisfying each profile's gates. The profile is a search prior, never permission to activate an unmeasured output. Use the existing metric/encoder pipeline; do not create another optimizer. Explicit encoder policies filter the shared catalogue by verified encoder/device/preset. Calibration must not publish production reviews or overwrite library quality scores.

| Unit | Dependency | Acceptance | State |
| --- | --- | --- | --- |
| P1: shared context and Pareto policy | audit | full candidate evidence, independent holdouts, per-profile frontier choices | planned |
| P2: measurement integration | P1 | identical calibration catalogue across titles, all verified GPU/software encoders, isolation, honest failures, partial diagnostics | planned |
| P3: production consumers | P1/P2 | profile-aware priors, direct parameter integration, complete cache identity and playback evidence, cleanup and diagnostics | planned |
| P4: verification | P1–P3 | tests, typecheck/lint, real hardware/library, activation and quality/savings benchmark | pending |

Tradeoff: evaluating the configured finite catalogue costs more than the former two-probe search; do not silently reduce coverage. Preserve bounded adaptive production search. Exact context matching may leave sparse cohorts unvalidated; report this rather than borrowing incompatible results. Historical job size estimation must be scoped or explicitly unavailable, not presented as validated calibration. Existing 0.4/0.5 history and runtime tasks remain intact.


### Pareto implementation checkpoint

| Unit | State and evidence |
| --- | --- |
| P1 | Source-reconciled: [shared calibration catalogue](https://github.com/ophilar/Totality/commit/277257ab14c045992f2b328919ff1f209983fcbb), [rate-envelope validation](https://github.com/ophilar/Totality/commit/3da2333d03502de578d7e65da226ad660250f33a), [single persisted frontier](https://github.com/ophilar/Totality/commit/e6ba1a0ad881825fb65b507e41d4b2e5d68e42f2). |
| P2 | Source-reconciled: [isolated calibration and coverage](https://github.com/ophilar/Totality/commit/96107600c7808d4b704d2e0cd475b0e62672ff03). Full finite catalogue uses production sampling and verified hardware/software domains. Two independent training titles and at least one holdout required; missing candidate evidence excludes the point. |
| P3 | Source-reconciled: [video sample and savings verification](https://github.com/ophilar/Totality/commit/a692e9116289863e880ab43c4a7feb1864824754), [shared direct planning and encoder registry](https://github.com/ophilar/Totality/commit/ac9fc37bd754564c1e5aebb1dadd8077b5957414). Cache context and rejection evidence retained; artifact cleanup clears active profile; historical size prediction replaced at execution by the current reviewed sample projection. Direct parameter preview uses the same planner; smart/transcode execution requires a reviewed plan. |
| P4 | Focused executable source-logic checks: 11/11 at `e6ba1a0ad881825fb65b507e41d4b2e5d68e42f2`, using fetched function bodies with TypeScript annotations erased and actual JSON gates. Verified three distinct profile choices on a single three-point frontier, independent training, missing/failed holdout veto, scope and bounded/unbounded mismatch, in-range and out-of-range rate limits. This is not the repository Vitest suite, TypeScript compilation, integration or device acceptance. Full checks pending: local `git ls-remote https://github.com/ophilar/Totality.git refs/heads/0.9.0` failed with DNS resolution error. |

**Current JSON contract:** schema v4, measurement v18, search v8. Store one point per non-dominated encoder/device/preset family choice with worst measured VMAF mean, VMAF p5 and CAMBI, maximum observed output bytes/s and encoding ms/s, independent training/holdout counts, context identity and optional validated bitrate envelope. The three quality profiles are computed views using the packaged JSON gates; no per-profile duplicated models. Production search uses a prior only inside the matching structural context and the intersection of training/holdout observed rate ceilings; this is interpolation support for a search initialization, not a proof of quality on unseen content. Recalibration is required for old profile versions. Sparse cohorts, unsupported codecs, failed measurements and absent profile choices must remain explicit. Coverage depends on actual library distribution and configured default playback policy; calibration does not claim evidence for other playback contexts. All current-file output verification and user approval requirements remain.

**Additional findings during remediation:** video-only encode samples were incorrectly subjected to full audio/subtitle stream-count validation; current sample validation checks video and projects retained-stream metadata/bitrate, while final output still checks real retained streams. Previous hardware fingerprint omitted the verified encoder map. Direct previews now share production planning; the measured encoder registry is the authority for supported presets and quality domains. The prior unscoped job estimator is not used for new transcoding predictions; historical records remain. Quality score sample projections include retained non-video rate. These integration changes require executed regression tests.

**Restart:** implementation revision `e6ba1a0ad881825fb65b507e41d4b2e5d68e42f2`. Follow the earlier exact restart commands, adding `tests/unit/QualityAnalyzer.test.ts`, `tests/unit/QualityAnalyzerFileEvidence.test.ts`, `tests/unit/services/MeasuredOptimizationService.test.ts`, and `tests/unit/services/transcoding/ShowOptimizationQueueAndExpiration.test.ts` to targeted checks. On real hardware, compare prior/no-prior candidate sequence, quality, actual size and wall time across all three profiles; report coverage by context and encoder, rejected/missing holdouts, profile and rate-envelope mismatches, and cancellation/restart before and after JSON publication. Verify no production review or library score is changed by calibration. Verify video-only samples with audio/subtitle-bearing sources, direct preview parity, and final stream/quality/savings verification before activation. No release or runtime acceptance is implied.


## 2026-11-28 — Consolidation and modernization follow-up

Baseline `05433e3bbd1895ecf6535b31fea031685e5acf02`. Continue on existing branch; no release or dependency downgrade. Scope is the optimization/calibration subsystem, not unrelated rewrites. internal workflow: inspect callers and historical purpose before removing superseded paths; preserve persisted jobs and user data. Acceptance: shared candidate evidence, all configured playback contexts, explicit sparse/failed cohort coverage, bounded temporary storage, no production-review side effects, complete cache identity and cancellation-safe publication. Sequence: M1 playback contexts and diagnostic identity; M2 transient calibration evidence and candidate-search/cache consolidation; M3 remaining estimator and activation ownership audit; M4 executable tests and device benchmark. M1 source change trains the existing unbounded/no-target context plus each configured target under all applicable playback policies; unsupported target codecs are excluded only for enforced playback. Each context gets its own job and failure identity. HDR conversion and explicitly customized stream/container policies still require matching evidence. No claim of coverage until measurement. Runtime verification remains open.

### Modernization checkpoint

- M1: [all configured playback contexts](https://github.com/ophilar/Totality/commit/23f6c15772226166f47853a6e3e3d458c08fcf51). Distinct context job identities; existing HEVC/optional AV1 source-stage selection preserved.
- M2: [release calibration samples and compare normalized rates](https://github.com/ophilar/Totality/commit/2142337fddcb1ccfc46aa10a447b214dbfd75ddc), [sparse cohort and publication boundary](https://github.com/ophilar/Totality/commit/271011be3ea43f9966d4dc48bdb60e5cc268a328). Reject candidates early only if mathematically impossible at the weakest quality gate. Production review sample retention remains intact. Measurement v19/search v9 invalidate incompatible caches; profile schema v4 is unchanged. Sparse cohorts with fewer than three independent titles are explicitly unvalidated; pooling incompatible contexts is prohibited.
- M3: [execution activation safety](https://github.com/ophilar/Totality/commit/1b7126780ac1bac511bd2c90e5566db253227eba), [shared verified encoder catalogue](https://github.com/ophilar/Totality/commit/ebdab7d873d43c9fdafe7f22eba865fe87d8236b). Cancellation no longer releases ownership before a job exits, and verified output quality survives journal recovery. Quarantine discovery recognizes UUID names as well as existing backups. A single device catalogue drives readiness, calibration and search; compare requires both verified devices. The historical unscoped median-ratio estimator introduced in 34f4276 is superseded by current-source measured output projection; inspected its former consumer and 15 related database/IPC/service/test paths, found no remaining callers in those paths. Removed method only, preserved database history/schema and prediction fields. Full checkout caller search remains an acceptance check. No dependencies changed or downgraded.
- M4: pending full checkout tests, typecheck, lint, real device and activation acceptance. Local git ls-remote was retried and failed DNS resolution. No claim of full runtime or repo-wide consolidation. Verify sparse coverage, every configured playback profile/policy, calibration cost and disk high-water mark, review-cache identity, cancellation during measurement and publication, and interruption at every media activation journal phase. Confirm no concurrent duplicate job and quarantine visibility. Existing exact restart commands apply; add encoder policy and savings regression tests. Real library and GPU data are needed to resolve sparse cohort and cost risks; custom HDR/stream/container configurations still require independent evidence. Preserve all historical user data.


## 2026-11-28 — Current outstanding work (authoritative restart)

Baseline implementation: `656e759fb7221ba574e731b18c1dd33c2d6d55ef`, branch `0.9.0`. This backlog supersedes earlier outstanding checklists; their dated evidence remains historical. No new product implementation in this documentation checkpoint. Scope includes repository-wide capability-preserving consolidation/modernization as requested, plus integrated optimization acceptance. Do not conflate source-reconciled changes with verified fixes. Only open repository issues at review were #164 and #165, both verification tasks, not confirmed live defects.

| ID | Priority / dependency | Outstanding work and acceptance | State |
| --- | --- | --- | --- |
| R0 | P0 / none | Restore executable checkout; pin exact revision and lockfile, use supported Node/Electron/FFmpeg and existing package manager, record environment. Establish baseline typecheck/lint/test results; reproduce and resolve failures rather than weakening tests. | Blocked: `git ls-remote https://github.com/ophilar/Totality.git refs/heads/0.9.0` retried; could not resolve github.com. |
| R1 | P1 / R0 | Repository-wide audit: inventory modules, entry points, IPC/preload/renderer, providers, DB repositories, services, workers, state/config, build scripts and tests. Check duplicate authorities, unnecessary layers, stale/unreachable or unwired code, deprecated APIs, previous deletions (history/callers/tests). Wire useful capabilities, retire obsolete implementations only after documented equivalence and caller migration; preserve UI/visuals, data and workflows. No speculative rewrites. | Pending; previous consolidation covered optimization only. |
| R2 | P1 / R0, R1 | Modernization: compare manifest and lockfile with current supported releases and migration guides; inspect existing installed versions and compatibility/security findings, upgrade coherently without downgrades. Consolidate duplicated settings and obsolete adapters; preserve runtime capabilities; record upgrade reasons and verify build/package. | Pending; no dependency changes in preceding work. |
| R3 | P1 / R0 | Optimization architecture follow-through: reconcile all production, calibration, preview, representative and cache consumers; inspect prior changes, including single authority for context/candidate keys and prediction, strict version/cache validation, expired or incompatible JSON profile handling, authorization and retained-stream evidence. Trace partial measurement, cancellation, cleanup and review isolation. Verify whole-repository callers of removed estimator. Correct reproducible defects and consolidate any remaining duplicate paths. | Pending audit/integration verification. |
| R4 | P1 / R3 | Coverage and candidate policy: inventory actual source→target codec, HDR, device/preset, library, playback and custom conversion contexts. Current stages are H.264→HEVC and optional HEVC→AV1; H.264→AV1 and same-codec optimization are not calibrated by these stages. Reconcile against intended supported workflows; distinguish excluded, unsupported, sparse, failed and validated contexts. Automatic search currently selects one preset per hardware device (software only when no compatible GPU); verify how much of the calibrated frontier it actually consumes. Any expansion of automatic device/preset policy must preserve the agreed resource and quality contract and be measured, not assumed beneficial. | Source-observed coverage limitations; intended policy and performance acceptance remain open. |
| R5 | P2 / R4 | Sparse cohorts and calibration efficiency: quantify how many exact contexts meet independent-title requirements, rate-envelope coverage, candidate cost, CPU/GPU time, peak disk and memory. Keep all quality profiles on the common frontier. Investigate safe reuse of equivalent measured encode evidence across playback contexts and bounded adaptive catalogue evaluation, with explicit holdout coverage; no incompatible pooling, silent coverage reduction or unmeasured activation. Establish measured benefit before changing methodology. | Pending real-library baseline; sparse contexts are already explicitly unvalidated. |
| R6 | P0 / R0, R3 | Safe-operation integration: real Electron renderer→preload→IPC→main→FFmpeg CPU and available GPU paths; verify media authorization, approval, target/capability drift, cancellation, shutdown, duplicate ownership and journal recovery. Exercise crashes before/after calibration JSON publication, every file activation phase, temp/sibling copies, quarantine discovery and purge safety, and confirm original data survives failed operations. Use disposable representative test media. Close #164 only against its acceptance criteria. | Open verification gate; no hardware/device evidence. |
| R7 | P1 / R3, R4, R6 | Paired calibration benchmark on unchanged representative media and exact hardware/FFmpeg/playback context: fresh no-prior vs learned-prior preflights, all three profiles, configured applicable targets, hardware/software and compare policies. Capture candidate sequence, complete metrics (VMAF mean/p5, CAMBI), output rate/actual size, encode and search time, profile/context/holdout coverage, cache reuse, peak storage, failures. Verify all chosen points meet gates, playback and savings; report actual tradeoffs and profile distinctions, avoid claiming improvement without paired evidence. Validate output with independently selected quality windows as a separate evaluation; full-file decode and stream checks remain mandatory. | Pending. |
| R8 | P2 / R0 | Historical issue acceptance #165: live-test retained music, TV, Plex and optimization scenarios on current supported configuration. Create scoped issues only for reproducible defects; document evidence for retiring historical reports. Drive history stays historical, GitHub is canonical defect owner. | Open. |
| R9 | P0 / R1–R8 | Integrated acceptance: execute targeted and full regression suite, typecheck, lint, package/build and real app smoke tests at final revision. Independently review implementation against internal workflow quality invariants; reverify invalidated evidence after every fix. Record all remaining reproduced defects, performance data and unresolved product decisions; do not imply release or close #164/#165 without evidence. | Pending. |

**Execution order:** R0 first; R1/R3/R8 can proceed independently once their prerequisites are available; R2 after the inventory, R4→R5, R6 after R3, R7 after R4/R6; R9 joins all work. Source-only work can proceed on a pinned connector revision, but cannot satisfy checkout or runtime gates. No new branches or PRs. Do not initiate release, downgrade dependencies, modify production source media for calibration, or delete potentially useful code without history/caller/usability assessment.

**Exact restart:** use a supported local checkout and record actual revision. `git switch 0.9.0`; `git pull --ff-only`; `git rev-parse HEAD`. Run the targeted tests already listed above plus `tests/unit/services/OptimizationEncoderPolicy.test.ts`, `tests/unit/services/OptimizationSavingsService.test.ts`, `tests/unit/TaskQueueService.test.ts`, `tests/unit/PlaybackTargetProfileRepository.test.ts`; run `npm run typecheck`, `npm run lint`, `npm run test:run`, `npm run electron:dev`, and supported build/package checks. Inventory supported runtime versions before upgrading. Record failures and scope/coverage limitations as distinct from confirmed defects. Previous focused 11/11 and 3/3 logic checks are revision-specific, not full-suite evidence.

**Ownership:** this living plan owns technical backlog and acceptance. The existing project note owns current project state; the existing runtime acceptance task links to this backlog and owns execution status. #164/#165 remain open, and newly reproduced defects are tracked in GitHub. The internal workflow Events sheet records evidence, not a second backlog.


### R3/R4 source-reconciliation checkpoint (2026-11-28)

Implementation revision `174911b685e77b7e684066de185bfa933710d7bd`; branch `0.9.0`. Continued from R0–R9. R0 was retried and remains blocked (Git exited 128, DNS could not resolve github.com); no full TypeScript/Vitest or device acceptance claim. Source-only work advanced R3 and R4:

- [4ed208d](https://github.com/ophilar/Totality/commit/4ed208d5c8ec305967531aefaed53f4ea40bcab9): all command paths share a container-aware command template. The resolved extension now reaches builders, including MP4 faststart and Dolby Vision Profile 5 remux checks. Samples and final encodes consume the same supported custom arguments. Decision: measured optimization allows output metadata and muxer queue options, not arbitrary overrides of measured codec/quality/filter/stream semantics; explicit error rather than invalid evidence. Existing remux custom argument capability retained, with malformed-token rejection. Review this narrower measured-argument contract against intended advanced user workflows.
- [906c6f1](https://github.com/ophilar/Totality/commit/906c6f1bd8b6b70ba4201eefbcdbd19ec75b000e): structured candidate device/family/encoding identity shared by calibration, adaptive search, diagnostics, sample reuse and filenames; portable digest-based sample names; deterministic capability snapshot ordering.
- [e996e45](https://github.com/ophilar/Totality/commit/e996e45706e37eac7e6b44192eebcdf3ee410831): one typed TranscodeOptions contract for command builders and service; remove duplicated interfaces/casts; existing service export retained as the public type boundary, not a second definition.
- [c83d61b](https://github.com/ophilar/Totality/commit/c83d61bf3f86b79cb741855fc255487aad76bbe1): common calibration inventory key and known color space, Dolby Vision profile and container distinctions; independent movie/series metadata grouping; unknown title identities excluded from independent samples; zero-title cohorts reported explicitly.
- [174911b](https://github.com/ophilar/Totality/commit/174911b685e77b7e684066de185bfa933710d7bd): calibration rates match actual encoder behavior. Software's source-derived maximum rate shares its definition with command construction; target-constrained rates and unbounded hardware remain distinct. Per-candidate training/holdout rate envelopes are calculated before family Pareto selection. Rate support is never shared across incompatible bounds.

Measurement v20/search v11; profile schema v4 unchanged. New scope versions prevent use of older incompatible priors; recalibrate. Eight focused executable source-logic checks passed against exact fetched policy bodies with TypeScript annotations removed and repository JSON quality gates: structured identity separation (3), mixed rate frontier, in-range/out-of-range selection, scope mismatch, missing holdout. Regression cases authored for command/container, candidate identities, cohort grouping, and mixed rate envelopes. These are not executed repository tests. No dependencies upgraded/downgraded, media altered, branch/PR created, or release initiated.

**Remaining R3/R4 audit:** verify cache consumers (especially QualityAnalyzer's measured score/savings applicability under current target, stream policy, source and capability drift), direct/manual option paths and approval boundaries, exact candidate command/stream parity and playback-policy handling; resolve coverage for additional source/target codec stages and automatic preset selection only against intended product behavior and measured cost. Confirm title identity and rate-envelope coverage on actual libraries; a single holdout ceiling may yield a point envelope rather than useful interpolation. No unsafe pooling or unsupported profile claims. R1/R2 remain repository-wide audit/modernization work, not completed by this optimization slice. All runtime and historical complaint gates remain pending. Restart at this checkpoint with R0 and the targeted tests above, adding `tests/unit/services/transcoding/StreamRemuxCommandBuilder.test.ts`, `tests/unit/services/transcoding/TargetTranscodePlanBuilders.test.ts`, `tests/unit/services/transcoding/EncoderPixelFormat.test.ts`, `tests/unit/services/transcoding/HdrTranscodingPolicy.test.ts` and `tests/unit/services/transcoding/TranscodeCommandFactory.test.ts`. Reverify before further high-risk implementation.

### R3/R6 source-reconciliation checkpoint — persisted review, scoring evidence and queue ownership (2026-11-28)

Implementation revision `636b38a0fb7fa90d813fe4b6b927e6a7d899316b`; continue on `0.9.0`. Three coherent commits:

- [243a985](https://github.com/ophilar/Totality/commit/243a9857cf2837919b48c0599c0ae4171778edbc): remove duplicate in-memory review state; persisted review is authoritative for approval, queueing and execution. Representative sample approvals bind projected members' full command and source evidence. Queue verifies source bytes, source/library ownership, representative sample hashes and playback profile. Execution re-resolves the saved review and requires matching approved measured parameters for encoding. Cleanup/discard must not remove evidence belonging to queued or running jobs. Existing explicit remux workflow retained.
- [b6c8040](https://github.com/ophilar/Totality/commit/b6c8040f53e5d292392e88cd5f8cf2b9141bf285): library measurement summaries resolve their original saved preflight, verify source/library identity, measurement/search versions, reference and measured-source digest, representative file identity and current playback target definition. Changed implicit default playback target invalidates the old plan-specific estimate; explicit target plans retain their own context. Missing or invalid review evidence cannot be treated as a measured plan; existing labeled codec estimates remain available. Old analysis pointers without a preflight identity need new review evidence. Capability drift since the last verified snapshot and global stream-preference applicability still require audit; summary statistics are not authorization to transcode.
- [636b38a](https://github.com/ophilar/Totality/commit/636b38a0fb7fa90d813fe4b6b927e6a7d899316b): shared stable identity hashing for preflight, queue and cache validation, retaining bounded parallel reads. Queue validates the whole optimization batch for capacity, media IDs and duplicates before admitting any member. A batch over existing queue capacity is rejected explicitly instead of partially queued; mixed non-transcode/optimization batches are rejected. Reordering requires each queued task exactly once.

Evidence: branch/diff readback; focused isolated real-filesystem checks (5/5) on copied implementation bodies of OperationFileHasher/FileIdentity with local import-path adaptation, Node v22.16.0 experimental TypeScript transformation: unchanged identity reuse, rehash after replacement, reject stale expected identity, reject concurrent mutation, bound parallel reads. Repository regression cases added for review/source/representative checks, summary cache context, batch admission, reorder and hashing. Not a repository build or Vitest run. R0 retried: git ls-remote still exits 128 (DNS could not resolve github.com). No dependency upgrade, release, source media modification or additional branch/PR.

**Restart / remaining:** R0 remains prerequisite for executable integrated verification. Run targeted `tests/unit/QualityAnalyzer.test.ts`, `tests/unit/services/transcoding/ShowOptimizationQueueAndExpiration.test.ts`, `tests/unit/TaskQueueService.test.ts` and `tests/unit/services/OperationFileHasher.test.ts` plus prior R3/R4 tests and full compile/lint/regression. Audit current capability/FFmpeg and stream-policy applicability of summary estimates, sample-to-metric integrity at review publication, direct remux source-analysis identity, projected savings/quality alternatives and queue cancellation/shutdown persistence, with real regressions. Verify review/queue atomicity and interrupted activation in real Electron; #164/#165 remain open. R1/R2 repository-wide consolidation/modernization remain unfinished; do not conflate optimization source changes with broad audit completion. R4/R5 coverage/cost and R7 benchmark remain pending. Preserve current functionality and existing data, and review any changed behavior against intended workflows.

### R3/R6 checkpoint — queue lifecycle, activation recovery, calibration consistency (2026-11-28)

Implementation revision `79da01b5ba8f55069644a87199d16628ab7cbd02`; branch `0.9.0`.

- [d55bc99](https://github.com/ophilar/Totality/commit/d55bc994e44eba0cd80287404ccb01b09797a79c): await pending queue persistence during shutdown and startup restoration; refuse new work during shutdown; resolve cancelled queued-task waiters and persist terminal history; interrupted work retains its latest task options/checkpoints rather than the pre-cancellation snapshot. Queue snapshots use the existing synchronous SQLite transaction; asynchronous paused-state writes are ordered.
- [09fc578](https://github.com/ophilar/Totality/commit/09fc5784376a270f83d2b614883249aac5710504): journal records the exact job ID and requires matching verified job, output digest, output bytes, source path and quarantine ownership. Existing pre-ID journals can be upgraded only with one uniquely matching verified job (data recovery, not an alternative execution path). Reject ambiguous journals and nonordinary files. Initialization errors propagate and allow explicit subsequent retry. Nine isolated executable checks of the fetched resolver body with TypeScript annotations removed passed; authored four Vitest cases. No live-media recovery performed.
- [79da01b](https://github.com/ophilar/Totality/commit/79da01b5ba8f55069644a87199d16628ab7cbd02): typed measured/unvalidated calibration records replace unchecked conversion to evidence; missing scope, finite ceiling or candidate catalogue recorded as incomplete; sub-progress no longer resets representative-level progress; cache hits receive the same immutable calibration snapshot and source identity as new measurements.

R0 retried: git ls-remote fails resolving github.com; Node v22.16.0 available. Full compilation/Vitest, real device and interruption tests remain pending. No dependencies upgraded, user media modified, new branch/PR or release. Queue regression cases authored, not executed. Review remaining persistence gaps: paused-state and queue snapshot atomicity, terminal history retaining batch/media identity across restart, shutdown-versus-user-cancel timing, and activation/review/queue crash boundaries. Validate exact job recovery for both historical journals and each actual filesystem phase, including already-published output, symlink rejection, and quarantine preservation. Remaining R3: current capabilities/FFmpeg and global stream-preference applicability, direct remux source identity and sample-to-metric integrity. R1/R2 repository-wide modernization, R4/R5 coverage/cost, R7 benchmark, #164/#165 and R9 full acceptance remain open. Restart with R0, targeted queue and activation identity tests and existing R3/R6 suite.

### R3/R6 checkpoint — atomic queue snapshots and measured file identity (2026-11-28)

Implementation revision `91403276ad7b1c9c315f16081911245101119a44`; branch `0.9.0`.

- [b91462b](https://github.com/ophilar/Totality/commit/b91462bb038316082996a8fa9cb149306b1da419): persist pending queue and its non-sensitive paused flag in one existing SQLite transaction; remove redundant asynchronous pause-write chain; retain the flag during restore. Add nullable batch and media-item IDs to task history, preserve existing rows through additive schema migration, restore those identities, and make equal-time history ordering deterministic. Capture cancellation intent when cancellation begins: a later shutdown cannot transform an explicit user cancellation into an automatically resumed interruption. Preserve background preflight records for shutdown interruption. Existing history rows without IDs retain their recorded data; do not invent missing attribution.
- [9140327](https://github.com/ophilar/Totality/commit/91403276ad7b1c9c315f16081911245101119a44): require matching complete file-analysis identity before preflight cache population, hashing and checkpoint reuse; reject changed sources during preflight; use stable hashing for checkpoint samples. Selected sample bytes must match the completed cached candidate catalogue before playback validation and retain their identity throughout validation; store those verified hashes in the review rather than independently generating new evidence. The explicit stream-pruning path uses the authorized item and full persisted file identity; copy operations do not invent an encoding target.

Verification: R0 retried with git ls-remote, exit 128 (DNS could not resolve github.com). Four isolated SQLite checks using copied schema fragments and the repository SQL statements passed: additive migration preserves old history; transaction rollback retains queue and pause flag; commit preserves queue order and pause flag together; batch/media identity and deterministic history order. Authored repository regression cases for transaction rollback, restored cancellation history and stale stream-pruning analysis. This is not the TypeScript/Vitest suite. No dependency changes, user media modification, release, branch or PR creation.

Audit clarification: the encoder registry uses internal identifiers `qsv_h265`, `nvenc_h265`, `x265`, and `svt_av1`, distinct from FFmpeg encoder names. Existing prefix checks are not erroneous merely because FFmpeg names have different ordering. Verify actual hardware target filter/device binding and rate limits in real device tests; do not change identifiers based on FFmpeg naming alone.

**Restart:** finish R3 capability/FFmpeg snapshot applicability and global stream preferences, projected savings choices and representative integrity; R6 terminal history/pending queue atomicity and bounded-history retry behavior, interrupted activation and queue/review publication crash windows. Run the targeted tests from the preceding checkpoints and new cases, full typecheck/lint/test/package when checkout is available. R1/R2 repository-wide deletion audit/consolidation and dependency modernization remain unfinished. R4/R5 coverage/cost, R7 benchmark, historical #164/#165 acceptance and R9 remain open.

### R3/R6 checkpoint — terminal transaction and calibration integrity (2026-11-28)

- Reconciled upstream branch progress at [71c49c2](https://github.com/ophilar/Totality/commit/71c49c28a9f16140d131365411d613d000ea5b1e): calibration accepts completed candidate catalogues only with valid source identity and a legitimate measured decision; late source-integrity failures invalidate observations, including selection exceptions; previews do not create durable review references; transient calibration samples are not expected to have persisted hashes. Seven isolated checks of the fetched calibration validity helper passed (type annotations removed for execution).
- [8e124c1](https://github.com/ophilar/Totality/commit/8e124c1c6e59791956827cbd1340a0447766dc70): terminal history and pending queue snapshot (including pause state) share a single SQLite transaction. Batch cancellations publish only after successful commit. A failed running-task terminal write pauses execution, retains its completion in memory and permits explicit retry on resume/shutdown; admission refuses new work while a terminal result is uncommitted. Six isolated SQLite assertions using the equivalent repository SQL passed for rollback and atomic commit; two repository regression cases authored for terminal rollback and failed cancellation. The running-task failure/retry and actual Electron shutdown paths still require integration verification. An abrupt crash while SQLite is unavailable remains an interruption/recovery case, not proof of exactly-once execution.

R0: git ls-remote again failed with DNS resolution; full checkout/build/Vitest and device acceptance unavailable. No dependency upgrades, additional branches or media mutations. Next: current capability/FFmpeg fingerprint applicability, representative projection consistency and stream preference changes; queue/review admission atomicity, background migration cleanup and durable activation recovery; repository-wide consolidation/modernization and R7 comparative benchmark remain outstanding.

### R3/R6 checkpoint — review admission, representative projection and capability applicability (2026-11-28)

- [fb9ceaa](https://github.com/ophilar/Totality/commit/fb9ceaa734d0708c9f8f774ecda7d7466589785d): stage the full reviewed optimization batch and commit its pending tasks and compare-and-set review metadata together before publishing or processing. A stale review or any failed insert rejects the batch in full.
- [975351e](https://github.com/ophilar/Totality/commit/975351eb0b11e6a4c6c801d182d69773e34df18b): validate the representative catalogue, sample identities and member playback compatibility; compute member-specific quality choices from member size, duration and retained stream rate. Search version 12 prevents reuse of incompatible evidence.
- [54e3a69](https://github.com/ophilar/Totality/commit/54e3a696efc5197671e4262ddc050bf020a2e114): recheck capability environment at critical review/execution boundaries, bind implicit GPU selection, and check current capability and stream-selection applicability for summary estimates. Ordinary summary checks use the latest verified capability snapshot within its existing TTL.
- [8a4a530](https://github.com/ophilar/Totality/commit/8a4a530d22d3f5ab81f787fd558be81cf658f6d3): durable latest attempt per reviewed item, updated with the terminal transaction, independent of UI/task-history retention. Older reviews use available persisted history; missing historical outcomes are not invented. Approval/revocation and deletion use the same review CAS, and deletion removes admission authority before sample cleanup. Shared GPU selection helper replaces duplicate selection logic. New regression cases cover durable cancellation, rollback, stale deletion and retention. Dependency documentation now refers to the authoritative manifest/lockfile instead of stale fixed versions.

Verification: eight isolated SQLite assertions passed using equivalent SQL and simplified in-memory tables (stale CAS, failed admission rollback, successful admission, failed terminal rollback, successful terminal commit, history clearing, stale and current deletion). These do not exercise the Electron service or native module. Repository tests authored, not run. R0 retry: git ls-remote exit 128, DNS cannot resolve github.com. Repository tree inventory confirms 179 renderer source files and 107 main service files; this is scope discovery, not a completed modernization audit. No dependencies upgraded, user media changed, additional branch/PR or release.

**Restart:** recover executable checkout at branch HEAD; run targeted QualityAnalyzer, ShowOptimizationQueueAndExpiration, TaskQueueService, capability and measured-optimization regressions, then typecheck/lint/full tests/package. Exercise real FFmpeg/device changes, projected playback, crash boundaries and interrupted activation. Continue R1/R2 repository-wide capability-preserving deletion audit/consolidation and dependency modernization against the supported lockfile; R4/R5 calibration coverage/cost, R7 benchmark, R9 acceptance and #164/#165 remain open.


### R1/R2/R9 checkpoint — reproducible native verification (2026-11-28)

R0 retried: Node v22.16.0 / npm 10.9.2 available locally; git ls-remote exits 128 because github.com cannot resolve. Release tooling uses Node 26. No dependency versions changed without an executable baseline.

The previously excluded production SQLite suite depended on an untracked `legacy/` checkout. The exact upstream v0.4.2 schema is now retained as a licensed test fixture from commit `551adda858fc3c3acadd313b3dba082eb698f677`. Native tests include queue/review CAS, insertion and terminal rollback, durable retry outcome, and SQLite integrity. The new `npm run test:native` runs Vitest through Electron's Node mode to match the rebuilt native module ABI; `npm run verify` combines typecheck, lint, portable and native suites. This runner is authored but not executed with the installed project dependencies. README/CLAUDE commands and database stack descriptions are aligned. SQL.js and its packaging assets are deliberately retained: KodiLocalProvider and MediaMonkeyProvider still load it for external databases, distinct from application storage. No upstream workflow or publishing policy changed.


### R1/R6/R9 checkpoint — web transport and restart safety (2026-11-28)

- 0d84e0b: centralized credential and remote settings policy, production RPC tests.
- 008d8b3: one desktop/web event delivery mechanism with independent delivery and expired-session filtering.
- 46dcd1a: restored optimization/duplicates/playback/series mappings, web operation ownership and lifecycle, scoped snapshots and desktop-only shell boundaries.
- 88fa824: serialized session persistence and PIN/IP-policy revocation, removed the unimplemented direct-transcode interface after inspecting optimization callers, and added regression tests. Static source comparison at this commit found 286 RPC/send methods and 32 event subscriptions with zero mismatches or missing channel keys. This comparison is not the application test suite.
- Current change: failed pending-queue recovery propagates to startup and blocks subsequent snapshot writes, including shutdown. Recovery stages failed entries and pending tasks in one transaction; shutdown history and pending tasks likewise share the transaction. Task and activity log retention now break timestamp ties by insertion ID. Empty session persistence deletes the session record instead of requiring encryption of an empty list.

R0 retry returned Node v22.16.0/npm 10.9.2 and git ls-remote exit 128 (DNS cannot resolve github.com). Tests authored but not executed on the application runtime. No package versions changed without registry/install/build evidence. Remaining acceptance: complete R1 repository-wide capability/deletion audit (including providers and renderer), R2 supported dependency resolution and compatibility, R3-R6 real runtime/FFmpeg/restart acceptance, R7 paired calibration benchmarks, R8/R9 #164/#165 integrated and device acceptance. Run npm ci, npm run verify and npm run build with supported Node/Electron/FFmpeg and a clean checkout. Do not mark release accepted solely from source parity.


### R1 checkpoint — provider lifecycle and identity (2026-11-28)

- 4cf4ea4: validate provider types against own registry entries, preserve source timestamps during edits, construct replacements before persistence, restore selected Plex server on reload/configuration replacement, invalidate superseded library requests, preserve zero scan counts and restrict artwork cleanup to the source directory. Existing provider types and external database readers retained.
- Current change: identify Kodi MySQL connection pools by effective credentials and transport configuration, remove closing pools before awaiting disposal, and attempt all pool closures even if one fails. Native connector behavior and existing TLS options are unchanged. Added source and pool regression tests; full runtime verification remains pending. No dependency versions changed.


### R1 checkpoint — external database access (2026-11-28)

- e9af06d: Kodi MySQL providers reconstructed from stored credentials acquire the service-owned pool lazily, eliminating the disconnected-on-restart defect. Database identifiers are escaped, and failure to read every configured library is reported instead of returning an empty inventory. Kodi Local and MediaMonkey share one typed SQL.js runtime and query statement lifetime helper, while retaining separate provider snapshots and schema transformations. Video/music disconnect closes both local handles. MediaMonkey read adaptation closes temporary snapshots on failure. No external database write capability was removed.
- Current change: stage Kodi MySQL authentication before changing active credentials, preserve explicit disconnect semantics, and clear settled startup timeout timers. New regression cases cover restore, failure, disconnect, authentication and SQL.js statement lifetime. Source reconciliation confirmed one SQL.js loader for the five provider initialization sites and no provider-local MySQL pool references. Git ls-remote retried: exit 128, DNS cannot resolve github.com, Node v22.16.0/npm 10.9.2. Integrated tests still require execution; the shared external database reader snapshot lifetime under concurrent scans, provider retirement, full dependency verification and prior R3–R9 acceptance remain open.


### R1 checkpoint — concurrent external database readers (2026-11-28)

- b7f9ee9: reference-counted external SQLite snapshots in Kodi Local and MediaMonkey. Every successful read acquisition releases its ownership on completion or failure; the final release closes the snapshot. Disconnect requests scan cancellation rather than destroying an active reader's database. MediaMonkey now balances application batch depth even when a scan fails. Existing external file writers remain unchanged.
- Current change: reuse an explicit snapshot retain operation; targeted Kodi file scans honor cancellation before processing the next file or committing newly analyzed metadata. Source-reconciled read-acquisition/release paths, with regression cases for overlapping readers, failed opens and reopening fresh snapshots. Full Vitest and device verification remain outstanding. Provider retirement still requires coordination with in-flight monitoring, queue and direct provider operations; do not disconnect a provider or delete its source while such operations can still write. No dependency or external database modifications performed.


### R1 checkpoint — source mutation admission and music provider parity (2026-11-28)

- dd8936f: source mutation guards cover manager-owned scans, direct/queued/monitored music scans and collection imports; source update, reload and deletion are refused while a tracked operation or applicable background task is active. Guards release on success and failure.
- Current change: centralized music scan dispatch for all eight provider types, restoring the existing Kodi MySQL music scanner to direct, queued and monitored paths. Music cancellation uses the provider's existing declared capabilities. The queue checks the same process-wide mutation gate before starting a task and retries scheduling when the gate releases. Regression cases authored for source mutation, dispatch and task admission. No provider capability removed. This is a conservative busy gate, not a full provider retirement/drain protocol. Live-monitoring post-scan writes, direct operations outside the tracked paths, and actual pool disposal need further reconciliation before source retirement can be accepted. Full runtime tests still outstanding.


### R1 checkpoint — monitoring generation and complete source operation ownership

- Live monitoring now owns the source operation through post-scan notifications, wishlist completion and completeness analysis. Poll timeouts report slow scans without starting a second scan before the first settles. A generation token invalidates retired/replaced watchers, delayed callbacks and poll rescheduling, including stop/start cycles. Configuration changes refresh the affected source's monitoring subscription. Source tests are pending; this change retains the conservative busy gate rather than introducing destructive cancellation.

- Follow-up: startup epoch guards prevent an earlier asynchronous monitoring start from installing subscriptions after stop/restart. Source enable/disable operations use the same mutation gate and refresh monitoring. Added focused tests for retired and overdue polls; test execution remains unverified.


### R1 checkpoint — provider instance disposal and mutation ownership

- 15ba348: Kodi MySQL pools are isolated by provider instance and effective connection parameters; database discovery uses a temporary connection and authentication does not allocate an unused pool. Tests cover independent owners and disposal.
- Current change: retire replaced or removed providers after durable publication while source mutation ownership is held. Library discovery participates in the operation gate, source creation rejects duplicate identities, and an already authenticated Plex provider is installed directly. Connection checks are tracked; password-based Jellyfin/Emby authentication stages a candidate provider and preserves source timestamps. Plex selection is exclusive. Existing monitoring remains intact if source deletion persistence fails. Regression tests authored; integrated execution pending. Direct provider callers beyond the audited paths and staged Plex selection failure handling remain to be reconciled.


### R1 checkpoint — atomic Plex selection and startup cancellation

- Select and validate the requested Plex server using a separate candidate provider, fetch library paths, persist the complete source configuration, and only then publish the provider and retire the predecessor. Failed candidates are disposed without changing the active source. Plex connection probes require a successful HTTP status; all failed probes now report an unreachable server rather than choosing the first failed connection. Startup selection uses a propagated AbortSignal deadline so late work cannot change a selected server or write stale configuration. Existing server discovery and library path extraction remain available. Regression cases cover successful publication and failed candidate preservation; integrated test execution is pending.


### R1 checkpoint — direct metadata writes and browser session ownership

- Mood/genre synchronization now holds source-of-truth read ownership and exclusive target ownership across external writes and local cache updates. Kodi collection reads participate in source operation protection. Browser PIN authentication consumes the database's already decrypted setting once; session validation also checks the current IP allowlist. A socket cannot switch authentication identity while retaining its operation owner; private events and completed RPC results require the original live session. Regression assertions updated. Source-level reconciliation only; integrated test execution remains pending.


### R0/R2 checkpoint — build and dependency reconciliation

- Manifest and lockfile root dependency declarations match. Current branch already specifies Electron 45, Vite 8, TypeScript 7, Vitest 5, better-sqlite3 13 and the Node 26 release toolchain. Retained all dependency versions pending registry resolution and runtime evidence; no speculative downgrades or lockfile edits.
- Separate FFprobe worker output from the main Vite build, update worker resolution, retain locally rebuilt native SQLite binaries during packaging, target ES2022 consistently with modern runtime APIs, include the native test configuration in the project reference, and make the local build invoke the full verification gate. Existing CI workflows not changed or executed.
- Fresh environment evidence: git ls-remote failed with DNS resolution for github.com; npm view electron failed EAI_AGAIN for registry.npmjs.org; available Node v22.16.0/npm 10.9.2. Dependency re-resolution, full typecheck/lint/tests, Electron packaging, FFmpeg paired calibration benchmarks and device acceptance remain blocked. Exact restart: supported Node 26, clean checkout of 0.9.0, npm ci, npm run verify, npm run build, and the documented R7–R9 acceptance matrix. Do not label the branch release-ready on source reconciliation alone.


### R1 checkpoint — scan admission and cancellation

- Every manager-owned full, incremental, targeted and aggregate scan and each direct, queued or monitored music scan uses one per-source scan admission guard. Independent sources remain eligible for independent background scans; the existing manual-scan control has exclusive ownership of its cancellation flag. Manual cancellation no longer broadcasts to unrelated providers, and progress cancellation is checked even without a UI callback. Aggregate scans record successful library timestamps; first incremental scans use the same lease rather than reentering the manual scan path. Regression coverage added for overlapping and independent sources. Runtime verification remains blocked: current git ls-remote reports github.com DNS resolution failure, npm registry lookup also fails, local Node v22.16.0/npm 10.9.2. No CI dispatch.


### R6 checkpoint — startup reconciliation and durable resumable transitions

- Hold execution while restoring pending tasks, reconciling background preflight records, and admitting recovery analysis. This avoids completing restored work before legacy reconciliation has deduplicated its persisted record. Pause/yield requeue transactions now precede in-memory publication, and failed persistence retains a pending transition with the queue paused until retry. Queue mutations cannot bypass the pending transition. Shutdown persistence retries outstanding transitions. Added regression cases for startup ordering and requeue persistence failure. Source-reconciled; runtime tests remain pending.

- Follow-up to 42e7d0f: recover the durable queue before registering IPC, starting the web server or initializing monitoring producers; release execution only once the application is initialized. New task admission rejects affected source identities while a mutation is in progress, including all-or-none admission checks for batches. Tests cover explicit startup release and source mutation admission. Fresh executable-checkout attempt: Node v22.16.0, npm 10.9.2; github.com DNS resolution failed and registry.npmjs.org did not resolve. No CI dispatch.


### R3/R6 checkpoint — artifact cleanup admission

- Introduced one process-local cleanup gate shared by optimization artifact operations and all queue admission paths. While cleanup owns the gate, calibration, preflight and transcode admissions and approval changes are rejected; ordinary tasks remain available. The gate is released in cleanup's finally block. Added regression coverage for cleanup-time admission. No removal of measured workflows or coverage.
- Fresh executable-checkout retry: Node v22.16.0/npm 10.9.2; git returned Could not resolve host: github.com; npm registry returned EAI_AGAIN. Full runtime verification and benchmark gates remain open. No CI dispatch.

### R3/R6 checkpoint — conflicting optimization admission identities

- Preflight admission validates all active identities before deduplicating equivalent scopes: a reused request, review or batch identity cannot select a different request or conflicting identifiers. Calibration deduplication preserves identical codec coverage and explicitly rejects incompatible concurrent requests. Existing scope deduplication remains intact. Added queue regressions for identity collision and calibration coverage. Source reconciliation only; integrated verification remains pending under R0.

### R3/R6 checkpoint — preflight path validation and finalization ownership

- Reject preflight request identities that cannot produce valid transient directories at the shared validation boundary, before admitting durable work. Added schema regression cases. Calibration retains active preflight ownership through asynchronous transient-directory removal and releases ownership even when that removal fails, preventing cleanup or retention from observing a prematurely inactive preflight. Source-reconciled; application regressions and integrated acceptance remain pending. Fresh R0 probe: Node v22.16.0/npm 10.9.2; git remote and npm registry DNS failures persist. No CI dispatch.

### R3/R6 checkpoint — published review recovery

- Fresh IPC admission refuses to reuse a published review identity; recovery of an exact already-published request returns its durable review without replacing approvals, queued attempts or sample evidence. Mismatched recovery fails explicitly. New review publication follows measured metadata writes, so a replay after publication need not repeat those writes. Previously published reviews from older code may have incomplete ancillary metadata if interrupted during that older publication sequence; no automatic historical repair is asserted. All review reads and sample opening use the same persisted identity validation. Added regression coverage for IPC admission, replay, and mismatched review reads. Source-reconciled; full executable acceptance remains pending.

### R6 checkpoint — quarantine purge verification

- Purge takes existing exclusive source ownership and optimization artifact admission gate; refuses active or queued optimization work rather than allowing competing recovery. Discovery binds a backup to a unique promoted job and its actual media item. Before any deletion, verify all backup hashes and current promoted replacement hashes, the requested source/library/show identity, ordinary files and unresolved journal ownership. Recheck file identities immediately before unlink; external filesystem mutation can still interrupt a multi-file purge and is not a transactional filesystem operation. Older retained backups can be purged when the current file matches a later promoted output for the same media item. Existing unrelated task behavior and discovery naming preserved. Added real-filesystem regression cases with controlled repository boundaries; application suite not executed. No user media touched or CI dispatch.

### R6 checkpoint — exact quarantine confirmation

- The renderer passes the exact confirmed backup identities and displayed size/time through the typed preload and validated IPC contract. Under exclusive purge ownership, main rejects empty, modified or stale selections before deleting any file. The UI disables repeat deletion while the request runs and invalidates its snapshot on failure. Added two regression cases. This intentionally changes the internal IPC contract together with its callers; no unconfirmed legacy purge path. Source-reconciled only; runtime acceptance pending.

### R6 checkpoint — transcode finalization and live rollback evidence

- Retain active media job ownership through asynchronous temporary-file finalization, releasing it even if cleanup fails. Live activation rollback requires an ordinary quarantined original matching the recorded source digest before restoration, and verifies the restored (or never-moved) original before marking rollback complete and clearing its journal. Errors preserve recovery evidence. Source-reconciled; explicit rollback-phase crash acceptance and application regressions remain pending. No media modified or CI dispatched.

### R6 checkpoint — resumable rollback journal

- Record an explicit rolling_back phase before restoring/unlinking any original. Live and startup rollback share the same finalization routine; ordinary files and original/output fingerprints are checked before removal, and interrupted hard-link restoration is accepted only when both names denote the same file. Preserve the journal until failed job status is durable; exact failed jobs are eligible only for the rolling_back phase, enabling replay after the terminal update. Historical interrupted rollback journals without the new phase remain subject to existing evidence-based recovery/manual review. Added resolver regressions. Source reconciliation only; filesystem crash injection and integrated execution pending.

- Added five filesystem-backed rollback recovery tests for initial restoration, interrupted hard link, terminal persistence before journal deletion, distinct originals and unexpected temporary bytes. Removed redundant live failed-job persistence after shared rollback completion. Test suite authored, not executed in this environment.

### R6 checkpoint — forward activation finalization

- Live and recovered replacement share one forward finalization routine, verifying exact quarantine ownership, original/output fingerprints and ordinary files. Persist output_activated before promoting the database job or removing the original; recovery of prepared/source_quarantined publication persists the intermediate phase. This closes the restart gap after recovered replacement removes its original but before journal deletion. Copy-mode accounting remains separate. Added two filesystem regression cases covering terminal journal deletion failure and interrupted hard-link publication with retained original. Source-reconciled, integrated execution pending. No CI or user media touched.

### R6 checkpoint — sibling-copy publication

- Sibling copy now stages verified output privately on the destination volume, durably journals prepared/staged/published states, publishes with the existing exclusive hard-link mechanism, and promotes the exact job before verified temp cleanup. Original bytes and database media path are preserved. Existing destination collisions and incomplete stages fail explicitly, preserving evidence for review; partial-stage automatic cleanup is intentionally not asserted. Added three filesystem regression cases. Same-volume and cross-volume copy retain their existing free-space budgets; hard-link support on the destination volume is now required, as for replacement publication. No CI or user media touched. Integrated runtime acceptance pending.

### R6 checkpoint — historical activation reconciliation

- Recognize exact promoted replacement jobs whose durable publication predates the newer phase ordering, even if the journal still says prepared and replace-mode original removal has completed. Verify the published output and original ownership through the shared forward finalizer. Recognize an already-restored original under source_quarantined before attempting renewed publication, only when its recorded source digest agrees, quarantine is absent and no distinct target exists. Reuse the shared rollback finalizer. Added three filesystem regression cases. Older failed jobs without a rolling_back journal or ambiguous/unverified evidence still require review; no historical files were modified. Source verification only; integrated tests pending.

### R6 checkpoint — interrupted copy-stage repair

- A prepared sibling copy can rebuild a private partial stage only when the full temporary output has already passed verification, the stage is a regular single-link file strictly shorter than the temporary output, its SHA-256 equals the corresponding prefix, and both file identities remain unchanged. Exclusive recreation and final verification precede publication. Empty/prefix interruptions are recoverable; mismatching, complete-but-corrupt or linked staging files preserve evidence. Four additional regression cases authored. Fresh local git resolution failed; Node v22.16.0 available. Application verification remains pending; no CI or user media touched.

### R1/R6 checkpoint — publication evidence consolidation

- Shared ordinary-file probing and promoted-job evidence/accounting across live/startup replacement, rollback, and sibling-copy finalization. Removed duplicated filesystem absence handling and promotion payload assembly, preserving existing modes, quality evidence and storage semantics. Added parameterized accounting coverage for all three modes. No historical capabilities removed. Integrated verification pending.

### R1/R6 checkpoint — canonical publication journal contract

- Extracted persisted journal parsing, identity/path-role validation and the setting-key namespace into the journal authority. Recovery now checks the recorded target and verified fingerprint before filesystem access; path-role comparisons use platform-aware relative paths. Existing replacement and copy journal shapes remain supported. Added validation cases. Integrated verification pending.
- Quarantine purge uses the identical journal parser and setting namespace; malformed journals block removal rather than being interpreted by a weaker parallel validator. Existing journal fixtures now carry complete persisted evidence.

### R1 checkpoint — publication service decomposition

- Extracted publication, rollback, staging repair and restart reconciliation into MediaPublicationService. TranscodingService retains scheduling, admission, encoding, quality measurement and cache ownership; publication receives the existing digest implementation and media-publication cache invalidation callback. Preserved the existing public transcoding interface and journal keys, all three output modes, and existing filesystem regression entry points. Source-only refactor; integrated verification pending.

### R1 checkpoint — encoder capability service decomposition

- Extracted FFmpeg version and encoder probing, OS GPU mapping, capability cache/fingerprints and selected GPU persistence into EncoderCapabilityService. TranscodingService retains its public methods and initialization/recovery gate via a callback; all existing device-probe policies and persistence keys preserved. Source-only refactor; integrated verification pending.

### R4 checkpoint — forward codec coverage

- The opt-in AV1 calibration now covers H.264→AV1 in addition to the existing HEVC→AV1; the default remains H.264→HEVC. One codec-stage registry drives inventory, execution and excluded-source diagnostics. Stage-level source/context counts and excluded-source-format counts are included in calibration results; even an empty inventory follows the common result/publication path and records an unvalidated outcome. All existing independent-title, device, playback, measured-quality and holdout gates are unchanged. Same-codec recompression remains a current-file measurement workflow, with no learned prior; no automatic preset policy changes or unsupported pooling. The AV1 opt-in increases calibration work for H.264 sources; measure actual cost and validated scope coverage at R7. Added codec-stage regression coverage. R0 retried: local Git DNS resolution fails, Node v22.16.0 differs from release Node 26. Full tests/device acceptance pending. #164 and #165 remain verification gates, not confirmed live defects.

### R4 acceptance policy — prohibit same-codec video recompression (2026-11-29)

User decision: no same-codec video recompression. This supersedes the previous same-codec measured-workflow allowance. Normalized HEVC→HEVC and AV1→AV1 (including aliases) cannot enter measurement, target planning, explicit parameter selection or command creation. Mixed-library plans preserve already matching video and allow selected lossless-video remux, stream pruning and audio conversion; incompatible retained video requires another target codec or compatible playback policy. Queue admission rejects prior same-codec measured reviews and execution checks the current source codec and reviewed encoder before starting FFmpeg. Remux commands must match the canonical stream-copy template; custom output metadata/muxer options remain available, while arbitrary custom arguments that could override encoding, stream selection or output identity are rejected. Output verification checks copy codec preservation and rejects same-codec encoded output. Calibration remains forward-only. Existing saved reviews are preserved; incompatible ones require preflight again. Historical activated outputs are not reversed. Added codec alias, command and remux regressions and adjusted unrelated target-conversion fixtures to use an actual codec conversion. Source-only verification; full tests and device acceptance remain pending.

### R4 follow-through — invalidate prohibited measured evidence

- Quality summaries no longer treat same-codec historical sample projections as applicable or advertise a same-codec video target. Same-codec estimated video savings are zero; independent stream savings remain available. Calibration frontier construction rejects mixed-codec contexts and same-codec observations; persisted entries cannot represent prohibited conversions. Search policy revision 13 invalidates earlier search contexts, saved measured approvals and resumable measurement/preflight checkpoints, requiring fresh review/calibration for encoding. Source media and historical records are retained. Added policy/summary regression assertions. Integrated execution remains pending.

### R4 checkpoint — bounded automatic preset initialization

- Automatic search now uses the best applicable held-out calibration point to choose its existing one preset per verified device, then initializes quality through the existing adaptive search. Exact scope, rate envelope, device, preset, target codec, requested quality profile and positive estimated savings are required. With no eligible prior, the documented middle-preset policy remains; explicit hardware/software/compare and full calibration catalogues are unchanged. Hardware-first device selection and per-family measurement budget remain unchanged. Added tests for device isolation, unchanged candidate count, profile and size gates, unsupported presets and explicit comparison. Search revision 14 requires recalibration and fresh measured review. Actual cost/quality benefit is a hypothesis for the paired R7 benchmark; no expansion of the automatic budget or runtime acceptance claim.

### R5 checkpoint — calibration coverage and measured cost accounting

- Scope coverage now includes failed observations with a known scope, rather than counting only evidence eligible for publication. Per-stage inventory and execution report eligible groups, planned/completed representative-context observations, elapsed time and the distinct actually attempted media IDs. Candidate cost totals distinguish recorded sample seconds, output bytes and encode milliseconds from missing evidence; summed encode time is not elapsed time, CPU/GPU utilization, peak memory or disk high-water mark. Stale inventory codec evidence is excluded when actual analyzed codec disagrees. No reduction of the candidate catalogue or holdout requirements. Regression coverage authored. Real-library cost/coverage, peak storage and resource measurements remain acceptance tasks.

### R6 acceptance tooling — real Electron safe-operation smoke

- Added a `safe-operation` command to the existing visual-regression launcher, reusing real local scanning and Electron IPC. Fresh disposable Linux profile, synthetic AVC/HEVC fixtures, authorization rejection, same-codec preservation, stream-copy pruning, software and verified hardware HEVC encode, explicit sample approval, positive savings and actual FFprobe output, original fingerprint checks, preflight cancellation and clean restart. Writes run-specific evidence; hardware unavailable is reported rather than assumed passing. Run command and prerequisites in docs/visual-regression.md. This is authored tooling, not executed evidence. Real representative hardware/library, crash injection and remaining R6/R7/R8/R9 acceptance remain open.

### R7 acceptance tooling — paired independent evaluation

- Extended the existing Electron launcher with a manifest-driven isolated paired preflight benchmark. Training calibration precedes evaluation ingestion; distinct input hashes and indexed title identities required. Empty versus learned profile arms alternate, use fresh measurement keys, preserve exact source and capability identities, and exercise three quality profiles plus verified device policies and selected codec stages. Report captures candidate sequence/metrics, projected savings, encode/search time, coverage and rejected outcomes without conflating collection with acceptance. Shared disposable launcher and streaming SHA-256 helper reused by smoke runner. Actual output encodes, independent quality windows, configured playback profiles and peak resource sampling remain separate acceptance work. No runtime execution claimed.

### R7 checkpoint — paired full-output and independent quality evidence

- Accepted paired arms now execute through actual sample approval, review and queue IPC in sibling-copy mode. Source SHA-256 remains unchanged; actual output size must match production job evidence and save bytes. Outputs move to run-specific evidence outside the indexed library. Independent CLI evaluation decodes full video/audio and compares nonoverlapping windows outside production sampling intervals with timestamp/frame-count checks and VMAF mean/p5/CAMBI gates. Unavailable transform/short-source cases and independent failures are explicitly classified. Per-arm actual savings and execution times support paired differences. Production quality gates remain unchanged; independent verification is benchmark-only. Syntax and focused window-selection verification are distinct from real execution. Configured playback-target matrix and resource high-water instrumentation remain open.

### R7 checkpoint — sampled resource accounting

- Added Linux process-tree and disposable-run directory resource instrumentation, with per-phase evidence for calibration, paired preflight, production execution and independent evaluation. Records observed CPU seconds lower bound, peak summed RSS, process count, logical and allocated disk bytes, baseline-relative peaks and sampling errors. Sampling is approximate; it is not exact CPU accounting, unique physical memory or instantaneous disk high-water. GPU utilization and GPU memory remain explicitly unavailable. Authored focused process parsing/tree tests. No optimization algorithm, encoder policy or quality gate changed.

### R7 checkpoint — playback-target benchmark matrix

- Isolated benchmark accepts validated profile definitions via manifest, creates them through production IPC before calibration and evaluates every configured profile/policy and the unbounded context. Records rejection and accepted/executed coverage, planned compatibility and exact profile identity. Production output playback findings now survive job publication/recovery and are included in terminal task results; the existing policy check is unchanged. No same-codec encoding allowance or quality-gate change. Physical-client playback and executed matrix evidence remain acceptance gates. Profile-transform independent metric verification remains explicitly unavailable until reference transformation validation.

### R7 checkpoint — GPU resource evidence

- The benchmark resource sampler records NVIDIA device-wide utilization, encode/decode utilization and memory separately from PID-filtered compute memory, plus standard Linux DRM client engine-time lower bounds and resident-memory peaks by region where exposed. Unsupported metrics and failed queries remain explicit; no inferred GPU cost or zero-filled missing counters. CPU and disk evidence retained. Added parser tests; physical device telemetry validation remains pending.

### R2 checkpoint — align verification toolchains

- The candidate and release workflows consume the same `.node-version` (26). The pinned historical visual reference keeps Node 22, with separate install/build and lockfile caches. The standard `npm run verify` includes the native Node benchmark-helper tests; the release test gate invokes the complete verify command. No package dependency ranges or lockfile changed. Existing dependencies are already modern; registry resolution and executable compatibility remain to be verified before further upgrades. No workflow dispatched.

### R1 checkpoint — historical deletion and replacement inventory

Compared complete recursive file trees at master (`e3e2fd8`), 0.4.7 (`70d7be6`), 0.5.0 (`5a86fc6`), 0.6.0 (`629435f`), 0.7.0 (`1cb77c5`), 0.8.0 (`951fc0b`) and pre-change 0.9.0 (`7f508fc`). No absent blob paths from the 0.6/0.7/0.8 snapshots. This is a branch-snapshot audit, not an exhaustive audit of every intermediate commit or changed function.

| Earlier removed path | Current replacement / disposition |
|---|---|
| eslint.config.js, postcss.config.js, vite.config.ts, vitest.config.ts | .oxlintrc.json, postcss.config.mjs, vite.config.mts, vitest.config.mts; toolchain modernization |
| src/main/database/schema.sql | schema.ts, expanded database schema; migration verification pending |
| PlexService.ts and PlexService.test.ts | PlexProvider authentication/server/library/episode/music/scanning APIs, PlexProvider and metadata tests; collection poster fetch remains in MovieCollectionService; historical collection children and authentication behavior require runtime parity checks |
| useGlobalSearch.ts | Desktop TopBar and MobileSearchOverlay all-six-category IPC search; now share debounced search lifecycle and IPC result type; latest-input ownership prevents stale response races, clear and unmount invalidate pending work |
| useTVShows.ts | useTVShowPagination and TVShowsView source/library/series-identity selection, season ordering; old title-only in-memory grouping is superseded |
| totality_anim_black.webm | totality_anim.webm is actively used by SplashScreen; visual parity remains to be verified |
| timelineChannels.ts | shared ipcChannels.ts timeline registry; verify historical handler parity with real application |

The historical visual comparison referenced a tag absent from the fork. The upstream tag `v0.4.4` resolves to `fe33666e8e6a1df99ef91c5177f386599ac74e98`; explicitly pin the upstream repository and commit. No prior removed file restored blindly. The shared search hook preserves desktop/mobile minimum lengths and debounce settings, all result categories and navigation; stale results are cleared at input change. No runtime or full deletion audit acceptance claimed.

### R1 function-level checkpoint — Plex collections and object-audio evidence

- Restored historical collection enumeration (type=18) and children retrieval on PlexProvider, using the current shared paginated inventory validator and selected server credentials. Collection artwork now calls the source-scoped provider instead of maintaining its own Plex HTTP and token path. Children retrieval is available at the provider boundary; no new user-facing native collection browser is claimed. TMDB remains collection-membership authority; optional artwork failures are logged.
- Restored explicit Atmos/DTS:X codec-label recognition in the shared MediaNormalizer; did not restore the old channel-count heuristic (7.1 TrueHD does not prove Atmos) or PQ+BT.2020⇒Dolby Vision misclassification. Those historical heuristics were not reliable capabilities. Current auth/PIN/server, metadata, music and scan APIs and existing tests were checked. Added provider paging, collection artwork delegation and explicit codec-label regressions. Full executable and Plex-device parity remain pending.

### R1 function-level checkpoint — timeline publication and cancellation

- Historical timeline channel inventory reconciled with shared IPC registry: original recipe/plugin/list/resolve/sync routes retained, cancellation is owned by dbCancelOperation/OperationRequestRegistry and operationsUpdated remains live. Removed only the obsolete preload type declaration (no implementation); current renderer uses generic cancellation. Generic publish and legacy Plex sync now share snapshot, source, stale-review, ambiguity and current provider identity validation, operation lifecycle and cancellation/cleanup handling. Existing provider publication algorithms remain unchanged. Added identity regression tests. Database schema inventory confirms core media/quality/settings/series tables remain; historical recommendations/price tables require separate migration/consumer evidence, not blind recreation. Runtime verification remains pending.

### R1/R3 checkpoint — settings identity and preflight artifact ownership

- Consolidated persisted setting references across startup, IPC, SQLite migration flags, task execution, GPU selection, monitoring, web-session storage, service credentials and renderer preferences. Exact persisted key strings and credential handling are retained.
- Preflight background and per-episode checkpoint namespaces now have one definition. Terminal queue cleanup and activity dismissal share the same atomic SQLite deletion scoped to the exact request; the previous dismissal path enumerated an unresolved asynchronous settings read and could leave checkpoint records behind. Reviewed plans and other requests remain intact. Typed the grouped settings accessor and added a production-driver regression for exact scope and terminal cleanup. Updated obsolete same-codec guidance to match the forward-only policy.
- Source-reconciled; full Node 26 typecheck, lint, tests and runtime acceptance remain pending. No dependencies upgraded without executable compatibility evidence.

### R1 checkpoint — shared FFprobe parsing

- Replaced separate sequential/worker FFprobe output parsers and mirrored worker result types with one pure parser and the existing analysis result contract. Worker output now includes the sequential parser's Windows Media tags and Dolby Vision profile; sequential diagnostics remain available without logging from the worker. Stream selection, bitrate estimation, artwork, subtitles and existing provider metadata behavior remain. Object-audio recognition uses the shared evidence-based normalizer, including explicit DTS-X profiles, rather than treating DTS Express as object audio.
- Historical implementations and callers inspected; the worker remains a real independent thread. Added parser regression cases for metadata, object audio, subtitles, bitrate and logging parity. Full build/worker execution remains pending.

### R1/R6 checkpoint — typed database access and publication metadata

- The sole application backend now owns the inferred grouped settings, media, source and TV accessor contracts, rather than repeating weaker signatures or allowing implicit any through grouped access. Existing method names and data ownership retained; missing media item requests fail explicitly at preflight admission.
- Publication now consumes FileAnalysisResult directly. Fixed a legacy fileSize lookup that could record zero bytes for verified outputs; the verified fingerprint size is authoritative, with analysis fileSizeBytes used when no fingerprint is supplied. Persist the current audio and subtitle tracks (including database bitrate/stream index fields), rather than retaining removed subtitles. Missing/invalid size fails before metadata mutation. Added a native SQLite regression. Source review only; full application verification pending.

### R1/R6 checkpoint — unified registered media authorization

- Optimization recommendations, direct parameter previews and measured execution now resolve the item and owning source through one typed lookup and use the existing path-authorization policy. Decision callers retain their structured unavailable result for authorization failure; execution/preview reject it. No root rules, source scope or IPC channel changed. Added regressions for owning-source identity, missing item/source and the decision/execution boundary. Integrated tests remain pending.

### R1 checkpoint — Kodi database provider mapping consolidation

- SQLite and MySQL/MariaDB Kodi providers now share one typed database-row metadata mapper for movies, episodes, audio streams, artists, albums and tracks. Preserved provider/source IDs, movie runtime fallback, episode coordinates, music IDs/mood/album classification and local versus remote artwork behavior. The SQLite provider alone supplies file size and derived bitrate evidence; MySQL remains metadata-only. Scanning, database connections, targeted updates and local FFprobe enhancement remain provider-owned.
- Existing callers migrated to the shared mapper after comparing both implementations. Regression cases cover provider-specific output and common metadata. Source review only; full native/provider verification pending.

### R1 checkpoint — Kodi video inventory ownership

- All three Kodi transports now share movie grouping, version naming/selection, media and quality persistence, progress accounting, and full-inventory stale-parent reconciliation. Existing version-source prefixes and provider identities remain; targeted and FFprobe work remains provider-owned. Incremental, failed and cancelled inventories cannot authorize parent removal. Local cancellation is checked during grouped persistence; JSON-RPC batch release now also covers FFprobe initialization failures. Added regression cases. Existing incremental version replacement policy is unchanged pending a separate identity/edition audit. Full build and provider integration remain pending.

### R1 checkpoint — shared music album persistence

- Kodi JSON-RPC, SQLite and MySQL, Plex and Jellyfin/Emby use one album aggregation and track persistence operation. Provider-specific metadata conversion, album/compilation enumeration, local FFprobe, progress, artwork and Plex add/update/reconciliation semantics remain intact. MediaMonkey's distinct count/duration-only post-update remains unchanged.
- Removed write-only artist inventory sets and unused Kodi track inventory sets after checking current callers and master/0.8.0 history. The latter were never used for deletion in those revisions; introducing destructive reconciliation requires independently validated complete inventories. Plex's live track inventory remains. Added regression coverage for ownership, counters and failed writes. Full build pending.

### R1/R8 checkpoint — grouped movie identity and partial edition inventories

- One source/library-scoped movie-parent index now resolves known primary/secondary edition paths, provider IDs, and the existing normalized movie grouping identity. Exact ownership wins; conflicting or ambiguous owners fail rather than merge arbitrarily. Local full/batched and targeted scans use the formerly write-only identity index; Kodi and Jellyfin/Emby retain the existing parent ID when a different edition is observed. Incremental Kodi and Jellyfin/Emby version writes merge instead of deleting unobserved editions. Parent quality uses the persisted canonical record after synchronization. Plex fetches complete per-item media lists and is not grouped across rating keys; its replacement contract is unchanged. Added identity and incremental regressions; full integration pending.

- Jellyfin/Emby movie count mismatches now escalate to a complete grouped scan rather than deleting a canonical movie based on one edition's vanished provider ID. Episode ID-based reconciliation remains unchanged. Moved movie-index loading before batch acquisition, preserving batch lifecycle on lookup errors. Added incremental merge/canonical scoring regression and adapted existing test doubles to the bulk version lookup.

### R1 checkpoint — atomic edition synchronization

- Version replacement/merge, prior-selection retention, version upserts, best-version selection and canonical parent updates now share a single SQLite transaction. Shared internal canonical selection avoids nested transactions. Reject cross-parent/empty-path inputs before mutation; a truly empty edition inventory records zero versions. Added real-driver rollback, ownership and empty-inventory regression coverage. Full integration pending.

- Single-parent and bulk edition reads now share one SQLite row decoder, preserving the richer stored quality fields and normalizing boolean flags identically while retaining each query's ordering. Added equality and score-retention regression.

### R1/R6 checkpoint — atomic publication metadata

- Journal source and target paths now identify the exact edition replacement. Verified output metadata updates the parent and that edition in one transaction, preserving version ID/selection and unrelated siblings. Repeated recovery accepts an already-applied target; conflicting or missing ownership fails before writing. Verified stream/container/HDR fields replace stale input metadata. Native regression covers rollback on parent write failure, sibling preservation, idempotence and conflicts. Existing scoring refresh and filesystem/job journal ordering remain separate; live execution pending.

## Current remaining-work register — 2026-11-30

**Authority and baseline:** source inspected at `721f7b13cbe62aac992083402100b34278bf75b0` on `0.9.0`. This register supersedes earlier *remaining* lists and original R0–R9 status cells, not the historical evidence or approved design. Continue direct commits to `0.9.0`, preserving capabilities, workflows, visuals and persisted data. Consolidate first; wire useful code before considering removal. Do not dispatch CI, release, merge upstream or expand product scope. GitHub owns technical backlog/defects; internal workflow records evidence and project/task state. Source reconciliation and isolated mocked assertions do not establish build, integration or product acceptance.

### Remaining implementation and audit

| ID | Priority | Remaining work and acceptance |
| --- | --- | --- |
| R1.1 / R6 | P0 | **Publication quality consistency:** `MediaPublicationService.finishForwardActivation` updates metadata and job status but does not recompute parent/edition quality. Recalculate from verified output using the existing QualityAnalyzer, persist current scores or explicitly invalidate stale evidence, and ensure recovery cannot restore stale analysis or leave a promoted job falsely scored. Review evidence/cache invalidation and journal retry ordering, including same-path and changed-extension outputs, sibling editions, copy and quarantine-replace. Preserve source retention and recovery guarantees. |
| R1.2 | P1 | **Edition and provider integrity:** verify scoped path lookup and exact per-edition stat checks (LocalFolderProvider currently checks parent mtime/size for a secondary path); verify movie index owner updates, identity ambiguity and restart behavior; ensure complete inventory is the authority for edition removal (Jellyfin/Emby count mismatch currently escalates only when server item count is below grouped DB count). Audit Kodi targeted scan and remote inventory consistency. Keep all provider-specific capabilities, avoid blanket grouping or destructive reconciliation on partial results. |
| R1.3 | P1 | **DB consolidation:** finish typed flat method contracts against actual sole backend, unify audio/subtitle analysis-to-storage mapping and parent/version score persistence (upsert version writes tier score but not split tier scores), audit duplicate lookups and atomic multi-table mutations including source cleanup and completeness invalidation. Keep migrations, historical records and public contracts; no speculative schema rewrite. |
| R1.4 | P1 | **IPC/preload/renderer:** reconcile every shared channel with handlers, preload and renderer consumers; use one typed request/response contract; audit stale subscriptions, duplicate operation/cancellation state, duplicate query/filter/pagination and settings authorities, and web/desktop parity. Existing shared global search, timeline and settings consolidation is already implemented. Preserve screens, layouts and behavior; only remove obsolete paths after caller/history/usability review. |
| R1.5 | P1 | **Finish repository-wide function-level audit:** remaining provider scan/enrichment paths, services, workers, utilities, state, build scripts, historical removed functionality and migration parity. Tree-level historical comparison is complete; historical function-level review is partial. Reuse existing authorities rather than introducing abstractions merely to eliminate text duplication. Record concrete findings; wire genuinely useful previously unwired capabilities, no blind restoration. |
| R2 | P1 | **Dependency/toolchain validation:** Node 26 candidate/release configuration, modern dependencies and lockfile are source-aligned. Verify registry resolution, supported Electron/TypeScript/native module combinations, audit security/compatibility and upgrade only where supported and useful. Run install/build/package, retain separate historical visual reference toolchain. No downgrade or unverified version churn. |
| R3 | P1 | **Optimization integration review:** major review/admission, command, cache, capability, stream evidence, cleanup, projection, calibration and queue architecture is implemented. Finish remaining call-site/legacy estimator audit, verify exact source/capability/target/stream/context identity across direct/manual/preview/review/execution and summary consumers, and repair only demonstrated defects. Confirm candidate/command parity and custom-argument boundaries, terminal retries and stale artifact handling. |
| R4 | P1 | **Coverage validation:** implemented forward-only AVC→HEVC, optional AVC→AV1/HEVC→AV1, preservation/remux and calibrated preset initialization. Verify available codec/HDR/preset/device/profile/container contexts and explicit unsupported/sparse/failed results on actual inventory. Keep same-codec recompression excluded and automatic budget unchanged. Any expansion requires measured justification and approval. |
| R5 | P2 | **Calibration efficiency and sparse cohorts:** instrumentation and explicit unvalidated cohorts are implemented. Quantify independent-title/holdout coverage, rate envelopes, actual candidate cost and CPU/GPU/disk/memory. Evaluate safe exact-evidence reuse or bounded catalogue evaluation only if real measurements justify it without reducing coverage or safety. |

### Remaining executable and runtime acceptance

| ID | Gate | Required evidence |
| --- | --- | --- |
| R0 | P0; prerequisite for executable work | Obtain supported checkout and dependencies at current revision. Previous local GitHub DNS failure prevented checkout; no fresh native toolchain run. Record revision, OS, Node 26, lockfile, Electron and FFmpeg/FFprobe/encoder versions. Run targeted tests and `npm run verify` (typecheck, lint, unit, native and benchmark helper tests). Repair actual failures; do not weaken tests. |
| R6 / #164 | P0 | Execute existing safe-operation smoke through actual Electron UI/preload/IPC/main and CPU plus available GPU encoders. Verify authorization, approval, drift, full-stream decoding, output quality/savings, cancellation, shutdown, restart, failed writes, every activation/copy/quarantine journal boundary, calibration JSON interruption and original fingerprints. Add missing fault-injection coverage and validate actual playback. |
| R7 | P1 | Execute already-authored paired empty/learned profile benchmark on independent training/evaluation titles, all three quality profiles, supported codec stages, configured playback targets and hardware/software/compare policies. Capture real output bytes, candidate sequence, VMAF mean/p5/CAMBI, independent windows, timing, coverage, cache reuse, CPU/GPU/memory/disk metrics and explicit unavailable measurements. Profile-transform independent verification needs validated reference transformations; physical-device playback and telemetry need real execution. Report measured tradeoffs, not assumed benefit. |
| R8 / #165 | P2 | Live-test historical music, TV, Plex and optimization reports; include collection/authentication, metadata/languages, scanning/editions, timeline publication, search and transcoding behavior. Open scoped issues only for reproduced defects and record non-reproduction evidence. Preserve historical Drive ledger as history. |
| R9 | P0; final | Execute full verification and packaging at final exact revision, migration/rollback/recovery and real-app smoke on supported environments; compare UI/visual/workflow parity to pinned upstream v0.4.4 reference, review capability preservation and internal workflow invariants, repeat invalidated tests. No release or closure of #164/#165 until acceptance evidence supports it. |

**Exact restart:** R0 and R1.1 are the highest-priority prerequisites; source-only consolidation can continue at pinned branch HEAD while executable checkout remains unavailable. Then R1.2–R1.5 and R3; R2 after inventory; R4/R5 evidence via R6/R7; R8 in parallel with runtime work; R9 joins all gates. Use `git switch 0.9.0`, `git pull --ff-only`, `git rev-parse HEAD`, `npm ci`, `npm run verify`, then `npm run build:app` on the supported environment; follow `docs/visual-regression.md` for actual safe-operation and paired benchmark commands. Record each reproduced defect, exact evidence and completion in the canonical repository; do not duplicate the backlog in Drive.

**Current state:** repository source review confirms the recent shared Kodi mapping/video and cross-provider music persistence, edition identity/merge, transaction/decoder and publication metadata changes are committed. No open GitHub defects beyond verification issues #164/#165 were returned by the open-issue query at the inspected checkpoint. This is a reconciled register of known work, not an assertion that an exhaustive code audit or full test suite found every possible defect.

### R1.1/R6 checkpoint — publication scoring and verified destination identity

- Shared verified-output metadata projection is used for both scoring and database persistence. Forward publication binds complete filesystem identity to the actual published file after hard-link/unlink, invalidates the input measurement pointer, recomputes current quality and savings with the existing analyzer, and rechecks file identity before committing. Parent, exact edition and both scores persist in one SQLite transaction; sibling editions and historical upgrade tracking remain. Failure leaves the forward journal and original quarantine available for retry; job promotion and original deletion follow successful scoring. Sibling-copy preserves source metadata/scores. Added native rollback/score retention and recovery failure/retry regression coverage; executable acceptance remains pending.

- R1.3: edition upserts now persist the complete existing split quality score contract (including unknown/null evidence), replacing stale scores when rescanned. The single/bulk row decoder already preserves these fields. Added insert, rescan and unknown-evidence regression; SQL column/placeholder counts checked.

- The promoted replacement job now retains the same destination-bound analysis as the library record. Added native trigger-injected failure of the final score update to verify that metadata and edition writes roll back with it.

### R1.2 checkpoint — scoped local file ownership and edition-specific scan evidence

- Local scans now resolve path ownership within their actual source/library, including secondary editions even when another library owns the same direct path. Full scan skip decisions use the exact version's persisted size, mtime and codec, not the parent edition's statistics. Full-inventory reconciliation uses one bulk version load, validates database identities and preserves existing non-destructive partial-inventory policy. Added scoped ownership and exact-stat/bulk reconciliation regressions; executable acceptance pending.

### R1.2 checkpoint — complete Jellyfin/Emby video pagination

- Normal video scans, BoxSet enumeration, each collection's child inventory and lightweight deletion-ID enumeration now use one strict pagination contract. Reject missing/repeated item IDs, inconsistent counts, overfull and truncated pages before authorizing media reconciliation. Distinct collections can still share a movie. Added scan and deletion-inventory regressions; runtime tests remain pending. Grouped edition disappearance with equal or greater server item counts remains a separate reconciliation task.

### R1.2 checkpoint — grouped Jellyfin/Emby incremental inventory

- Normal movie incremental scans now validate stored edition paths against the complete paginated media-source inventory, rather than comparing server item counts to grouped parent counts. Missing paths trigger a complete grouped scan; unchanged inventories remain incremental. Missing source/path evidence and conflicting empty inventories fail without deletion or successful timestamps. BoxSet enumeration already fetches every collection and now uses full-inventory synchronization even for scheduled incremental requests. Added equal/greater-count deletion and unchanged-inventory regression cases; live provider verification remains pending.

### R1.2 checkpoint — Kodi targeted edition persistence

- Targeted SQLite Kodi scans now reuse the shared Kodi video inventory persistence, retaining the existing scoped movie-parent index throughout the request, merging edition rows rather than bypassing them, and scoring the canonical parent. Existing FFprobe enrichment, progress, per-file errors and cancellation remain. Added targeted-edition regression and completed shared inventory mocks for scan-safety tests. Executable verification pending.

### R1.3 checkpoint — authoritative database statistics and inventory types

- Thirteen existing flat read methods now derive their signatures directly from the sole BetterSQLiteService backend instead of duplicate any return declarations. Includes library, storage, duplicates, health, recent media, source, completeness and wishlist reads. No runtime behavior changes. Remaining filter/write/history contracts and catch-all removal require consumer reconciliation and executable TypeScript verification; retain explicit evidence of the blocked checkout.

### R1.3 checkpoint — typed query and queue persistence contracts

- Seventeen TV, music, wishlist and task history/pending queue methods now inherit the sole backend's exact typed signatures. Validated IPC filter schemas and queue persistence/restoration call sites were inspected. This is source-level contract consolidation, not new behavior. Executable TypeScript verification is still blocked; remaining media write contracts and catch-all removal require checking their consumers.

### R1.3 checkpoint — typed mutation and recovery contracts

- Twelve additional flat write, notification, search and statistics contracts now use the actual SQLite implementation signatures. Seven previously implicit optimization and completeness operations are explicitly typed. Removed unnecessary casts on series completeness writes using the existing typed identity field. Reviewed relevant validation schemas, quality/completeness and queue callers. Remaining broad media-query types and catch-all removal require complete consumer reconciliation; checkout retry again failed to resolve github.com, so compile and runtime verification remain pending.

### R1.3 checkpoint — explicit database API surface

- Media item query/count types now derive from BetterSQLiteService. Removed the unrestricted database index signature and explicitly typed fifteen remaining public backend methods that were previously reachable only through it. Existing named contracts and capabilities are retained. Compared the interface against the backend method inventory and reviewed representative media-query, queue, provider and completeness consumers. This completes the explicit flat API surface at source level; executable checking may reveal consumers relying on previously unchecked calls. No native tests were run because this environment cannot resolve github.com and has Node 22 rather than the branch's required Node 26.

### R1.4 checkpoint — IPC application lifetime and desktop/web registration parity

- Moved app-version RPC registration out of per-window construction into the once-per-application handler registration pass captured by web transport. This preserves desktop and web version lookup and prevents repeat registration on window recreation. Web settings/source filtering now uses the shared channel identifiers rather than repeated strings. Added a source-level regression comparing mapped invoke channels against main handler registrations and checking version registration within the capture pass. Remaining renderer request/response and historical channel audit, executable verification and real window/web acceptance remain open.

### R1.4 checkpoint — renderer subscription ownership and typed responses

- Web event subscriptions now retain separate registrations even for the same callback or aliases of one channel, matching Electron's listener ownership and cleanup semantics. Dispatch snapshots listeners; cleanup is idempotent and removes empty channel entries. Reconnect and session validation use shared IPC channel constants. Typed existing remux preflight, retention recommendation, discard and availability responses against their implementation. Added web transport subscription regression. Compile and live Electron/browser verification remain pending.

### R1.4 checkpoint — optimization renderer response and refresh contracts

- The existing optional capability-refresh argument now reaches the service through boolean validation, preserving the dedicated refresh route. Pending optimization responses derive from the persisted record schema; decision, scoped episode, completeness, and media lookup results use existing domain types. Corrected the quality-score write response to void (actual backend behavior), removed redundant single-item decision/media casts. Added capability route contract regression. No new UI, channels, or optimization policies. Compile and native acceptance pending.

### R1.4 checkpoint — shared desktop/web RPC arguments

- Consolidated the four non-identity renderer argument mappings (scoped episodes, log entries, playback-profile duplication, calibration) in a shared module used by both transports. Web RPC now preserves omitted positional arguments through JSON without conflating explicit null values, with validated decoding on the authenticated server. Added browser-proxy wire regression for all four mappings and explicit null/invalid indices. No public API or channel removed. Full executable acceptance pending.

### R1.3/R1.4 checkpoint — music query/filter consolidation

- Shared a single scoped predicate builder between music artist, album and track list/count pairs. Preserved existing search, sort, album exclusion, tag presence and artist ID/name OR behavior; enforced the already declared source-type and track-library filters consistently. IPC validation now retains the existing album-exclusion and tag-presence fields instead of silently discarding them. Added validation and actual SQLite-service query regressions for scope, exclusions, tags and count/list agreement. No new schema or renderer operations. Executable acceptance pending.

### R1.3/R1.4 checkpoint — scoped TV query and pagination consolidation

- TV show lists, group counts, episode counts and letter navigation share a single scoped selection builder and canonical grouping expression. Replaced concatenated distinct keys and title-only letter counts with actual identity/source/library groups; letter navigation uses the list title sort expression. Added deterministic group tie-breakers for pagination and regression coverage for identical titles in multiple libraries and identities. Retained existing filtering, aggregate scores and sort options. Executable verification pending.

### R1.2/R1.5 checkpoint — exact incremental provider inventories

- Removed the remaining Jellyfin/Emby count-only episode deletion shortcut. Both movie edition paths and episode provider identities are compared in both directions against a complete paginated inventory after incremental persistence; discrepancies escalate through the existing complete scan, with cancellation and empty-inventory safeguards retained. This catches equal-count episode replacements and newly appearing editions missed by timestamp filters without authorizing deletion from partial metadata. Added regression scenarios for new editions, replaced/added episodes and unchanged episode inventories. Runtime provider acceptance remains pending. The full identity check adds lightweight episode enumeration to incremental scans; its cost needs measurement on representative libraries.

### R1.2/R1.5 checkpoint — incomplete sibling edition safety

- Jellyfin/Emby now validates all enumerated media sources before converting an item; previously a valid edition plus an incomplete sibling could authorize replacement of the stored version set with a partial set. Plex likewise rejects mixed inventories with a missing edition path, retaining the existing support for absent stream metadata on otherwise valid Plex paths. Added regressions for mixed source metadata and path failures. This intentionally reports incomplete scans instead of silently retiring editions. Executable and provider acceptance remain pending.

### R1.2/R1.3/R1.5 checkpoint — Plex persistence and cancellation

- Consolidated normal scan and missing-item recovery edition persistence into one Plex path. Quality is recomputed against the actual canonical parent after SQLite selects the edition, matching the existing grouped provider policy. Added cancellation checks before subsequent metadata writes, incremental additions, and stale-item reconciliation; cancelled inventory discovery does not advance the scan timestamp. Added regressions for canonical scoring and cancellation. Full executable/provider acceptance remains pending.

### R1.2 checkpoint — refreshed grouped movie ownership

- Scoped parent indexes now include stored disabled-library entries and replace stale identity keys when metadata changes. Incremental merges retain edition path and provider aliases; complete replacements refresh them. Kodi and Jellyfin/Emby reject a second distinct full-inventory group resolving to an already persisted parent rather than overwriting its edition inventory. Added ownership refresh regression. These are source-level corrections; native verification remains pending.

### R3 checkpoint — discovery/preflight scope parity

- Consolidated registered media scope resolution across metadata discovery and reviewed preflight. Single-item discovery now rejects missing or mismatched source/library/series/season identity before reporting candidates; the same checks govern preflight. Existing series/season filters, candidate selection and execution authorization remain in place. Added shared scope regressions. Executable verification is still blocked (GitHub DNS and Node 22 versus required Node 26); no codec or quality policy changes made.

### R3 checkpoint — AV1 preservation in savings advice

- Corrected the mismatch between storage candidate discovery and the quality analyzer's estimate/advice for AV1 sources when HEVC is selected. AV1 preservation now reports zero modeled video savings and no modeled migration target, even if configured efficiency factors would suggest a downgrade; the existing same-codec behavior is retained. Explicit manual and playback-compatibility conversion admission and applicable measured evidence are unchanged. Added policy and advisor regressions. Local checkout retry failed to resolve github.com; installed Node is v22.16.0 rather than required Node 26. Native compilation and runtime acceptance remain pending.

### R3 checkpoint — reviewed optimization membership through execution

- Shared the registered media membership predicate between discovery, preflight, saved-review lookup, queue admission and execution. A media item moved to another series or season (or a different single-item identity) cannot execute an obsolete reviewed scope solely because its source/library and bytes are unchanged. Saved-review lookup now excludes out-of-scope items, handles missing IDs explicitly and skips inventory lookup when no saved review matches. Added membership and queue regressions; existing review identity, sample approval, fingerprint, playback and hardware checks remain intact. Executable verification pending.

### R3 checkpoint — measured planning evidence parity

- Measurement and final command construction now receive the same complete, inspected source analysis explicitly. The bounded hot cache remains available for other requests, but eviction cannot replace inspected evidence with a less complete probe during large-show preflight. Each use rechecks the source identity and path, rejecting stale evidence instead of silently reloading it. Smart parameter previews also respect the selected target codec. Added an eviction/staleness regression. Executable verification pending.

### R3 checkpoint — resumable preflight sample retention

- Automatic cache maintenance now derives protected cache keys from saved reviews, durable episode checkpoints and queued jobs through one ownership collector. Interrupted or paused preflights retain their completed measurement evidence across retention sweeps until their existing checkpoint lifecycle releases ownership. Malformed ownership data defers eviction rather than treating evidence as unreferenced. Added retention and malformed-checkpoint regressions. Explicit artifact reset and existing age/budget policies are unchanged. Executable verification pending.

### Integration verification checkpoint — IPC registration and test boundary

- Ran the source-level channel registration comparison against the pinned `cdfa2ff` tree: all 282 distinct mapped invoke channels (excluding the `appReady` send) have exactly one registration across main and the 22 IPC modules. Compared the preload RPC method/channel mapping with the shared web map; zero mismatches. These are source checks, not runtime registration evidence. Corrected the nested capability regression imports and replaced its mock validation wrapper with the actual authenticated IPC registration/validation path, covering desktop, authenticated web and unauthorized frames. Web transport fixtures now explicitly derive the API type from preload. Confirmed the quality-score write contract is `void` and the three shared task/version channel constants exist. Compilation, actual test execution and runtime acceptance remain pending.

### R1.4 checkpoint — eliminate redundant active IPC channels

- Collapsed album-by-artist and track-by-album reads into the existing validated filtered album/track queries, and forced capability refresh into the existing optional-refresh capability query. All three renderer methods retain their signatures and use the same argument adapters on desktop and web. Missing scoped IDs are encoded as invalid null rather than silently becoming an unfiltered query. Removed the three redundant handlers and registry entries. Added wire parity cases and retained the actual capability authentication/validation test. Declared channels: 370 → 367; mapped invoke channels excluding appReady: 282 → 279. The 56 previously unmapped declarations require individual caller/history assessment; optimizationGetRemuxJob has an actual registered handler and must not be removed as an unused declaration. No dormant capability deletion in this batch. Executable verification remains pending.

### R1.4 checkpoint — media projection and series analysis channels

- Consolidated full and slim media reads using the same validated filter contract and an explicit validated `card` projection. The slim renderer method retains its signature and response projection; full reads retain their existing behavior. Canonical series analysis and its equivalent by-identity route now share one handler without changing either renderer method. Added IPC projection and web-wire regressions. Declared channels: 367 → 365; mapped invoke channels excluding appReady: 279 → 277. The 56 unmapped entries remain a separate capability/history audit; the registered remux-job query is retained. Raw redundant channel names are retired in this candidate branch while public renderer methods remain. Executable verification pending.
