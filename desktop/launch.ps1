# Decepticon Desktop launcher (Windows).
#
# Preflight: Node >= 18, npm, docker daemon reachable (non-fatal — you can
# still manage .env and engagements without Docker up), port 8765 free.
# First launch installs the one dependency (express). Helper stays in the
# foreground; Ctrl+C stops it.

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

function Info($msg)    { Write-Host "[decepticon-desktop] $msg" -ForegroundColor DarkGray }
function Success($msg) { Write-Host "[decepticon-desktop] $msg" -ForegroundColor Green }
function Warn($msg)    { Write-Host "[decepticon-desktop] $msg" -ForegroundColor Yellow }
function Fail($msg)    { Write-Host "[decepticon-desktop] $msg" -ForegroundColor Red; exit 1 }

# ── preflight ────────────────────────────────────────────────────────────
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Fail 'Node.js (18+) is required. Install from https://nodejs.org/ and rerun.'
}
try {
  $nv = (& node --version) -replace '^v',''
  $major = [int]($nv.Split('.')[0])
  if ($major -lt 18) { Fail "Node $nv is too old — need 18+. Upgrade via https://nodejs.org/." }
} catch { Fail 'Could not run `node --version`.' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm is required (ships with Node.js).' }

$docker = Get-Command docker -ErrorAction SilentlyContinue
if (-not $docker) { Warn 'docker not found on PATH — the Services tab will not work. Install Docker Desktop to use it.' }
else {
  try { & docker info --format '{{.ServerVersion}}' 2>$null | Out-Null; if ($LASTEXITCODE -ne 0) { Warn 'docker daemon is not reachable — start Docker Desktop to use the Services tab.' } }
  catch { Warn 'docker daemon probe failed — is Docker Desktop running?' }
}

$port = $env:DECEPTICON_DESKTOP_PORT
if (-not $port) { $port = 8765 }
$portN = [int]$port
try {
  $busy = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $portN -ErrorAction SilentlyContinue
  if ($busy) {
    Warn "Port $port on 127.0.0.1 is already in use."
    Warn 'Close the other Decepticon Desktop window, or set DECEPTICON_DESKTOP_PORT=<other> and relaunch.'
  }
} catch {}

if (-not (Test-Path 'node_modules')) {
  Info 'first run: installing dependencies (npm install)...'
  try {
    npm install --no-audit --no-fund --loglevel=error
  } catch { Fail 'npm install failed. Behind a corporate proxy? Set HTTPS_PROXY / HTTP_PROXY and rerun.' }
  if ($LASTEXITCODE -ne 0) { Fail 'npm install failed. Behind a corporate proxy? Set HTTPS_PROXY / HTTP_PROXY and rerun.' }
}

Write-Host ''
Write-Host 'Decepticon Desktop' -ForegroundColor White
Write-Host ('  UI:     http://127.0.0.1:' + $port + '/')
Write-Host ('  helper: ' + (Resolve-Path .).Path)
Write-Host ''
Write-Host 'Press Ctrl+C in this window to stop the helper.' -ForegroundColor DarkGray
Write-Host ''

# Open the browser a moment after the helper starts.
Start-Job -ScriptBlock {
  param($p)
  Start-Sleep -Seconds 1
  try { Start-Process ('http://127.0.0.1:' + $p + '/') } catch {}
} -ArgumentList $port | Out-Null

# Run the helper in-process so Ctrl+C stops it.
try { node .\server.js } catch { Fail ('helper exited: ' + $_.Exception.Message) }
