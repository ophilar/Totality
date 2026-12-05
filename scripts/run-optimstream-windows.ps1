# Run the existing OptimStream CLI with a real, inherited Windows CPU affinity.
# Use a separate PowerShell process: powershell -NoProfile -File scripts/run-optimstream-windows.ps1 <existing CLI arguments>
$ErrorActionPreference = 'Stop'
$self = [Diagnostics.Process]::GetCurrentProcess()
$original = $self.ProcessorAffinity
$selected = [long]0
$count = 0
for ($i = 0; $i -lt 64 -and $count -lt 8; $i++) {
    $bit = [long]1 -shl $i
    if (($original.ToInt64() -band $bit) -ne 0) {
        $selected = $selected -bor $bit
        $count++
    }
}
if ($count -eq 0) { throw 'No available logical CPUs for OptimStream.' }
try {
    $self.ProcessorAffinity = [IntPtr]$selected
    if ($self.ProcessorAffinity.ToInt64() -ne $selected) { throw 'Windows did not apply the OptimStream CPU affinity.' }
    if ($args.Count -eq 1 -and $args[0] -eq '--verify-affinity') {
        $shell = (Get-Process -Id $PID).Path
        $inherited = & $shell -NoProfile -NonInteractive -Command '[Diagnostics.Process]::GetCurrentProcess().ProcessorAffinity.ToInt64()'
        if ($LASTEXITCODE -ne 0 -or [long]$inherited -ne $selected) { throw 'Child did not inherit the CPU limit.' }
        Write-Output "Verified inherited affinity: $count logical CPUs"
    } else {
        & node (Join-Path $PSScriptRoot 'optimization-replay.mjs') @args
        $code = $LASTEXITCODE
    }
} finally {
    $self.ProcessorAffinity = $original
}
if ($null -ne $code) { exit $code }
