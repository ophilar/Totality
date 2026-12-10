export interface SampleWindow {
  startSeconds: number
  durationSeconds: number
}

export interface SampleWindowPlanRequest {
  readonly inputPath: string
  readonly durationMs: number
  readonly positions: readonly number[]
  readonly windowSeconds: number
  readonly signal?: AbortSignal
}

/** Select tuning windows only; the independent audit plan stays canonical.
 * A content-aware strategy can inspect inputPath and honor cancellation.
 * Matching count and length isolate scene selection from sample-budget changes. */
export interface TuningWindowPlanner {
  plan(request: SampleWindowPlanRequest): readonly SampleWindow[] | Promise<readonly SampleWindow[]>
}

export function planMeasuredSampleWindows(durationMs: number, positions: readonly number[], requestedWindowSeconds: number): SampleWindow[] {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || !positions.length ||
      !Number.isFinite(requestedWindowSeconds) || requestedWindowSeconds <= 0 ||
      positions.some(position => !Number.isFinite(position) || position < 0 || position > 1)) {
    throw new Error('Invalid measured sample window plan')
  }
  const durationSeconds = durationMs / 1000
  const duration = Math.min(requestedWindowSeconds, durationSeconds / positions.length)
  return positions.map(position => ({
    startSeconds: Math.max(0, Math.min(durationSeconds - duration, durationSeconds * position - duration / 2)),
    durationSeconds: duration,
  }))
}

/** Equal spacing of unsampled gaps, inspired by ab-av1's sample placement.
 * Retains OptimStream's exact decoded windows, sample count and duration;
 * does not copy or round stream-copy start times to keyframes. */
export class EqualGapTuningWindowPlanner implements TuningWindowPlanner {
  plan(request: SampleWindowPlanRequest): SampleWindow[] {
    request.signal?.throwIfAborted()
    const standard = planMeasuredSampleWindows(request.durationMs, request.positions, request.windowSeconds)
    const count = standard.length
    const durationSeconds = standard[0].durationSeconds
    const sourceSeconds = request.durationMs / 1000
    const gap = Math.max(0, sourceSeconds - count * durationSeconds) / (count + 1)
    return standard.map((_, index) => ({
      startSeconds: Math.min(sourceSeconds - durationSeconds, gap * (index + 1) + durationSeconds * index),
      durationSeconds,
    }))
  }
}

/** Resolve one explicit equal-budget plan; never silently clip or substitute
 * an invalid alternative. The caller passes the resolved windows to scoring. */
export function resolveMeasuredSampleWindows(durationMs: number, positions: readonly number[],
  requestedWindowSeconds: number, proposed?: readonly SampleWindow[]): SampleWindow[] {
  const standard = planMeasuredSampleWindows(durationMs, positions, requestedWindowSeconds)
  if (proposed === undefined) return standard
  const duration = standard[0].durationSeconds
  if (proposed.length !== standard.length || proposed.some(window =>
    !Number.isFinite(window.startSeconds) || window.startSeconds < 0 ||
    window.startSeconds > durationMs / 1000 - duration || window.durationSeconds !== duration)) {
    throw new Error('Alternative tuning windows must stay within the source and match the declared sample count and duration')
  }
  return proposed.map(window => ({ startSeconds: window.startSeconds, durationSeconds: window.durationSeconds }))
}

export async function planTuningWindows(request: SampleWindowPlanRequest, planner?: TuningWindowPlanner) {
  request.signal?.throwIfAborted()
  // Validate budget before a strategy performs source analysis.
  planMeasuredSampleWindows(request.durationMs, request.positions, request.windowSeconds)
  const proposed = planner ? await planner.plan(request) : undefined
  request.signal?.throwIfAborted()
  const windows = resolveMeasuredSampleWindows(request.durationMs, request.positions, request.windowSeconds, proposed)
  if (planner) {
    const disjoint = (rows: readonly SampleWindow[]) => {
      const ordered = [...rows].sort((a, b) => a.startSeconds - b.startSeconds)
      // Allow endpoint roundoff, not a repeated interval.
      const tolerance = Number.EPSILON * Math.max(1, request.durationMs / 1000) * 4
      return ordered.every((window, index) => !index || window.startSeconds + tolerance >=
        ordered[index - 1].startSeconds + ordered[index - 1].durationSeconds)
    }
    if (!disjoint(windows) || !disjoint(planMeasuredSampleWindows(request.durationMs, request.positions, request.windowSeconds)))
      throw new Error('Comparative tuning plans require disjoint windows in both native and alternative plans')
  }
  return Object.freeze(windows.map(window => Object.freeze(window)))
}
