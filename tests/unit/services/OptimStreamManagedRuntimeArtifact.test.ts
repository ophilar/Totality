import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { verifyManagedRuntimeArchiveBytes } from '../../../src/main/services/OptimStreamManagedRuntime.mjs'

const archivePath=process.env.OPTIMSTREAM_RUNTIME_ARCHIVE
const archiveDigest=process.env.OPTIMSTREAM_RUNTIME_ARCHIVE_SHA256

describe.skipIf(!archivePath||!archiveDigest)('producer OptimStream runtime archive',()=>{
  it('verifies the actual release bytes, complete payload manifest, protocol, and external Node ABI',async()=>{
    const bytes=await readFile(archivePath!)
    const installation=await verifyManagedRuntimeArchiveBytes(bytes,archiveDigest!)
    expect(installation.version).toBe('0.9.0')
    expect(installation.protocolVersion).toBe(2)
    expect(installation.runtimeReceipt.files).toHaveLength(151)
    expect(installation.distributionReceipt.files).toHaveLength(152)
    expect(installation.nodeExecutable,installation.nodeError).toBeTruthy()
    expect(installation.distributionReceipt.node).toMatchObject({version:'v26.15.1',minimumMajor:24,requiredAbi:'147'})
  })
})
