# Gets everything ready to stream: OBS, dashboard, browser and Discord, arranged on the right monitor.
# The hub itself runs on the Raspberry Pi all the time (pi.json). Without pi.json it runs on this PC and is started here.
# Normally run by double-clicking "Start Void.cmd".
param([switch]$NoBrowser, [switch]$NoObs)
$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot
$Host.UI.RawUI.WindowTitle = 'Start Void'
. "$PSScriptRoot\pi\common.ps1"

Write-Host "`n  VOID - starting up`n" -ForegroundColor Magenta

# 1. The hub
$pi = Get-Pi
if ($pi) {
  Write-Host '  Looking for the hub on the Pi...'
  $hub = Find-Hub 40
  if ($hub) { Write-Host "  Hub is up: $hub" -ForegroundColor Green }
  else {
    Write-Host "  The hub on the Pi does not answer ($($pi.url), $($pi.ip)). Is the Pi switched on and in the same network?" -ForegroundColor Red
    Write-Host '  Your windows are arranged anyway. Run Start Void again when the Pi is back.' -ForegroundColor Yellow
  }
} else {
  if (-not (Start-DockerHere)) { Write-Host '  Docker did not start.' -ForegroundColor Red; Read-Host '  Press Enter to close'; exit 1 }
  Write-Host '  Starting the hub...'
  # --build picks up changed pages and code (quick when nothing changed); without internet the last build is used
  docker compose up -d --build 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Host '  Could not update the hub, starting the last working version.  Details: docker compose build' -ForegroundColor Yellow
    docker compose up -d 2>&1 | Out-Null
  }
  $hub = 'http://localhost:8620'; $ok = $false
  for ($i = 0; $i -lt 30 -and -not $ok; $i++) {
    try { Invoke-RestMethod http://127.0.0.1:8620/api/health -TimeoutSec 2 | Out-Null; $ok = $true } catch { Start-Sleep -Seconds 2 }
  }
  if (-not $ok) { Write-Host '  Hub did not answer. Check:  docker compose logs hub' -ForegroundColor Red; Read-Host '  Press Enter to close'; exit 1 }
  Write-Host "  Hub is up: $hub" -ForegroundColor Green
}

# 2. OBS (the hub connects to it automatically, whenever it is open)
if (-not $NoObs -and -not (Get-Process obs64 -ErrorAction SilentlyContinue)) {
  $obs = "$env:ProgramFiles\obs-studio\bin\64bit\obs64.exe"
  # preferred: as admin via the task from install-obs-admin.ps1 (GPU priority keeps browser sources smooth while gaming)
  schtasks /query /tn 'Void - OBS (admin)' *> $null
  if ($LASTEXITCODE -eq 0) { Write-Host '  Starting OBS (admin)...'; schtasks /run /tn 'Void - OBS (admin)' | Out-Null }
  elseif (Test-Path $obs) {
    Write-Host '  Starting OBS... (not as admin: run install-obs-admin.ps1 once for smoother browser sources)' -ForegroundColor Yellow
    Start-Process $obs -WorkingDirectory (Split-Path $obs)
  }
}

# 3. Windows on the right monitor: dashboard | browser / OBS | Discord.
#    Missing windows are started as you; the admin task then moves all of them (OBS needs admin to be moved).
$firefoxExe = @("$env:ProgramFiles\Firefox Developer Edition\firefox.exe", "$env:ProgramFiles\Mozilla Firefox\firefox.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $NoBrowser -and $firefoxExe) {
  & "$PSScriptRoot\arrange-windows.ps1" -HubUrl $hub
  schtasks /query /tn 'Void - arrange windows' *> $null
  if ($LASTEXITCODE -eq 0) { schtasks /run /tn 'Void - arrange windows' | Out-Null }
  else { Write-Host '  OBS was not moved: run install-obs-admin.ps1 once.' -ForegroundColor Yellow }
}
# fallback without Firefox: the dashboard in your normal browser
elseif (-not $NoBrowser -and $hub) { Start-Process "$hub/dashboard" }

# 4. Newest backup from the Pi, so your records are never only on one machine. Only works with an SSH key (no password prompt here).
if ($pi -and $hub -and (Get-Command ssh -ErrorAction SilentlyContinue)) {
  $quiet = '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4'
  $newest = ssh @quiet $pi.ssh 'ls -t ~/void-hub/backups/void-*.dump 2>/dev/null | head -1' 2>$null
  if ($LASTEXITCODE -eq 0 -and $newest) {
    $name = "$newest".Trim().Split('/')[-1]
    if (-not (Test-Path "backups\$name")) {
      scp @quiet "$($pi.ssh):void-hub/backups/$name" "backups/$name" 2>$null
      if ($LASTEXITCODE -eq 0) { Write-Host "  Backup copied from the Pi: $name" -ForegroundColor Green }
    }
  }
}

Write-Host "`n  All set. You can close this window.`n" -ForegroundColor Green
Start-Sleep -Seconds 4
