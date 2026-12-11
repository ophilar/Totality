param([Parameter(Mandatory=$true)][string]$Source, [switch]$LockedHash, [string]$Prior)
$ErrorActionPreference = 'Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'NtfsFileEvidence.cs')
if ($LockedHash) {
    $previous = $null
    $digest = $null
    if ($Prior) {
        $receipt = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Prior)) | ConvertFrom-Json
        $previous = New-Object 'NtfsFileEvidence+Evidence'
        foreach ($key in @('Volume','Serial','FileId','Bytes','JournalId','Usn')) {
            $previous.$key = [string]$receipt.evidence.$key
        }
        $previous.CloseRecord = ($receipt.evidence.CloseRecord -is [bool]) -and $receipt.evidence.CloseRecord
        $digest = [string]$receipt.sha256
    }
    $result = [NtfsFileEvidence]::HashLocked($Source, $previous, $digest)
    if ($null -eq $result) { '{"status":"unavailable"}' }
    else { @{status='observed'; lockedHash=$result} | ConvertTo-Json -Depth 6 -Compress }
} else {
    $evidence = [NtfsFileEvidence]::Probe($Source)
    if ($null -eq $evidence) { '{"status":"unavailable"}' }
    else { @{status='observed'; evidence=$evidence} | ConvertTo-Json -Depth 4 -Compress }
}
