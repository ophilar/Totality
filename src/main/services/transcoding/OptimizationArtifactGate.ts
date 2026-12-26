/** Shared admission authority for destructive optimization artifact cleanup. */
let cleanupInProgress = false

export function isOptimizationArtifactCleanupInProgress(): boolean {
  return cleanupInProgress
}

export function assertOptimizationArtifactsAvailable(): void {
  if (cleanupInProgress) throw new Error('Optimization artifact cleanup is in progress')
}

export function beginOptimizationArtifactCleanup(): () => void {
  assertOptimizationArtifactsAvailable()
  cleanupInProgress = true
  return () => { cleanupInProgress = false }
}

export function assertOptimizationTaskAdmission(type: string): void {
  if (type === 'optimization-preflight' || type === 'optimization-calibration' || type === 'transcode') {
    assertOptimizationArtifactsAvailable()
  }
}
