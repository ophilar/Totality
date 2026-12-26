# Visual regression ΓÇö upstream baseline versus candidate

The [visual comparison workflow](../.github/workflows/visual-regression.yml) compares actual Electron applications, using `master` (0.4.4) as the reference and the checked-out candidate branch as the target. It runs on pull requests to any branch when relevant files change and supports manual dispatch.

It installs the application dependencies, builds both applications, creates local media fixtures with FFmpeg, imports them via the real Electron IPC/scanner, and carries the reference SQLite database into the candidate for migration. It captures desktop, tablet and mobile pages through Chromium/Playwright and records screenshot differences and interaction failures.

The HTML report artifact is `totality-visual-comparison` (retained for **3 days**); extract it and open `index.html`. Screenshots are diagnostic: intentional redesigns require review, while missing screenshots, broken navigation, or unsuccessful scans fail validation.

## Timeline acceptance

The candidate-only Timeline scenario opens the real app and scans a generated episode into a disposable profile. It checks recipe search and selection, local completeness, matched/missing filters, and that a local source cannot publish a Plex playlist. It never uses the installed profile or benchmark media.

Install Playwright 1.64.1 into a separate temporary prefix and set `NODE_PATH` to the `node_modules` directory inside that prefix. This preserves the application versions installed by npm ci. After building, run:

    node scripts/visual-regression.mjs timeline-acceptance <checkout> <disposable-output-directory>

## Local Linux verification

Install FFmpeg/FFprobe, Xvfb, Chromium/Playwright 1.64.1 and Sharp. Install/build the historical reference with Node 22 and the candidate with the version in `.node-version` (26), each using its own lockfile. Then use `scripts/visual-regression.mjs fixtures`, `capture`, and `report` as configured in the workflow. The workflow provides the tested setup, including an ephemeral keyring and the database handoff.

## Coverage

The runner exercises navigation and representative dashboard, library, wishlist and settings scenarios. It does not yet exhaustively verify pagination, dense libraries, every dialog or every error state. Approve intentional visual differences during review; do not treat changed pixels alone as a failure.

## Real Electron safe-operation smoke test (#164)

Run from a clean Node 26 checkout on Linux with FFmpeg/FFprobe, a VMAF/CAMBI-capable FFmpeg available to Totality, Xvfb (if headless), and the same Playwright/Sharp setup as the visual harness. Install dependencies with `npm ci`, build with `npm run renderer:build`, then run:

```sh
xvfb-run -a node scripts/visual-regression.mjs safe-operation "$PWD" /tmp/totality-acceptance
```

The command creates a fresh disposable media library and isolated HOME/XDG profile; never point it at real media. It exercises actual rendererΓåÆpreloadΓåÆIPCΓåÆmain, authorization rejection, capability refresh, same-codec preservation, stream pruning, measured software and every detected verified HEVC GPU encode (copy mode, sample approval, positive savings, output FFprobe, original SHA-256), preflight cancellation and clean restart. It saves JSON evidence and generated outputs under the unique run directory. Unsupported GPU paths are reported explicitly. A failed case exits nonzero and keeps its evidence. Synthetic fixtures are smoke coverage only; Windows/macOS, representative library quality, interruption at every publication phase, replacement/purge and paired calibration benchmarks remain separate acceptance gates. A GPU-unavailable run cannot satisfy hardware acceptance.

## Paired calibration benchmark (R7)

Use the same Linux/Electron prerequisites. Supply a JSON manifest with absolute paths to distinct movie titles; the runner copies them into a disposable library and never optimizes the original inputs. At least three training titles are needed per actual matching cohort, plus independent evaluation titles. Choose technically similar titles with a range of source rates, not duplicate editions or identical clips. Example manifest:

```json
{
  "training": [{"file": "/media/film-a.mkv", "name": "Film A (2020).mkv"}, {"file": "/media/film-b.mkv", "name": "Film B (2021).mkv"}, {"file": "/media/film-c.mkv", "name": "Film C (2022).mkv"}],
  "evaluation": [{"file": "/media/film-d.mkv", "name": "Film D (2023).mkv"}],
  "includeAv1": true
}
```

```sh
xvfb-run -a node scripts/visual-regression.mjs calibration-benchmark "$PWD" /path/to/manifest.json /tmp/totality-acceptance
```

Calibrates before adding evaluation titles. Uses the same library identity, production preflight, empty/learned profile, alternating arm order, unique forced-remeasurement cache identities, all three quality profiles, verified automatic/software/per-GPU hardware/compare policies and applicable HEVC/opt-in AV1 targets. Stores the original hashes, validated profile, calibration task, candidate sequence and full measured sample evidence, elapsed time, encoded time, capability identity, decisions and paired differences. Rejections and unavailable encoders remain explicit. A collected report is not a pass: inspect exact prior applicability, profile coverage and rejection outcomes; complete real output size, independent-window validation, configured playback targets, resource high-water marks and device/platform acceptance separately. Allow ample disk for copied media and retained review samples. The manifest is a local user-controlled input, not a production library configuration.

The paired runner now also approves and executes every accepted measured arm in copy mode, moves its verified output outside the scanned library, and records actual bytes, savings, execution time, production quality evidence, SHA-256 and independent full-decode/FFprobe/VMAF/CAMBI evidence. Independent windows are selected strictly outside the production sampling intervals, with boundary margins and frame-timing checks. Short sources and transformations needing a validated independent reference are explicitly unavailable, rather than counted as passing. Independent rejection and execution failure are separate recorded outcomes; collection does not imply acceptance. The independent CLI uses system FFmpeg/FFprobe, whose versions are recorded separately from production capability identity. Output copies and raw per-window metric logs are retained; budget disk accordingly. After Electron closes and the report is written, a collected run with complete successful independent verification for every accepted arm, at least one accepted arm, and no failed or unavailable outcomes removes only hash-verified disposable input copies in its generated Movies directory. Originals, output copies, profiles and evidence remain. Incomplete or failed runs retain their input copies for investigation; cleanup status and logical reclaimed bytes are recorded separately.

Resource evidence is sampled separately for calibration, each preflight, each production execution and independent quality evaluation. Linux /proc supplies process-tree CPU tick deltas and summed RSS; disk walking records logical/allocated file bytes and additional sampled peaks over each phase baseline, deduplicating hard links and excluding symlinks. The sampler runs every two seconds after each completed snapshot. CPU is a lower bound, RSS can double-count shared memory, and short-lived allocations/processes can be missed. The root includes benchmark evidence and source copies, not external filesystem activity; filesystem snapshots are non-atomic. GPU utilization/device-memory is explicitly unavailable rather than inferred from CPU time. Run focused sampler tests with `node --test scripts/benchmark-resources.test.mjs`.

### Playback-target matrix

Optionally add `"playbackProfiles": [{"name": "...", "definition": {...}}]` to the benchmark manifest, using exact capability definitions from the configured playback targets (the production profile-creation schema validates them). They are created via real IPC before calibration, never copied into the production user profile. The runner exercises the unbounded context and each isolated profile under allow-transcoding, avoid-video-transcoding and direct-play policies; unsupported or incompatible contexts retain their actual rejection outcomes. Each pair records the exact profile, planned compatibility and final production output playback verification. Profile definitions and per-context coverage are recorded. The matrix can multiply runtime substantially. An empty profile list explicitly leaves configured-target acceptance unavailable. Local compatibility evidence is not proof of playback on physical clients.

GPU resource sampling now reads NVIDIA device-wide utilization (including encode/decode) and used memory via `nvidia-smi`, separately from benchmark-PID compute memory; on DRM drivers exposing fdinfo it records per-client engine-time deltas and sampled resident bytes by region. GPU identities, missing counters and query failures are retained. Device-wide counters include unrelated activity, and process/client metrics can miss short-lived clients or double-count shared allocations. Run `node --test scripts/benchmark-gpu-resources.test.mjs` for parser regressions. Hardware support requires real device verification.

Run `npm run test:benchmark` to exercise the resource parsers and independent-window geometry as part of `npm run verify`. The candidate and release workflows now consume `.node-version`; the historical reference retains its independent Node 22 environment.

The historical checkout is pinned to upstream `bbidwell85/Totality` commit `fe33666e8e6a1df99ef91c5177f386599ac74e98` (annotated tag `v0.4.4`); the fork need not contain that tag.
