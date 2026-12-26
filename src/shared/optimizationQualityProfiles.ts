export const OPTIMIZATION_QUALITY_PROFILES = ['transparent', 'balanced', 'maximum_savings'] as const
export type OptimizationQualityProfile = typeof OPTIMIZATION_QUALITY_PROFILES[number]

export const OPTIMIZATION_QUALITY_PROFILE_LABELS: Record<OptimizationQualityProfile, string> = {
  transparent: 'Higher fidelity',
  balanced: 'Balanced',
  maximum_savings: 'Smaller file',
}
