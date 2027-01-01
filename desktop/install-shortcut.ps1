# Install a "Decepticon Desktop" shortcut on the user's Desktop that runs
# launch.ps1. The shortcut points at powershell.exe so double-clicking it
# opens a helper window and the default browser.
#
# Re-running the script overwrites the existing shortcut (no duplicates).

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$launch = Join-Path $here 'launch.ps1'
if (-not (Test-Path $launch)) { throw "launch.ps1 not found next to $PSCommandPath" }

$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'Decepticon Desktop.lnk'

$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnk)
$sc.TargetPath = 'powershell.exe'
$sc.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $launch + '"'
$sc.WorkingDirectory = $here
$sc.WindowStyle = 1
$sc.IconLocation = '%SystemRoot%\System32\shell32.dll,14'
$sc.Description = 'Launch the Decepticon Desktop UI (local helper + browser).'
$sc.Save()

Write-Host ('Shortcut installed: ' + $lnk) -ForegroundColor Green
Write-Host ('Target: ' + $launch)
