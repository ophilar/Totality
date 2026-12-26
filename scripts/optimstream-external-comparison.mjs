import path from 'node:path'
import { lstat } from 'node:fs/promises'
import { z } from 'zod'
import { hashOptimStreamSourceIdentity } from '../src/main/services/transcoding/OptimStreamSourceIdentity.mjs'
import { calibrateLocalVmaf } from './optimization-measure-synthetic.mjs'

export const upstreamRevisions = Object.freeze({
  'ab-av1': '20e015021c8995047ae75017c5483b4b930af93d',
  encbench: '9b4f1dc89adecf8d48d9b0d59541ddc0ceb563af',
})

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const artifact = z.strictObject({ path: z.string().min(1), sha256: digest })
const contender = z.strictObject({
  tool: z.enum(['optimstream', 'ab-av1', 'encbench']),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  executable: artifact,
  output: artifact,
  nativeReceipt: artifact,
  reportedSearchWallMs: z.number().positive().optional(),
  reportedEncodeWallMs: z.number().positive().optional(),
})
const manifest = z.strictObject({
  source: artifact,
  contenders: z.array(contender).min(2).max(3),
})

/** Explicit file receipts, not arbitrary command strings or production cache rows.
 * Executable identity records a build; it does not prove which commit built it. */
export function parseExternalComparison(input) {
  const result = manifest.parse(input)
  if (new Set(result.contenders.map(row => row.tool)).size !== result.contenders.length ||
      new Set(result.contenders.map(row => path.resolve(row.output.path))).size !== result.contenders.length)
    throw new Error('Comparison requires distinct tools and output files')
  for (const row of result.contenders) {
    if (row.tool !== 'optimstream' && row.revision !== upstreamRevisions[row.tool])
      throw new Error('External tool revision differs from the pinned comparison')
    if (row.output.sha256 === result.source.sha256)
      throw new Error('A source copy is not a measured competitor encode')
  }
  return result
}

async function verifyArtifact(artifact) {
  if (!path.isAbsolute(artifact.path) || /^[/\\\\]{2}/.test(artifact.path) || !(await lstat(artifact.path)).isFile())
    throw new Error('External comparison requires absolute local regular files')
  const identity = await hashOptimStreamSourceIdentity(artifact.path)
  if (identity.sha256 !== artifact.sha256) throw new Error('External artifact SHA-256 mismatch: ' + artifact.path)
  return identity
}

/** Re-score independently produced outputs against the exact same reference,
 * using the existing completed-output evaluator serially. The external
 * supervisor owns process-tree lifetime and original wall-clock receipts.
 * Native report scores/times are never substituted for common measurements. */
export async function compareExternalOutputs(measurement, modules, input) {
  const data = parseExternalComparison(input)
  const source = await verifyArtifact(data.source)
  const results = []
  for (const row of data.contenders) {
    const executable = await verifyArtifact(row.executable)
    const nativeReceipt = await verifyArtifact(row.nativeReceipt)
    const encoded = await verifyArtifact(row.output)
    const started = performance.now()
    const assessment = await calibrateLocalVmaf(measurement, modules, data.source.path, row.output.path, 0, false, false, 'preserve')
    if (assessment.sourceIdentity.sha256 !== source.sha256 || assessment.encodedIdentity.sha256 !== encoded.sha256)
      throw new Error('External comparison input changed before common evaluation')
    const commonAssessmentWallMs = performance.now() - started
    await verifyArtifact(row.executable)
    await verifyArtifact(row.nativeReceipt)
    results.push({ tool: row.tool, declaredRevision: row.revision, executable, nativeReceipt, encoded,
      reportedSearchWallMs: row.reportedSearchWallMs, reportedEncodeWallMs: row.reportedEncodeWallMs,
      commonAssessmentWallMs, assessment })
  }
  await verifyArtifact(data.source)
  return { evidenceKind: 'external-output-comparison', sourceIdentity: source,
    executionMode: 'externally-supervised', scope: 'common sampled output assessment; upstream search contracts and timing are not normalized',
    independentValidationPerformed: false, runtimePerformanceQualified: false, optimalityCertified: false,
    results }
}
