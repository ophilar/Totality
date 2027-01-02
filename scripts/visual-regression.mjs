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
import { assertAcceptedBenchmarkSample, classifyBenchmarkArm, compareBenchmarkMeasurements, compareBenchmarkSearch, compareBenchmarkApplicability, evaluateBenchmarkOutput, summarizeBenchmarkArms } from './calibration-output-evaluation.mjs'
import { startResourceSampler } from './benchmark-resources.mjs'
import { reclaimBenchmarkInputCopies } from './calibration-benchmark-cleanup.mjs'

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
  const request = (item, options) => ({ requestId: randomUUID(), mediaItemId: item.id, sourceId: item.source_id, libraryId: item.library_id, remeasure: true,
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
      assert.ok(!episode.operations.includes('video_transcode') && !episode.params?.measuredCandidate)
      assert.equal(await hash(hevc), originals[hevc])
      return { decisionStatus: episode.decisionStatus, operations: episode.operations }
    })
    const execute = async (item, result, name, expectedCodec, expectedAudioCount, expectedGpu) => {
      const episode = result.episodes[0]
      assert.ok(episode.compatible, JSON.stringify(episode))
      const measured = episode.params?.measuredCandidate
      if (name !== 'remux') {
        assert.equal(episode.decisionStatus, 'sample_required', JSON.stringify(episode))
        assert.ok(measured && episode.sampleHashes?.length, 'Missing measured sample evidence')
        assert.equal(measured.gpuId ?? null, expectedGpu ?? null)
        await assert.rejects(call('queueShow', result.preflightId), /approve|approval|sufficient evidence/i)
        await call('setShowSampleApproval', result.preflightId, JSON.stringify([episode.sampleRepresentativeMediaItemId ?? episode.mediaItemId, episode.sampleHashes]), true)
        await call('approveShow', result.preflightId)
      } else {
        assert.equal(episode.decisionStatus, 'actionable', JSON.stringify(episode))
        assert.equal(episode.params?.encoder, 'copy')
      }
      const queued = await call('queueShow', result.preflightId)
      assert.equal(queued.queuedTaskIds.length, 1)
      const task = await waitTask(queued.queuedTaskIds[0])
      assert.equal(task.status, 'completed', JSON.stringify(task))
      executionTaskIds.push(task.id)
      const output = path.join(path.dirname(item.file_path), path.basename(item.file_path, path.extname(item.file_path)) + ' - Transcoded.mkv')
      const inspected = probe(output)
      assert.equal(inspected.streams.find(stream => stream.codec_type === 'video')?.codec_name, expectedCodec)
      assert.equal(inspected.streams.filter(stream => stream.codec_type === 'audio').length, expectedAudioCount)
      assert.equal(await hash(item.file_path), originals[item.file_path])
      const outputBytes = (await stat(output)).size
      assert.ok(outputBytes < (await stat(item.file_path)).size, 'Expected positive measured savings')
      const destination = path.join(evidence, name.replace(/[^a-zA-Z0-9_-]/g, '_') + '-' + task.id + '.mkv')
      await rename(output, destination)
      return { preflightId: result.preflightId, taskId: task.id, encoder: episode.params?.encoder, measured, taskResult: task.result, outputBytes, outputPath: destination, outputSha256: await hash(destination), inspected }
    }
    await record('remux', async () => execute(matching, await prepare(matching, {
      optimizationMode: 'remux_only', streamSelection: { audio: 'original-and-protected', originalLanguage: 'eng', subtitle: 'all' },
    }), 'remux', 'hevc', 1))
    const encode = async (gpuId, name) => {
      if (gpuId) await call('setSelectedGpu', gpuId)
      return execute(source, await prepare(source, { optimizationMode: 'transcode', targetCodec: 'hevc',
        qualityProfile: 'maximum_savings', encoderPolicy: gpuId ? 'hardware' : 'software', ...(gpuId ? { gpuId, useGpu: true } : { useGpu: false }),
      }), name, 'hevc', 2, gpuId)
    }
    await record('software encode', () => encode(undefined, 'software'))
    for (const gpu of cpuOnly ? [] : capabilities.gpus) {
      if (!capabilities.deviceEncoders[gpu.id]?.some(encoder => ['nvenc_h265', 'qsv_h265', 'hevc_amf'].includes(encoder))) {
        report.unavailable.push({ device: gpu.id, reason: 'No verified measured HEVC encoder' })
        continue
      }
      await record('hardware encode ' + gpu.id, () => encode(gpu.id, gpu.id))
    }
    if (!capabilities.gpus.length) report.unavailable.push({ reason: 'No GPU detected; hardware acceptance requires another environment' })
    await record('cancel real preflight', async () => {
      const started = await call('startPreflightShow', request(source, {
        optimizationMode: 'transcode', targetCodec: 'hevc', qualityProfile: 'transparent', encoderPolicy: 'software', useGpu: false,
      }))
      await waitForQueueState(instance.page, state => {
        const terminal = state.completedTasks.find(task => task.id === started.taskId)
        if (terminal) throw new Error('Preflight terminated before cancellation: ' + JSON.stringify(terminal))
        return state.currentTask?.id === started.taskId
      }, { timeout: 60_000, polling: 100, description: 'Preflight did not enter running state' })
      assert.equal((await call('taskQueueCancelCurrent')).success, true)
      const task = await waitTask(started.taskId)
      assert.equal(task.status, 'cancelled', JSON.stringify(task))
      assert.equal(await hash(h264), originals[h264])
      return { taskId: task.id, status: task.status }
    })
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


/** Paired production preflights on independent evaluation titles. Never imports
 * or alters the user's original library or production calibration profile. */
async function calibrationBenchmark(appRoot, manifestPath, outputDir) {
  if (process.platform !== 'linux') throw new Error('Calibration benchmark requires the isolated Linux launcher')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.ok(Array.isArray(manifest.training) && manifest.training.length >= 3 && Array.isArray(manifest.evaluation) && manifest.evaluation.length > 0,
    'Provide at least three distinct training titles and an independent evaluation set')
  const all = [...manifest.training, ...manifest.evaluation]
  const names = new Set()
  const digests = new Set()
  const files = []
  for (const entry of all) {
    assert.ok(typeof entry.file === 'string' && path.isAbsolute(entry.file) && typeof entry.name === 'string' && entry.name === path.basename(entry.name) &&
      /\.(mkv|mp4|m4v|mov)$/i.test(entry.name) && !names.has(entry.name.toLowerCase()), 'Use distinct movie filenames and absolute input paths')
    const file = await realpath(entry.file)
    assert.ok((await stat(file)).isFile(), 'Expected an ordinary input file')
    const sha256 = await hashFile(file)
    assert.ok(!digests.has(sha256), 'Training and evaluation content must be distinct')
    names.add(entry.name.toLowerCase())
    digests.add(sha256)
    files.push({ ...entry, file, sha256, bytes: (await stat(file)).size })
  }
  const training = files.slice(0, manifest.training.length)
  const evaluation = files.slice(training.length)
  await mkdir(outputDir, { recursive: true })
  const root = await mkdtemp(path.join(outputDir, 'calibration-benchmark-'))
  const profile = path.join(root, 'profile')
  const library = path.join(root, 'Movies')
  const outputs = path.join(root, 'outputs')
  await mkdir(outputs)
  await mkdir(path.join(profile, 'home'), { recursive: true })
  await mkdir(path.join(profile, 'xdg'), { recursive: true })
  await mkdir(library)
  let instance
  let failure
  const report = { status: 'running', startedAt: new Date().toISOString(), training, evaluation, pairs: [], unavailable: [] }
  let sampler
  const beginResources = async () => {
    assert.ok(!sampler, 'Resource sampling phase already active')
    sampler = await startResourceSampler(root)
  }
  const endResources = async () => {
    const active = sampler
    sampler = undefined
    return active ? active.stop() : null
  }
  const writeReport = () => writeFile(path.join(root, 'benchmark.json'), JSON.stringify(report, null, 2))
  const call = (method, ...values) => instance.page.evaluate(({ method, values }) => window.electronAPI[method](...values), { method, values })
  const waitTask = taskId => waitForTask(instance.page, taskId, 24 * 60 * 60_000)
  const copyInputs = async inputs => {
    for (const entry of inputs) {
      const destination = path.join(library, entry.name)
      assert.ok(!existsSync(destination), 'Benchmark fixture already exists')
      await copyFile(entry.file, destination)
      assert.equal(await hashFile(destination), entry.sha256, 'Source changed during fixture copy')
    }
  }
  const scan = async (sourceId, libraryId) => {
    const submitted = await call('taskQueueAddTask', { type: 'library-scan', label: 'Benchmark library scan', sourceId, libraryId })
    assert.equal(submitted.success, true, JSON.stringify(submitted))
    const task = await waitTask(submitted.taskId)
    assert.equal(task.status, 'completed', JSON.stringify(task))
    return (await call('getMediaItems', { sourceId, libraryId, type: 'movie' }))
  }
  try {
    const revision = spawnSync('git', ['-C', appRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    fail('benchmark revision', revision)
    report.revision = revision.stdout.trim()
    const config = JSON.parse(await readFile(path.join(appRoot, 'src/main/config/defaults.json'), 'utf8'))
    report.qualityGates = config.transcoding.qualityGates
    report.productionSampling = { positions: config.transcoding.samplePositions, durationSeconds: config.transcoding.sampleDurationSeconds }
    for (const binary of ['ffmpeg', 'ffprobe']) {
      const version = spawnSync(binary, ['-version'], { encoding: 'utf8' })
      fail(binary + ' version', version)
      report[binary] = version.stdout
    }
    await copyInputs(training)
    instance = await startDisposableApplication(appRoot, profile)
    const source = await call('localAddSourceWithLibraries', { folderPath: library, displayName: 'Calibration benchmark',
      libraries: [{ name: 'Movies', path: library, mediaType: 'movies', enabled: true }] })
    const libraries = await call('sourcesGetLibraries', source.source_id)
    assert.equal(libraries.length, 1)
    const libraryId = libraries[0].id
    const suppliedProfiles = manifest.playbackProfiles ?? []
    assert.ok(Array.isArray(suppliedProfiles), 'playbackProfiles must be an array of profile inputs')
    const profileNames = new Set((await call('listPlaybackTargetProfiles')).map(profile => profile.name))
    for (const profile of suppliedProfiles) {
      assert.ok(typeof profile.name === 'string' && profile.name.trim() && !profileNames.has(profile.name.trim()), 'Playback profile names must be unique')
      const created = await call('createPlaybackTargetProfile', { name: profile.name, definition: profile.definition })
      profileNames.add(created.name)
    }
    report.playbackProfiles = (await call('listPlaybackTargetProfiles')).sort((a, b) => a.id.localeCompare(b.id))
    const playbackContexts = [{ targetProfileId: null, playbackPolicy: 'allow-transcoding' },
      ...report.playbackProfiles.flatMap(profile => ['allow-transcoding', 'avoid-video-transcoding', 'direct-play'].map(playbackPolicy => ({ targetProfileId: profile.id, playbackPolicy })))]
    report.playbackContexts = playbackContexts
    if (!report.playbackProfiles.length) report.unavailable.push({ reason: 'No playback profiles supplied; only unbounded context is evaluated' })
    const titleKey = item => item.tmdb_id ? 'tmdb:' + item.tmdb_id : item.imdb_id ? 'imdb:' + item.imdb_id : JSON.stringify([String(item.title).toLowerCase(), item.year ?? null])
    const trainingItems = await scan(source.source_id, libraryId)
    const trainingIds = new Set(trainingItems.map(item => item.id))
    assert.equal(trainingIds.size, training.length, 'All distinct training titles must be indexed before calibration')
    assert.equal(new Set(trainingItems.map(titleKey)).size, training.length, 'Training titles must be independent canonical titles')
    report.capabilities = await call('refreshCapabilities')
    await beginResources()
    const calibration = await call('startOptimizationCalibration', randomUUID(), manifest.includeAv1 === true)
    const calibrationTask = await waitTask(calibration.taskId)
    report.calibration = calibrationTask
    report.calibrationResources = await endResources()
    await writeReport()
    assert.equal(calibrationTask.status, 'completed', 'Calibration task must complete successfully before evaluation')
    const profilePath = path.join(instance.userData, 'optimization-profile.json')
    const learned = JSON.parse(await readFile(profilePath, 'utf8'))
    assert.ok(Array.isArray(learned.entries) && learned.entries.length > 0, 'Calibration produced no validated prior; benchmark coverage is unavailable')
    await writeFile(path.join(root, 'learned-profile.json'), JSON.stringify(learned, null, 2))
    await copyInputs(evaluation)
    const items = await scan(source.source_id, libraryId)
    const trainingTitles = new Set(items.filter(item => trainingIds.has(item.id)).map(titleKey))
    const evaluatedTitles = new Set()
    for (const entry of evaluation) {
      const item = items.find(item => item.file_path === path.join(library, entry.name))
      assert.ok(item?.id && !trainingIds.has(item.id) && !trainingTitles.has(titleKey(item)) && !evaluatedTitles.has(titleKey(item)), 'Evaluation titles must be independent of calibration and one another')
      evaluatedTitles.add(titleKey(item))
    }
    const publish = async withPrior => {
      const state = await call('taskQueueGetState')
      assert.ok(!state.currentTask && !state.queue.length, 'Cannot change isolated calibration profile during a task')
      const staging = profilePath + '.' + randomUUID() + '.tmp'
      const entries = withPrior ? learned.entries : []
      await writeFile(staging, JSON.stringify({ ...learned, entries }), { flag: 'wx', flush: true })
      await rename(staging, profilePath)
      return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
    }
    const targets = manifest.includeAv1 === true ? ['hevc', 'av1'] : ['hevc']
    const profiles = ['transparent', 'balanced', 'maximum_savings']
    let pairIndex = 0
    for (const entry of evaluation) {
      const item = items.find(item => item.file_path === path.join(library, entry.name))
      for (const targetCodec of targets) {
        const sourceCodec = String(item.video_codec).toLowerCase().replace(/[^a-z0-9]/g, '')
        if ((targetCodec === 'hevc' && ['hevc', 'h265', 'x265'].includes(sourceCodec)) ||
            (targetCodec === 'av1' && ['av1', 'av01'].includes(sourceCodec))) continue
        const caps = report.capabilities.deviceEncoders
        const supported = targetCodec === 'hevc' ? ['nvenc_h265', 'qsv_h265', 'hevc_amf'] : ['nvenc_av1', 'qsv_av1', 'av1_amf']
        const software = caps.software?.includes(targetCodec === 'hevc' ? 'x265' : 'svt_av1')
        const hardware = report.capabilities.gpus.filter(gpu => caps[gpu.id]?.some(encoder => supported.includes(encoder)))
        const policies = [...(software || hardware.length ? [{ encoderPolicy: 'automatic' }] : []),
          ...(software ? [{ encoderPolicy: 'software' }] : []),
          ...hardware.flatMap(gpu => [{ encoderPolicy: 'hardware', gpuId: gpu.id }, ...(software ? [{ encoderPolicy: 'compare', gpuId: gpu.id }] : [])])]
        if (!policies.length) report.unavailable.push({ title: entry.name, targetCodec, reason: 'No verified measured encoder' })
        for (const context of playbackContexts) for (const policy of policies) for (const qualityProfile of profiles) {
          // Reset implicit GPU selection between contexts. Explicit policies
          // retain their requested device, while automatic searches all devices.
          await call('setSelectedGpu', policy.gpuId ?? null)
          const pair = { title: entry.name, sourceSha256: entry.sha256, targetCodec, qualityProfile, ...context, ...policy, arms: {} }
          report.pairs.push(pair)
          const order = pairIndex++ % 2 === 0 ? [false, true] : [true, false]
          for (const withPrior of order) {
            const expectedCalibrationFingerprint = await publish(withPrior)
            const arm = withPrior ? 'learned' : 'empty'
            await beginResources()
            const started = performance.now()
            const submitted = await call('startPreflightShow', {
              requestId: randomUUID(), mediaItemId: item.id, sourceId: item.source_id, libraryId: item.library_id, remeasure: true,
              options: { ...policy, optimizationMode: 'transcode', outputMode: 'copy', targetCodec, qualityProfile,
                ...context, targetContainerSelection: 'automatic', transcodingEngine: 'ffmpeg' },
            })
            const task = await waitTask(submitted.taskId)
            const saved = task.result?.preflightId ? await call('getShowPreflight', task.result.preflightId) : null
            const plan = saved?.result?.episodes?.[0]
            const measurement = plan?.sourceAnalysis?.optimizationMeasurement
            const raw = measurement?.cacheKey ? await call('getSetting', 'transcoding.measurement.' + measurement.cacheKey) : null
            const cache = raw ? JSON.parse(raw) : null
            const candidates = cache?.candidates ?? []
            const selected = plan?.params?.measuredCandidate
            if (task.status === 'completed') assertAcceptedBenchmarkSample(plan, cache, entry.sha256, report.qualityGates[qualityProfile])
            assert.equal(await hashFile(path.join(library, entry.name)), entry.sha256)
            pair.arms[arm] = { elapsedMs: Math.round(performance.now() - started), taskStatus: task.status, error: task.error,
              preflightId: saved?.result?.preflightId, capabilityFingerprint: saved?.result?.capabilityFingerprint,
              expectedCalibrationFingerprint, calibrationFingerprint: saved?.result?.calibrationFingerprint,
              cacheKey: measurement?.cacheKey, measurementSourceSha256: cache?.sourceSha256, complete: cache?.complete ?? false, decision: plan?.decisionStatus,
              reason: plan?.reason, estimatedSavingsBytes: plan?.estimatedSavingsBytes, selected, candidates,
              calibrationApplicability: cache?.calibrationApplicability,
              playbackTarget: plan?.targetProfile, plannedPlaybackCompatibility: plan?.targetCompatibility,
              resources: await endResources(),
              candidateCount: cache ? candidates.length : null, recordedEncodeMs: cache && candidates.every(candidate => Number.isFinite(candidate.encodingDurationMs))
                ? candidates.reduce((sum, candidate) => sum + candidate.encodingDurationMs, 0) : null }
            await writeReport()
            if (task.status === 'completed') {
              assert.equal(saved?.result?.calibrationFingerprint, expectedCalibrationFingerprint, 'Preflight did not consume the intended calibration snapshot')
            }
            if (classifyBenchmarkArm(pair.arms[arm]) === 'accepted') {
              const armEvidence = pair.arms[arm]
              await beginResources()
              const executionStarted = performance.now()
              await call('setShowSampleApproval', saved.result.preflightId, JSON.stringify([plan.sampleRepresentativeMediaItemId ?? plan.mediaItemId, plan.sampleHashes]), true)
              await call('approveShow', saved.result.preflightId)
              const sourcePath = path.join(library, entry.name)
              const extension = plan.options?.targetConversion?.container === 'mp4' || plan.options?.targetContainer === 'mp4' ? '.mp4' : '.mkv'
              const sibling = path.join(library, path.basename(entry.name, path.extname(entry.name)) + ' - Transcoded' + extension)
              assert.ok(!existsSync(sibling), 'Unexpected sibling output before benchmark execution')
              const queued = await call('queueShow', saved.result.preflightId)
              assert.equal(queued.queuedTaskIds.length, 1)
              const execution = await waitTask(queued.queuedTaskIds[0])
              armEvidence.execution = { task: execution, elapsedMs: Math.round(performance.now() - executionStarted), resources: await endResources() }
              await writeReport()
              assert.equal(await hashFile(sourcePath), entry.sha256)
              if (execution.status === 'completed') {
                const actualBytes = (await stat(sibling)).size
                assert.ok(actualBytes < entry.bytes && actualBytes === execution.result?.outputBytes, 'Actual size does not match verified positive savings')
                assert.ok(execution.result?.qualityVerification, 'Production output quality verification is missing')
                if (context.targetProfileId !== null) {
                  assert.equal(execution.result?.playbackVerification?.profileId, context.targetProfileId, 'Production output playback evidence is missing')
                }
                const directory = path.join(outputs, String(pairIndex) + '-' + arm)
                await mkdir(directory)
                const output = path.join(directory, 'output' + extension)
                await rename(sibling, output)
                armEvidence.execution = { ...armEvidence.execution, actualBytes, actualSavingsBytes: entry.bytes - actualBytes,
                  output, sha256: await hashFile(output) }
                await writeReport()
                await beginResources()
                try {
                  armEvidence.execution.independent = await evaluateBenchmarkOutput({ source: sourcePath, output, directory,
                    sampling: { positions: plan.options?.measurementSamplePositions ?? report.productionSampling.positions,
                      durationSeconds: plan.options?.measurementSampleDurationSeconds ?? report.productionSampling.durationSeconds },
                    gate: report.qualityGates[qualityProfile], options: plan.options ?? {}, targetCodec })
                } catch (error) {
                  armEvidence.execution.independent = { status: 'failed', error: String(error) }
                } finally {
                  armEvidence.execution.independentResources = await endResources()
                }
                assert.equal(await hashFile(sourcePath), entry.sha256)
              } else {
                assert.ok(!existsSync(sibling), 'Failed benchmark execution left an unexpected sibling output')
              }
              await writeReport()
            }
          }
          const { empty, learned: prior } = pair.arms
          assert.ok(!empty.cacheKey || !prior.cacheKey || empty.cacheKey !== prior.cacheKey, 'Paired runs reused the same measurement cache')
          if (empty.capabilityFingerprint && prior.capabilityFingerprint) {
            assert.equal(empty.capabilityFingerprint, prior.capabilityFingerprint, 'Device environment changed between paired runs')
          }
          pair.searchComparison = compareBenchmarkSearch(empty, prior, pair.sourceSha256)
          pair.priorApplicability = compareBenchmarkApplicability(empty, prior, pair.sourceSha256)
          const measurementDelta = compareBenchmarkMeasurements(empty, prior)
          pair.delta = { ...measurementDelta,
            actualSavingsBytes: Number.isFinite(prior.execution?.actualSavingsBytes) && Number.isFinite(empty.execution?.actualSavingsBytes)
              ? prior.execution.actualSavingsBytes - empty.execution.actualSavingsBytes : null,
            executionMs: Number.isFinite(prior.execution?.elapsedMs) && Number.isFinite(empty.execution?.elapsedMs)
              ? prior.execution.elapsedMs - empty.execution.elapsedMs : null,
            projectedSavingsBytes: measurementDelta.comparable && Number.isFinite(prior.estimatedSavingsBytes) && Number.isFinite(empty.estimatedSavingsBytes)
              ? prior.estimatedSavingsBytes - empty.estimatedSavingsBytes : null }
          await writeReport()
        }
      }
    }
    await publish(true)
    assert.ok(report.pairs.length > 0, 'No applicable evaluation pairs')
    for (const entry of files) assert.equal(await hashFile(entry.file), entry.sha256, 'Original manifest source changed')
    const arms = report.pairs.flatMap(pair => Object.values(pair.arms))
    report.outputCoverage = { ...summarizeBenchmarkArms(arms),
      executed: arms.filter(arm => arm.execution?.task.status === 'completed').length,
      independentPassed: arms.filter(arm => arm.execution?.independent?.status === 'passed').length,
      independentUnavailable: arms.filter(arm => arm.execution?.independent?.status === 'unavailable').length,
      independentFailed: arms.filter(arm => ['failed', 'quality_failed'].includes(arm.execution?.independent?.status)).length }
    report.searchCoverage = {
      changed: report.pairs.filter(pair => pair.searchComparison?.status === 'changed').length,
      unchanged: report.pairs.filter(pair => pair.searchComparison?.status === 'unchanged').length,
      unavailable: report.pairs.filter(pair => !pair.searchComparison || pair.searchComparison.status === 'unavailable').length,
      firstProbeChanged: report.pairs.filter(pair => pair.searchComparison?.firstProbeChanged === true).length,
    }
    report.priorApplicabilityCoverage = Object.fromEntries(['applicable', 'no_exact_scope', 'outside_rate_envelope', 'no_eligible_seed', 'unavailable']
      .map(status => [status, report.pairs.filter(pair => (pair.priorApplicability?.status ?? 'unavailable') === status).length]))
    report.priorApplicabilityCoverage.observedSeedCount = report.pairs.reduce((sum, pair) => sum + (pair.priorApplicability?.observedSeedCount ?? 0), 0)
    report.playbackCoverage = playbackContexts.map(context => {
      const matchingPairs = report.pairs.filter(pair => pair.targetProfileId === context.targetProfileId && pair.playbackPolicy === context.playbackPolicy)
      const outcomes = matchingPairs.flatMap(pair => Object.values(pair.arms))
      return { ...context, pairs: matchingPairs.length, ...summarizeBenchmarkArms(outcomes),
        executed: outcomes.filter(arm => arm.execution?.task.status === 'completed').length,
        playbackVerified: outcomes.filter(arm => arm.execution?.task.result?.playbackVerification?.profileId === context.targetProfileId).length }
    })
    report.status = 'collected'
  } catch (error) {
    failure = error
    report.status = 'failed'
    report.error = String(error)
  } finally {
    if (sampler) report.interruptedPhaseResources = await endResources()
    if (instance) {
      try { await instance.electronApp.close() } catch (error) {
        report.status = 'failed'
        report.shutdownError = String(error)
        failure ??= error
      }
    }
    report.finishedAt = new Date().toISOString()
    const arms = report.pairs.flatMap(pair => Object.values(pair.arms))
    const canReclaim = report.status === 'collected' && !report.unavailable.length &&
      arms.some(arm => classifyBenchmarkArm(arm) === 'accepted') &&
      arms.every(arm => ['rejected', 'preserved'].includes(classifyBenchmarkArm(arm)) ||
        (classifyBenchmarkArm(arm) === 'accepted' && arm.execution?.task.status === 'completed' &&
          arm.execution?.independent?.status === 'passed'))
    report.fixtureCleanup = { status: canReclaim ? 'pending' : 'retained' }
    await writeReport()
    if (canReclaim) {
      try {
        report.fixtureCleanup = { status: 'completed', ...await reclaimBenchmarkInputCopies(root, files, hashFile) }
      } catch (error) {
        report.fixtureCleanup = { status: 'failed', error: String(error) }
        failure ??= error
      }
      await writeReport()
    }
    console.info('Calibration benchmark evidence: ' + path.join(root, 'benchmark.json'))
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
  } else if (command === 'calibration-benchmark') {
    requireArgs(3)
    await calibrationBenchmark(path.resolve(args[0]), path.resolve(args[1]), path.resolve(args[2]))
  } else if (command === 'report') {
    requireArgs(1, 2)
    await report(path.resolve(args[0]), args[1])
  } else {
    throw new Error('Usage: visual-regression.mjs fixtures MEDIA_DIR | capture APP_ROOT MEDIA_DIR OUTPUT_DIR VERSION DB_OR_- | timeline-acceptance APP_ROOT OUTPUT_DIR | safe-operation APP_ROOT OUTPUT_DIR | calibration-benchmark APP_ROOT MANIFEST OUTPUT_DIR | report OUTPUT_DIR [BASELINE_VERSION]')
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
