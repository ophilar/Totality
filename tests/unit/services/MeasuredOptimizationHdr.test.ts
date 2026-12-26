import { mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { HDR_VMAF_MODEL_VERSION, MeasuredOptimizationService, type MeasurementProcessRunner } from '@main/services/MeasuredOptimizationService'

function showinfo(transfer = 'smpte2084') {
  return [
    'showinfo config in time_base: 1/1000',
    'showinfo n: 0 pts: 0 pts_time:0 fmt:yuv420p10le s:320x180 duration_time:0.500',
    'showinfo n: 1 pts: 500 pts_time:0.500 fmt:yuv420p10le s:320x180 duration_time:0.500',
    'showinfo color_range:tv color_space:bt2020nc color_primaries:bt2020 color_trc:' + transfer,
  ].join('\n')
}

describe('native HDR VMAF diagnostic contract', () => {
  it('counts both paired frames and reports the model-owned HDR CAMBI without accepting an encode', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ttl-hdrvmaf-'))
    const log = path.join(directory, HDR_VMAF_MODEL_VERSION + '.json')
    let filter = ''
    const runner: MeasurementProcessRunner = {
      async run(_binary, args, _signal, cwd) {
        if (args.includes('-vf')) return showinfo()
        filter = args[args.indexOf('-filter_complex') + 1]
        const cambi = 'cambi_ceot_pq_hrs_1080_cmxv_17_vlt_0.06'
        expect(cwd).toBe(directory)
        expect(filter).toContain('log_path=' + "'" + path.basename(log) + "'")
        expect(args.filter((_, index) => args[index - 1] === '-i').every(file => path.isAbsolute(file))).toBe(true)
        await writeFile(path.join(cwd!, path.basename(log)), JSON.stringify({
          pooled_metrics: { vmaf: { mean: 98 }, [cambi]: { mean: 1.25 } },
          frames: [{ metrics: { vmaf: 97, [cambi]: 1 } }, { metrics: { vmaf: 99, [cambi]: 1.5 } }],
        }))
        return ''
      },
    }
    try {
      const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, runner)
      const result = await service.measureHdrVmaf('ffmpeg', path.resolve('reference.mkv'), path.resolve('sample.mkv'), directory, 0)
      expect(result).toMatchObject({ model: HDR_VMAF_MODEL_VERSION, frames: 2, vmafMean: 98, vmafP5: 97, cambiMean: 1.25, acceptanceEvaluated: false })
      expect(filter).toContain('libvmaf=model=version=' + HDR_VMAF_MODEL_VERSION)
      expect(filter).not.toContain('feature=name=cambi')
      await expect(readFile(log)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rmdir(directory)
    }
  })

  it('uses the native denoised HDR reference for read-only grain reduction assessment', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ttl-hdr-grain-'))
    const graphs: string[] = []
    const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, {
      async run(_binary, args, _signal, cwd) {
        if (args.includes('-filters')) return ' T.. vaguedenoiser V->V'
        if (args.includes('-vf')) {
          graphs.push(args[args.indexOf('-vf') + 1])
          return showinfo()
        }
        graphs.push(args[args.indexOf('-filter_complex') + 1])
        await writeFile(path.join(cwd!, HDR_VMAF_MODEL_VERSION + '.json'), JSON.stringify({
          pooled_metrics: { vmaf: { mean: 98 }, cambi_hdr: { mean: 1 } },
          frames: [{ metrics: { vmaf: 97, cambi_hdr: 1 } }, { metrics: { vmaf: 99, cambi_hdr: 1 } }],
        }))
        return ''
      },
    })
    try {
      const result = await service.measureHdrVmaf('ffmpeg', path.resolve('reference.mkv'), path.resolve('sample.mkv'), directory, 0, undefined, true)
      expect(result).toMatchObject({ model: HDR_VMAF_MODEL_VERSION, grainPolicy: 'remove', acceptanceEvaluated: false })
      expect(graphs[2]).toContain('vaguedenoiser=threshold=4:method=soft:nsteps=4')
      expect(graphs[3]).toContain('vaguedenoiser=threshold=4:method=soft:nsteps=4')
      expect(graphs[3]).toContain('libvmaf=model=version=' + HDR_VMAF_MODEL_VERSION)
    } finally { await rm(directory, { recursive: true, force: true }) }
  })

  it.runIf(process.platform === 'win32')('keeps native metric output below MAX_PATH and preserves deep-path evidence', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ttl-deep-metric-'))
    const directory = path.join(root, 'a'.repeat(110), 'b'.repeat(125))
    const deepLog = path.join(directory, HDR_VMAF_MODEL_VERSION + '.json')
    const feature = 'cambi_ceot_pq_hrs_1080_cmxv_17_vlt_0.06'
    let privateDirectory: string | undefined
    try {
      await mkdir(directory, { recursive: true })
      expect(deepLog.length).toBeGreaterThanOrEqual(260)
      const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, {
        async run(_binary, args, _signal, cwd) {
          if (args.includes('-vf')) return showinfo()
          privateDirectory = cwd
          expect(cwd).not.toBe(directory)
          const shortPath = path.join(cwd!, 'score.json')
          expect(shortPath.length).toBeLessThan(260)
          expect(args[args.indexOf('-filter_complex') + 1]).toContain("log_path='score.json'")
          await writeFile(shortPath, JSON.stringify({
            pooled_metrics: { vmaf: { mean: 98 }, [feature]: { mean: 1.25 } },
            frames: [{ metrics: { vmaf: 97, [feature]: 1 } }, { metrics: { vmaf: 99, [feature]: 1.5 } }],
          }))
          return ''
        },
      })
      await expect(service.measureHdrVmaf('ffmpeg', path.resolve('reference.mkv'), path.resolve('sample.mkv'), directory, 0))
        .resolves.toMatchObject({ frames: 2, vmafMean: 98 })
      expect(privateDirectory).toBeDefined()
      await expect(stat(privateDirectory!)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(deepLog)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses unsupported transfer before attempting a score', async () => {
    const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, {
      async run(_binary, args) {
        expect(args).toContain('-vf')
        return showinfo('arib-std-b67')
      },
    })
    await expect(service.measureHdrVmaf('ffmpeg', path.resolve('reference.mkv'), path.resolve('sample.mkv'), os.tmpdir(), 0))
      .rejects.toThrow('fully tagged HDR10')
  })

  it('reports a build that drops required frame tags, instead of scoring as SDR', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ttl-hdrvmaf-'))
    try {
      const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, {
        async run(_binary, args) {
          if (args.includes('-vf')) return showinfo()
          throw new Error('the model requires source colorimetry, but reference picture has unspecified')
        },
      })
      await expect(service.measureHdrVmaf('ffmpeg', path.resolve('reference.mkv'), path.resolve('sample.mkv'), directory, 0))
        .rejects.toThrow('no SDR fallback')
    } finally {
      await rmdir(directory)
    }
  })
})


it('does not choose native HDR from the first frame when later decoded frames change transfer', async () => {
  const output = [
    'showinfo config in time_base: 1/1000',
    'showinfo n: 0 pts: 0 pts_time:0 fmt:yuv420p10le s:320x180 duration_time:0.500',
    'showinfo color_range:tv color_space:bt2020nc color_primaries:bt2020 color_trc:smpte2084',
    'showinfo n: 1 pts: 500 pts_time:0.500 fmt:yuv420p10le s:320x180 duration_time:0.500',
    'showinfo color_range:tv color_space:bt2020nc color_primaries:bt2020 color_trc:arib-std-b67',
  ].join('\n')
  const service = new MeasuredOptimizationService({ getFFmpegPath: () => 'ffmpeg' }, {
    async run(_binary, args) {
      if (!args.includes('-vf')) throw new Error('Metric was incorrectly started')
      return output
    },
  })
  await expect(service.measureHdrVmaf('ffmpeg', path.resolve('reference.mkv'), path.resolve('sample.mkv'), os.tmpdir(), 0))
    .rejects.toThrow('decoded colorimetry changes')
})