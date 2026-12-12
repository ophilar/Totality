import { activeOptimStreamSearchCatalogue, candidateEncodingKey, resolvedOptimizationCoordinateKeys, isComparableOptimStreamObservation, type CandidateEncodingParameters, type MeasuredCandidate, type OptimStreamProbeOptions, type createOptimStreamControlVerification } from './MeasuredOptimizationPolicy'
import { createOptimStreamPosteriorCache, type OptimStreamSizeLowerBound, type OptimStreamForecastResiduals } from './OptimStreamObjective'
import { runMeasuredSearchRounds, isSampledSavingsImpossible } from './MeasuredOptimizationService'
import { createOptimizationSolver, type OptimizationSolverContext, type OptimizationSolverKind } from './OptimizationSolver'
import { decideOptimizationStopping, optimStreamDispatchBudgetBlock } from './OptimizationStoppingDecision'
import type { OptimizationQualityProfile } from '../../shared/optimizationQualityProfiles'

/** A shared per-process device admission queue. CPU-only jobs run exclusively;
 * physical GPU ids (not encoder names) own lanes. No nested leases. */
export function createOptimizationDeviceScheduler() {
  const active = new Set<string | undefined>()
  type Pending = { gpuId?: string; signal?: AbortSignal; start: () => void; cancel: () => void }
  const waiting: Pending[] = []
  const pump = () => {
    for (let index = 0; index < waiting.length;) {
      const job = waiting[index]
      if (job.signal?.aborted) { waiting.splice(index, 1); job.cancel(); continue }
      const available = job.gpuId === undefined ? active.size === 0 :
        !active.has(undefined) && !active.has(job.gpuId)
      if (!available) {
        // Do not starve a CPU-only probe by admitting more GPU work ahead of it.
        if (job.gpuId === undefined) break
        index++
        continue
      }
      waiting.splice(index, 1)
      active.add(job.gpuId)
      job.start()
    }
  }
  return {
    async run<T>(gpuId: string | undefined, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
      signal?.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          const index = waiting.indexOf(job)
          if (index >= 0) waiting.splice(index, 1)
          signal?.removeEventListener('abort', cancel)
          reject(signal?.reason)
          if (index >= 0) pump()
        }
        const job: Pending = { gpuId, signal, cancel, start: () => {
          signal?.removeEventListener('abort', cancel)
          resolve()
        } }
        waiting.push(job)
        signal?.addEventListener('abort', cancel, { once: true })
        pump()
      })
      try {
        signal?.throwIfAborted()
        return await work()
      } finally {
        active.delete(gpuId)
        pump()
      }
    },
  }
}
export type OptimizationDeviceScheduler = ReturnType<typeof createOptimizationDeviceScheduler>

export interface OptimizationEngineRun {
  deviceScheduler?: OptimizationDeviceScheduler
  catalogue: CandidateEncodingParameters[]
  measurements: MeasuredCandidate[]
  attempted: Set<string>
  admission: ReturnType<typeof createOptimStreamControlVerification>
  profile: OptimizationQualityProfile
  maximumOutputBytesPerSecond?: number
  nativeBitDepth?: 8 | 10
  signal?: AbortSignal
  explicitFirstProbe?: CandidateEncodingParameters
  ordered: boolean
  enforceBudget: boolean
  maximumCandidates?: number
  probeWallMs: ReadonlyMap<string, number>
  sizeLowerBounds?: readonly OptimStreamSizeLowerBound[]
  feasibilityPolicy?: OptimStreamProbeOptions['feasibilityPolicy']
  warmStarts?: OptimStreamProbeOptions['warmStarts']
  onDecision?: OptimStreamProbeOptions['onDecision']
  onOrderedChoice?: (point: CandidateEncodingParameters | undefined) => void
  onExplicitFirstProbe?: (point: CandidateEncodingParameters) => void
  onDispatchBlocked?: (point: CandidateEncodingParameters, reason: 'deadline' | 'predicted-no-fit', remainingMs: number, estimateMs: number | undefined) => void
  onProbeStart?: (point: CandidateEncodingParameters, remainingMs: number) => void
  onAdmissionRejected?: (point: CandidateEncodingParameters, status: 'unsupported' | 'unverified') => void
  measure: (point: CandidateEncodingParameters, dispatchStartedAt: number) => Promise<void>
  afterMeasurement?: () => Promise<void>
  onExhausted?: () => Promise<void>
}

/** One adaptive proposal and dispatch-budget authority for live optimization. */
export function createOptimizationEngine(deadline: number | (() => number), solverKind: OptimizationSolverKind = 'current-adaptive') {
  const currentDeadline = typeof deadline === 'function' ? deadline : () => deadline
  const solver = createOptimizationSolver(solverKind)
  const posteriorCache = createOptimStreamPosteriorCache()
  let noProbeFits = false
  let noSafeProbe = false
  let economicStop: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0]['economicStop']
  let calibratedOptimalityGapUpperBound: number | undefined
  let optimalityGapTolerance: number | undefined
  let dispatchEstimateMs: number | undefined
  let lastPrediction: Parameters<NonNullable<OptimStreamProbeOptions['onDecision']>>[0]['prediction']
  let observedForecasts = 0
  let previousSelectionMs: number | undefined
  let previousLookahead: { candidates: number; fantasies: number; wallMs: number } | undefined
  const observedResiduals: OptimStreamForecastResiduals = { logRate: 0, p5: 0, mean: 0, logCambi: 0 }
  const dispatchDeferred = new Set<string>()
  const unsupportedKeys = new Set<string>()
  const unresolvedReasons = new Map<string, string>()
  const engine = {
    get unsupportedKeys(): ReadonlySet<string> { return unsupportedKeys },
    solverKind: solver.kind,
    get noProbeFits() { return noProbeFits },
    get noSafeProbe() { return noSafeProbe },
    get economicStop() { return economicStop },
    get calibratedStoppingBound() { return { calibratedOptimalityGapUpperBound, optimalityGapTolerance } },
    get dispatchEstimateMs() { return dispatchEstimateMs },
    /** Interpret the engine's own stopping state consistently across execution and replay. */
    stoppingEvidence(catalogueSize: number, resolvedCount: number, searchTimedOut: boolean) {
      return decideOptimizationStopping({
        catalogueSize, resolvedCount, searchTimedOut,
        noProbeFitsRemainingBudget: noProbeFits,
        noPredictedFeasibleCoordinate: noSafeProbe,
        economicStop, calibratedOptimalityGapUpperBound, optimalityGapTolerance,
      })
    },
    async nextRound(
      signal: AbortSignal | undefined,
      context: OptimizationSolverContext,
      explicitFirstProbe?: CandidateEncodingParameters,
    ): Promise<CandidateEncodingParameters[]> {
      if (noProbeFits) return []
      dispatchEstimateMs = undefined
      lastPrediction = undefined
      if (explicitFirstProbe && !context.attempted.size) return [explicitFirstProbe]
      const allowed = context.probeOptions?.candidateKeys
      const candidateKeys = dispatchDeferred.size || unsupportedKeys.size ? new Set(context.catalogue.map(candidateEncodingKey)
        .filter(key => !dispatchDeferred.has(key) && !unsupportedKeys.has(key) && (!allowed || allowed.has(key)))) : allowed
      const remainingMs = currentDeadline() - performance.now()
      const budget = context.probeOptions?.timeBudget
      const selectionStarted = performance.now()
      const point = await solver.nextProbe(signal, {
        ...context,
        probeOptions: {
          ...context.probeOptions,
          candidateKeys,
          unsupportedKeys,
          posteriorCache,
          feasibilityPolicy: context.probeOptions?.feasibilityPolicy?.economics ? {
            ...context.probeOptions.feasibilityPolicy,
            economics: { ...context.probeOptions.feasibilityPolicy.economics, observedResiduals: { ...observedResiduals }, observedForecasts,
              ...(solver.kind === 'hybrid-adaptive-lexicographic' ? { previousSelectionMs, previousLookahead } : {}) },
          } : context.probeOptions?.feasibilityPolicy,
          timeBudget: Number.isFinite(currentDeadline()) || budget ? {
            ...budget, enforceDispatchFit: Number.isFinite(currentDeadline()) || budget?.enforceDispatchFit,
            remainingMs: Math.max(0, Math.min(remainingMs, budget?.remainingMs ?? Infinity)),
          } : undefined,
          onDecision: decision => {
            noProbeFits = decision.reason === 'objective-no-time-fit'
            noSafeProbe = decision.reason === 'objective-no-safe-coordinate'
            economicStop = decision.economicStop
            calibratedOptimalityGapUpperBound = decision.calibratedOptimalityGapUpperBound
            optimalityGapTolerance = decision.optimalityGapTolerance
            lastPrediction = decision.prediction
            dispatchEstimateMs = decision.prediction?.probeWallMs ?? decision.expectedProbeMs
            const proofs = (context.probeOptions?.sizeLowerBounds ?? []).filter(row =>
              isSampledSavingsImpossible(row.prefixOutputBytes, row.plannedSampleDurationSeconds, context.maximumOutputBytesPerSecond))
            const resolved = resolvedOptimizationCoordinateKeys(context.measurements, proofs, unsupportedKeys)
            const unresolvedAttempted = [...context.attempted].filter(key => !resolved.has(key))
              .map(key => ({ key, reason: unresolvedReasons.get(key) ?? 'no-comparable-measurement-or-size-proof' }))
            const optimizerWallMs = performance.now() - selectionStarted
            previousSelectionMs = optimizerWallMs
            const lookahead = decision.economicAssessment?.lookahead
            if (lookahead && lookahead.candidates > 1 && lookahead.fantasies > 0 &&
                Number.isFinite(lookahead.wallMs) && lookahead.wallMs > 0) {
              previousLookahead = { candidates: lookahead.candidates, fantasies: lookahead.fantasies, wallMs: lookahead.wallMs }
            }
            context.probeOptions?.onDecision?.({ ...decision, optimizerWallMs, resolution: { unsupportedCount: unsupportedKeys.size, unresolvedAttempted } })
          },
        },
      })
      if (!point && dispatchDeferred.size && !economicStop && calibratedOptimalityGapUpperBound === undefined) noProbeFits = true
      return point ? [point] : []
    },
    checkDispatch(remainingMs: number, point?: CandidateEncodingParameters) {
      const reason = optimStreamDispatchBudgetBlock(remainingMs, dispatchEstimateMs)
      if (reason === 'predicted-no-fit' && point) dispatchDeferred.add(candidateEncodingKey(point))
      else if (reason) noProbeFits = true
      return reason
    },
    async run(options: OptimizationEngineRun) {
      const { catalogue, measurements, attempted, admission, profile, maximumOutputBytesPerSecond,
        nativeBitDepth, signal, explicitFirstProbe, ordered, enforceBudget, maximumCandidates, probeWallMs, warmStarts } = options
      const calibrated = options.feasibilityPolicy?.calibration !== undefined
      if (calibrated && (solver.kind !== 'current-adaptive' || ordered || Number.isFinite(currentDeadline()) || enforceBudget ||
        explicitFirstProbe || attempted.size || maximumCandidates !== undefined && maximumCandidates !== catalogue.length)) {
        throw new Error('Adaptive calibration requires a fresh, unbounded, full-catalogue current-adaptive run')
      }
      await runMeasuredSearchRounds({
        signal,
        async nextRound() {
          if (engine.noProbeFits) return []
          if (maximumCandidates !== undefined && !admission.hasMeasurementSlot(maximumCandidates)) return []
          if (ordered) {
            const point = catalogue.find(row => !attempted.has(candidateEncodingKey(row)))
            options.onOrderedChoice?.(point)
            return point ? [point] : []
          }
          if (explicitFirstProbe && !attempted.size) options.onExplicitFirstProbe?.(explicitFirstProbe)
          return engine.nextRound(signal, {
            catalogue: calibrated || options.feasibilityPolicy?.economics ? catalogue : activeOptimStreamSearchCatalogue(catalogue, measurements, nativeBitDepth, attempted,
              admission.firstProbe ? warmStarts?.filter(seed => seed.sameSource).map(seed => seed.candidateKey) : undefined),
            measurements, attempted, profile, maximumOutputBytesPerSecond,
            probeOptions: {
              firstProbe: admission.firstProbe,
              reserveSoftwareProbe: !calibrated && maximumCandidates !== undefined &&
                !admission.hasMeasurementSlot(maximumCandidates - 1),
              probeWallMs, warmStarts, sizeLowerBounds: options.sizeLowerBounds, feasibilityPolicy: options.feasibilityPolicy, onDecision: options.onDecision,
            },
          }, explicitFirstProbe)
        },
        async measureRound([point]) {
          const dispatch = async () => {
          const dispatchStartedAt = performance.now()
          const remainingMs = currentDeadline() - dispatchStartedAt
          const block = enforceBudget && engine.checkDispatch(remainingMs, point)
          if (block) {
            if (point === explicitFirstProbe) throw new Error('Explicit first probe cannot fit the remaining search budget')
            options.onDispatchBlocked?.(point, block, remainingMs, engine.dispatchEstimateMs)
            return
          }
          attempted.add(candidateEncodingKey(point))
          options.onProbeStart?.(point, Math.max(0, currentDeadline() - performance.now()))
          if (!await admission.admit(point, signal)) {
            if (point === explicitFirstProbe) throw new Error('Explicit first probe failed live encoder admission')
            const reason = admission.unsupportedReason(point)
            if (reason && !ordered && !calibrated) {
              // The admission authority scopes explicit negative feature
              // evidence to matching encoder/device and requested feature.
              for (const coordinate of catalogue) if (admission.unsupportedReason(coordinate))
                unsupportedKeys.add(candidateEncodingKey(coordinate))
            } else unresolvedReasons.set(candidateEncodingKey(point), 'encoder-admission-unverified')
            options.onAdmissionRejected?.(point, reason && !ordered && !calibrated ? 'unsupported' : 'unverified')
            return
          }
          const before = measurements.length
          await options.measure(point, dispatchStartedAt)
          // Compare predictions only against newly acquired evidence. Widen
          // subsequent economic envelopes on misses; never label these
          // adaptively selected residuals an independent-title certificate.
          const prediction = lastPrediction
          if (options.feasibilityPolicy?.economics && prediction?.qualityBasis === 'primary-reference' &&
              prediction.sizeLowerBytesPerSecond !== undefined && prediction.sizeLowerBytesPerSecond > 0 &&
              prediction.qualityUpper !== undefined) {
            const actual = measurements.slice(before).find(row => candidateEncodingKey(row) === candidateEncodingKey(point) &&
              isComparableOptimStreamObservation(row))
            if (actual) {
              observedForecasts++
              observedResiduals.logRate = Math.max(observedResiduals.logRate, Math.log(prediction.sizeLowerBytesPerSecond /
                (actual.outputBytes / actual.sampledDurationSeconds)))
              observedResiduals.p5 = Math.max(observedResiduals.p5, actual.vmafP5 / 100 - prediction.qualityUpper)
              if (prediction.meanUpper !== undefined && Number.isFinite(actual.vmafMean))
                observedResiduals.mean = Math.max(observedResiduals.mean, actual.vmafMean / 100 - prediction.meanUpper)
              if (prediction.cambiLower !== undefined && Number.isFinite(actual.cambiMean) && actual.cambiMean >= 0)
                observedResiduals.logCambi = Math.max(observedResiduals.logCambi,
                  Math.log1p(prediction.cambiLower) - Math.log1p(actual.cambiMean))
              const effort = (actual.encodingDurationMs ?? NaN) / 1000 / actual.sampledDurationSeconds
              if (prediction.encodeEffortLower !== undefined && Number.isFinite(effort) && effort > 0)
                observedResiduals.logEncodeEffort = Math.max(observedResiduals.logEncodeEffort ?? 0,
                  Math.log1p(prediction.encodeEffortLower) - Math.log1p(effort))
            }
          }
          return true
          }
          const measured = options.deviceScheduler
            ? await options.deviceScheduler.run(point.gpuId, signal, dispatch)
            : await dispatch()
          // Finalist audit can use another device; release the probe lease first.
          if (measured) await options.afterMeasurement?.()
        },
        onExhausted: options.onExhausted,
      })
    },
  }
  return engine
}
