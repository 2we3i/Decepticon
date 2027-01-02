# Install a "Decepticon Desktop" shortcut on the user's Desktop that runs
# launch.ps1. Re-running this script overwrites the existing shortcut
# (no duplicates). Target uses an absolute path — if you move the desktop/
# folder, rerun this script to re-pin it.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$launch = Join-Path $here 'launch.ps1'
if (-not (Test-Path $launch)) { throw "launch.ps1 not found next to $PSCommandPath" }

$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'Decepticon Desktop.lnk'

if (Test-Path $lnk) {
  Write-Host ('Replacing existing shortcut at ' + $lnk) -ForegroundColor DarkGray
  Remove-Item -Force $lnk
}

$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnk)
# powershell.exe -NoExit keeps the helper window open on crash/exit so users
# can read the reason (EADDRINUSE, Node missing, etc.) instead of seeing the
# window vanish.
$sc.TargetPath = 'powershell.exe'
$sc.Arguments = '-NoExit -NoProfile -ExecutionPolicy Bypass -File "' + $launch + '"'
$sc.WorkingDirectory = $here
$sc.WindowStyle = 1
$sc.IconLocation = '%SystemRoot%\System32\shell32.dll,14'
$sc.Description = 'Launch the Decepticon Desktop UI (local helper + browser).'
$sc.Save()

Write-Host ('Shortcut installed: ' + $lnk) -ForegroundColor Green
Write-Host ('Target: ' + $launch)
Write-Host ('If you move this folder later, rerun install-shortcut.ps1 to re-pin the path.') -ForegroundColor DarkGray
