/**
 * Real-app comparison harness. Run from the candidate checkout; Playwright and Sharp
 * are installed by the visual-regression workflow, not the application runtime.
 */
import { mkdir, mkdtemp, readFile, writeFile, copyFile, rename, rm, stat, realpath } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { existsSync, createReadStream } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { randomInt, randomUUID, createHash } from 'node:crypto'
import sharp from 'sharp'

const { _electron: electron, chromium } = createRequire(import.meta.url)('playwright')
const [command, ...args] = process.argv.slice(2)
const viewportSizes = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 820, height: 1180 },
  mobile: { width: 390, height: 844 },
}
const screens = ['dashboard', 'movies', 'tv', 'music', 'wishlist', 'settings', 'movie-search']
const port = 9470

function requireArgs(min, max = min) {
  if (args.length < min || args.length > max) throw new Error('Expected ' + (min === max ? min : min + '–' + max) + ' arguments for ' + command)
}
function fail(commandName, result) {
  if (result.status !== 0) throw new Error(commandName + ': ' + (result.stderr?.toString() || result.error?.message || 'failed'))
}
function createMovie(location, duration = 4) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=' + (duration > 4 ? 1 : 24), '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(duration), '-c:v', 'mpeg4', '-q:v', '4', '-c:a', 'aac', '-b:a', '32k', '-shortest', location], { encoding: 'utf8' })
  fail('ffmpeg movie fixture', result)
}
async function generateMedia(root) {
  const folders = [
    path.join(root, 'Movies'),
    path.join(root, 'TV Shows', 'Regression Orbit', 'Season 01'),
    path.join(root, 'Music', 'Regression Ensemble', 'Regression Album'),
  ]
  for (const folder of folders) await mkdir(folder, { recursive: true })
  // The production movie scanner excludes videos shorter than 45 minutes.
  // Use a real feature-length fixture at low frame rate to keep CI affordable.
  createMovie(path.join(folders[0], 'Regression Atlas (2024).mp4'), 46 * 60)
  createMovie(path.join(folders[1], 'Regression Orbit - S01E01.mkv'))
  const music = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=44100', '-t', '4',
    '-metadata', 'artist=Regression Ensemble', '-metadata', 'album=Regression Album',
    '-metadata', 'title=Regression Theme', '-c:a', 'libmp3lame', '-q:a', '3',
    path.join(folders[2], '01 - Regression Theme.mp3')], { encoding: 'utf8' })
  fail('ffmpeg music fixture', music)
}
// IPC reads must be awaited in the Node harness; an async browser predicate
// can resolve the wait prematurely and a second snapshot can race task state.
async function waitForQueueState(page, select, { timeout, polling = 500, description }) {
  const deadline = performance.now() + timeout
  let state
  do {
    state = await page.evaluate(() => window.electronAPI.taskQueueGetState())
    const result = select(state)
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, polling))
  } while (performance.now() < deadline)
  throw new Error(description + ': ' + JSON.stringify(state))
}

async function waitForTask(page, taskId, timeout) {
  assert.equal(typeof taskId, 'string', 'Expected canonical task ID')
  assert.ok(taskId, 'Expected nonempty task ID')
  return waitForQueueState(page, state => state.completedTasks.find(task => task.id === taskId),
    { timeout, description: 'Missing terminal task ' + taskId })
}

async function waitForScans(page, taskIds) {
  await waitForQueueState(page, state => {
    const completed = state.completedTasks.filter(task => taskIds.includes(task.id))
    const failures = completed.filter(task => task.status !== 'completed')
    if (failures.length) throw new Error('Real media scanning failed: ' + JSON.stringify(failures))
    return completed.length === taskIds.length && !state.currentTask && state.queue.length === 0
  }, { timeout: 90_000, polling: 1000, description: 'Real media scans did not finish: ' + JSON.stringify(taskIds) })
}
async function seedViaRealApplication(page, root, tvOnly = false) {
  const libraries = [
    { name: 'Movies', path: path.join(root, 'Movies'), mediaType: 'movies', enabled: true },
    { name: 'TV Shows', path: path.join(root, 'TV Shows'), mediaType: 'tvshows', enabled: true },
    { name: 'Music', path: path.join(root, 'Music'), mediaType: 'music', enabled: true },
  ].filter(library => !tvOnly || library.mediaType === 'tvshows')
  const taskIds = await page.evaluate(async ({ folderPath, libraries }) => {
    const api = window.electronAPI
    const source = await api.localAddSourceWithLibraries({
      folderPath,
      displayName: 'Visual Regression Media',
      libraries,
    })
    const sourceLibraries = await api.sourcesGetLibraries(source.source_id)
    if (sourceLibraries.length !== libraries.length) {
      throw new Error('Expected ' + libraries.length + ' real libraries, got ' + sourceLibraries.length)
    }
    const taskIds = []
    for (const library of sourceLibraries) {
      const submitted = await api.taskQueueAddTask({
        type: library.type === 'music' ? 'music-scan' : 'library-scan',
        label: 'Visual comparison scan ' + library.name,
        sourceId: source.source_id,
        libraryId: library.id,
      })
      if (!submitted.success || !submitted.taskId) throw new Error('Scan admission failed: ' + JSON.stringify(submitted))
      taskIds.push(submitted.taskId)
    }
    return taskIds
  }, { folderPath: root, libraries })
  assert.equal(new Set(taskIds).size, libraries.length, 'Expected one distinct task per fixture library')
  await waitForScans(page, taskIds)
  if (tvOnly) return // The acceptance caller verifies its exact two episode paths.
  const evidence = await page.evaluate(async () => ({
    items: await window.electronAPI.getMediaItems({ type: 'movie' }),
    search: await window.electronAPI.mediaSearch('Regression Atlas'),
  }))
  assert.ok(evidence.items.some(item => item.title?.includes('Regression Atlas')), 'Fixture movie was not indexed')
  assert.ok(evidence.search.movies.some(item => item.title?.includes('Regression Atlas')), 'Desktop IPC search did not find fixture movie')
}
async function startApplication(appRoot, profile, disposableRoot) {
  const appRequire = createRequire(path.join(appRoot, 'package.json'))
  const executablePath = appRequire('electron')
  const env = { ...process.env }
  // Never inherit the opt-in or look up user profile FFmpeg/cache paths in a run.
  delete env.TOTALITY_R6_DISPOSABLE_ROOT
  delete env.TOTALITY_USER_DATA_DIR
  const electronProfile = disposableRoot ? path.join(profile, 'electron') : undefined
  if (disposableRoot) {
    const bundle = await readFile(path.join(appRoot, 'dist-electron', 'main', 'index.cjs'), 'utf8')
    if (!bundle.includes('TOTALITY_R6_DISPOSABLE_ROOT')) throw new Error('Build the disposable-profile-aware main bundle before launching')
    env.TOTALITY_R6_DISPOSABLE_ROOT = disposableRoot
    env.APPDATA = path.join(profile, 'roaming')
    env.LOCALAPPDATA = path.join(profile, 'local')
    env.USERPROFILE = path.join(profile, 'home')
    env.TMP = env.TEMP = path.join(profile, 'temp')
  }
  const electronApp = await electron.launch({
    executablePath,
    args: ['--no-sandbox', '--disable-gpu', '--enable-logging=stderr', ...(electronProfile ? ['--user-data-dir=' + electronProfile] : []), appRoot],
    cwd: appRoot,
    env: {
      ...env,
      XDG_CONFIG_HOME: path.join(profile, 'xdg'),
      HOME: path.join(profile, 'home'),
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
    timeout: 90_000,
  })
  const diagnostics = []
  const proc = electronApp.process()
  proc.stderr?.on('data', chunk => {
    const message = String(chunk)
    diagnostics.push(message)
    process.stderr.write(message)
  })
  proc.stdout?.on('data', chunk => {
    const message = String(chunk)
    diagnostics.push(message)
    process.stdout.write(message)
  })
  try {
    // DevTools can register a window before the renderer finishes navigating.
    const appUrl = pathToFileURL(path.join(appRoot, 'dist', 'index.html')).href
    const deadline = performance.now() + 20_000
    let page = electronApp.windows().find(window => window.url() === appUrl)
    while (!page && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
      page = electronApp.windows().find(window => window.url() === appUrl)
    }
    if (!page) throw new Error('Application window not found at ' + appUrl + '. Windows: ' + electronApp.windows().map(w => w.url()).join(', '))
    page.on('pageerror', error => console.error('[Electron renderer]', error))
    page.on('console', message => {
      if (message.type() === 'error') console.error('[Electron console]', message.text())
    })
    await page.waitForFunction(() => Boolean(window.electronAPI?.taskQueueGetState), null, { timeout: 15_000 })
    const userData = await electronApp.evaluate(({ app, BrowserWindow }) => {
      BrowserWindow.getAllWindows().forEach(win => win.webContents.closeDevTools())
      return app.getPath('userData')
    })
    return { electronApp, page, userData }
  } catch (error) {
    const windows = electronApp.windows()
    console.error('[Electron startup diagnostics]', JSON.stringify({
      appRoot,
      windows: await Promise.all(windows.map(async page => ({
        url: page.url(),
        title: await page.title().catch(e => String(e)),
        body: await page.locator('body').innerText({ timeout: 2000 }).then(s => s.slice(0, 1000)).catch(e => String(e)),
      }))),
      output: diagnostics.join('').slice(-12000),
    }, null, 2))
    await electronApp.close()
    throw error
  }
}
async function configureWeb(page, pin, version) {
  // The frozen upstream 0.4.4 reference exposes the historical IPC contract.
  // All current builds must use the canonical boolean running-state operation.
  const historical = version === '0.4.4'
  await page.evaluate(async ({ port, pin, historical }) => {
    const api = window.electronAPI
    await api.setSetting('web_access_https', 'false')
    await api.setSetting('web_access_port', String(port))
    await api.setSetting('web_access_pin', pin)
    await api.setSetting('web_access_enabled', 'true')
    const status = historical ? await api.webAccessStart() : await api.webAccessSetRunning(true)
    if (status.success === false) throw new Error(status.message || 'Web server failed')
  }, { port, pin, historical })
}
async function navigate(page, screen, viewport) {
  const tabs = {
    dashboard: 'Dashboard',
    movies: 'Movies',
    tv: 'TV Shows',
    music: 'Music',
    'movie-search': 'Movies',
  }
  if (tabs[screen]) {
    if (screen === 'dashboard' && viewport === 'mobile') return false
    const tab = page.getByRole('tablist', { name: 'Navigation' }).getByRole('tab', { name: tabs[screen], exact: true })
    // Semantic keyboard navigation remains usable when 0.4.4's tablet header
    // overlaps the tab's pointer target. Pointer obstruction is reported below.
    await tab.focus()
    await tab.press('Enter')
  } else if (screen === 'wishlist') {
    if (viewport === 'mobile') {
      await page.getByRole('tablist', { name: 'Navigation' }).getByRole('tab', { name: 'Wishlist' }).click()
    } else {
      const wishlist = page.getByRole('button', { name: 'Toggle wishlist panel' })
      await wishlist.focus()
      await wishlist.press('Enter')
    }
  } else if (screen === 'settings') {
    if (viewport === 'mobile') return false
    const settings = page.getByRole('banner', { name: 'Main navigation' }).getByRole('button', { name: 'Open settings' })
    await settings.focus()
    await settings.press('Enter')
    await page.getByRole('dialog').waitFor()
  }
  if (screen === 'movie-search') {
    if (viewport === 'mobile') return false
    const input = page.getByRole('textbox', { name: 'Search all libraries' })
    await input.fill('Regression Atlas')
    await page.getByText('Regression Atlas', { exact: false }).first().waitFor()
  }
  return true
}
async function findObstructedControls(page) {
  return page.locator('[role="tablist"][aria-label="Navigation"] [role="tab"], button[aria-label="Open settings"], button[aria-label="Toggle wishlist panel"]').evaluateAll(controls =>
    controls.flatMap(control => {
      const rect = control.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      if (hit && control.contains(hit)) return []
      return [control.getAttribute('aria-label') || control.textContent?.trim() || '(unnamed control)']
    }),
  )
}
async function closeScenario(page, screen, viewport) {
  if (screen === 'wishlist' && viewport !== 'mobile') {
    await page.getByRole('button', { name: 'Toggle wishlist panel' }).click()
  } else if (screen === 'settings' && viewport !== 'mobile') {
    const close = page.getByRole('button', { name: 'Close settings' })
    await close.focus()
    await close.press('Enter')
  } else if (screen === 'movie-search' && viewport !== 'mobile') {
    await page.getByRole('textbox', { name: 'Search all libraries' }).fill('')
  }
}
async function shootApp(appRoot, mediaRoot, outputDir, version, seedDb) {
  const profile = path.join(outputDir, 'profiles', version)
  await mkdir(path.join(profile, 'home'), { recursive: true })
  await mkdir(path.join(profile, 'xdg'), { recursive: true })
  let instance = await startApplication(appRoot, profile)
  let completed = false
  try {
  if (seedDb) {
    const dbPath = path.join(instance.userData, 'totality-v2.db')
    await instance.electronApp.close()
    instance = null
    await rm(dbPath + '-wal', { force: true })
    await rm(dbPath + '-shm', { force: true })
    await copyFile(seedDb, dbPath)
    instance = await startApplication(appRoot, profile)
  } else {
    await seedViaRealApplication(instance.page, mediaRoot)
  }
  const dbPath = path.join(instance.userData, 'totality-v2.db')
  if (!existsSync(dbPath)) throw new Error('Expected application database missing: ' + dbPath)
  const pin = String(randomInt(100000, 999999))
  const results = { version, dbPath, screenshots: {}, interactions: {}, pointerObstructions: {}, errors: [] }
  const browser = await chromium.launch({ headless: true })
  try {
    await configureWeb(instance.page, pin, version)
    const context = await browser.newContext({ viewport: viewportSizes.desktop, locale: 'en-US', colorScheme: 'dark', deviceScaleFactor: 1, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.on('pageerror', error => results.errors.push('Page error: ' + error.message))
    await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'domcontentloaded' })
    await page.getByPlaceholder('Enter PIN').fill(pin)
    await page.getByRole('button', { name: 'Unlock' }).click()
    await page.getByRole('tablist', { name: 'Navigation' }).first().waitFor({ timeout: 30_000 })
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' })
    await page.evaluate(() => sessionStorage.setItem('splashShown', 'true'))
    for (const [viewport, size] of Object.entries(viewportSizes)) {
      await page.setViewportSize(size)
      for (const screen of screens) {
        const key = viewport + '/' + screen
        try {
          const obstructions = await findObstructedControls(page)
          if (obstructions.length) results.pointerObstructions[key] = obstructions
          const included = await navigate(page, screen, viewport)
          if (!included) continue
          await page.evaluate(async () => { await document.fonts.ready })
          const file = path.join(outputDir, version, viewport, screen + '.png')
          await mkdir(path.dirname(file), { recursive: true })
          await page.screenshot({ path: file, animations: 'disabled', fullPage: false })
          results.screenshots[key] = path.relative(outputDir, file).replaceAll(path.sep, '/')
          results.interactions[key] = 'passed'
          await closeScenario(page, screen, viewport)
        } catch (error) {
          results.interactions[key] = 'FAILED: ' + String(error)
          results.errors.push(key + ': ' + String(error))
          break
        }
      }
      if (results.errors.length) break
    }
    await context.close()
  } finally {
    await browser.close()
  }
  await writeFile(path.join(outputDir, version + '.json'), JSON.stringify(results, null, 2))
  if (Object.values(results.interactions).some(result => result.startsWith('FAILED'))) {
    throw new Error('Visual scenario failed; inspect ' + path.join(outputDir, version + '.json'))
  }
  completed = true
  return results
  } finally {
    if (instance) {
      if (completed) await instance.electronApp.close()
      else instance.electronApp.process().kill('SIGKILL')
    }
  }
}

async function startDisposableApplication(appRoot, profile, disposableRoot) {
  if (disposableRoot) await mkdir(path.join(profile, 'electron'), { recursive: true })
  const instance = await startApplication(appRoot, profile, disposableRoot)
  const relative = path.relative(await realpath(profile), await realpath(instance.userData))
  if (disposableRoot ? relative !== 'electron' : (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) {
    await instance.electronApp.close()
    throw new Error('Electron did not use the disposable profile: ' + instance.userData)
  }
  return instance
}

/** One real renderer > preload > main > SQLite timeline scenario. */
async function timelineAcceptance(appRoot, outputDir) {
  await mkdir(outputDir, { recursive: true })
  const root = await mkdtemp(path.join(await realpath(outputDir), 'safe-operation-timeline-'))
  const profile = path.join(root, 'profile')
  const media = path.join(root, 'media')
  const episodes = path.join(media, 'TV Shows', 'Midnight Diner', 'Season 01')
  await mkdir(episodes, { recursive: true })
  await Promise.all(['home', 'xdg', 'roaming', 'local', 'temp'].map(name => mkdir(path.join(profile, name), { recursive: true })))
  createMovie(path.join(episodes, 'Midnight Diner - S01E01.mkv'))
  const { electronApp, page } = await startDisposableApplication(appRoot, profile, root)
  try {
    await seedViaRealApplication(page, media, true)
    await page.reload()
    await page.getByRole('tab', { name: 'Timelines', exact: true }).click({ timeout: 15_000 })
    await page.getByRole('heading', { name: 'Franchise Timelines & Playlists' }).waitFor()
    const recipes = page.getByPlaceholder('Search recipes or franchise...')
    const recipe = page.getByRole('heading', { name: 'Midnight Diner (Release Order)', exact: true }).first()
    await recipe.waitFor({ state: 'visible' })
    await recipes.fill('no guide has this name')
    await recipe.waitFor({ state: 'hidden' })
    await recipes.fill('Midnight Diner')
    await recipe.click()
    const match = page.getByRole('row').filter({ has: page.getByText('S01E01', { exact: true }) })
      .filter({ has: page.getByText('Matched', { exact: true }) })
    const missing = page.getByRole('row').filter({ has: page.getByText('S01E02', { exact: true }) })
      .filter({ has: page.getByText('Missing in Library', { exact: true }) }).first()
    const matchedFilter = page.getByRole('button', { name: 'Matched (1)', exact: true })
    await matchedFilter.click()
    await page.getByText(/^Local Library Completeness: 1 \//).waitFor({ state: 'visible' })
    await match.waitFor({ state: 'visible' })
    await missing.waitFor({ state: 'hidden' })
    const publish = page.getByRole('button', { name: 'Sync to Plex Playlist', exact: true })
    assert.equal(await publish.isDisabled(), true, 'A local library must not authorize Plex publication')
    await page.getByRole('button', { name: /^Missing \(/ }).click()
    await missing.waitFor({ state: 'visible' })
    await match.waitFor({ state: 'hidden' })
    console.log('Timeline acceptance passed: real recipe, local match, filters, and publication guard.')
  } finally {
    await electronApp.close()
  }
}

async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/** Real production IPC and FFmpeg, with a fresh disposable Linux profile. */
async function safeOperation(appRoot, outputDir) {
  if (!['linux', 'win32'].includes(process.platform)) throw new Error('Safe-operation harness requires Linux or Windows')
  const cpuOnly = process.platform === 'win32'
  await mkdir(outputDir, { recursive: true })
  const root = await mkdtemp(path.join(outputDir, 'safe-operation-'))
  const profile = path.join(root, 'profile')
  const mediaRoot = path.join(root, 'media')
  const evidence = path.join(root, 'outputs')
  const report = { root, startedAt: new Date().toISOString(), platform: process.platform, node: process.version, cases: [], unavailable: [] }
  let instance
  let failure
  const writeReport = () => writeFile(path.join(root, 'acceptance.json'), JSON.stringify(report, null, 2))
  const hash = hashFile
  const cli = (binary, arguments_) => {
    const result = spawnSync(binary, arguments_, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    fail(binary, result)
    return result.stdout
  }
  const record = async (name, run) => {
    const started = performance.now()
    try {
      const details = await run()
      report.cases.push({ name, status: 'passed', elapsedMs: Math.round(performance.now() - started), details })
      await writeReport()
    } catch (error) {
      report.cases.push({ name, status: 'failed', elapsedMs: Math.round(performance.now() - started), error: String(error) })
      await writeReport()
      throw error
    }
  }
  const start = () => startDisposableApplication(appRoot, profile, cpuOnly ? root : undefined)
  const call = (method, ...values) => instance.page.evaluate(({ method, values }) => window.electronAPI[method](...values), { method, values })
  const waitTask = taskId => waitForTask(instance.page, taskId, 30 * 60_000)
  const request = (item, options) => ({ requestId: randomUUID(), mediaItemId: item.id, sourceId: item.source_id, libraryId: item.library_id,
    options: { outputMode: 'copy', targetContainer: 'mkv', targetContainerSelection: 'user-selected', targetProfileId: null,
      playbackPolicy: 'allow-transcoding', transcodingEngine: 'ffmpeg', streamSelection: { audio: 'all', subtitle: 'all' },
      ...options } })
  const prepare = async (item, options) => {
    const started = await call('startPreflightShow', request(item, options))
    const task = await waitTask(started.taskId)
    assert.equal(task.status, 'completed', JSON.stringify(task))
    const saved = await call('getShowPreflight', task.result.preflightId)
    assert.ok(saved?.result?.episodes?.length === 1, 'Expected one reviewed item')
    return saved.result
  }
  const probe = file => JSON.parse(cli('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]))
  const executionTaskIds = []
  try {
    await mkdir(path.join(profile, 'home'), { recursive: true })
    await mkdir(path.join(profile, 'xdg'), { recursive: true })
    if (cpuOnly) await Promise.all(['roaming', 'local', 'temp'].map(name => mkdir(path.join(profile, name), { recursive: true })))
    await mkdir(evidence)
    report.revision = cli('git', ['-C', appRoot, 'rev-parse', 'HEAD']).trim()
    report.ffmpeg = cli('ffmpeg', ['-version'])
    report.ffprobe = cli('ffprobe', ['-version'])
    if (!cpuOnly) await generateMedia(mediaRoot)
    // Keep the real encode smoke fixtures short by using episodes, which the
    // provider accepts without the feature-length movie threshold. The visual
    // fixture above independently exercises the real movie inventory path.
    const episodes = path.join(mediaRoot, 'TV Shows', 'Acceptance Codec', 'Season 01')
    await mkdir(episodes, { recursive: true })
    const h264 = path.join(episodes, 'Acceptance Codec - S01E01.mkv')
    const hevc = path.join(episodes, 'Acceptance Codec - S01E02.mkv')
    for (const [file, encoder] of [[h264, 'libx264'], [hevc, 'libx265']]) {
      cli('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-n',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
        '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
        '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
        '-t', '18', '-c:v', encoder, '-preset', 'fast', '-crf', '6',
        '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
        '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=spa',
        '-disposition:a:0', 'default', '-disposition:a:1', '0', file])
    }
    const originals = { [h264]: await hash(h264), [hevc]: await hash(hevc) }
    instance = await start()
    await seedViaRealApplication(instance.page, mediaRoot, cpuOnly)
    const items = await call('getMediaItems', { type: 'episode' })
    const source = items.find(item => item.file_path === h264)
    const matching = items.find(item => item.file_path === hevc)
    assert.ok(source?.id && matching?.id, 'Disposable fixtures were not scanned into the real database')
    let capabilities
    await record('authorization and verified capabilities', async () => {
      assert.equal((await call('checkAvailability')).ffmpeg, true)
      capabilities = await call('refreshCapabilities')
      if (cpuOnly) assert.deepEqual(capabilities.gpus, [], 'CPU-only acceptance must not expose any GPU encoder')
      assert.ok(capabilities.deviceEncoders.software?.includes('x265'), 'Verified software HEVC encoding is required')
      await assert.rejects(call('getParameters', 2147483647, { optimizationMode: 'remux_only', outputMode: 'copy' }), /no local source path|not found/i)
      return capabilities
    })
    await record('same-codec video remains unencoded', async () => {
      const result = await prepare(matching, { optimizationMode: 'transcode', targetCodec: 'hevc', encoderPolicy: 'software', qualityProfile: 'balanced' })
      const episode = result.episodes[0]
      assert.equal(episode.decisionStatus, 'already_optimized', JSON.stringify(episode))
      assert.ok(!episode.operations.includes('video_transcode'))
      assert.equal(await hash(hevc), originals[hevc])
      return { decisionStatus: episode.decisionStatus, operations: episode.operations }
    })
    const executeRemux = async (item, result) => {
      const episode = result.episodes[0]
      assert.ok(episode.compatible, JSON.stringify(episode))
      assert.equal(episode.decisionStatus, 'actionable', JSON.stringify(episode))
      assert.equal(episode.params?.encoder, 'copy')
      const queued = await call('queueShow', result.preflightId)
      assert.equal(queued.queuedTaskIds.length, 1)
      const task = await waitTask(queued.queuedTaskIds[0])
      assert.equal(task.status, 'completed', JSON.stringify(task))
      executionTaskIds.push(task.id)
      const output = path.join(path.dirname(item.file_path), path.basename(item.file_path, path.extname(item.file_path)) + ' - Transcoded.mkv')
      const inspected = probe(output)
      assert.equal(inspected.streams.find(stream => stream.codec_type === 'video')?.codec_name, 'hevc')
      assert.equal(inspected.streams.filter(stream => stream.codec_type === 'audio').length, 1)
      assert.equal(await hash(item.file_path), originals[item.file_path])
      const outputBytes = (await stat(output)).size
      assert.ok(outputBytes > 0, 'Expected a nonempty stream-copy output')
      const destination = path.join(evidence, 'remux-' + task.id + '.mkv')
      await rename(output, destination)
      return { preflightId: result.preflightId, taskId: task.id, taskResult: task.result, outputBytes, outputPath: destination, outputSha256: await hash(destination), inspected }
    }
    await record('remux', async () => executeRemux(matching, await prepare(matching, {
      optimizationMode: 'remux_only', streamSelection: { audio: 'original-and-protected', originalLanguage: 'eng', subtitle: 'all' },
    })))
    await record('clean shutdown and persisted queue recovery', async () => {
      await instance.electronApp.close()
      instance = undefined
      instance = await start()
      const state = await call('taskQueueGetState')
      assert.ok(!state.currentTask && !state.queue.length, 'Unexpected active tasks after clean restart')
      for (const id of executionTaskIds) assert.ok(state.completedTasks.some(task => task.id === id && task.status === 'completed'), 'Missing persisted execution ' + id)
      for (const [file, digest] of Object.entries(originals)) assert.equal(await hash(file), digest)
      return { completedTaskIds: executionTaskIds }
    })
    report.status = 'passed'
  } catch (error) {
    failure = error
    report.status = 'failed'
    report.error = String(error)
  } finally {
    if (instance) {
      try { await instance.electronApp.close() } catch (error) {
        report.status = 'failed'
        report.shutdownError = String(error)
        failure ??= error
      }
    }
    report.finishedAt = new Date().toISOString()
    await writeReport()
    console.info('Safe-operation evidence: ' + path.join(root, 'acceptance.json'))
  }
  if (failure) throw failure
}


function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}
async function compareImages(reference, candidate, output) {
  const a = await sharp(reference).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const b = await sharp(candidate).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) throw new Error('Screenshot dimensions differ')
  const overlay = Buffer.alloc(a.data.length)
  let changed = 0
  for (let i = 0; i < a.data.length; i += 4) {
    const difference = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2]))
    const gray = Math.round((b.data[i] + b.data[i + 1] + b.data[i + 2]) / 3)
    if (difference > 24) {
      changed++
      overlay[i] = 255
      overlay[i + 1] = 0
      overlay[i + 2] = 180
    } else {
      overlay[i] = gray
      overlay[i + 1] = gray
      overlay[i + 2] = gray
    }
    overlay[i + 3] = 255
  }
  await sharp(overlay, { raw: { width: a.info.width, height: a.info.height, channels: 4 } }).png().toFile(output)
  return { changed, total: a.info.width * a.info.height }
}
async function report(outputDir, baselineVersion = '0.4.4') {
  const baseline = JSON.parse(await readFile(path.join(outputDir, baselineVersion + '.json'), 'utf8'))
  const candidate = JSON.parse(await readFile(path.join(outputDir, 'candidate.json'), 'utf8'))
  const keys = [...new Set([...Object.keys(baseline.interactions), ...Object.keys(candidate.interactions)])].sort()
  const rows = []
  let failed = false
  for (const key of keys) {
    const a = baseline.screenshots[key]
    const b = candidate.screenshots[key]
    const statusA = baseline.interactions[key] || 'not captured'
    const statusB = candidate.interactions[key] || 'not captured'
    let percent = '—'
    let overlayFile = ''
    if (a && b) {
      overlayFile = 'diffs/' + key.replace('/', '-') + '.png'
      await mkdir(path.join(outputDir, 'diffs'), { recursive: true })
      const metrics = await compareImages(path.join(outputDir, a), path.join(outputDir, b), path.join(outputDir, overlayFile))
      percent = (100 * metrics.changed / metrics.total).toFixed(2) + '%'
    }
    if (statusA.startsWith('FAILED') || statusB.startsWith('FAILED') || Boolean(a) !== Boolean(b)) failed = true
    const cell = file => file ? '<a href="' + encodeURI(file) + '"><img loading="lazy" src="' + encodeURI(file) + '"></a>' : 'not captured'
    const obstructed = [
      baselineVersion + ' pointer-obstructed: ' + (baseline.pointerObstructions?.[key] || []).join(', '),
      'candidate pointer-obstructed: ' + (candidate.pointerObstructions?.[key] || []).join(', '),
    ]
    rows.push('<tr><th>' + escapeHtml(key) + '</th><td>' + cell(a) + '</td><td>' + cell(b) + '</td><td>' + cell(overlayFile) +
      '</td><td>' + percent + '<p>' + escapeHtml(statusA) + ' / ' + escapeHtml(statusB) + '</p><p>' +
      escapeHtml(obstructed.join('\n')) + '</p></td></tr>')
  }
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Muximality UI ' + escapeHtml(baselineVersion) + ' vs candidate</title>' +
    '<style>body{font:14px system-ui;background:#17181c;color:#f8f9fa;margin:24px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #555;padding:10px;vertical-align:top}img{width:100%;max-width:400px}p{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#90caff}</style>' +
    '<h1>Muximality ' + escapeHtml(baselineVersion) + ' vs candidate — real application visual comparison</h1><p>Identical fixtures and separate profiles. Pixel changes are diagnostic, not automatic regressions; a human must classify intentional redesigns.</p>' +
    '<table><thead><tr><th>Scenario</th><th>' + escapeHtml(baselineVersion) + '</th><th>Candidate</th><th>Pixel overlay</th><th>Changed pixels / result</th></tr></thead><tbody>' +
    rows.join('') + '</tbody></table><h2>Errors</h2><pre>' + escapeHtml(JSON.stringify({ baseline: baseline.errors, candidate: candidate.errors }, null, 2)) + '</pre></html>'
  await writeFile(path.join(outputDir, 'index.html'), html)
  if (failed) throw new Error('Interaction or screenshot capture failures; review index.html')
}
try {
  if (command === 'fixtures') {
    requireArgs(1)
    await generateMedia(path.resolve(args[0]))
  } else if (command === 'capture') {
    requireArgs(5)
    const [appRoot, mediaRoot, outputDir, version, seedDb] = args
    await mkdir(outputDir, { recursive: true })
    await shootApp(path.resolve(appRoot), path.resolve(mediaRoot), path.resolve(outputDir), version, seedDb === '-' ? null : path.resolve(seedDb))
  } else if (command === 'timeline-acceptance') {
    requireArgs(2)
    await timelineAcceptance(path.resolve(args[0]), path.resolve(args[1]))
  } else if (command === 'safe-operation') {
    requireArgs(2)
    await safeOperation(path.resolve(args[0]), path.resolve(args[1]))
  } else if (command === 'report') {
    requireArgs(1, 2)
    await report(path.resolve(args[0]), args[1])
  } else {
    throw new Error('Usage: visual-regression.mjs fixtures MEDIA_DIR | capture APP_ROOT MEDIA_DIR OUTPUT_DIR VERSION DB_OR_- | timeline-acceptance APP_ROOT OUTPUT_DIR | safe-operation APP_ROOT OUTPUT_DIR | report OUTPUT_DIR [BASELINE_VERSION]')
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
