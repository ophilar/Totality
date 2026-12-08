import { activeOptimStreamSearchCatalogue, candidateEncodingKey, type CandidateEncodingParameters, type MeasuredCandidate, type OptimStreamProbeOptions, type createOptimStreamControlVerification } from './MeasuredOptimizationPolicy'
import { runMeasuredSearchRounds } from './MeasuredOptimizationService'
import { createOptimizationSolver, type OptimizationSolverContext } from './OptimizationSolver'
import { optimStreamDispatchBudgetBlock } from './OptimizationStoppingDecision'
import type { OptimizationQualityProfile } from '../../shared/optimizationQualityProfiles'

export interface OptimizationEngineRun {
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
  warmStarts?: OptimStreamProbeOptions['warmStarts']
  onDecision?: OptimStreamProbeOptions['onDecision']
  onOrderedChoice?: (point: CandidateEncodingParameters | undefined) => void
  onExplicitFirstProbe?: (point: CandidateEncodingParameters) => void
  onDispatchBlocked?: (point: CandidateEncodingParameters, reason: 'deadline' | 'predicted-no-fit', remainingMs: number, estimateMs: number | undefined) => void
  onProbeStart?: (point: CandidateEncodingParameters, remainingMs: number) => void
  onAdmissionRejected?: (point: CandidateEncodingParameters) => void
  measure: (point: CandidateEncodingParameters, dispatchStartedAt: number) => Promise<void>
  afterMeasurement?: () => Promise<void>
  onExhausted?: () => Promise<void>
}

/** One adaptive proposal and dispatch-budget authority for live optimization. */
export function createOptimizationEngine(deadline: number) {
  const solver = createOptimizationSolver('current-adaptive')
  let noProbeFits = false
  let dispatchEstimateMs: number | undefined
  const engine = {
    get noProbeFits() { return noProbeFits },
    get dispatchEstimateMs() { return dispatchEstimateMs },
    async nextRound(
      signal: AbortSignal | undefined,
      context: OptimizationSolverContext,
      explicitFirstProbe?: CandidateEncodingParameters,
    ): Promise<CandidateEncodingParameters[]> {
      if (noProbeFits) return []
      if (explicitFirstProbe && !context.attempted.size) return [explicitFirstProbe]
      const point = await solver.nextProbe(signal, {
        ...context,
        probeOptions: {
          ...context.probeOptions,
          timeBudget: { remainingMs: Math.max(0, deadline - performance.now()) },
          onDecision: decision => {
            noProbeFits = decision.reason === 'objective-no-time-fit'
            dispatchEstimateMs = decision.prediction?.probeWallMs ?? decision.expectedProbeMs
            context.probeOptions?.onDecision?.(decision)
          },
        },
      })
      return point ? [point] : []
    },
    checkDispatch(remainingMs: number) {
      const reason = optimStreamDispatchBudgetBlock(remainingMs, dispatchEstimateMs)
      if (reason) noProbeFits = true
      return reason
    },
    async run(options: OptimizationEngineRun) {
      const { catalogue, measurements, attempted, admission, profile, maximumOutputBytesPerSecond,
        nativeBitDepth, signal, explicitFirstProbe, ordered, enforceBudget, maximumCandidates, probeWallMs, warmStarts } = options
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
            catalogue: activeOptimStreamSearchCatalogue(catalogue, measurements, nativeBitDepth),
            measurements, attempted, profile, maximumOutputBytesPerSecond,
            probeOptions: {
              firstProbe: admission.firstProbe,
              reserveSoftwareProbe: maximumCandidates !== undefined &&
                !admission.hasMeasurementSlot(maximumCandidates - 1),
              probeWallMs, warmStarts, onDecision: options.onDecision,
            },
          }, explicitFirstProbe)
        },
        async measureRound([point]) {
          const dispatchStartedAt = performance.now()
          const remainingMs = deadline - dispatchStartedAt
          const block = enforceBudget && engine.checkDispatch(remainingMs)
          if (block) {
            options.onDispatchBlocked?.(point, block, remainingMs, engine.dispatchEstimateMs)
            return
          }
          attempted.add(candidateEncodingKey(point))
          options.onProbeStart?.(point, Math.max(0, deadline - performance.now()))
          if (!await admission.admit(point, signal)) {
            if (point === explicitFirstProbe) throw new Error('Explicit first probe failed live encoder admission')
            options.onAdmissionRejected?.(point)
            return
          }
          await options.measure(point, dispatchStartedAt)
          await options.afterMeasurement?.()
        },
        onExhausted: options.onExhausted,
      })
    },
  }
  return engine
}
