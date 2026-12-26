# One-time setup of two Windows scheduled tasks that run with admin rights, without a UAC prompt each time:
#   "Void - OBS (admin)"       starts OBS as admin: GPU priority keeps browser sources (Void, chat, alerts)
#                              smooth while a game uses the graphics card
#   "Void - arrange windows"   moves dashboard, browser, OBS and Discord into the 2x2 grid on the right monitor
#                              (only an admin process may move OBS's admin window; it never starts programs)
# "Start Void" uses both when they exist. Tasks that already exist are kept as they are.
# Run once (it asks for admin rights itself):  powershell -ExecutionPolicy Bypass -File install-obs-admin.ps1
# Remove again:  schtasks /delete /tn "Void - OBS (admin)" /f   and   schtasks /delete /tn "Void - arrange windows" /f
$ErrorActionPreference = 'Stop'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  # relaunch elevated once; the tasks themselves then never need a prompt again
  Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-User', "`"$env:USERDOMAIN\$env:USERNAME`""
  exit
}

$user = if ($args.Count -ge 2 -and $args[0] -eq '-User') { $args[1] } else { "$env:USERDOMAIN\$env:USERNAME" }
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$failed = $false

function Add-Task([string]$name, $action, [string]$description) {
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Write-Host "Task '$name' already exists, kept." -ForegroundColor Green; return }
  try {
    Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Settings $settings -Description $description | Out-Null
    Write-Host "Task '$name' created for $user." -ForegroundColor Green
  } catch { Write-Host "Task '$name' failed: $($_.Exception.Message)" -ForegroundColor Red; $script:failed = $true }
}

$obs = "$env:ProgramFiles\obs-studio\bin\64bit\obs64.exe"
if (Test-Path $obs) {
  Add-Task 'Void - OBS (admin)' (New-ScheduledTaskAction -Execute $obs -WorkingDirectory (Split-Path $obs)) 'Starts OBS as administrator (GPU priority) for the Void stream setup.'
} else { Write-Host "OBS not found at $obs" -ForegroundColor Red; $failed = $true }

$arrange = Join-Path $PSScriptRoot 'arrange-windows.ps1'
Add-Task 'Void - arrange windows' (New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $PSScriptRoot `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$arrange`" -NoLaunch -WaitSeconds 5") `
  'Moves dashboard, browser, OBS and Discord into the 2x2 grid on the right monitor.'

if ($failed) { Read-Host 'Something failed (see above). Press Enter to close' } else { Start-Sleep -Seconds 3 }
