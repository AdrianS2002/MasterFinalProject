[CmdletBinding()]
param([switch]$RunPSO, [switch]$RunAgents)
$ErrorActionPreference = 'Stop'
$mysql = Get-Service -Name MySQL80 -ErrorAction SilentlyContinue
if (!$mysql -or $mysql.Status -ne 'Running') {
    Write-Warning 'MySQL80 is not running. Start the configured MySQL server before deployment.'
    if (!$env:DB_HOST) { throw 'Start-Service MySQL80, then rerun start_all.ps1.' }
}
Push-Location $PSScriptRoot
try {
    $options = @()
    if ($RunPSO) { $options += '--pso' }
    if ($RunAgents) { $options += '--agents' }
    & .\agents\.venv\Scripts\python.exe -u -m agents.local_stack @options
    if ($LASTEXITCODE) { throw "Stack launcher exited with code $LASTEXITCODE" }
} finally {
    Pop-Location
}
