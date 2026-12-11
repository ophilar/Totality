import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { hasMediaInfrastructureFailure, isMediaDecodeFailure, MediaProcessExitError, OptimStreamTerminationError, runOptimStreamMediaProcess } from '@main/services/transcoding/OptimStreamMediaProcess'

const node = (script: string, args: string[] = [], signal?: AbortSignal) =>
  runOptimStreamMediaProcess(process.execPath, ['-e', script, ...args], signal)

it('separates successful stdout from stderr and retains a failed child’s exit code and diagnostics', async () => {
  await expect(node('console.log("evidence"); console.error("diagnostic")'))
    .resolves.toEqual({ stdout: 'evidence\n', stderr: 'diagnostic\n' })
  await expect(node('console.error("cannot decode"); process.exitCode = 3'))
    .rejects.toMatchObject({ code: 3, stderr: 'cannot decode\n',
      invocation: { binary: process.execPath, args: ['-e', 'console.error("cannot decode"); process.exitCode = 3'], wallMs: expect.any(Number) } })
})

it('enforces one diagnostics budget across both pipes by stopping the real child', async () => {
  await expect(node('process.stdout.write("x".repeat(3 * 1024 * 1024)); process.stderr.write("y".repeat(2 * 1024 * 1024)); setInterval(() => {}, 1000)', [], AbortSignal.timeout(3000)))
    .rejects.toThrow('diagnostics exceeded 4 MiB')
})

it('honors cancellation, reaps an actual child that ignores SIGTERM, and does not launch on an already expired deadline', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'os-stop-'))
  const ready = path.join(directory, 'ready')
  const request = new AbortController()
  const hardStop = AbortSignal.timeout(3000)
  const signal = AbortSignal.any([request.signal, hardStop])
  let didReject = false
  const failed = node(
    'process.on("SIGTERM", () => {}); const fs = require("node:fs"); const file = process.argv[1]; fs.writeFileSync(file + ".tmp", String(process.pid)); fs.renameSync(file + ".tmp", file); setInterval(() => {}, 1000)',
    [ready], signal,
  ).catch((error: unknown) => { didReject = true; return error })
  try {
    let pid: number
    for (;;) {
      hardStop.throwIfAborted()
      try {
        pid = Number(await readFile(ready, 'utf8'))
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid child readiness PID')
        break
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        await delay(10, undefined, { signal: hardStop })
      }
    }
    const reason = new DOMException('probe deadline expired', 'TimeoutError')
    request.abort(reason)
    expect(await failed).toBe(reason)
    expect(didReject).toBe(true)
    for (let attempts = 0; attempts < 100; attempts++) {
      try { process.kill(pid, 0) } catch (error) {
        expect(error).toMatchObject({ code: 'ESRCH' })
        break
      }
      await delay(10)
      if (attempts === 99) throw new Error(`child process ${pid} was not reaped`)
    }
    const expired = AbortSignal.abort(reason)
    expect(() => node('process.exit(99)', [], expired)).toThrow(reason)
  } finally {
    request.abort()
    await failed
    await rm(directory, { recursive: true })
  }
})

it('stops a real child emitting diagnostics when its progress does not advance', async () => {
  await expect(runOptimStreamMediaProcess(process.execPath, [
    '-e', 'setInterval(() => { console.error("still here"); console.log("progress=continue") }, 40)',
  ], AbortSignal.timeout(3000), undefined, {
    inactivityTimeoutMs: 450,
    stderrTailBytes: 1024,
    onStdout() {},
  })).rejects.toThrow('stopped advancing')
})

it('only treats evidenced media corruption as a decode rejection', () => {
  expect(isMediaDecodeFailure(new MediaProcessExitError(1, null, '', 'Error while decoding stream: Invalid data found'))).toBe(true)
  expect(isMediaDecodeFailure(new MediaProcessExitError(1, null, '', 'Error while decoding stream: out of memory'))).toBe(false)
  expect(isMediaDecodeFailure(new MediaProcessExitError(null, 'SIGKILL', '', 'Invalid data found'))).toBe(false)
  expect(isMediaDecodeFailure(new OptimStreamTerminationError('invalid frame'))).toBe(false)
})


it.skipIf(process.platform === 'win32')('supervises a real launcher and descendant in one Unix process group', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'os-group-stop-'))
  const ready = path.join(directory, 'ready')
  const request = new AbortController()
  const deadline = AbortSignal.timeout(3000)
  const signal = AbortSignal.any([request.signal, deadline])
  const script = 'const { spawn } = require("node:child_process"); const fs = require("node:fs"); ' +
    'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]); ' +
    'process.on("SIGTERM", () => {}); child.on("exit", () => process.exit(0)); ' +
    'fs.writeFileSync(process.argv[1] + ".tmp", JSON.stringify([process.pid, child.pid])); fs.renameSync(process.argv[1] + ".tmp", process.argv[1]);'
  const result = runOptimStreamMediaProcess(process.execPath, ['-e', script, ready], signal, undefined,
    { processGroup: true }).catch((error: unknown) => error)
  try {
    let pids: number[]
    for (;;) {
      deadline.throwIfAborted()
      try { pids = JSON.parse(await readFile(ready, 'utf8')); break }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        await delay(10, undefined, { signal: deadline })
      }
    }
    const reason = new DOMException('external benchmark cancelled', 'AbortError')
    request.abort(reason)
    expect(await result).toBe(reason)
    expect(() => process.kill(-pids[0], 0)).toThrow()
    expect(() => process.kill(pids[1], 0)).toThrow()
    await expect(runOptimStreamMediaProcess(process.execPath, ['-e', 'console.log("ready")'], undefined, undefined,
      { processGroup: true })).resolves.toEqual({ stdout: 'ready\n', stderr: '' })
  } finally {
    request.abort()
    await result
    await rm(directory, { recursive: true })
  }
})

it.skipIf(process.platform !== 'win32')('rejects Unix process-group execution on Windows before spawning', () => {
  expect(() => runOptimStreamMediaProcess(process.execPath, ['-e', 'process.exit(99)'], undefined, undefined,
    { processGroup: true })).toThrow('Windows Job Object qualification is pending')
})

it('retains infrastructure failure precedence for actual failed child diagnostics', async () => {
  for (const diagnostic of ['No space left on device', 'Disk quota exceeded', 'Permission denied',
    'Input/output error', 'Failed to allocate memory', 'Out of memory']) {
    const failure = await node('console.error(process.argv[1]); process.exitCode = 1',
      ['Error while decoding stream: ' + diagnostic]).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(MediaProcessExitError)
    expect(hasMediaInfrastructureFailure((failure as MediaProcessExitError).stderr)).toBe(true)
    expect(isMediaDecodeFailure(failure)).toBe(false)
  }
  expect(hasMediaInfrastructureFailure('Error setting option: unsupported preset')).toBe(false)
})
