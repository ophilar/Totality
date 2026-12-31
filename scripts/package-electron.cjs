const { statSync } = require('node:fs')

function verifyPackageArtifacts(artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error('Packaging completed without returning any artifacts')
  }
  for (const artifact of artifacts) {
    const stat = statSync(artifact)
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`Packaging returned an invalid or empty artifact: ${artifact}`)
    }
  }
  return artifacts
}

async function packageApplication() {
  process.env.DEBUG = [process.env.DEBUG, 'electron-builder*'].filter(Boolean).join(',')
  try {
    const { build } = require('electron-builder')
    const artifacts = verifyPackageArtifacts(await build({ publish: 'never' }))
    for (const artifact of artifacts) console.info(`[Packaging] Created artifact: ${artifact}`)
  } catch (error) {
    let current = error
    let causeIndex = 0
    while (current instanceof Error) {
      const detail = {
        name: current.name,
        message: current.message,
        code: 'code' in current ? current.code : undefined,
        errno: 'errno' in current ? current.errno : undefined,
        syscall: 'syscall' in current ? current.syscall : undefined,
        hostname: 'hostname' in current ? current.hostname : undefined,
      }
      console.error(`[Packaging] Failure cause ${++causeIndex}:`, JSON.stringify(detail))
      if (current.stack) console.error(current.stack)
      current = current.cause
    }
    if (causeIndex === 0) console.error('[Packaging] Build failed with a non-Error rejection:', error)
    process.exitCode = 1
    // Match electron-builder CLI's terminal failure contract (issue #2940).
    process.once('exit', () => { process.exitCode = 1 })
  }
}

module.exports = { verifyPackageArtifacts }
if (require.main === module) void packageApplication()
