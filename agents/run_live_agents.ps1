[CmdletBinding()]
param([string]$Seller, [string]$Buyer, [string]$SellerHistory, [string]$BuyerHistory, [switch]$Once, [switch]$ShowAvailability)
$ErrorActionPreference = 'Stop'
Push-Location (Split-Path $PSScriptRoot -Parent)
try {
    $options = @()
    if ($Seller) { $options += @('--seller', $Seller) }
    if ($Buyer) { $options += @('--buyer', $Buyer) }
    if ($SellerHistory) { $options += @('--seller-history', $SellerHistory) }
    if ($BuyerHistory) { $options += @('--buyer-history', $BuyerHistory) }
    if ($Once) { $options += '--once' }
    if ($ShowAvailability) { $options += '--show-availability' }
    & .\agents\.venv\Scripts\python.exe -m agents.run_live_agents @options
    if ($LASTEXITCODE) { throw "Trading agent launcher exited with code $LASTEXITCODE" }
} finally {
    Pop-Location
}
