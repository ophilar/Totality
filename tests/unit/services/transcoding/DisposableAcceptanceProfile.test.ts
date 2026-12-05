import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { configureDisposableAcceptance } from '@main/services/transcoding/DisposableAcceptanceProfile'
import { EncoderCapabilityService } from '@main/services/transcoding/EncoderCapabilityService'
import { GpuDetector } from '@main/services/utils/GpuDetector'

describe('disposable Electron acceptance confinement', () => {
  let root: string | undefined
  const makeApp = (isPackaged = false) => {
    const paths = new Map<string, string>()
    return { isPackaged, getPath: vi.fn((name: string) => paths.get(name) ?? ''),
      setPath: vi.fn((name: string, value: string) => { paths.set(name, value) }),
      disableHardwareAcceleration: vi.fn() }
  }
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('sets and verifies both canonical Electron paths and disables acceleration', async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'safe-operation-')))
    const profile = path.join(root, 'profile', 'electron')
    await mkdir(profile, { recursive: true })
    const app = makeApp()
    expect(configureDisposableAcceptance(app, root)).toBe(true)
    expect(app.setPath.mock.calls).toEqual([['userData', profile], ['sessionData', profile]])
    expect(app.disableHardwareAcceleration).toHaveBeenCalledTimes(1)
  })

  it('refuses packaged, missing, noncanonical and overridden profiles', async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'safe-operation-')))
    const app = makeApp()
    expect(() => configureDisposableAcceptance(makeApp(true), root)).toThrow('unpackaged')
    expect(() => configureDisposableAcceptance(app, 'unlikely-relative')).toThrow('canonical')
    expect(() => configureDisposableAcceptance(app, root)).toThrow()
    expect(app.setPath).not.toHaveBeenCalled()
    await mkdir(path.join(root, 'profile', 'electron'), { recursive: true })
    app.getPath.mockReturnValue(path.dirname(root))
    expect(() => configureDisposableAcceptance(app, root)).toThrow('canonical')
    expect(app.disableHardwareAcceleration).not.toHaveBeenCalled()
  })

  it('explicit CPU-only capabilities never call GPU discovery even on refresh', async () => {
    const detect = vi.spyOn(GpuDetector, 'detectGpus').mockRejectedValue(new Error('GPU path must not be used'))
    const service = new EncoderCapabilityService({
      softwareOnly: true, isFFmpegAvailable: async () => false, getFFmpegPath: () => null,
    })
    await expect(service.getCapabilities({ refresh: true })).resolves.toMatchObject({ gpus: [] })
    expect(detect).not.toHaveBeenCalled()
  })
})
