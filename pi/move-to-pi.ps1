# Moves the hub, its database and its logins from this PC to the Raspberry Pi, or (-Update) sends changed code there.
# Run by "Move to Pi.cmd" and "Update Pi.cmd".
param([switch]$Update, [string]$Target)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
Set-Location $root
. "$PSScriptRoot\common.ps1"
$bundle = Join-Path ([IO.Path]::GetTempPath()) 'void-hub-bundle.tar.gz'
$move = Join-Path $root 'move'
$stopped = $false; $done = $false

function Title($t) { Write-Host "`n  $t" -ForegroundColor Magenta }
function Good($t) { Write-Host "  $t" -ForegroundColor Green }
# Runs a program, stops with a readable message when it fails. Windows PowerShell treats any text on stderr as an error, so that is relaxed here.
function Run([string]$what, [scriptblock]$cmd) {
  $ErrorActionPreference = 'Continue'
  & $cmd
  if ($LASTEXITCODE -ne 0) { throw "$what failed (see above)." }
}
function Save([string]$file, [string[]]$lines) { [IO.File]::WriteAllText($file, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false))) }

try {
  $pi = Get-Pi
  # the tar that comes with Windows: the one from Git does not understand C:\ paths
  $tar = "$env:SystemRoot\System32\tar.exe"; if (-not (Test-Path $tar)) { $tar = 'tar' }
  foreach ($tool in 'ssh', 'scp', $tar) { if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "'$tool' was not found on this PC." } }
  if ($Update -and -not $pi) { throw 'The hub is not on the Pi yet. Use "Move to Pi" first.' }
  if ($pi -and -not $Update) {
    Write-Host "`n  The hub already lives on the Pi ($($pi.url))." -ForegroundColor Yellow
    Write-Host '  To send changed code there, use "Update Pi".'
    Write-Host '  Moving again would REPLACE everything recorded on the Pi since then with the older data on this PC.'
    if ((Read-Host '  Type REPLACE to do that anyway, or press Enter to stop') -cne 'REPLACE') { Write-Host '  Nothing was changed.'; exit 0 }
  }
  if (-not $Target) { if ($pi) { $Target = $pi.ssh } else { $Target = (Read-Host '  How do you connect to the Pi? (what you type after "ssh", e.g. ubuntu@192.168.1.20)').Trim() -replace '^ssh\s+', '' } }
  if ($Target -notmatch '^[\w.@:-]+$' -or $Target.StartsWith('-')) { throw "'$Target' does not look like an SSH address." }

  Title 'Connecting to the Pi (it may ask for your password a few times)'
  $answer = Run 'Connecting' { ssh $Target 'echo VOID $(ip -4 route get 1.1.1.1 | grep -o ''src [0-9.]*'')' }
  $line = @($answer | Where-Object { $_ -like 'VOID *' })[0]
  if (-not $line) { throw 'The Pi did not answer as expected.' }
  $ip = ("$line".Trim() -split '\s+')[2]   # its IPv4 address in your network
  if ($ip -notmatch '^\d+\.\d+\.\d+\.\d+$') { throw 'Could not read the network address of the Pi. Is it connected to your network?' }
  Good "Connected to $Target ($ip)"

  $obsPort = if ([IO.File]::ReadAllText((Join-Path $root '.env')) -match '(?m)^OBS_URL=.*:(\d+)') { $Matches[1] } else { 4455 }
  if (Test-Path $move) { Remove-Item $move -Recurse -Force }
  $parts = 'docker-compose.yml', 'hub', 'pi', 'sounds'
  if (-not $Update) {
    Write-Host "`n  This will:"
    Write-Host '   1. stop the hub on this PC (two running hubs would answer everything twice)'
    Write-Host '   2. copy the program, the whole database and your logins to the Pi'
    Write-Host '   3. compare the number of records on both sides, and start the hub there'
    Write-Host '  Nothing is deleted on this PC. If anything fails, the hub here is started again.'
    if ((Read-Host "`n  Go ahead? (yes/no)") -notmatch '^y') { Write-Host '  Nothing was changed.'; exit 0 }

    Title 'Reading the database on this PC'
    if (-not (Start-DockerHere)) { throw 'Docker did not start on this PC, and the database is inside it.' }
    New-Item -ItemType Directory $move | Out-Null
    Run 'Starting the database' { docker compose up -d --wait db }
    $stopped = $true
    Run 'Stopping the hub' { docker compose stop hub backup }
    Run 'Reading the database' { docker compose exec -T db pg_dump -Fc -U void -f /tmp/void.dump void }
    Run 'Saving the database' { docker compose cp db:/tmp/void.dump move/void.dump }
    Run 'Counting' { docker compose cp pi/counts.sql db:/tmp/counts.sql }
    $counts = Run 'Counting' { docker compose exec -T db psql -U void -d void -At -f /tmp/counts.sql }
    Run 'Tidying up' { docker compose exec -T -u root db rm -f /tmp/void.dump /tmp/counts.sql }
    Save (Join-Path $move "counts-pc.txt") $counts
    $counts | ForEach-Object { Write-Host "    $_" }
    # a copy that stays on this PC
    Copy-Item (Join-Path $move "void.dump") (Join-Path (Join-Path $root "backups") "pc-before-move-$(Get-Date -Format 'yyyy-MM-dd-HHmmss').dump")

    # settings for the Pi: the same, but OBS is on another computer there, and the hub gets a key
    if ($pi) { $key = $pi.key } else { $b = New-Object byte[] 32; $rng = [Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($b); $key = -join ($b | ForEach-Object { $_.ToString('x2') }) }
    $keep = @(foreach ($l in [IO.File]::ReadAllLines((Join-Path $root '.env'))) {
      if ($l -match '^[A-Z_]+=' -and $l -notmatch '^(OBS_URL|BACKUP_DIR|HUB_KEY|HUB_BIND|OVERLAY_BASE|ALLOWED_IPS)=') { $l }
    })
    Save (Join-Path $move "env") ($keep + "OBS_URL=ws://127.0.0.1:$obsPort" + 'BACKUP_DIR=./backups' + "HUB_KEY=$key")
    $parts += 'move'
  }

  Title 'Copying to the Pi'
  Run 'Packing' { & $tar -czf $bundle --exclude 'hub/node_modules' --exclude 'hub/dist' @parts }
  Run 'Copying' { scp $bundle "${Target}:void-hub-bundle.tar.gz" }
  # old code is replaced, data and settings stay
  Run 'The setup on the Pi' { ssh -t $Target 'umask 077 && mkdir -p ~/void-hub && cd ~/void-hub && rm -rf hub pi move && tar --warning=no-unknown-keyword -xzf ~/void-hub-bundle.tar.gz && rm -f ~/void-hub-bundle.tar.gz && chmod -R go+rX hub sounds && bash pi/install.sh' }

  if ($Update) { $key = $pi.key }
  Title 'Opening it from this PC'
  $found = $null
  foreach ($u in 'http://voidhub.local', 'http://voidhub.local:8620', "http://$ip", "http://${ip}:8620") { if (Send-Hello $u $key) { $found = $u; break } }
  if (-not $found) { throw "The hub runs on the Pi, but this PC cannot reach it at $ip. A firewall on the Pi may block it." }
  $url = $found -replace [regex]::Escape($ip), 'voidhub.local'
  if ($url -ne $found) { Write-Host '  Windows cannot find voidhub.local yet. Start Void will use the number address until it can.' -ForegroundColor Yellow }
  Save (Join-Path $root 'pi.json') (@{ ssh = $Target; url = $url; ip = $ip; key = $key } | ConvertTo-Json)
  $done = $true
  if (-not $Update) { docker compose stop }   # stays off, also after a restart of this PC; the data stays there
  Good "Hub:     $url"
  Good "Status:  $($url -replace 'voidhub', 'pi-status')"
  if (-not (Test-ObsRule)) {
    Write-Host "`n  The hub on the Pi needs to reach OBS on this PC (port $obsPort). Windows asks for permission once."
    Add-ObsRule $obsPort
  }
  $done = $true
  Good 'Done.'
} catch {
  Write-Host "`n  $($_.Exception.Message)" -ForegroundColor Red
  if ($stopped -and -not $done -and $pi) {
    Write-Host '  Starting the hub on the Pi again, as it was before...'
    $ErrorActionPreference = 'Continue'
    docker compose stop
    ssh -t $Target 'cd ~/void-hub && { docker compose up -d 2>/dev/null || sudo docker compose up -d; }'
  } elseif ($stopped -and -not $done) {
    Write-Host '  Starting the hub on this PC again. First making sure none is left running on the Pi...'
    $ErrorActionPreference = 'Continue'
    ssh -t $Target 'cd ~/void-hub 2>/dev/null && [ -f .env ] || exit 0; docker compose stop hub 2>/dev/null || sudo docker compose stop hub'
    if ($LASTEXITCODE -eq 0) { docker compose up -d; if ($LASTEXITCODE -eq 0) { Good 'The hub runs on this PC again, as before.' } }
    else { Write-Host '  Could not check the Pi, so the hub on this PC stays off for now. Run "Move to Pi" again, or start it here with: docker compose up -d' -ForegroundColor Yellow }
  }
  $failed = $true
} finally {
  # these held your logins
  foreach ($x in $bundle, $move) { if (Test-Path $x) { Remove-Item $x -Recurse -Force } }
}
Read-Host "`n  Press Enter to close" | Out-Null
if ($failed) { exit 1 }
