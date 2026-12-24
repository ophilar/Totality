import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import minimatch from 'minimatch'
import { expect, it } from 'vitest'

it('manual package excludes prior output and emits no updater feed without disabling verification', () => {
  const config = parse(readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8'))
  expect(config.publish).toBeNull()
  expect(config.win.verifyUpdateCodeSignature).not.toBe(false)
  expect(config.updateManifest).not.toBe(false)
  const excludes = config.fileOptions.files.filter((pattern: string) => pattern.startsWith('!'))
  expect(excludes.some((pattern: string) => minimatch('release/win-unpacked/resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node', pattern.slice(1)))).toBe(true)
  expect(excludes.some((pattern: string) => minimatch('dist-electron/main/index.cjs', pattern.slice(1)))).toBe(false)
})
