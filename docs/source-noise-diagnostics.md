# Source noise diagnostics (v2)

The shared CLI/desktop estimator uses native YUV 4:2:0 samples (8 or 10-bit LE), three temporal windows and up to three non-overlapping-by-design spatial positions per window (small-frame crops can overlap). No eight-bit quantization or tone mapping is performed. Values are normalized by bit-depth scaling to eight-bit-equivalent code values; PQ/SDR values are not perceptually interchangeable.

For adjacent frames, the residual is (current - previous) / sqrt(2). MAD divided by 0.67448975 estimates the standard deviation for independent additive Gaussian noise. Relative patch rejection uses mean shift, low-frequency residual power, persistent spatial variance and periodic correlation. It is deliberately conservative; it is not motion compensation, an AV1 AR fit, or a film-grain provenance classifier. Correlated noise can have lower temporal difference power than total noise. Chroma is estimated at its native subsampled grid; correlations are not cross-plane coefficients. Intensity-binned medians describe within-plane code values. Coverage and patch quantiles describe sampled evidence; confidence is a heuristic support label, not a confidence interval. Class labels are indicative only. Unsupported formats and insufficient evidence are reported explicitly.

References:
- Liu, Tanaka, Okutomi, *Single-image noise level estimation for blind denoising*, IEEE TIP 2013, https://pubmed.ncbi.nlm.nih.gov/24108465/
- scikit-image MAD noise estimation reference, https://scikit-image.org/docs/stable/api/skimage.restoration.html#skimage.restoration.estimate_sigma
- SVT-AV1 film grain synthesis, https://github.com/AOMediaCodec/SVT-AV1/blob/main/Docs/Appendix-Film-Grain-Synthesis.md

The public methods are methodological references; the implementation does not claim numerical equivalence or link their private estimator APIs. This diagnostic is not a quality gate or a denoising command. Do not use it for encoder selection until independent real-media benchmarks establish benefit on quality/size/time and calibration by source domain. Benchmark synthetic independent and correlated noise, fixed patterns, moving edges, scene cuts, chroma-only noise, clipped samples, HDR, animation and compression artifacts against established estimators. Report error, abstention rate, runtime and held-out improvement.
