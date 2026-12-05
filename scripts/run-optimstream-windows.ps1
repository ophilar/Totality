# Existing CLI entry point. The actual CPU limit is owned by the shared engine.
$ErrorActionPreference = 'Stop'
if ($args.Count -eq 1 -and $args[0] -eq '--verify-affinity') {
    $module = Join-Path $PSScriptRoot '../src/main/services/transcoding/FfmpegCpuBudget.ts'
    $shell = (Get-Process -Id $PID).Path
    $program = @'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
const { ensureOptimStreamWindowsAffinity } = await import(pathToFileURL(process.argv[1]).href)
const count = await ensureOptimStreamWindowsAffinity()
const mask = id => execFileSync(process.argv[2], ['-NoProfile', '-NonInteractive', '-Command',
  '[Diagnostics.Process]::GetProcessById(' + id + ').ProcessorAffinity.ToInt64()'], { encoding: 'utf8', windowsHide: true }).trim()
const child = execFileSync(process.argv[2], ['-NoProfile', '-NonInteractive', '-Command',
  '[Diagnostics.Process]::GetCurrentProcess().ProcessorAffinity.ToInt64()'], { encoding: 'utf8', windowsHide: true }).trim()
if (child !== mask(process.pid)) throw new Error('Child did not inherit the Windows CPU limit')
console.log('Verified inherited affinity: ' + count + ' logical CPUs')
'@
    & node --input-type=module -e $program $module $shell
} else {
    & node (Join-Path $PSScriptRoot 'optimization-replay.mjs') @args
}
exit $LASTEXITCODE
