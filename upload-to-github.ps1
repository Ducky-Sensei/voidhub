# Uploads the code of this folder to GitHub with your own GitHub access. Run by "Upload to GitHub.cmd".
# Logins, backups and licensed fonts are kept out by .gitignore, and checked again here before anything is sent.
param([string]$Remote = 'git@github.com:Ducky-Sensei/voidhub.git')
$ErrorActionPreference = 'Continue'
Set-Location $PSScriptRoot
function Stop-Here($t) { Write-Host "`n  $t" -ForegroundColor Red; Read-Host "`n  Press Enter to close" | Out-Null; exit 1 }

Write-Host "`n  Upload to GitHub`n" -ForegroundColor Magenta
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Stop-Here 'Git was not found. Install it from git-scm.com.' }
if (-not (Test-Path '.git')) { git init -q; git symbolic-ref HEAD refs/heads/main }
git remote remove origin 2>$null
git remote add origin $Remote
git fetch -q origin
if ($LASTEXITCODE -ne 0) { Stop-Here "GitHub did not let you in at $Remote. Check with:  ssh -T git@github.com" }

# whose name and email will be on it: visible to everyone who can see the repository
$name = git config user.name; $mail = git config user.email
if ($name -and $mail) {
  Write-Host "  The upload will be signed: $name <$mail>"
  if ((Read-Host '  Is that right? (yes/no)') -notmatch '^y') { $name = $null }
}
if (-not $name -or -not $mail) {
  $name = (Read-Host '  Name to show').Trim()
  $mail = (Read-Host '  Email to show (GitHub has a private one for you under Settings > Emails)').Trim()
  if (-not $name -or $mail -notmatch '^\S+@\S+$') { Stop-Here 'A name and an email are needed.' }
  git config user.name $name; git config user.email $mail   # only for this folder
}

# first time, and the repository already holds something (such as a license made on GitHub): build on it, keep those files
git rev-parse -q --verify HEAD *> $null; $first = $LASTEXITCODE -ne 0
git rev-parse -q --verify origin/main *> $null
if ($first -and $LASTEXITCODE -eq 0) {
  git reset -q origin/main
  foreach ($f in @(git ls-files --deleted)) { git checkout -q -- $f }
}

git add -A
$files = @(git diff --cached --name-only --diff-filter=ACMR)
$private = @(git ls-files | Where-Object { $_ -match '(^|/)\.env$|\.dump(\.tmp)?$|(^|/)pi\.json$|^(_to_delete|backups|move|branding)/|\.(ttf|otf)$|TWITCH-SETUP' })
# the real passwords and keys must not appear inside any file either
$values = @()
if (Test-Path '.env') { $values += [IO.File]::ReadAllLines((Join-Path $PSScriptRoot '.env')) | Where-Object { $_ -match '^\w*(PASSWORD|SECRET|TOKEN|KEY)\w*=(.{6,})$' } | ForEach-Object { ($_ -split '=', 2)[1].Trim().Trim('"') } }
if (Test-Path 'pi.json') { $values += ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'pi.json')) | ConvertFrom-Json).key }
foreach ($v in $values) { $private += @(git grep --cached -l -F -e $v 2>$null) }
if ($private.Count) { git reset -q 2>$null; Write-Host '  These would reveal something private:' -ForegroundColor Red; $private | Select-Object -Unique | ForEach-Object { Write-Host "    $_" }; Stop-Here 'Nothing was uploaded.' }

git diff --cached --quiet
if ($LASTEXITCODE -ne 0) {
  Write-Host "`n  $($files.Count) new or changed files:"
  $files | Select-Object -First 15 | ForEach-Object { Write-Host "    $_" }
  if ($files.Count -gt 15) { Write-Host "    ... and $($files.Count - 15) more" }
  $what = (Read-Host "`n  Short note about this change (Enter = 'Update')").Trim()
  if (-not $what) { $what = if ($first) { 'Void hub with Twitch and Discord bots' } else { 'Update' } }
  git commit -q -m $what
  if ($LASTEXITCODE -ne 0) { Stop-Here 'Git could not save the change (see above).' }
}
git push -q -u origin main
if ($LASTEXITCODE -ne 0) { Stop-Here 'GitHub refused the upload (see above). If it says "rejected", there are changes on GitHub that this folder does not have. If it says "permission denied", this PC uses a different GitHub account.' }
Write-Host "`n  Uploaded. GitHub and this folder are the same now." -ForegroundColor Green
Read-Host "`n  Press Enter to close" | Out-Null
