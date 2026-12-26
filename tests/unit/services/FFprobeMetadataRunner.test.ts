import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('child_process', () => ({ spawn: spawnMock }))
import { FFPROBE_METADATA_TIMEOUT_MS, probeFileMetadata } from '../../../src/main/services/utils/ffprobeMetadataRunner'

function processFixture() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(() => true),
  })
  spawnMock.mockReturnValue(child)
  return child
}
describe('shared FFprobe metadata runner', () => {
  beforeEach(() => { vi.useFakeTimers(); spawnMock.mockReset() })
  afterEach(() => vi.useRealTimers())
  it('uses the same metadata arguments and parses the result', async () => {
    const child = processFixture()
    const result = probeFileMetadata('ffprobe', 'movie.mkv')
    expect(spawnMock).toHaveBeenCalledWith('ffprobe', ['-v','quiet','-print_format','json','-show_format','-show_streams','movie.mkv'], expect.objectContaining({ killSignal: 'SIGKILL' }))
    child.stdout.emit('data', Buffer.from(JSON.stringify({ streams: [], format: { size: '100', duration: '2' } })))
    child.emit('close', 0, null)
    await expect(result).resolves.toMatchObject({ success: true, filePath: 'movie.mkv', audioTracks: [], subtitleTracks: [] })
    expect(vi.getTimerCount()).toBe(0)
  })
  it('terminates a hung probe and reports its timeout', async () => {
    const child = processFixture()
    const result = probeFileMetadata('ffprobe', 'movie.mkv')
    const assertion = expect(result).rejects.toThrow('FFprobe timed out')
    await vi.advanceTimersByTimeAsync(FFPROBE_METADATA_TIMEOUT_MS)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    child.emit('close', null, 'SIGKILL')
    await assertion
  })
  it('preserves cancellation and process failures', async () => {
    const child = processFixture()
    const controller = new AbortController()
    const result = probeFileMetadata('ffprobe', 'movie.mkv', { signal: controller.signal })
    const assertion = expect(result).rejects.toThrow('aborted')
    expect(spawnMock).toHaveBeenCalledWith('ffprobe', expect.any(Array), expect.objectContaining({ signal: controller.signal }))
    child.emit('error', new Error('aborted'))
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })
  it('rejects malformed metadata rather than returning partial success', async () => {
    const child = processFixture()
    const result = probeFileMetadata('ffprobe', 'movie.mkv')
    const assertion = expect(result).rejects.toThrow('Failed to parse FFprobe output')
    child.stdout.emit('data', Buffer.from('invalid JSON'))
    child.emit('close', 0, null)
    await assertion
  })
})
