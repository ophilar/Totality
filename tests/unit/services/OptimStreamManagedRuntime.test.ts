import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { assertManagedRuntimeUpgrade, managedRuntimePlatform, managedRuntimePrerequisites, validateManagedRuntimeReceipts } from '../../../src/main/services/OptimStreamManagedRuntime.mjs'

const digest = 'a'.repeat(64)
const target = { platform: 'win32', arch: 'x64' }
const runtimeFiles = [{ path: 'native/addon.node', sha256: digest }, { path: 'optimstream.mjs', sha256: digest }]
const packageSha256 = createHash('sha256').update(runtimeFiles.map(file => `${file.path}\0${file.sha256}\n`).join('')).digest('hex')
const runtimeReceipt = {
  name: 'OptimStream', version: '0.9.0', commit: 'c'.repeat(40), protocolVersion: 2,
  fluxCommonRevision: 'd'.repeat(40), packageSha256,
  files: runtimeFiles,
}
const distributionReceipt = {
  schemaVersion: 1, platform: 'win32', arch: 'x64', packageSha256,
  node: { version: 'v26.15.1', minimumMajor: 24, requiredAbi: '147' },
  files: [
    { path: 'optimstream-runtime-receipt.json', sha256: digest },
    { path: 'native/addon.node', sha256: digest }, { path: 'optimstream.mjs', sha256: digest },
  ],
}

describe('managed OptimStream release contract', () => {
  it('maps only the explicitly supported release platform', () => {
    expect(managedRuntimePlatform('win32', 'x64').assetName).toBe('optimstream-runtime-win32-x64.zip')
    expect(() => managedRuntimePlatform('linux', 'x64')).toThrow('unsupported')
  })

  it('requires runtime files to be covered by the distribution receipt', () => {
    expect(validateManagedRuntimeReceipts(runtimeReceipt, distributionReceipt, target).distributionFiles.has('native/addon.node')).toBe(true)
    expect(() => validateManagedRuntimeReceipts(runtimeReceipt, {
      ...distributionReceipt,
      files: distributionReceipt.files.filter(file => file.path !== 'optimstream.mjs'),
    }, target)).toThrow('does not bind runtime file optimstream.mjs')
  })

  it('rejects tampered package identity and duplicate distribution files', () => {
    expect(() => validateManagedRuntimeReceipts(runtimeReceipt, { ...distributionReceipt, packageSha256: 'b'.repeat(64) }, target)).toThrow('identity is invalid')
    expect(() => validateManagedRuntimeReceipts({ ...runtimeReceipt, protocolVersion: 3 }, distributionReceipt, target)).toThrow('runtime receipt identity is invalid')
    expect(() => validateManagedRuntimeReceipts(runtimeReceipt, {
      ...distributionReceipt,
      files: [...distributionReceipt.files, distributionReceipt.files[0]],
    }, target)).toThrow('duplicate file entry')
  })

  it('rejects Windows path aliases and reserved device names', () => {
    for (const value of ['native/con.txt', 'native/AUX', 'native/foo.', 'native/foo ', 'native/COM¹.txt', 'native/invalid?.node', 'native/x:stream', 'native/' + String.fromCharCode(1) + '.node', 'native/' + String.fromCharCode(31) + '.node']) {
      expect(() => validateManagedRuntimeReceipts(runtimeReceipt, { ...distributionReceipt, files: [...distributionReceipt.files, { path: value, sha256: digest }] }, target)).toThrow('invalid or duplicate file entry')
    }
  })

  it('refuses release downgrades and identifies an upgrade', () => {
    expect(assertManagedRuntimeUpgrade(undefined, '0.9.0')).toBe(true)
    expect(assertManagedRuntimeUpgrade('0.9.0', '0.10.0')).toBe(true)
    expect(assertManagedRuntimeUpgrade('v0.9.0', '0.9.0')).toBe(false)
    expect(() => assertManagedRuntimeUpgrade('0.10.0', '0.9.0')).toThrow('Refusing OptimStream downgrade')
  })

  it('reports scorer and data prerequisites independently from runtime installation', () => {
    expect(managedRuntimePrerequisites(undefined)).toEqual(['compatible external Node executable', 'VMAFx scorer and backend', 'existing OptimStream data directory'])
    expect(managedRuntimePrerequisites({ nodeExecutable: 'C:\\Node\\node.exe', scorerExecutable: 'vmafx.exe', scorerBackend: 'cpu', dataDirectory: 'D:\\OptimStream' })).toEqual([])
  })
})
