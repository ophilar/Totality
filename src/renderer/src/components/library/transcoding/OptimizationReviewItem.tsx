import { useRef, useState, type ReactNode } from 'react'
import { formatLanguage } from '@main/constants/languages'
import type { PlaybackTargetEvaluation } from '@main/types/playbackTarget'
import type { FileAnalysisResult } from '@main/services/MediaFileAnalyzer'
import type { PlannedAudioStream } from '@main/services/transcoding/StreamSelectionPlan'
import { PlaybackCompatibilityFindings } from '../PlaybackCompatibilityPanel'
import { EstimatedSavingsDisplay } from '../EstimatedSavingsDisplay'
import { optimizationDecisionLabel } from './optimizationStatus'
import { isAppliedOptimStreamReviewSelection, isOptimizationReviewQueueable, sameOptimStreamReviewSelection } from '@shared/optimizationReviewEligibility'

const recommendationRoles = [
  ['quality', 'Quality'], ['balanced', 'Balanced'], ['spaceSaver', 'Space Saver'],
] as const

type DiscoveryReport = NonNullable<OptimizationReviewItemModel['optimStreamDiscovery']>
type RecommendationRow = DiscoveryReport['recommendations'][number]

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function roleReason(reason: unknown): string {
  const labels: Record<string, string> = {
    'no-retained-measured-quality-anchor': 'No measured quality anchor was retained.',
    'no-high-tier-recommendation': 'No high-quality recommendation qualified.',
    'no-retained-measured-balanced-candidate': 'No measured balanced recommendation was retained.',
    'no-dedicated-space-saver-in-selected-set': 'No dedicated space-saving recommendation qualified.',
  }
  return typeof reason === 'string' && reason ? (labels[reason] ?? reason) : 'OptimStream did not report this role; review again for role-specific results.'
}

/** OS owns role assignment; recommendation order does not encode their meaning. */
export function recommendationReviewRoles(report: DiscoveryReport) {
  const roles = record(report.recommendationRoles)
  return recommendationRoles.map(([role, label]) => {
    const assignment = record(roles?.[role])
    const matches = typeof assignment?.candidateKey === 'string'
      ? report.recommendations.filter(row => row.candidateKey === assignment.candidateKey)
      : []
    return { role, label, candidate: matches.length === 1 ? matches[0] : undefined,
      unavailableReason: matches.length === 1 ? undefined : typeof assignment?.candidateKey === 'string'
        ? 'The reported role does not identify exactly one retained recommendation.' : roleReason(assignment?.reason) }
  })
}

function recommendationReceipt(report: DiscoveryReport, row: RecommendationRow) {
  return row.selectionReceipt ?? report.selectionReceipts?.find(value => value.candidateKey === row.candidateKey)
}

function validSelection(report: DiscoveryReport, row: RecommendationRow) {
  const receipt = recommendationReceipt(report, row)
  return receipt?.candidateKey === row.candidateKey && receipt.sourceKey === report.sourceIdentity.key &&
    receipt.qualification === row.qualification &&
    ['audited-staging-recommendation', 'calibrated-full-file-recommendation'].includes(receipt.qualification)
}

/** Presentation eligibility only. The main process revalidates the entire saved
 * receipt and source. Every comparable candidate must show the same frozen
 * source window at the same index; never substitute another scene. */
export function sharedRecommendationAuditWindows(report: DiscoveryReport) {
  if (!Array.isArray(report.selectionReceipts)) return []
  const admitted = report.recommendations.filter(row => row.selectionReceipt && validSelection(report, row))
  const plans = admitted.map(row => {
    const receipt = row.selectionReceipt!
    const plan = record(receipt.auditPlan)
    return report.selectionReceipts?.some(saved => saved.candidateKey === receipt.candidateKey && saved.sourceKey === receipt.sourceKey)
      && plan?.independent === true && Array.isArray(plan.windows) ? plan.windows : []
  })
  if (!plans.length || plans.some(plan => !plan.length)) return []
  return plans[0].flatMap((value: unknown, index: number) => {
    const window = record(value), start = finite(window?.startSeconds), duration = finite(window?.durationSeconds)
    if (start === undefined || start < 0 || duration === undefined || duration <= 0 ||
        !plans.every(plan => {
          const other = record(plan[index])
          return other?.startSeconds === start && other.durationSeconds === duration
        })) return []
    return [{ index, startSeconds: start, durationSeconds: duration }]
  })
}

function RecommendationMetrics({ row }: { row: RecommendationRow }) {
  const quality = record(row.recommendationQuality)
  const mean = finite(quality?.mean), p5 = finite(quality?.p5)
  const savings = finite(row.estimatedSavingsBytes), percent = finite(row.estimatedSavingsPercent)
  const duration = finite(row.estimatedEncodingSeconds)
  const coordinate = [row.encoder, row.preset, finite(row.quality) !== undefined ? `q${row.quality}` : undefined]
    .filter(value => typeof value === 'string').join(' / ')
  return <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
    <dt>VMAF mean / P5</dt><dd>{mean !== undefined && p5 !== undefined ? `${mean.toFixed(2)} / ${p5.toFixed(2)}` : 'Not measured'}</dd>
    <dt>Estimated savings</dt><dd><EstimatedSavingsDisplay bytes={savings} />{percent !== undefined ? ` (${percent.toFixed(1)}%)` : ''}</dd>
    <dt>Estimated encode time</dt><dd>{duration !== undefined ? `${duration.toFixed(1)} s` : 'Not available'}</dd>
    {coordinate && <><dt>Encoder / preset / quality</dt><dd className="break-words">{coordinate}</dd></>}
  </dl>
}

export interface OptimizationReviewItemModel {
  optimStreamDiscovery?: import('@main/services/TranscodingService').ShowTranscodePreflight['episodes'][number]['optimStreamDiscovery']
  optimStreamSelection?: import('@main/services/TranscodingService').ShowTranscodePreflight['episodes'][number]['optimStreamSelection']
  label: string
  compatible: boolean
  decisionStatus?: string
  reason?: string | null
  params?: { summary?: string; measuredCandidate?: { searchSummary?: {
    measuredCount: number
    maximumCandidates: number
    catalogueSize?: number
    resolvedCount?: number
    budgetReached: boolean
    stopping?: { reason: string; optimalityCertified: boolean }
  } } }
  changes?: string[]
  targetCompatibility?: PlaybackTargetEvaluation
  targetProfile?: { name?: string }
  samplePaths?: string[]
  samplingRole?: string
  savingsBasis?: string
  estimatedSavingsBytes?: number | null
  audioPlan?: PlannedAudioStream[]
  sourceAnalysis?: Pick<FileAnalysisResult, 'audioTracks'>
}

export function OptimizationReviewItem<T extends OptimizationReviewItemModel>({ item, targetSelected, badges, onOpenSample, onSelectRecommendation, onOpenRecommendationPreview, children }: {
  item: T
  targetSelected: boolean
  badges?: ReactNode
  onOpenSample?: (index: number) => void
  onSelectRecommendation?: (candidateKey: string) => void
  onOpenRecommendationPreview?: (candidateKey: string, sampleIndex: number) => Promise<void>
  children?: ReactNode
}) {
  const [auditIndex, setAuditIndex] = useState(0)
  const [previewState, setPreviewState] = useState<{ sourceKey: string; candidateKey: string; sampleIndex: number; status: 'opening' | 'opened' | 'error'; error?: string }>()
  const openingPreview = useRef(false)
  const openPreview = async (sourceKey: string, candidateKey: string, sampleIndex: number) => {
    if (!onOpenRecommendationPreview || openingPreview.current) return
    openingPreview.current = true
    const identity = { sourceKey, candidateKey, sampleIndex }
    setPreviewState({ ...identity, status: 'opening' })
    try {
      await onOpenRecommendationPreview(candidateKey, sampleIndex)
      setPreviewState({ ...identity, status: 'opened' })
    } catch (error) {
      setPreviewState({ ...identity, status: 'error', error: error instanceof Error ? error.message : String(error) })
    } finally {
      openingPreview.current = false
    }
  }
  const outcome = optimizationDecisionLabel(item.decisionStatus ?? (item.compatible ? undefined : 'incompatible'))
  const outcomeReason = !isOptimizationReviewQueueable(item) ? item.reason : null
  return <section className="space-y-2 rounded-lg border border-border/30 bg-background/50 p-3 text-sm" aria-label={`${item.label}: ${outcome}`}>
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h4 className="font-semibold">{item.label}</h4>
      <div className="flex flex-wrap items-center gap-1.5">{badges}<span className="text-xs text-muted-foreground">{outcome}</span></div>
    </div>
    {outcomeReason && <details className="text-xs"><summary className="cursor-pointer text-muted-foreground">Why it is blocked</summary><p className="pt-1 text-muted-foreground">{outcomeReason}</p></details>}
    {!targetSelected && !item.targetCompatibility && <p className="text-xs text-muted-foreground">Playback compatibility not checked</p>}
    {item.optimStreamDiscovery && (() => {
      const report = item.optimStreamDiscovery
      const roles = recommendationReviewRoles(report)
      const assigned = new Set(roles.flatMap(role => role.candidate ? [role.candidate.candidateKey] : []))
      const commonWindows = sharedRecommendationAuditWindows(report)
      const commonWindow = commonWindows.find(window => window.index === auditIndex) ?? commonWindows[0]
      const isOpening = previewState?.status === 'opening'
      return <fieldset className="space-y-2">
        <legend className="font-medium">OptimStream recommendations</legend>
        <p className="text-xs text-muted-foreground">Compare the independently measured sample results. Savings and whole-file encoding times are estimates.</p>
        {commonWindow && onOpenRecommendationPreview && <div className="space-y-1">
          <label className="flex flex-wrap items-center gap-2 text-xs font-medium">
            Shared audit example
            <select value={commonWindow.index} disabled={isOpening} onChange={event => setAuditIndex(Number(event.target.value))}
              className="rounded border border-border/50 bg-background p-1 text-xs">
              {commonWindows.map(window => <option key={window.index} value={window.index}>
                Window {window.index + 1}: {window.startSeconds.toFixed(2)} s ({window.durationSeconds.toFixed(2)} s clip)
              </option>)}
            </select>
          </label>
          <p className="text-xs text-muted-foreground">Open an example to render the same source time for that recommendation. The short video-only preview opens in your media player; it is generated on request, not part of search time or new quality measurement.</p>
        </div>}
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          {roles.map(({ role, label, candidate, unavailableReason }) => {
            const qualified = candidate && validSelection(report, candidate)
            const receipt = candidate && recommendationReceipt(report, candidate)
            const selected = sameOptimStreamReviewSelection(item.optimStreamSelection, receipt)
            const alreadyApplied = isAppliedOptimStreamReviewSelection(item, receipt)
            const previewWindow = qualified && candidate?.selectionReceipt && onOpenRecommendationPreview ? commonWindow : undefined
            const status = candidate && commonWindow && previewState?.sourceKey === report.sourceIdentity.key &&
              previewState.candidateKey === candidate.candidateKey && previewState.sampleIndex === commonWindow.index ? previewState : undefined
            return <section key={role} aria-label={`${label} recommendation`} className="space-y-2 rounded border border-border/50 p-2">
              <h5 className="text-xs font-semibold">{label}{selected ? ' · Selected' : ''}</h5>
              {candidate ? <>
                <RecommendationMetrics row={candidate} />
                <p className="text-[11px] text-muted-foreground">{qualified ? 'Audited recommendation' : 'Not qualified for selection'}</p>
                {previewWindow ? <>
                  <button type="button" disabled={isOpening} className="w-full rounded border border-border/50 p-2 text-left text-xs underline disabled:opacity-50"
                    onClick={() => { void openPreview(report.sourceIdentity.key, candidate.candidateKey, previewWindow.index) }}>
                    {status?.status === 'opening' ? 'Rendering/opening example…' : `Open ${label} example`}
                  </button>
                  {status?.status === 'opened' && <p className="text-xs text-muted-foreground" role="status">Preview opened in your media player.</p>}
                  {status?.status === 'error' && <p className="text-xs text-destructive" role="alert">Preview could not be opened: {status.error}</p>}
                </> : <p className="text-xs text-muted-foreground">Preview unavailable: {!qualified || !candidate.selectionReceipt ? 'No qualified source-bound audit receipt.' : !commonWindow ? 'No shared frozen audit window.' : 'Preview access is not available in this review.'}</p>}
                <button type="button" disabled={!qualified || !onSelectRecommendation || alreadyApplied} aria-pressed={selected}
                  className="w-full rounded border border-border/50 p-2 text-left text-xs disabled:opacity-50"
                  onClick={() => onSelectRecommendation?.(candidate.candidateKey)}>Select {label}</button>
              </> : <p className="text-xs text-muted-foreground">Unavailable: {unavailableReason}</p>}
            </section>
          })}
        </div>
        {report.recommendations.some(row => !assigned.has(row.candidateKey)) && <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">Other recommendations (role not reported)</summary>
          {report.recommendations.filter(row => !assigned.has(row.candidateKey)).map(row => <section key={row.candidateKey} className="space-y-1 border-t border-border/30 py-2">
            <RecommendationMetrics row={row} />
            <button type="button" disabled={!validSelection(report, row) || !onSelectRecommendation ||
                isAppliedOptimStreamReviewSelection(item, recommendationReceipt(report, row))}
              aria-pressed={sameOptimStreamReviewSelection(item.optimStreamSelection, recommendationReceipt(report, row))}
              onClick={() => onSelectRecommendation?.(row.candidateKey)} className="rounded border border-border/50 p-2">Select recommendation</button>
          </section>)}
        </details>}
      </fieldset>
    })()}
    {item.params?.summary && <p className="text-xs text-muted-foreground">{item.params.summary}</p>}
    {item.params?.measuredCandidate?.searchSummary && (() => {
      const summary = item.params.measuredCandidate.searchSummary
      const reason = summary.stopping?.reason
      const status = reason === 'catalogue-exhausted'
        ? `Catalogue exhausted (${summary.catalogueSize ?? summary.maximumCandidates} settings); no global-optimum guarantee.`
        : reason === 'near-optimal-certified' && summary.stopping?.optimalityCertified
          ? 'Calibrated near-optimality bound met.'
          : reason === 'operational-budget' || reason === 'no-probe-fits-remaining-budget' || summary.budgetReached
            ? 'Search budget reached; best validated candidate, not a global optimum.'
            : reason === 'unresolved-measurements'
              ? 'Search incomplete: some settings remain unresolved; this recommendation is provisional.'
              : 'Search status unavailable; optimality is not established.'
      const coverage = summary.resolvedCount !== undefined && summary.catalogueSize !== undefined
        ? `${summary.resolvedCount}/${summary.catalogueSize} catalogue settings resolved; ` : ''
      return <p className="text-xs text-muted-foreground" role="note">{coverage}{summary.measuredCount} candidate settings measured. {status}</p>
    })()}
    {item.audioPlan?.length ? <details className="text-xs">
      <summary className="cursor-pointer font-medium">Audio track decisions</summary>
      {!item.compatible && <p className="pt-1 text-muted-foreground">Proposed selections only; optimization is blocked.</p>}
      <ul className="space-y-1 pt-2">
        {item.audioPlan.map(({ index, action, targetCodec }) => {
          const track = item.sourceAnalysis?.audioTracks.find(candidate => candidate.index === index)
          return <li key={index} className="flex justify-between gap-3">
            <span>{formatLanguage(track?.language)}{track?.title ? ` · ${track.title}` : ''} · {track?.codec || 'Unknown codec'} · {track?.channelLayout || (track?.channels ? `${track.channels}ch` : 'Unknown channels')}</span>
            <span>{action === 'convert' ? `Convert to ${targetCodec?.toUpperCase()}` : action === 'remove' ? 'Remove' : 'Keep'}</span>
          </li>
        })}
      </ul>
    </details> : null}
    {item.changes?.map(change => <p key={change} className="text-xs text-muted-foreground">{change}</p>)}
    {item.targetCompatibility && <PlaybackCompatibilityFindings evaluation={item.targetCompatibility} targetName={item.targetProfile?.name} />}
    {item.samplePaths?.map((sample, index) => onOpenSample && <button key={sample} type="button" className="mr-3 text-xs underline" onClick={() => onOpenSample(index)}>Open sample {index + 1}</button>)}
    <div className="flex justify-end border-t border-border/30 pt-2 text-xs text-muted-foreground">
      <span>{item.samplingRole === 'projected' ? 'Representative-based projection' : item.samplingRole === 'measured' || item.savingsBasis === 'video_sample_encode' ? 'Sample-based projection' : 'Estimated savings'}: <EstimatedSavingsDisplay bytes={item.estimatedSavingsBytes} /></span>
    </div>
    {children}
  </section>
}
