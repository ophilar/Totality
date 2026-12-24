import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import { FileMatcher } from '../../node_modules/app-builder-lib/dist/fileMatcher.js'
import { expect, it } from 'vitest'

it('manual package excludes prior output and emits no updater feed without disabling verification', () => {
  const config = parse(readFileSync(new URL('../../electron-builder.yml', import.meta.url), 'utf8'))
  expect(config.publish).toBeNull()
  expect(config.win.verifyUpdateCodeSignature).not.toBe(false)
  expect(config.updateManifest).not.toBe(false)
  // Use the packager's actual ordered matcher, not an independent any-exclusion
  // test. A later explicit native binary inclusion can override an early glob.
  const patterns = config.fileOptions.files
  const root = process.cwd()
  const macroExpand = (value: string) => value.replaceAll('${platform}', 'win32').replaceAll('${arch}', 'x64')
  const matcher = new FileMatcher(root, root, macroExpand, patterns).createFilter()
  // Genuine file/directory metadata; candidate paths need not exist on a clean checkout.
  const directory = statSync(root)
  const file = statSync(path.join(root, 'package.json'))
  const oldNative = 'release/win-unpacked/resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node'
  const currentNative = 'node_modules/better-sqlite3/prebuilds/win32-x64.node'
  expect(matcher(path.join(root, 'release'), directory)).toBe(false)
  expect(matcher(path.join(root, oldNative), file)).toBe(false)
  expect(matcher(path.join(root, currentNative), file)).toBe(true)
  expect(matcher(path.join(root, 'dist-electron/main/index.cjs'), file)).toBe(true)
})
