import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { reserveTranscodeOutput } from '@main/services/transcoding/reserveTranscodeOutput'

vi.mock('node:crypto', async importOriginal => ({
  ...await importOriginal<typeof import('node:crypto')>(),
  randomUUID: vi.fn(),
}))

describe('transcode scratch reservation', () => {
  let directory: string
  beforeEach(async () => {
    vi.mocked(randomUUID).mockReset()
    directory = await mkdtemp(path.join(os.tmpdir(), 'totality-output-reservation-'))
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('isolates simultaneous jobs sharing a directory and container, even at the same time', async () => {
    vi.mocked(randomUUID)
      .mockReturnValueOnce('00000000-0000-4000-8000-000000000001')
      .mockReturnValueOnce('00000000-0000-4000-8000-000000000002')
    const [first, second] = await Promise.all([
      reserveTranscodeOutput(directory, '.mkv'),
      reserveTranscodeOutput(directory, '.mkv'),
    ])
    expect(first).not.toBe(second)
    expect(path.extname(second)).toBe('.mkv')
    await writeFile(first, 'first encode')
    await writeFile(second, 'second encode')
    await rm(first)
    await expect(readFile(second, 'utf8')).resolves.toBe('second encode')
  })

  it('fails closed on a scratch collision without truncating the other owner’s bytes', async () => {
    vi.mocked(randomUUID).mockReturnValue('00000000-0000-4000-8000-000000000001')
    const owned = await reserveTranscodeOutput(directory, '.mp4')
    await writeFile(owned, 'unrelated encode')
    await expect(reserveTranscodeOutput(directory, '.mp4')).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(readFile(owned, 'utf8')).resolves.toBe('unrelated encode')
  })
})
