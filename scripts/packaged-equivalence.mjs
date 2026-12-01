import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron } from 'playwright'
import { spawn, spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const [root] = process.argv.slice(2)
assert.ok(root, 'Packaged app root required')
const exe = path.resolve(root, 'release/win-unpacked/Totality.exe')
const asar = path.resolve(root, 'release/win-unpacked/resources/app.asar')
const installer = path.resolve(root, 'release/Totality-Setup-0.9.0.exe')
console.log('PACKAGE_BYTES', JSON.stringify({ asar: (await stat(asar)).size, installer: (await stat(installer)).size }))
const profile = await mkdtemp(path.join(tmpdir(), 'totality-packaged-'))
const appData = path.join(profile, 'Roaming')
const localData = path.join(profile, 'Local')
await Promise.all([mkdir(appData), mkdir(localData)])
const env = { ...process.env, APPDATA: appData, LOCALAPPDATA: localData, USERPROFILE: profile, ELECTRON_ENABLE_LOGGING: '1', ELECTRON_ENABLE_STACK_DUMPING: '1' }
let app
try {
  // Test the real executable independently before attaching a debugger.
  const processProbe = spawn(exe, ['--enable-logging=stderr'], { cwd: path.dirname(exe), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
  processProbe.stdout.on('data', data => console.log('[Standalone stdout]', String(data)))
  processProbe.stderr.on('data', data => console.error('[Standalone stderr]', String(data)))
  const exited = new Promise((resolve, reject) => {
    processProbe.once('error', reject)
    processProbe.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const earlyExit = await Promise.race([exited, delay(15000, null)])
  if (earlyExit) {
    console.error('STANDALONE_EXIT', JSON.stringify(earlyExit))
    const events = spawnSync('powershell.exe', ['-NoProfile', '-Command', "Get-WinEvent -FilterHashtable @{LogName='Application'; StartTime=(Get-Date).AddMinutes(-3)} -ErrorAction SilentlyContinue | Where-Object { $_.Message -match 'Totality.exe' } | Select-Object -First 8 TimeCreated,Id,ProviderName,Message | Format-List"], { encoding: 'utf8' })
    console.error('WINDOWS_APPLICATION_EVENTS', events.stdout, events.stderr)
    throw new Error('Standalone packaged app exited before debugger attachment')
  }
  console.log('STANDALONE_ALIVE', processProbe.pid)
  const terminated = spawnSync('taskkill.exe', ['/PID', String(processProbe.pid), '/T', '/F'], { encoding: 'utf8' })
  if (terminated.status !== 0) throw new Error('Failed to terminate isolated startup probe: ' + terminated.stderr)
  await exited
  app = await _electron.launch({ executablePath: exe, cwd: path.dirname(exe), env, args: ['--enable-logging=stderr'], timeout: 90000 })
  const appInfo = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, userData: app.getPath('userData') }))
  assert.equal(appInfo.packaged, true)
  assert.ok(path.resolve(appInfo.userData).toLowerCase().startsWith(path.resolve(profile).toLowerCase() + path.sep), 'Application must use disposable profile')
  await app.firstWindow({ timeout: 30000 })
  const page = app.windows().find(w => /app\.asar\/dist\/index\.html(?:$|[?#])/.test(w.url()))
  assert.ok(page, 'Packaged application window not found: ' + app.windows().map(w => w.url()).join(', '))
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  await page.waitForFunction(() => typeof window.electronAPI?.taskQueueGetState === 'function', null, { timeout: 30000 })
  const results = await page.evaluate(async () => {
    const api = window.electronAPI
    const [items, queue, web] = await Promise.all([api.getMediaItems(), api.taskQueueGetState(), api.webAccessGetStatus()])
    return { items: Array.isArray(items), queue: Array.isArray(queue.queue), web: !!web, document: document.body.innerText.length > 0 }
  })
  assert.deepEqual(results, { items: true, queue: true, web: true, document: true })
  assert.deepEqual(errors, [])
  console.log('PACKAGED_SMOKE_PASS', JSON.stringify(results))
} finally {
  if (app) await app.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}
