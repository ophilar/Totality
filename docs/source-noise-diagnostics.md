# Source noise diagnostics (v3)

OptimStream uses the already configured FFmpeg executable's native `bitplanenoise` video filter. The standalone CLI exposes `detectSourceNoise` through the explicit `--noise-diagnostics` option. Normal desktop and CLI searches skip this scan because its values do not inform the optimizer. No second estimator, Python environment, Rust toolchain, native addon, or new executable is required.

Three positions (10%, 50%, 90%) each sample up to four original full-resolution frames. FFmpeg measures each native bit plane of Y, U and V. A format constraint with automatic filter conversions disabled rejects incompatible frames instead of silently changing bit depth. The output is the filter's unmodified per-frame scores (0–1), including zero, with bit depth, sample positions and explicit availability. There is no media output, denoising or scratch file.

`bitplanenoise` measures spatial bit-plane randomness, not Gaussian sigma, temporal correlations or film-grain provenance. These are not inferred. The diagnostic does not change quality acceptance or encoder selection. A missing filter, unsupported pixel format, timeout or malformed evidence is explicitly reported; cancellation and fatal infrastructure errors propagate. The native filter's capabilities are determined by executing it, not a parallel cache or installer.

References:
- FFmpeg filter documentation: https://ffmpeg.org/ffmpeg-filters.html#bitplanenoise
- FFmpeg implementation: https://ffmpeg.org/doxygen/trunk/vf__bitplanenoise_8c_source.html
- libaom film-grain model example (separate source/denoised analysis executable, not a public FFmpeg noise-estimation API): https://aomedia.googlesource.com/aom/+/refs/heads/main/examples/noise_model.c
- grav1synth (external grain modeling tool): https://github.com/rust-av/grav1synth

Use dedicated upstream grain-model tools only if a future encoding feature requires their richer output. This diagnostic requires integration verification, not fitting custom noise thresholds. Any future search use requires measured quality/size/time benefit.

## Native AV1 grain analysis during encoding

Verified software encoders include the independently probed libaom AV1 and SVT-AV1 FFmpeg wrappers. Their own grain estimation and synthesis run inside the candidate encodes, not a separate reimplementation. Native candidate controls exercise libaom denoise-noise-level 4/8 and SVT grain strengths 4/8, with a native no-denoising alternative at strength 8 for both encoders. Optional library features require the existing live admission check. The strengths are encoder parameters, not estimates of input sigma. Control identity is retained in measured observations and commands; live admission and existing quality/size/time selection remain authoritative. No synthetic grain test preset is substituted for source-derived grain estimation. The native estimator internals do not expose a standalone grain model through these wrappers.

## Optimizer audit

The optimizer consumes measured quality, output byte rate and probe runtime, not a guessed mapping from bit-plane randomness to encoder denoising strength. Grain controls are independent search coordinates with the same admission, measurement and held-out validation as their unmodified baselines. No source-only scan is required to let either native model operate. For explicit comparison diagnostics, use:

```sh
node scripts/optimization-replay.mjs --measure-file /absolute/source.mkv --codec av1 --noise-diagnostics
```

SVT-AV1's resolution-adaptive grain block size is already enabled by default in builds that support it; do not multiply the catalogue by repeating that default. Native grain estimation does not establish that synthesized grain preserves creative intent: randomized grain placement can distort full-reference objective scores. Keep existing quality gates and avoid inventing a noise-to-strength threshold. Grain-specific subjective or validated objective assessment is a separate research requirement.

References: https://github.com/AOMediaCodec/SVT-AV1/blob/main/Docs/Parameters.md, https://github.com/AOMediaCodec/SVT-AV1/blob/main/Docs/CommonQuestions.md, https://doi.org/10.1017/ATSIP.2020.2, https://www.ibc.org/accelerating-innovation/reports/a-subjective-study-of-film-grain-synthesis-for-the-preservation-of-creative-intent/22561.

## Explicit grain policy and quality evidence

Preserve (default): original-reference VMAF v1 remains the primary metric, with native libaom/SVT-AV1 grain synthesis available as measured settings. Remove (explicit): fixed frame-local upstream FFmpeg `vaguedenoiser=threshold=4:method=soft:nsteps=4` is applied before encoding and identically to the reference for tuning, independent finalist measurement and final verification. VMAF then measures fidelity to the intended transformed reference, not fidelity to the original grain. This is initial moderate reduction, not a calibrated guarantee of complete removal. Grain synthesis controls are excluded in remove mode. Native SDR 8/10-bit software and NVENC paths are eligible; other hardware upload paths, HDR, combined playback video transformations and same-codec recompression require separate qualification. Grain-policy identities separate sample caches and warm starts. CLI: `--grain-policy remove`; desktop: Film grain under Output settings.

Research decisions: GRAILS excluded. Prefer established, maintained upstream implementations. VMAF v1 is primary ([Netflix v1 announcement](https://netflixtechblog.com/vmaf-v1-good-is-not-good-enough-60d7e4244ea8)); Netflix explicitly identifies film grain as a remaining limitation. Matched-grain VMAF is a structural-fidelity research route ([Netflix VMAF discussion](https://github.com/Netflix/vmaf/issues/1192), [matched-grain method](https://patents.google.com/patent/WO2025174640A1/en)). The IMAX [IBC 2024 grain similarity model](https://www.ibc.org/accelerating-innovation/reports/ibc2024-tech-papers-quantitative-assessment-of-film-grain-similarity-an-objective-model/21382) and [SMPTE 2025 repetitive grain study](https://doi.org/10.5594/JMI.2025/MUNU2550) are grain fidelity research references, not deployed or publicly qualified runtime metrics. Use native libaom and SVT-AV1 grain models. Do not label denoised-reference VMAF as matched-grain VMAF or substitute any unvalidated grain metric into acceptance. Preserve-mode grain-specific assessment and explicit residual-grain measurement remain research gates. No custom grain estimation math or experimental dependency is introduced.

Removal is qualified per source rather than reusing a technical-cohort representative. FFmpeg 7.1.5 native-depth tests on 128×128 flat-field and moving textured synthetic clips found that the initial FFT Wiener filter produced nonidentical 10-bit frames across repeated invocations (up to 7 sample levels in one test); it is superseded by the native wavelet `vaguedenoiser` filter. Nonlocal means in that build requires conversion to 8 bits, and `hqdn3d` with zero temporal parameters did not reproduce the full-file window. The selected wavelet soft threshold gave identical repeated and independently sought frame pixels for both clips at both native depths, with automatic format conversion disabled. Flat-field luma standard deviation fell from 5.630 to 3.338 (8-bit), and 22.519 to 13.307 (10-bit), around 41%. This is synthetic implementation evidence, not perceptual validation or proof of complete removal. The optional native regression uses the same canonical filter and checks repeat and window equality. The publication guard remains unchanged. See https://ffmpeg.org/ffmpeg-filters.html#vaguedenoiser.
