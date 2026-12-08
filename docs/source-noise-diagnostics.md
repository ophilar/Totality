# Source noise diagnostics (v3)

OptimStream uses the already configured FFmpeg executable's native `bitplanenoise` video filter. Both desktop and standalone CLI call `detectSourceNoise`; no second estimator, Python environment, Rust toolchain, native addon, or new executable is required.

Three positions (10%, 50%, 90%) each sample up to four original full-resolution frames. FFmpeg measures each native bit plane of Y, U and V. A format constraint with automatic filter conversions disabled rejects incompatible frames instead of silently changing bit depth. The output is the filter's unmodified per-frame scores (0–1), including zero, with bit depth, sample positions and explicit availability. There is no media output, denoising or scratch file.

`bitplanenoise` measures spatial bit-plane randomness, not Gaussian sigma, temporal correlations or film-grain provenance. These are not inferred. The diagnostic does not change quality acceptance or encoder selection. A missing filter, unsupported pixel format, timeout or malformed evidence is explicitly reported; cancellation and fatal infrastructure errors propagate. The native filter's capabilities are determined by executing it, not a parallel cache or installer.

References:
- FFmpeg filter documentation: https://ffmpeg.org/ffmpeg-filters.html#bitplanenoise
- FFmpeg implementation: https://ffmpeg.org/doxygen/trunk/vf__bitplanenoise_8c_source.html
- libaom film-grain model example (separate source/denoised analysis executable, not a public FFmpeg noise-estimation API): https://aomedia.googlesource.com/aom/+/refs/heads/main/examples/noise_model.c
- grav1synth (external grain modeling tool): https://github.com/rust-av/grav1synth

Use dedicated upstream grain-model tools only if a future encoding feature requires their richer output. This diagnostic requires integration verification, not fitting custom noise thresholds. Any future search use requires measured quality/size/time benefit.

## Native AV1 grain analysis during encoding

Verified software encoders include the independently probed libaom AV1 and SVT-AV1 FFmpeg wrappers. Their own grain estimation and synthesis run inside the candidate encodes, not a separate reimplementation. Native candidate controls exercise libaom denoise-noise-level 4/8 and SVT grain strengths 4/8 with explicit denoising on/off at strength 8. The strengths are encoder parameters, not estimates of input sigma. Control identity is retained in measured observations and commands; live admission and existing quality/size/time selection remain authoritative. No synthetic grain test preset is substituted for source-derived grain estimation. The native estimator internals do not expose a standalone grain model through these wrappers.
