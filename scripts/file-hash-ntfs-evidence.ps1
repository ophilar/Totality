param([Parameter(Mandatory=$true)][string]$Source)
$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'NtfsFileEvidence.cs')
$evidence = [NtfsFileEvidence]::Probe($Source)
if ($null -eq $evidence) { '{"status":"unavailable"}' }
else { @{status='observed'; evidence=$evidence} | ConvertTo-Json -Depth 4 -Compress }
