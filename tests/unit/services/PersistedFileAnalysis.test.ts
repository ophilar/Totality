import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FileAnalysisResult } from '@main/services/MediaFileAnalyzer'
import { fileIdentity } from '@main/services/utils/FileIdentity'
import { validatePersistedFileAnalysis } from '@main/services/utils/PersistedFileAnalysis'

describe('persisted file analysis evidence', () => {
  it('requires a successful analysis, matching path and complete unchanged identity', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'totality-persisted-analysis-'))
    try {
      const file = join(directory, 'source.mkv')
      await writeFile(file, 'original')
      const current = fileIdentity(await stat(file))
      const analysis: FileAnalysisResult = {
        success: true, filePath: file, audioTracks: [], subtitleTracks: [],
        fileSizeBytes: current.size, fileAnalysisFingerprint: current,
      }
      expect(await validatePersistedFileAnalysis(analysis, file, current)).toBeNull()
      expect(await validatePersistedFileAnalysis(analysis, file)).toBeNull()
      expect(await validatePersistedFileAnalysis({ ...analysis, success: false }, file, current)).toBe('persisted analysis was unsuccessful')
      expect(await validatePersistedFileAnalysis({ ...analysis, filePath: join(directory, 'other.mkv') }, file, current)).toBe('source path changed since analysis')
      expect(await validatePersistedFileAnalysis({ ...analysis, fileAnalysisFingerprint: undefined }, file, current)).toBe('persisted analysis has no source fingerprint')
      expect(await validatePersistedFileAnalysis({ ...analysis, fileAnalysisFingerprint: { size: current.size, mtimeMs: current.mtimeMs } }, file, current)).toBe('source identity changed since analysis')
      await writeFile(file, 'replacement with different length')
      expect(await validatePersistedFileAnalysis(analysis, file)).toBe('source identity changed since analysis')
      await rm(file)
      expect(await validatePersistedFileAnalysis(analysis, file)).toMatch(/^source could not be read:/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
