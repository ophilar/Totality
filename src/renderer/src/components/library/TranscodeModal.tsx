import { useState, useEffect, useCallback, useRef, useMemo, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import {
  Zap,
  Play,
  RefreshCw,
  AlertTriangle,
} from 'lucide-react'
import { useToast } from '@/contexts/ToastContext'
import { TaskType, type MediaItem } from '@main/types/database'
import type { PlaybackTargetProfile } from '@main/types/playbackTarget'
import type { OptimizationDecision } from '@main/services/OptimizationDecisionService'

import type { TranscodeOptions, TranscodingParams, Availability, TranscodeProgress, SavedShowPreflight } from './transcoding'
import { AdvancedTab, LiveEncodingTab, EncoderPolicySelector, OptimizationDialogShell, buildEffectiveOptimizationOptions } from './transcoding'
import type { TranscodingCapabilities } from '@main/services/TranscodingCapabilities'
import type { ShowOptimizationDiscovery } from './transcoding/types'
import { formatLanguage, getOptimizationContainer, isSameLanguage, LANGUAGE_OPTIONS, parseLanguageWhitelist, toIso639_2 } from './mediaUtils'
import { SETTING_KEYS } from '@shared/settingKeys'
import { normalizeVideoCodec } from '@main/services/MediaNormalizer'
import { OPTIMIZATION_VIDEO_CODECS, type OptimizationVideoCodec } from '@main/services/transcoding/OptimizationCodecPolicy'
import { availableOptimizationEncoders, supportedOptimizationCodecs, unsupportedOptimizationCodecReason } from '@main/services/transcoding/OptimizationEncoderPolicy'
import { describeMissingOptimizationSettings, getMissingOptimizationSettings } from './transcoding/readiness'
import { SeriesOptimizationFlow, type SeriesOptimizationFlowProps } from './SeriesOptimizationFlow'
import { OptimizationReviewSummary } from './transcoding/OptimizationReviewSummary'
import { formatMediaDisplayName } from '@shared/mediaDisplayName'
import { OptimizationResultsStage } from './transcoding/OptimizationResultsStage'
import { describeOptimizationScope, optimizationScopeForSeries } from './transcoding/OptimizationScope'
import { useOptimizationWorkflow } from './transcoding/useOptimizationWorkflow'
import { createInitialOptimizationConfiguration, optimizationAudioLanguageIsKnown, optimizationConfigurationToOptions, optimizationStreamSelection, optimizationTrackSummary, useOptimizationConfiguration } from './transcoding/optimizationConfiguration'
import { OptimizationSettingsLayout } from './transcoding/OptimizationSettingsLayout'
import { OptimizationReviewItem } from './transcoding/OptimizationReviewItem'
import { isOptimizationReviewQueueable } from '@shared/optimizationReviewEligibility'
import { optimizationDecisionLabel } from './transcoding/optimizationStatus'
import { SubtitleLanguageSelection } from './transcoding/SubtitleLanguageSelection'
import { AudioTrackPolicySelection, type AudioLanguageOption, type AudioTrackPolicy } from './transcoding/AudioTrackPolicySelection'
import { OptimizationDialogFooter } from './transcoding/OptimizationDialogFooter'
import { loadOptimizationPreferences } from './transcoding/optimizationPreferences'
import { OptimizationContainerSelection } from './transcoding/OptimizationContainerSelection'
import { availableOptimizationDialogStages, optimizationDialogStage } from './transcoding/OptimizationStages'
import { optimizationAudioCodecOptions, optimizationContainerOptions } from './transcoding/optimizationOptions'
import { optimizationCandidateReasonLabel } from './transcoding/optimizationCandidateLabels'
import { formatOptimizationBytes } from './transcoding/optimizationResults'

interface MediaOptimizationFlowProps {
  scope: Extract<import('./transcoding/OptimizationScope').OptimizationScope, { kind: 'movie' | 'episode' }>
  initialPreflightId?: string
  onClose: () => void
  onOptimizationCompleted?: () => void
  initialOptimizationMode?: 'smart' | 'remux_only' | 'transcode'
  initialStreamPruning?: boolean
}

type SingleItemOptimizationRequest = {
  controller: 'media'
  scope: Extract<import('./transcoding/OptimizationScope').OptimizationScope, { kind: 'movie' | 'episode' }>
  onClose: () => void
  initialPreflightId?: string
  onOptimizationCompleted?: () => void
  initialOptimizationMode?: 'smart' | 'remux_only' | 'transcode'
  initialStreamPruning?: boolean
  series?: never
}

type SeriesOptimizationRequest = {
  controller: 'series'
  onClose: () => void
  series: Omit<SeriesOptimizationFlowProps, 'onClose' | 'scope'>
  initialPreflightId?: never
  onOptimizationCompleted?: never
  initialOptimizationMode?: never
  initialStreamPruning?: never
}

export type OptimizationDialogRequest = SingleItemOptimizationRequest | SeriesOptimizationRequest

export type SharedOptimizationDialogProps = { request: OptimizationDialogRequest }

export function SharedOptimizationDialog({ request }: SharedOptimizationDialogProps) {
  if (request.controller === 'series') return <SeriesOptimizationFlow {...request.series} scope={optimizationScopeForSeries(request.series.show, request.series.episode, request.series.seasonNumber)} onClose={request.onClose} />
  return <MediaOptimizationFlow scope={request.scope} onClose={request.onClose} initialPreflightId={request.initialPreflightId} onOptimizationCompleted={request.onOptimizationCompleted} initialOptimizationMode={request.initialOptimizationMode} initialStreamPruning={request.initialStreamPruning} />
}

function MediaOptimizationFlow({ scope, initialPreflightId, onClose, onOptimizationCompleted, initialOptimizationMode = 'smart', initialStreamPruning }: MediaOptimizationFlowProps) {
  const mediaId = scope.mediaId
  const scopeKey = describeOptimizationScope(scope)
  const { addToast } = useToast()
  const [media, setMedia] = useState<MediaItem | null>(null)
  const [optimizationDecision, setOptimizationDecision] = useState<OptimizationDecision | null>(null)
  const [optimizationDecisionError, setOptimizationDecisionError] = useState<string | null>(null)
  const [candidateDiscovery, setCandidateDiscovery] = useState<ShowOptimizationDiscovery | null>(null)
  const [candidateDiscoveryBusy, setCandidateDiscoveryBusy] = useState(false)
  const [candidateDiscoveryError, setCandidateDiscoveryError] = useState<string | null>(null)
  const [targetProfiles, setTargetProfiles] = useState<PlaybackTargetProfile[]>([])
  const { configuration, updateConfiguration, restoreConfiguration } = useOptimizationConfiguration(createInitialOptimizationConfiguration(initialOptimizationMode, {
    audioTrackPolicy: initialStreamPruning === false ? 'all' : 'original-and-protected',
    removeUnnecessaryStreams: initialStreamPruning !== false,
  }))
  const { targetProfileId, optimizationMode, outputMode, targetContainer, targetCodec, targetAudioCodec, originalAudioLanguage, audioTrackPolicy, subtitleLanguages, audioTranscodeEnabled, playbackPolicy } = configuration
  const [targetProfileError, setTargetProfileError] = useState<string | null>(null)
  const [availability, setAvailability] = useState<Availability | null>(null)
  const [capabilities, setCapabilities] = useState<TranscodingCapabilities | null>(null)
  const [loading, setLoading] = useState(true)
  const [params, setParams] = useState<TranscodingParams | null>(null)
  const [advancedSettingsOpen, setAdvancedSettingsOpen] = useState(false)
  const [trackSettingsOpen, setTrackSettingsOpen] = useState(false)
  const [analysisRequired, setAnalysisRequired] = useState(false)
  const [analyzingItem, setAnalyzingItem] = useState(false)
  const [outputModeSettingError, setOutputModeSettingError] = useState<string | null>(null)
  const completionReportedRef = useRef(false)
  const candidateDiscoveryStartedFor = useRef<string | null>(null)
  const candidateDiscoveryRequest = useRef(0)
  const handleQueueError = useCallback((error: unknown) => addToast({ title: 'Could not read optimization queue', message: error instanceof Error ? error.message : String(error), type: 'error' }), [addToast])
  const workflow = useOptimizationWorkflow(handleQueueError)
  const { queueState, stage, setStage, review: preflight, reviewedSampleGroups, batchId: submittedBatchId, submittedTaskIds, submittedMediaItemIds, queueControlState, batchSummary, reviewMatches, replaceReview, clearReview, submitBatch, toggleQueuePause: toggleWorkflowQueuePause, retryFailedTasks: retryWorkflowFailedTasks, setReviewedSampleGroups } = workflow
  const completedOptimizationTasks = queueState.completedTasks.filter(task => task.type === TaskType.Transcode && (task.batchId === submittedBatchId && Boolean(submittedBatchId) || submittedTaskIds.includes(task.id)))
  const activeTab = stage === 'review' ? 'review' : stage === 'results' ? 'monitor' : 'presets'
  const setActiveTab = useCallback((tab: 'presets' | 'advanced' | 'monitor' | 'review') => {
    if (tab === 'advanced') {
      setAdvancedSettingsOpen(true)
      setStage('options')
    } else if (tab === 'presets') {
      setAdvancedSettingsOpen(false)
      setStage('options')
    } else setStage(tab === 'review' ? 'review' : 'results')
  }, [setStage])
  const samplesReviewed = reviewedSampleGroups.includes('item-sample')
  const setSamplesReviewed = useCallback((reviewed: boolean) => setReviewedSampleGroups(reviewed ? ['item-sample'] : []), [setReviewedSampleGroups])

  const [options, setOptions] = useState<TranscodeOptions>(() => ({
    useGpu: false,
    gpuId: '',
    encoder: '',
    crf: undefined,
    preset: '',
    customArgs: '',
    transcodingEngine: 'ffmpeg',
    targetSize: '',
  }))

  const optionsForControls = useMemo(() => ({ ...options, ...optimizationConfigurationToOptions(configuration) }), [options, configuration])
  const updateTranscodeOptions = useCallback((update: SetStateAction<TranscodeOptions>) => {
    const next = typeof update === 'function' ? update(optionsForControls) : update
    const {
      optimizationMode: nextMode,
      targetProfileId: nextTargetProfileId,
      targetContainer: nextTargetContainer,
      targetContainerSelection: nextContainerSelection,
      outputMode: nextOutputMode,
      qualityProfile: nextQualityProfile,
      grainPolicy: nextGrainPolicy,
      encoderPolicy: nextEncoderPolicy,
      targetCodec: nextTargetCodec,
      targetAudioCodec: nextTargetAudioCodec,
      targetHdrFormat: nextTargetHdrFormat,
      ...otherOptions
    } = next
    setOptions(otherOptions as TranscodeOptions)
    updateConfiguration({
      optimizationMode: nextMode ?? configuration.optimizationMode,
      targetProfileId: nextTargetProfileId ?? configuration.targetProfileId,
      targetContainer: nextTargetContainer ?? '',
      targetContainerSelection: nextContainerSelection ?? '',
      outputMode: nextOutputMode ?? '',
      qualityProfile: nextQualityProfile ?? '',
      grainPolicy: nextGrainPolicy ?? 'preserve',
      encoderPolicy: nextEncoderPolicy ?? '',
      targetCodec: nextTargetCodec ?? '',
      targetAudioCodec: nextTargetAudioCodec ?? '',
      targetHdrFormat: nextTargetHdrFormat ?? '',
      audioTranscodeEnabled: nextTargetAudioCodec !== undefined ? Boolean(nextTargetAudioCodec) : configuration.audioTranscodeEnabled,
    })
  }, [optionsForControls, configuration, updateConfiguration])

  const [status, setStatus] = useState<'idle' | 'generating' | 'queued' | 'encoding' | 'complete' | 'failed'>('idle')
  const settingsDisabled = status === 'generating' || status === 'encoding' || status === 'queued'
  const [progress, setProgress] = useState<TranscodeProgress | null>(null)
  const [cancellationRequested, setCancellationRequested] = useState(false)

  const failureReportedRef = useRef(false)
  const selectedGpu = capabilities?.gpus.find(gpu => gpu.id === options.gpuId)
  const encoderAvailability = targetCodec ? availableOptimizationEncoders(targetCodec, {
    gpus: capabilities?.gpus ?? [],
    deviceEncoders: capabilities?.deviceEncoders ?? {},
    selectedGpuId: selectedGpu?.id,
  }) : undefined
  const softwareAvailable = encoderAvailability?.software ?? false
  const hardwareGpus = targetCodec ? (capabilities?.gpus ?? []).filter(gpu =>
    availableOptimizationEncoders(targetCodec, { gpus: [gpu], deviceEncoders: capabilities?.deviceEncoders ?? {}, selectedGpuId: gpu.id }).selectedHardware,
  ) : []
  const hardwareAvailable = hardwareGpus.length > 0
  const targetProfile = targetProfiles.find(profile => profile.id === targetProfileId)
  const supportedTargetCodecs = capabilities ? supportedOptimizationCodecs({
    gpus: capabilities.gpus,
    deviceEncoders: capabilities.deviceEncoders,
    selectedGpuId: selectedGpu?.id,
    encoderPolicy: configuration.encoderPolicy,
    playbackPolicy,
    playbackCodecs: targetProfile?.definition.video.codecs,
  }) : []
  const unsupportedTargetCodecReasons = Object.fromEntries(
    OPTIMIZATION_VIDEO_CODECS.map(item => item.value)
      .filter(codec => !supportedTargetCodecs.includes(codec))
      .map(codec => [codec, unsupportedOptimizationCodecReason(codec, {
        gpus: capabilities?.gpus ?? [],
        deviceEncoders: capabilities?.deviceEncoders ?? {},
        selectedGpuId: selectedGpu?.id,
        selectedGpuName: selectedGpu?.name,
        encoderPolicy: configuration.encoderPolicy,
        playbackPolicy,
        playbackCodecs: targetProfile?.definition.video.codecs,
        playbackTargetName: targetProfile?.name,
        capabilitiesLoaded: Boolean(capabilities),
      })])
  ) as Partial<Record<OptimizationVideoCodec, string>>
  const originalAudioLanguageOptions = useMemo<AudioLanguageOption[]>(() => {
    const detected = (optimizationDecision?.trackRemoval.tracks ?? [])
      .map(track => track.language)
      .filter((language): language is string => Boolean(language))
      .map(language => ({ language, value: toIso639_2(language) || language }))
      .filter((item, index, items) => items.findIndex(candidate => candidate.value === item.value) === index)
    const selectedFromMetadata = originalAudioLanguage && !detected.some(item => item.value === originalAudioLanguage)
      ? [{ value: originalAudioLanguage, label: `${formatLanguage(originalAudioLanguage)} (${originalAudioLanguage}) · metadata`, group: 'Metadata' }]
      : []
    const inFile = detected.map(({ language, value }) => ({ value, label: `${formatLanguage(language)} (${value})`, group: 'In file' }))
    const otherLanguages = LANGUAGE_OPTIONS
      .filter(option => !detected.some(item => isSameLanguage(item.language, option.code)))
      .map(option => ({ value: option.code3, label: option.label.replace(`(${option.code})`, `(${option.code3})`), group: 'Other languages' }))
    return [...inFile, ...selectedFromMetadata, ...otherLanguages]
  }, [optimizationDecision, originalAudioLanguage])

  const selectEncoderPolicy = (encoderPolicy: TranscodeOptions['encoderPolicy']) => {
    updateConfiguration({ encoderPolicy: encoderPolicy ?? '' })
    const supportsSelectedCodec = (gpu: NonNullable<typeof capabilities>['gpus'][number]) =>
      Boolean(targetCodec && availableOptimizationEncoders(targetCodec, {
        gpus: [gpu], deviceEncoders: capabilities?.deviceEncoders ?? {}, selectedGpuId: gpu.id,
      }).selectedHardware)
    const selectedHardware = capabilities?.gpus.find(gpu => gpu.id === options.gpuId && supportsSelectedCodec(gpu))
      ?? capabilities?.gpus.find(gpu => gpu.id === capabilities.selectedGpuId && supportsSelectedCodec(gpu))
    setOptions(prev => ({
      ...prev,
      useGpu: encoderPolicy !== 'software' && Boolean(selectedHardware),
      gpuId: encoderPolicy === 'software' ? '' : selectedHardware?.id ?? ''
    }))
  }

  const loadInitialData = useCallback(async () => {
    try {
      setLoading(true)
      const [item, capabilities, preferences] = await Promise.all([
        window.electronAPI.getMediaItem(mediaId),
        window.electronAPI.getCapabilities(),
        loadOptimizationPreferences(),
      ])
      const { targetProfiles, targetProfileId: configuredTargetProfileId } = preferences
      if (!initialPreflightId && preferences.outputModeError) setOutputModeSettingError(preferences.outputModeError)

      setTargetProfiles(targetProfiles)
      if (!initialPreflightId) updateConfiguration({ subtitleLanguages: preferences.subtitleWhitelist })
      if (!initialPreflightId) updateConfiguration({ targetProfileId: configuredTargetProfileId, ...(preferences.outputMode ? { outputMode: preferences.outputMode } : {}) })
      setTargetProfileError(!initialPreflightId ? preferences.targetProfileError : null)

      if (item) {
        const loadedMedia = item
        setMedia(loadedMedia)
        const loadedOriginalAudioLanguage = toIso639_2(loadedMedia.original_language) || loadedMedia.original_language || ''
        if (!initialPreflightId) updateConfiguration({ originalAudioLanguage: loadedOriginalAudioLanguage })
        const sourceContainer = getOptimizationContainer(loadedMedia.container)
        const configuredProfile = targetProfiles.find(profile => profile.id === configuredTargetProfileId)
        if (!initialPreflightId) updateConfiguration({ targetContainer: sourceContainer && (!configuredProfile || configuredProfile.definition.containers.includes(sourceContainer === 'mkv' ? 'matroska' : 'mp4')) ? sourceContainer : '' })
      }
      const avail = capabilities || { ffmpeg: false }
      setAvailability(avail)
      setCapabilities(capabilities)
      try {
        const decision = await window.electronAPI.optimizationGetDecision(mediaId)
        const originalLanguage = decision.trackRemoval.originalLanguage
        if (originalLanguage) {
          updateConfiguration({ originalAudioLanguage: toIso639_2(originalLanguage) || originalLanguage })
          setMedia(current => current ? { ...current, original_language: originalLanguage } : current)
        }
        setOptimizationDecision(decision)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setOptimizationDecisionError(message)
        console.error('Failed to load optimization savings:', error)
      }

      const defaultEngine = capabilities?.engines?.[0] || 'ffmpeg'
      const hardwareSupports = (gpu: NonNullable<typeof capabilities>['gpus'][number], codec: OptimizationVideoCodec | '') =>
        Boolean(codec && availableOptimizationEncoders(codec, { gpus: [gpu], deviceEncoders: capabilities?.deviceEncoders ?? {}, selectedGpuId: gpu.id }).selectedHardware)
      const profile = targetProfiles.find(candidate => candidate.id === configuredTargetProfileId)
      const preferredCodec = supportedOptimizationCodecs({
        gpus: capabilities?.gpus ?? [],
        deviceEncoders: capabilities?.deviceEncoders ?? {},
        playbackCodecs: profile?.definition.video.codecs,
        playbackPolicy: 'direct-play',
      })[0] ?? ''
      const selectedGpu = capabilities?.gpus?.find(gpu => gpu.id === capabilities.selectedGpuId && hardwareSupports(gpu, preferredCodec))
      const selectedGpuId = selectedGpu?.id ?? ''
      if (!initialPreflightId) updateConfiguration({ targetCodec: preferredCodec })

      setOptions(prev => ({
        ...prev,
        transcodingEngine: defaultEngine,
        gpuId: selectedGpuId,
        useGpu: Boolean(selectedGpuId)
      }))
    } catch (err) {
      console.error('Failed to load transcode data:', err)
      addToast({ title: 'Failed to initialize transcoding subsystem', type: 'error' })
    } finally {
      setLoading(false)
    }
  }, [mediaId, addToast, initialPreflightId, updateConfiguration])

  useEffect(() => {
    queueMicrotask(() => { void loadInitialData() })
  }, [loadInitialData])

  useEffect(() => {
    if (!initialPreflightId) return
    let cancelled = false
    void window.electronAPI.getShowPreflight(initialPreflightId)
      .then((saved: SavedShowPreflight | undefined) => {
        if (cancelled) return
        if (!saved) throw new Error(`Saved optimization review ${initialPreflightId} was not found`)
        replaceReview(saved.result, saved.request.options)
        restoreConfiguration(saved.request.options)
        const savedOptions = { ...saved.request.options }
        delete savedOptions.streamSelection
        delete savedOptions.optimizationMode
        delete savedOptions.outputMode
        delete savedOptions.targetProfileId
        delete savedOptions.targetContainer
        delete savedOptions.targetContainerSelection
        delete savedOptions.qualityProfile
        delete savedOptions.encoderPolicy
        delete savedOptions.targetCodec
        delete savedOptions.targetAudioCodec
        delete savedOptions.targetHdrFormat
        setOptions(previous => ({ ...previous, ...savedOptions }))
        updateConfiguration({
          audioTrackPolicy: saved.request.options.streamSelection?.audio === 'original-and-protected' ? 'original-and-protected' : 'all',
          originalAudioLanguage: saved.request.options.streamSelection?.audio === 'original-and-protected' ? saved.request.options.streamSelection.originalLanguage : '',
          subtitleLanguages: saved.request.options.streamSelection?.subtitleLanguageWhitelist?.join(', ') ?? '',
        })
        submitBatch(saved.result.batchId, saved.result.queuedMediaItemIds ?? [], saved.result.queuedTaskIds ?? [])
        setStatus(saved.result.queuedAt ? 'queued' : 'idle')
        setActiveTab(saved.result.queuedAt ? 'monitor' : 'review')
      })
      .catch(error => {
        if (!cancelled) addToast({ title: 'Could not reopen optimization review', message: error instanceof Error ? error.message : String(error), type: 'error' })
      })
    return () => { cancelled = true }
  }, [initialPreflightId, addToast, replaceReview, submitBatch, setActiveTab, restoreConfiguration, updateConfiguration])

  useEffect(() => {
    const unsub = window.electronAPI.onProgress(p => {
      const activeTask = queueState.currentTask
      const belongsToSubmittedTask = Boolean(
        submittedBatchId && activeTask?.batchId === submittedBatchId && p.mediaItemId === mediaId &&
        (submittedTaskIds.length > 0 ? submittedTaskIds.includes(activeTask.id) : submittedMediaItemIds.includes(mediaId))
      )
      if (belongsToSubmittedTask) {
        setProgress(p)
        if (['encoding', 'muxing', 'verifying'].includes(p.status)) {
          setStatus('encoding')
          setActiveTab('monitor')
        }
        if (p.status === 'complete') {
          setActiveTab('monitor')
        }
        if (p.status === 'cancelled') {
          setProgress(null)
          setCancellationRequested(false)
          setStatus('idle')
        }
        if (p.status === 'failed') {
          setStatus('failed')
          setActiveTab('monitor')
          if (!failureReportedRef.current) {
            failureReportedRef.current = true
            addToast({ title: `Transcode failed: ${p.error || 'Unknown error'}`, type: 'error' })
          }
        }
      }
    })
    return () => {
      if (typeof unsub === 'function') unsub()
    }
  }, [mediaId, addToast, queueState.currentTask, submittedBatchId, submittedTaskIds, submittedMediaItemIds, setActiveTab])

  const getEffectivePreflightOptions = useCallback(() => {
    return buildEffectiveOptimizationOptions({
      ...options,
      ...optimizationConfigurationToOptions(configuration),
      streamSelection: optimizationStreamSelection(configuration, configuration.removeUnnecessaryStreams),
    }, {
      targetProfileId,
      targetContainer: targetContainer || undefined,
      audioTranscodeEnabled,
      subtitleLanguageWhitelist: parseLanguageWhitelist(subtitleLanguages),
    })
  }, [options, configuration, targetProfileId, targetContainer, audioTranscodeEnabled, subtitleLanguages])
  const discoverCandidates = useCallback(async () => {
    if (!media?.source_id) {
      setCandidateDiscoveryError('This item has no source identity for candidate discovery.')
      return
    }
    const requestNumber = ++candidateDiscoveryRequest.current
    setCandidateDiscovery(null)
    setCandidateDiscoveryBusy(true)
    setCandidateDiscoveryError(null)
    try {
      const result = await window.electronAPI.discoverShowOptimization({
        requestId: crypto.randomUUID(),
        mediaItemId: media.id,
        sourceId: media.source_id,
        libraryId: media.library_id,
        options: getEffectivePreflightOptions(),
      })
      if (requestNumber === candidateDiscoveryRequest.current) setCandidateDiscovery(result)
    } catch (error) {
      if (requestNumber === candidateDiscoveryRequest.current) setCandidateDiscoveryError(error instanceof Error ? error.message : String(error))
    } finally {
      if (requestNumber === candidateDiscoveryRequest.current) setCandidateDiscoveryBusy(false)
    }
  }, [media, getEffectivePreflightOptions])
  const discoveryFingerprint = media?.id ? `${media.id}:${JSON.stringify(getEffectivePreflightOptions())}` : ''
  useEffect(() => {
    if (loading || initialPreflightId || !media?.id || candidateDiscoveryStartedFor.current === discoveryFingerprint) return
    candidateDiscoveryStartedFor.current = discoveryFingerprint
    void discoverCandidates()
  }, [loading, initialPreflightId, media?.id, discoveryFingerprint, discoverCandidates])
  const preflightMatchesCurrentSettings = reviewMatches(getEffectivePreflightOptions())

  useEffect(() => {
    if (!batchSummary) return
    if (batchSummary.outcome === 'completed') {
      setCancellationRequested(false)
      setStatus('complete')
      setActiveTab('monitor')
      if (!completionReportedRef.current) {
        completionReportedRef.current = true
        onOptimizationCompleted?.()
      }
    } else if (['partly-completed', 'failed', 'cancelled'].includes(batchSummary.outcome)) {
      setCancellationRequested(false)
      setStatus('failed')
      setActiveTab('monitor')
    }
  }, [batchSummary, onOptimizationCompleted, setActiveTab])
  const missingSettings = getMissingOptimizationSettings({
    outputModeSelected: Boolean(outputMode),
    videoTranscode: optimizationMode !== 'remux_only',
    videoCodecSelected: Boolean(targetCodec),
    videoCodecSupported: targetCodec ? supportedTargetCodecs.includes(targetCodec) : undefined,
    qualityProfileSelected: Boolean(configuration.qualityProfile),
    encoderPolicySelected: Boolean(configuration.encoderPolicy),
    audioTranscode: audioTranscodeEnabled,
    audioCodecSelected: Boolean(targetAudioCodec),
    streamPruning: audioTrackPolicy === 'original-and-protected',
    originalAudioLanguageSelected: optimizationAudioLanguageIsKnown(originalAudioLanguage),
  })

  useEffect(() => {
    if (preflight && !preflightMatchesCurrentSettings && samplesReviewed) setSamplesReviewed(false)
  }, [preflight, preflightMatchesCurrentSettings, samplesReviewed, setSamplesReviewed])

  const selectOutputMode = async (outputMode: NonNullable<TranscodeOptions['outputMode']>) => {
    try {
      await window.electronAPI.setSetting(SETTING_KEYS.transcoding_default_output_mode, outputMode)
      updateConfiguration({ outputMode })
      setOutputModeSettingError(null)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setOutputModeSettingError(`Could not save output choice: ${message}`)
    }
  }

  const loadEncodingSettings = async () => {
    if (!media?.file_path || optimizationMode !== 'remux_only') return
    setStatus('generating')
    try {
      const nextParams = await window.electronAPI.getParameters(media.id!, getEffectivePreflightOptions())
      setParams(nextParams)
      setStatus('idle')
    } catch (error) {
      setStatus('idle')
      addToast({ title: 'Could not preview the remux command', message: error instanceof Error ? error.message : String(error), type: 'error' })
    }
  }

  const startTranscode = async () => {
    if (!media?.source_id || media.id === undefined) return
    failureReportedRef.current = false
    setCancellationRequested(false)
    setStatus('generating')
    try {
      if (missingSettings.length) throw new Error(`Select ${missingSettings.join(', ')} to continue.`)
      if (!preflight || !preflightMatchesCurrentSettings) {
        const preflightOptions = getEffectivePreflightOptions()
        const result = await window.electronAPI.preflightShow({
          requestId: crypto.randomUUID(),
          mediaItemId: media.id,
          seriesIdentityKey: media.series_identity_key || undefined,
          sourceId: media.source_id,
          libraryId: media.library_id,
          options: preflightOptions
        }) as typeof preflight
        if (!result) throw new Error('Optimization review could not be created')
        replaceReview(result, preflightOptions)
        setSamplesReviewed(false)
        setStatus('idle')
        setActiveTab('review')
        return
      }
      const item = preflight.episodes.find(entry => entry.mediaItemId === media.id)
      if (!item || !isOptimizationReviewQueueable(item)) throw new Error(item?.reason || 'This file has no safe optimization plan')
      if (item.decisionStatus === 'sample_required' && !samplesReviewed) throw new Error('Review the measured samples before queuing this transcode')
      if (item.decisionStatus === 'sample_required') await window.electronAPI.approveShow(preflight.preflightId)
      const queued = await window.electronAPI.queueShow(preflight.preflightId)
      submitBatch(queued.batchId, queued.queuedMediaItemIds, queued.queuedTaskIds)
      completionReportedRef.current = false
      setProgress(null)
      setStatus('queued')
      setActiveTab('monitor')
      addToast({ title: 'Optimization queued', type: 'success' })
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      if (/persisted file analysis|analyze the item/i.test(message)) setAnalysisRequired(true)
      setStatus('idle')
      addToast({ title: `Optimization could not be queued: ${message}`, type: 'error' })
    }
  }

  const analyzeRequiredEvidence = async () => {
    if (!media?.file_path) return
    try {
      setAnalyzingItem(true)
      const analysis = await window.electronAPI.ffprobeAnalyzeFile(media.file_path)
      if (!analysis.success) throw new Error(analysis.error || 'File analysis failed')
      setAnalysisRequired(false)
      addToast({ title: 'Analysis complete. Refreshing optimization review…', type: 'success' })
      void startTranscode()
    } catch (error) {
      addToast({ title: `Analysis failed: ${error instanceof Error ? error.message : String(error)}`, type: 'error' })
    } finally {
      setAnalyzingItem(false)
    }
  }

  const cancelTranscode = async () => {
    setCancellationRequested(true)
    try {
      const accepted = await window.electronAPI.cancel(mediaId)
      if (!accepted) setCancellationRequested(false)
    } catch (err: unknown) {
      setCancellationRequested(false)
      addToast({ title: `Cancellation failed: ${err instanceof Error ? err.message : String(err)}`, type: 'error' })
    }
  }

  const retryFailedTasks = async () => {
    await retryWorkflowFailedTasks(() => {
      completionReportedRef.current = false
      setStatus('queued')
      setProgress(null)
    }, error => addToast({ title: 'Could not retry optimization', message: error instanceof Error ? error.message : String(error), type: 'error' }))
  }

  const toggleQueuePause = async () => {
    await toggleWorkflowQueuePause((error, resuming) => {
      addToast({ title: `Could not ${resuming ? 'resume' : 'pause'} optimization`, message: error instanceof Error ? error.message : String(error), type: 'error' })
    })
  }

  if (loading) {
    return createPortal(
      <div className="fixed inset-0 z-250 flex items-center justify-center bg-black/60 backdrop-blur-sm">
        <RefreshCw className="w-8 h-8 animate-spin text-primary" />
      </div>,
      document.body
    )
  }

  if (!media) return null

  const reviewedItem = preflight?.episodes.find(item => item.mediaItemId === media.id)
  const reviewBlocksQueue = preflightMatchesCurrentSettings && !isOptimizationReviewQueueable(reviewedItem)
  const reviewBlockMessage = reviewBlocksQueue
    ? reviewedItem?.decisionStatus ? optimizationDecisionLabel(reviewedItem.decisionStatus) : 'No actionable optimization plan'
    : undefined

  return <OptimizationDialogShell
    key={scopeKey}
    scope={scope}
    stage={optimizationDialogStage(activeTab === 'review', activeTab === 'monitor')}
    availableStages={availableOptimizationDialogStages(Boolean(preflight && preflightMatchesCurrentSettings), Boolean(batchSummary || progress || status !== 'idle'))}
    onStageChange={next => {
      if (next === 'Settings') setActiveTab('presets')
      else if (next === 'Review' && preflight && preflightMatchesCurrentSettings) setActiveTab('review')
      else if (next === 'Results' && (batchSummary || progress || status !== 'idle')) setActiveTab('monitor')
    }}
    title={media.type === 'movie' ? 'Optimize movie' : 'Optimize episode'}
    subtitle={media.type === 'episode' ? formatMediaDisplayName(media) : media.title}
    leading={<Zap className="h-5 w-5" />}
    onClose={onClose}
    wide
    footer={status !== 'encoding' && status !== 'queued' && status !== 'complete' ? <OptimizationDialogFooter
      leadingAction={{ label: 'Cancel', onClick: onClose }}
      secondaryAction={missingSettings.includes('original audio language')
        ? { label: 'Edit audio', onClick: () => setTrackSettingsOpen(true), variant: 'outline' }
        : analysisRequired ? { label: analyzingItem ? 'Analyzing…' : 'Analyze item', onClick: () => void analyzeRequiredEvidence(), disabled: analyzingItem, variant: 'outline' } : undefined}
      status={missingSettings.length > 0 ? describeMissingOptimizationSettings(missingSettings) : reviewBlockMessage}
      primaryAction={{
        label: <><Play className="h-4 w-4 fill-current" />{status === 'generating' ? 'Preparing…' : preflightMatchesCurrentSettings ? 'Start optimization' : 'Prepare review'}</>,
        onClick: startTranscode,
        disabled: !availability?.ffmpeg || status === 'generating' || missingSettings.length > 0 || reviewBlocksQueue,
      }}
    /> : undefined}
  >
        {/* Modal Body with Scroll */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6 custom-scrollbar">
          {/* Availability Warnings */}
          {!availability?.ffmpeg && (
            <div className="bg-red-500/10 border border-red-500/20 rounded-xl p-4 flex gap-4">
              <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
              <div className="space-y-1">
                <p className="text-sm font-bold text-red-400">FFmpeg is unavailable</p>
                <p className="text-xs text-muted-foreground">Configure FFmpeg in Settings to optimize this file.</p>
              </div>
            </div>
          )}

          {optimizationDecisionError && (
            <div role="alert" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200">
              <p>Could not estimate savings.</p>
              <details className="mt-1 text-xs"><summary className="cursor-pointer">Technical details</summary><p className="pt-1">{optimizationDecisionError}</p></details>
            </div>
          )}
          {activeTab === 'presets' && <section className="rounded-xl border border-border/50 p-3 space-y-2" aria-live="polite">
            <div className="flex items-center justify-between gap-3"><div><h3 className="text-sm font-semibold">Optimization candidates</h3><p className="text-xs text-muted-foreground">Metadata-only discovery uses the current track pruning policy. Savings are estimates.</p></div><button type="button" onClick={() => void discoverCandidates()} disabled={candidateDiscoveryBusy || settingsDisabled || !media?.id} className="rounded-lg border border-border px-3 py-1.5 text-xs disabled:opacity-50">{candidateDiscoveryBusy ? 'Scanning…' : candidateDiscovery ? 'Refresh' : 'Discover'}</button></div>
            {candidateDiscoveryError && <p role="alert" className="text-xs text-destructive">{candidateDiscoveryError}</p>}
            {candidateDiscovery && (candidateDiscovery.candidateCount === 0
              ? <p className="text-xs text-muted-foreground">No candidates found for this file and the current pruning policy.</p>
              : <ul className="list-disc space-y-1 pl-5 text-xs">{candidateDiscovery.groups.flatMap(group => group.mediaItemIds.map(id => <li key={`video:${id}`}>{group.mediaItemLabels[id]} · {(group.candidateReasonsByMediaItemId[id] ?? []).map(optimizationCandidateReasonLabel).join(' · ')} · {group.estimatedSavingsByMediaItemId[id] == null ? 'Not measured' : `${formatOptimizationBytes(group.estimatedSavingsByMediaItemId[id]!)} estimated savings`}</li>))}{candidateDiscovery.otherOperationCandidates.map(candidate => <li key={`other:${candidate.mediaItemId}`}>{candidate.label} · {candidate.candidateReasons.map(optimizationCandidateReasonLabel).join(' · ')} · {candidate.estimatedSavingsBytes == null ? 'Not measured' : `${formatOptimizationBytes(candidate.estimatedSavingsBytes)} estimated savings`}</li>)}</ul>)}
          </section>}
          {outputModeSettingError && <p role="alert" className="text-sm text-destructive">{outputModeSettingError}</p>}
          {activeTab !== 'review' && activeTab !== 'monitor' && <OptimizationSettingsLayout profiles={targetProfiles} targetProfileId={targetProfileId} targetError={targetProfileError} qualityProfile={configuration.qualityProfile} grainPolicy={configuration.grainPolicy} onGrainPolicyChange={grainPolicy => updateConfiguration({ grainPolicy })} targetCodec={targetCodec} supportedTargetCodecs={supportedTargetCodecs} unsupportedTargetCodecReasons={unsupportedTargetCodecReasons} videoRequired={optimizationMode !== 'remux_only'} playbackPolicy={playbackPolicy} onPlaybackPolicyChange={value => updateConfiguration({ playbackPolicy: value })} trackSummary={optimizationTrackSummary(configuration)} trackSettingsOpen={trackSettingsOpen} onTrackSettingsOpenChange={setTrackSettingsOpen} encodingSummary={`${configuration.encoderPolicy === 'software' ? 'Software' : selectedGpu?.name ?? 'Automatic encoder'} · ${targetCodec === 'hevc' ? 'H.265' : targetCodec.toUpperCase()} · ${targetContainer?.toUpperCase() || 'Automatic container'}`} advancedSettingsOpen={advancedSettingsOpen} onAdvancedSettingsOpenChange={setAdvancedSettingsOpen} disabled={settingsDisabled} onQualityProfileChange={qualityProfile => updateConfiguration({ qualityProfile })} onTargetCodecChange={targetCodec => updateConfiguration({ targetCodec })} audioConversion={{ enabled: audioTranscodeEnabled, codec: targetAudioCodec, sourceCodec: media.audio_codec, options: optimizationAudioCodecOptions(targetProfile?.definition.audio.codecs), onEnabledChange: enabled => updateConfiguration({ audioTranscodeEnabled: enabled, ...(!enabled ? { targetAudioCodec: '' } : {}) }), onCodecChange: codec => updateConfiguration({ targetAudioCodec: codec }) }} onTargetProfileChange={profileId => {
                updateConfiguration({ targetProfileId: profileId })
                const profile = targetProfiles.find(candidate => candidate.id === profileId)
                const sourceContainer = getOptimizationContainer(media?.container)
                updateConfiguration({ targetContainer: sourceContainer && profile?.definition.containers.includes(sourceContainer === 'mkv' ? 'matroska' : 'mp4') ? sourceContainer : '' })
                updateConfiguration({ targetCodec: targetCodec && (playbackPolicy === 'allow-transcoding' || !profile || profile.definition.video.codecs.some(codec => normalizeVideoCodec(codec) === normalizeVideoCodec(targetCodec))) ? targetCodec : '' })
                setTargetProfileError(null)
              }} optimizationMode={optimizationMode} onOptimizationModeChange={nextMode => updateConfiguration({ optimizationMode: nextMode })} outputMode={outputMode || undefined} onOutputModeChange={mode => { void selectOutputMode(mode) }}
            playbackOptions={activeTab === 'presets' ? <div className="space-y-2">
              <SubtitleLanguageSelection value={subtitleLanguages} onChange={value => updateConfiguration({ subtitleLanguages: value })} disabled={settingsDisabled} />
              <AudioTrackPolicySelection
                policy={audioTrackPolicy === 'original-and-protected' ? 'preferred' : 'all'}
                language={originalAudioLanguage}
                languages={originalAudioLanguageOptions}
                disabled={settingsDisabled}
                onPolicyChange={(policy: AudioTrackPolicy) => updateConfiguration({ audioTrackPolicy: policy === 'preferred' ? 'original-and-protected' : 'all' })}
                onLanguageChange={language => updateConfiguration({ originalAudioLanguage: language })}
              />
            </div> : undefined}
            outputOptions={activeTab === 'presets' && targetProfileId ? <OptimizationContainerSelection
              value={targetContainer}
              placeholder={targetContainer ? undefined : 'Select a supported container'}
              options={optimizationContainerOptions(targetProfiles.find(profile => profile.id === targetProfileId)?.definition.containers)}
              disabled={settingsDisabled}
              onChange={value => updateConfiguration({ targetContainer: value as typeof targetContainer })}
            /> : undefined}
            advancedOptions={activeTab === 'presets' ? <div className="space-y-3">
              <EncoderPolicySelector value={configuration.encoderPolicy} hardwareAvailable={hardwareAvailable} softwareAvailable={softwareAvailable} hardwareGpus={hardwareGpus} gpuId={options.gpuId ?? ''} onChange={selectEncoderPolicy} onGpuChange={gpuId => setOptions(previous => ({ ...previous, useGpu: true, gpuId }))} disabled={settingsDisabled} />
              {optimizationMode === 'remux_only' && <button type="button" onClick={() => void loadEncodingSettings()} disabled={status === 'generating'} className="rounded-lg border border-border px-3 py-2 text-sm disabled:opacity-50">{status === 'generating' ? 'Preparing…' : 'Preview remux command'}</button>}
              <AdvancedTab options={optionsForControls} setOptions={updateTranscodeOptions} params={optimizationMode === 'remux_only' ? params : null} availability={availability} />
            </div> : undefined}
          />}

          {activeTab === 'monitor' && <OptimizationResultsStage summary={batchSummary} queuePaused={queueState.isPaused} waitingCount={queueState.queue.filter(task => task.batchId === submittedBatchId).length} queueControlState={queueControlState} tasks={completedOptimizationTasks} onTogglePause={() => void toggleQueuePause()} onRetry={() => void retryFailedTasks()} onOpenQueue={() => window.dispatchEvent(new Event('taskQueue:open'))}>
            {status !== 'queued' && (progress || cancellationRequested || status === 'complete' || status === 'failed') && !((status === 'complete' || status === 'failed') && completedOptimizationTasks.length > 0) && <LiveEncodingTab status={status} progress={progress} params={optimizationMode === 'remux_only' ? params : null} mediaTitle={media.title} cancelling={cancellationRequested} onCancel={cancelTranscode} onStart={startTranscode} onClose={onClose} />}
          </OptimizationResultsStage>}

          {activeTab === 'review' && preflight && (
            <OptimizationReviewSummary estimatedSavingsBytes={preflight.estimatedSavingsBytes} coverage={preflight.savingsCoverage ?? 'insufficient'}>
              {preflight.episodes.map(item => <OptimizationReviewItem key={item.mediaItemId} item={item} targetSelected={Boolean(targetProfileId)} onOpenRecommendationPreview={(candidateKey, sampleIndex) => window.electronAPI.openOptimStreamPreview(preflight.preflightId, item.mediaItemId, candidateKey, sampleIndex)} onSelectRecommendation={candidateKey => { void window.electronAPI.selectRecommendation(preflight.preflightId, item.mediaItemId, candidateKey).then(async () => { const saved = await window.electronAPI.getShowPreflight(preflight.preflightId); if (saved) replaceReview(saved.result, saved.request.options) }).catch(error => addToast({ title: 'Could not select recommendation', message: String(error), type: 'error' })) }} onOpenSample={index => { void window.electronAPI.openShowSample(preflight.preflightId, item.mediaItemId, index).catch(error => addToast({ title: 'Could not open measured sample', message: error instanceof Error ? error.message : String(error), type: 'error' })) }} />)}
              {audioTranscodeEnabled && targetAudioCodec && <p className="text-muted-foreground">Eligible retained audio tracks will be converted to {targetAudioCodec.toUpperCase()}.</p>}
              {preflight.episodes.some(item => item.decisionStatus === 'sample_required') && <label className="flex gap-2 text-sm"><input type="checkbox" checked={samplesReviewed} onChange={event => setSamplesReviewed(event.target.checked)} /> I reviewed and approve the measured sample</label>}
            </OptimizationReviewSummary>
          )}
          {analysisRequired && <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 space-y-2 text-sm">
            <p className="font-semibold text-amber-200">Analyze this file before optimizing.</p>
            {analyzingItem ? <p>Analyzing…</p> : <button className="underline" onClick={() => { clearReview(); setAnalysisRequired(false); void startTranscode() }}>Analyze and refresh review</button>}
          </div>}
        </div>

  </OptimizationDialogShell>
}
