// Match the native module ABI used by the application after postinstall.
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const electron = require('electron')
const vitest = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
const result = spawnSync(electron, [vitest, 'run', '--config', 'vitest.upgrade.config.mts', ...process.argv.slice(2)], {
  cwd: path.resolve(__dirname, '..'),
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  stdio: 'inherit',
})
if (result.error) throw result.error
if (result.signal) throw new Error(`Native test runner terminated by ${result.signal}`)
process.exitCode = result.status ?? 1
