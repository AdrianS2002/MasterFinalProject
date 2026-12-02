[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    & .\agents\.venv\Scripts\python.exe -m agents.local_stack --stop
    if ($LASTEXITCODE) { throw "Stack shutdown request failed with code $LASTEXITCODE" }
} finally {
    Pop-Location
}
