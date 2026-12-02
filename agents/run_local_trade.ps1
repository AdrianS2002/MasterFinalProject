[CmdletBinding()]
param([string]$Bundle, [switch]$Dashboard)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$previousPath = $env:Path
$previousMode = $env:ZK_MODE
$previousBundle = $env:ZK_BUNDLE
$previousModelMode = $env:SMOKE_LLM
Push-Location $root
try {
    $installed = (Invoke-RestMethod 'http://localhost:11434/api/tags' -TimeoutSec 5).models.name
    if ($installed -notcontains 'qwen3.5:4b') { throw 'Install the demo model with ollama pull qwen3.5:4b.' }
    $env:ZK_MODE = 'real'
    $env:SMOKE_LLM = 'ollama'
    if (!$Bundle) {
        $env:Path = (Resolve-Path zkml/.venv/Scripts).Path + ';' + $previousPath
        $run = Join-Path $root ('zkml/work/trade-' + [guid]::NewGuid())
        New-Item -ItemType Directory -Force (Split-Path $run -Parent) | Out-Null
        & .\zkml\.venv\Scripts\python.exe -m pytest -q zkml/tests/test_pipeline.py::test_real_proof --basetemp $run
        if ($LASTEXITCODE) { throw 'Test bundle setup failed.' }
        $Bundle = Join-Path $run 'test_real_proof0/bundle'
    }
    $env:ZK_BUNDLE = (Resolve-Path $Bundle).Path
    Set-Location blockchain-api
    & .\node_modules\.bin\hardhat.cmd run integration/trading_smoke.js
    if ($LASTEXITCODE) { throw 'Two-agent verification failed.' }
    if ($Dashboard) {
        Set-Location (Join-Path $root 'licentaFront')
        Write-Host 'Open http://localhost:4300/trade-demo . Press Ctrl+C to stop the demo dashboard.'
        & .\node_modules\.bin\ng.cmd serve --host localhost --port 4300
        if ($LASTEXITCODE) { throw 'Angular demo server exited.' }
    }
} finally {
    $env:Path = $previousPath
    $env:ZK_MODE = $previousMode
    $env:ZK_BUNDLE = $previousBundle
    $env:SMOKE_LLM = $previousModelMode
    Pop-Location
}
