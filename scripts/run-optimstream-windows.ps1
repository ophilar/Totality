$ErrorActionPreference = 'Stop'
# The optimizer is installed independently, like FFmpeg.
if ($env:OPTIMSTREAM_EXECUTABLE -and [IO.Path]::GetExtension($env:OPTIMSTREAM_EXECUTABLE) -eq '.mjs') {
    & node $env:OPTIMSTREAM_EXECUTABLE @args
    exit $LASTEXITCODE
}
$executable = if ($env:OPTIMSTREAM_EXECUTABLE) {
    Get-Command -Name $env:OPTIMSTREAM_EXECUTABLE -CommandType Application -ErrorAction Stop
} else {
    Get-Command -Name optimstream -CommandType Application -ErrorAction Stop
}
& $executable.Source @args
exit $LASTEXITCODE
