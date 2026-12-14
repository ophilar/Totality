$ErrorActionPreference = 'Stop'
# The optimizer is installed independently, like FFmpeg.
$executable = if ($env:OPTIMSTREAM_EXECUTABLE) {
    Get-Command -Name $env:OPTIMSTREAM_EXECUTABLE -CommandType Application -ErrorAction Stop
} else {
    Get-Command -Name optimstream -CommandType Application -ErrorAction Stop
}
& $executable.Source @args
exit $LASTEXITCODE
