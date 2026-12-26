import { candidateEncodingKey, candidateFamilyKey, type MeasuredCandidate, type MeasuredCandidateSample } from './MeasuredOptimizationPolicy'
import type { VideoPacketIdentity } from './utils/ffprobeVideoPacketIdentity'

type PacketProbe = (samplePath: string) => Promise<VideoPacketIdentity | undefined>
type Artifact = { samplePath: string; sha256: string }
type CheckArtifacts = (samples: readonly Artifact[]) => Promise<boolean>
type FreshSample = { sample: MeasuredCandidateSample; sha256?: string }

const maxVerifiedWindows = 3
const sha256 = /^[a-f0-9]{64}$/
const equalScores = (left: number[], right: number[]) =>
  left.length > 0 && left.length === right.length && left.every((score, index) => Number.isFinite(score) && score === right[index])

function equivalentScoredWindow(left: MeasuredCandidateSample, right: MeasuredCandidateSample): boolean {
  return left.sampleIndex === right.sampleIndex &&
    left.quality !== right.quality && left.samplePath !== right.samplePath &&
    candidateFamilyKey(left) === candidateFamilyKey(right) &&
    left.outputBytes === right.outputBytes &&
    left.sampledDurationSeconds === right.sampledDurationSeconds &&
    equalScores(left.vmafScores, right.vmafScores) &&
    equalScores(left.cambiScores, right.cambiScores)
}

function matchingPacketIdentity(left: VideoPacketIdentity | undefined, right: VideoPacketIdentity | undefined): left is VideoPacketIdentity {
  return !!left && !!right && left.digest === right.digest && left.packetCount === right.packetCount
}

/** Per-search diagnostics: one partial comparison and one complete pair, never resumed evidence. */
export function createCandidatePacketCollisionObserver(probe: PacketProbe) {
  const observed: FreshSample[] = []
  const complete: Array<{ candidate: MeasuredCandidate; windows: FreshSample[] }> = []
  let windowAttempted = false
  let planAttempted = false

  async function observeWindow(sample: MeasuredCandidateSample, checkpointHash?: string) {
    if (sample.gpuId === undefined || sample.screeningOnly) return undefined
    const match = windowAttempted ? undefined : observed.find(prior => equivalentScoredWindow(prior.sample, sample))
    observed.push({ sample, sha256: checkpointHash })
    if (!match) return undefined
    windowAttempted = true
    const [current, previous] = await Promise.all([probe(sample.samplePath), probe(match.sample.samplePath)])
    if (!matchingPacketIdentity(current, previous)) return undefined
    return { quality: sample.quality, equivalentQuality: match.sample.quality, sampleIndex: sample.sampleIndex, packetCount: current.packetCount }
  }

  async function observeCompleteCandidate(candidate: MeasuredCandidate, referenceFrameCounts: readonly number[], checkArtifacts: CheckArtifacts) {
    if (planAttempted || candidate.gpuId === undefined || candidate.incompleteMeasurement !== false ||
        !referenceFrameCounts.length || referenceFrameCounts.length > maxVerifiedWindows ||
        candidate.samplePaths?.length !== referenceFrameCounts.length ||
        new Set(candidate.samplePaths).size !== referenceFrameCounts.length) return undefined
    const windows: FreshSample[] = []
    const artifacts: Artifact[] = []
    const key = candidateEncodingKey(candidate)
    for (const [index, frames] of referenceFrameCounts.entries()) {
      if (!Number.isSafeInteger(frames) || frames <= 0) return undefined
      const samplePath = candidate.samplePaths[index]
      const matching = observed.filter(({ sample }) =>
        candidateEncodingKey(sample) === key && sample.sampleIndex === index && sample.samplePath === samplePath)
      if (matching.length !== 1) return undefined
      const record = matching[0]
      if (!record.sha256 || !sha256.test(record.sha256) ||
          record.sample.vmafScores.length !== frames || record.sample.cambiScores.length !== frames) return undefined
      windows.push(record)
      artifacts.push({ samplePath, sha256: record.sha256 })
    }
    const match = complete.find(prior =>
      prior.windows.length === windows.length &&
      prior.windows.every((record, index) => equivalentScoredWindow(record.sample, windows[index].sample)))
    if (!match) {
      complete.push({ candidate, windows })
      return undefined
    }
    planAttempted = true
    for (const { sample, sha256: hash } of match.windows) {
      if (!hash) return undefined
      artifacts.push({ samplePath: sample.samplePath, sha256: hash })
    }
    if (new Set(artifacts.map(artifact => artifact.samplePath)).size !== artifacts.length || !await checkArtifacts(artifacts)) return undefined
    const packetsPerWindow: number[] = []
    for (const [index, current] of windows.entries()) {
      const prior = match.windows[index]
      // Only two FFprobe subprocesses at once and at most three measured windows.
      const [left, right] = await Promise.all([probe(current.sample.samplePath), probe(prior.sample.samplePath)])
      if (!matchingPacketIdentity(left, right)) return undefined
      packetsPerWindow.push(left.packetCount)
    }
    if (!await checkArtifacts(artifacts)) return undefined
    return { quality: candidate.quality, equivalentQuality: match.candidate.quality, packetsPerWindow }
  }

  return { observeWindow, observeCompleteCandidate }
}
