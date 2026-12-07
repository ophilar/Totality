/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSpawn = vi.hoisted(() => vi.fn())

vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: mockSpawn,
}))
vi.mock('crypto', () => ({
  default: { createHash: vi.fn() },
  createHash: vi.fn(),
}))
vi.mock('fs', () => ({
  default: { existsSync: vi.fn(() => false), statSync: vi.fn() },
  existsSync: vi.fn(() => false),
  statSync: vi.fn(),
  readFileSync: vi.fn(),
  createWriteStream: vi.fn(),
  mkdirSync: vi.fn(),
}))
vi.mock('node:path', () => ({
  default: { join: (...args: string[]) => args.join('/'), dirname: (p: string) => p },
  join: (...args: string[]) => args.join('/'),
  dirname: (p: string) => p,
}))
vi.mock('http', () => ({ default: { get: vi.fn() }, get: vi.fn() }))
vi.mock('https', () => ({ default: { get: vi.fn() }, get: vi.fn() }))
vi.mock('adm-zip', () => ({
  default: vi.fn().mockImplementation(() => ({
    extractAllTo: vi.fn(),
  })),
}))
vi.mock('stream/promises', () => ({
  pipeline: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/appdata') },
}))

import { MediaFileAnalyzer } from '@main/services/MediaFileAnalyzer'

function createMockProcess(stdout: string, exitCode = 0) {
  const proc = {
    stdout: {
      on: vi.fn((event: string, cb: (data: Buffer) => void) => {
        if (event === 'data') cb(Buffer.from(stdout))
      }),
    },
    stderr: {
      on: vi.fn(),
    },
    on: vi.fn((event: string, cb: (code: number) => void) => {
      if (event === 'close') setTimeout(() => cb(exitCode), 0)
    }),
    kill: vi.fn(),
  }
  return proc
}

describe('MediaFileAnalyzer', () => {
  let analyzer: MediaFileAnalyzer

  beforeEach(() => {
    vi.clearAllMocks()
    analyzer = new MediaFileAnalyzer()
  })

  describe('getFFprobePath', () => {
    it('returns null initially', () => {
      expect(analyzer.getFFprobePath()).toBeNull()
    })
  })

  describe('isFFmpegAvailable', () => {
    it('detects FFmpeg on PATH before FFprobe has been resolved', async () => {
      mockSpawn.mockImplementation((executable: string) => {
        if (executable === 'ffmpeg') return createMockProcess('ffmpeg version 7.0', 0)
        const proc = createMockProcess('', 1)
        proc.on = vi.fn((event: string, callback: (error: Error) => void) => {
          if (event === 'error') setTimeout(() => callback(new Error('ENOENT')), 0)
        })
        return proc
      })

      await expect(analyzer.isFFmpegAvailable()).resolves.toBe(true)
      expect(mockSpawn).toHaveBeenCalledWith('ffmpeg', ['-version'], expect.objectContaining({ timeout: 5000 }))
    })
  })

  describe('isAvailable', () => {
    it('checks the WinGet Links install path on Windows', () => {
      if (process.platform !== 'win32') return
      const previousLocalAppData = process.env.LOCALAPPDATA
      process.env.LOCALAPPDATA = 'C:/Users/test/AppData/Local'
      try {
        const paths = (analyzer as any).getPossibleFFprobePaths() as string[]
        expect(paths).toContain('C:/Users/test/AppData/Local/Microsoft/WinGet/Links/ffprobe.exe')
      } finally {
        if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA
        else process.env.LOCALAPPDATA = previousLocalAppData
      }
    })

    it('returns false when no ffprobe found', async () => {
      mockSpawn.mockImplementation(() => {
        const proc = createMockProcess('', 1)
        proc.on = vi.fn((event: string, cb: any) => {
          if (event === 'error') setTimeout(() => cb(new Error('ENOENT')), 0)
        })
        return proc
      })
      const available = await analyzer.isAvailable()
      expect(available).toBe(false)
    })
  })

  describe('analyzeFile', () => {
    it('returns success false when file not found', async () => {
      ;(analyzer as any).ffprobePath = 'ffprobe'
      ;(analyzer as any).ffprobeChecked = true

      const result = await analyzer.analyzeFile('nonexistent.mkv')
      expect(result.success).toBe(false)
      expect(result.error).toContain('File not found')
    })

    it('returns success false when ffprobe unavailable', async () => {
      // ffprobeChecked = false, isAvailable will try paths and fail
      mockSpawn.mockImplementation(() => {
        const proc = createMockProcess('', 1)
        proc.on = vi.fn((event: string, cb: any) => {
          if (event === 'error') setTimeout(() => cb(new Error('ENOENT')), 0)
        })
        return proc
      })

      const result = await analyzer.analyzeFile('test.mkv')
      expect(result.success).toBe(false)
      expect(result.error).toContain('FFprobe is not installed')
    })
  })

  describe('analyzeCompleteFile', () => {
    it('skips packet analysis when only metadata is requested', async () => {
      vi.spyOn(analyzer, 'analyzeFile').mockResolvedValue({
        success: true,
        filePath: 'test.mkv',
        audioTracks: [],
        subtitleTracks: [],
      })
      const measurePacketMetrics = vi.spyOn(analyzer, 'measurePacketMetrics')

      const result = await analyzer.analyzeCompleteFile('test.mkv', { includePacketMetrics: false })

      expect(result.success).toBe(true)
      expect(measurePacketMetrics).not.toHaveBeenCalled()
    })

    it('uses measured packet spans and each stream time base without borrowing container duration', async () => {
      vi.spyOn(analyzer, 'analyzeFile').mockResolvedValue({
        success: true,
        filePath: 'test.mkv',
        durationMs: 5000,
        video: { index: 0, codec: 'h264', width: 640, height: 360, timestampPrecisionMs: 1 },
        audioTracks: [
          { index: 1, codec: 'aac', channels: 2, isDefault: true, hasObjectAudio: false, timestampPrecisionMs: 1000 / 48000 },
          { index: 2, codec: 'aac', channels: 2, isDefault: false, hasObjectAudio: false, timestampPrecisionMs: 1 },
        ],
        subtitleTracks: [],
      })
      vi.spyOn(analyzer, 'measurePacketMetrics').mockResolvedValue({ streamBytes: { 0: 100, 1: 100 }, streamDurationTicks: { 0: 4000, 1: 192000 } })
      const result = await analyzer.analyzeCompleteFile('test.mkv')
      expect(result.video?.durationMs).toBe(4000)
      expect(result.audioTracks[0].durationMs).toBeCloseTo(4000)
      expect(result.audioTracks[1].durationMs).toBeUndefined()
    })

    it('returns packet-analysis failures instead of a successful partial analysis', async () => {
      vi.spyOn(analyzer, 'analyzeFile').mockResolvedValue({
        success: true,
        filePath: 'test.mkv',
        audioTracks: [],
        subtitleTracks: [],
      })
      vi.spyOn(analyzer, 'measurePacketMetrics').mockRejectedValue(new Error('FFprobe packet analysis failed'))

      await expect(analyzer.analyzeCompleteFile('test.mkv')).resolves.toMatchObject({
        success: false,
        error: 'Packet analysis failed: FFprobe packet analysis failed',
      })
    })
  })
})
