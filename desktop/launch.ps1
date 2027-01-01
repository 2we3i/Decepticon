# Decepticon Desktop — launcher.
#
# 1) Ensures dependencies are installed (`npm ci` first run).
# 2) Starts the local Node helper (server.js) that serves the UI.
# 3) Opens the UI in the user's default browser.
#
# No elevated privileges needed. Close the PowerShell window or Ctrl+C here
# to stop the helper. Decepticon's Docker stack keeps running independently
# (manage it from the UI's Services tab or with `decepticon stop`).

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

function Fail($msg) { Write-Host "[decepticon-desktop] $msg" -ForegroundColor Red; exit 1 }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Fail 'Node.js (v18+) is required. Install from https://nodejs.org/ and rerun.'
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  Fail 'npm is required (ships with Node.js).'
}

if (-not (Test-Path 'node_modules')) {
  Write-Host '[decepticon-desktop] first run: installing dependencies (npm install)...' -ForegroundColor DarkGray
  npm install --no-audit --no-fund --loglevel=error
  if ($LASTEXITCODE -ne 0) { Fail 'npm install failed.' }
}

$port = $env:DECEPTICON_DESKTOP_PORT
if (-not $port) { $port = 8765 }

Write-Host ''
Write-Host 'Decepticon Desktop' -ForegroundColor White
Write-Host ('  UI:     http://127.0.0.1:' + $port + '/')
Write-Host ('  helper: ' + (Resolve-Path .).Path)
Write-Host ''

# Open the browser a moment after the helper starts.
Start-Job -ScriptBlock {
  param($p)
  Start-Sleep -Seconds 1
  try { Start-Process ('http://127.0.0.1:' + $p + '/') } catch {}
} -ArgumentList $port | Out-Null

# Run the helper in-process so Ctrl+C stops it.
node .\server.js
