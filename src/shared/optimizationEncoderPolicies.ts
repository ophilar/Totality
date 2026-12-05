/** The live encoder selection policies shared by IPC, desktop, and the planner. */
export const OPTIMIZATION_ENCODER_POLICIES = ['automatic', 'hardware', 'software'] as const
export type OptimizationEncoderPolicy = typeof OPTIMIZATION_ENCODER_POLICIES[number]

/** Stored reviews and queued jobs may predate the live IPC schema. Never reinterpret them. */
export function assertLiveOptimizationEncoderPolicy(policy: unknown): void {
  if (policy !== undefined && !OPTIMIZATION_ENCODER_POLICIES.some(value => value === policy)) {
    throw new Error('Saved encoder policy is no longer supported. Run a new optimization review with Automatic, Verified hardware, or Software.')
  }
}
