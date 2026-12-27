# Shared by Start Void, arrange-windows and the Pi scripts. pi.json exists once the hub lives on the Raspberry Pi.
$script:VoidRoot = Split-Path $PSScriptRoot

function Get-Pi {
  $file = Join-Path $script:VoidRoot 'pi.json'
  if (Test-Path $file) { return [IO.File]::ReadAllText($file) | ConvertFrom-Json }
  return $null
}
# Introduces this PC to the hub on the Pi: the hub then lets it in and knows where OBS is.
function Send-Hello([string]$url, [string]$key) {
  try { return [bool](Invoke-RestMethod "$url/api/pc/hello" -Method Post -ContentType 'application/json' -Body (@{ key = $key } | ConvertTo-Json) -TimeoutSec 6).ok }
  catch { return $false }
}
# Address of the hub that works right now, or $null. Falls back to the number when voidhub.local cannot be found.
function Find-Hub([int]$Seconds = 0) {
  $pi = Get-Pi
  if (-not $pi) { return 'http://localhost:8620' }
  $until = (Get-Date).AddSeconds($Seconds)
  do {
    foreach ($u in @($pi.url, 'http://voidhub.local:8620', ($pi.url -replace 'voidhub\.local', $pi.ip), "http://$($pi.ip):8620") | Select-Object -Unique) { if (Send-Hello $u $pi.key) { return $u } }
    if ((Get-Date) -lt $until) { Start-Sleep -Seconds 2 }
  } while ((Get-Date) -lt $until)
  return $null
}

function Test-Docker {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { return $false }
  $ErrorActionPreference = 'Continue'
  docker info *> $null
  return $LASTEXITCODE -eq 0
}
# Docker on this PC: only needed while the hub runs here.
function Start-DockerHere {
  # Docker Desktop is either installed only for you (AppData) or for all users (Program Files)
  $dir = @("$env:LOCALAPPDATA\Programs\DockerDesktop", "$env:ProgramFiles\Docker\Docker") | Where-Object { Test-Path "$_\Docker Desktop.exe" } | Select-Object -First 1
  if ($dir) { $env:PATH = "$dir\resources\bin" + [IO.Path]::PathSeparator + $env:PATH }
  if (Test-Docker) { return $true }
  if (-not $dir) { Write-Host '  Docker Desktop was not found.' -ForegroundColor Red; return $false }
  Write-Host '  Starting Docker Desktop...'
  Start-Process "$dir\Docker Desktop.exe"
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Seconds 3; if (Test-Docker) { return $true } }
  return $false
}

$script:ObsRule = 'Void hub to OBS'
function Test-ObsRule { try { return [bool](Get-NetFirewallRule -DisplayName $script:ObsRule -ErrorAction Stop) } catch { return $false } }
# Lets devices in the home network reach the OBS remote control (which has its own password). Asks for admin rights.
function Add-ObsRule($port) {
  $cmd = "New-NetFirewallRule -DisplayName '$($script:ObsRule)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port -RemoteAddress LocalSubnet"
  try { Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile', '-Command', $cmd } catch { }
  if (Test-ObsRule) { Write-Host '  OBS can be reached by the Pi.' -ForegroundColor Green }
  else { Write-Host '  Not allowed. Scene changes, sound setup and "Add module" will not work until you allow it: run "Update Pi" to be asked again.' -ForegroundColor Yellow }
}
