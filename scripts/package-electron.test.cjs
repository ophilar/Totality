const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')
const { verifyPackageArtifacts } = require('./package-electron.cjs')

test('no artifacts or absent, empty, directory output cannot be reported as packaging success', () => {
  assert.throws(() => verifyPackageArtifacts([]), /without returning any artifacts/)
  assert.throws(() => verifyPackageArtifacts(undefined), /without returning any artifacts/)
  assert.throws(() => verifyPackageArtifacts([__dirname]), /invalid or empty artifact/)
  const directory = mkdtempSync(join(tmpdir(), 'totality-package-contract-'))
  try {
    const absent = join(directory, 'absent')
    assert.throws(() => verifyPackageArtifacts([absent]), { code: 'ENOENT' })
    const empty = join(directory, 'empty')
    writeFileSync(empty, '')
    assert.throws(() => verifyPackageArtifacts([empty]), /invalid or empty artifact/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('real electron-builder configuration rejection exits nonzero without creating a package', () => {
  const directory = mkdtempSync(join(tmpdir(), 'totality-package-invalid-'))
  try {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'totality-package-contract-audit', version: '1.0.0', main: 'index.js' }))
    writeFileSync(join(directory, 'electron-builder.yml'), 'notARealBuildOption: true\n')
    const result = spawnSync(process.execPath, [join(__dirname, 'package-electron.cjs')], {
      cwd: directory,
      env: { ...process.env, ELECTRON_BUILDER_OFFLINE: '1', NO_UPDATE_NOTIFIER: '1' },
      encoding: 'utf8',
    })
    assert.equal(result.error, undefined)
    assert.equal(result.signal, null)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /notARealBuildOption/)
    assert.doesNotMatch(result.stdout, /Created artifact/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
