# Puts the stream windows in a 2x2 grid on the right-most monitor:
#   top left: Void dashboard (Firefox)              top right: StreamElements + Twitch Stream Manager (Firefox, 2 tabs)
#   bottom left: Discord                            bottom right: OBS
# Starts whatever is missing. Run by "Start Void" (as admin, because OBS runs as admin and Windows only
# lets an admin process move admin windows). Run it again any time to tidy up:  .\arrange-windows.ps1
# -NoLaunch: only move windows, never start anything (used by the admin task, so Firefox/Discord never run as admin)
param([int]$WaitSeconds = 45, [switch]$NoLaunch, [string]$HubUrl)
$ErrorActionPreference = 'Continue'
# The tabs of the second browser window. Change or add pages here.
$StreamPages = 'https://streamelements.com/dashboard', 'https://dashboard.twitch.tv/u/thegrumpyvoid/stream-manager'
if (-not $NoLaunch -and -not $PSBoundParameters.ContainsKey('HubUrl')) { . "$PSScriptRoot\pi\common.ps1"; $HubUrl = Find-Hub 10 }

Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Win {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hgt, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public class Info { public IntPtr Handle; public uint Pid; public string Title; public string Class; }
  public static List<Info> TopWindows() {
    var list = new List<Info>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;   // visible, no owner = real app window
      var t = new StringBuilder(512); GetWindowText(h, t, 512); if (t.Length == 0) return true;
      var c = new StringBuilder(256); GetClassName(h, c, 256); uint pid; GetWindowThreadProcessId(h, out pid);
      list.Add(new Info { Handle = h, Pid = pid, Title = t.ToString(), Class = c.ToString() }); return true;
    }, IntPtr.Zero);
    return list;
  }
}
'@
# real pixels on every monitor (the 4K screen is scaled)
[void][Win]::SetThreadDpiAwarenessContext([IntPtr](-4))

$firefox = "$env:ProgramFiles\Firefox Developer Edition\firefox.exe"
if (-not (Test-Path $firefox)) { $firefox = "$env:ProgramFiles\Mozilla Firefox\firefox.exe" }

function Get-AppWindows([string]$proc) {
  $ids = @(Get-Process $proc -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })
  [Win]::TopWindows() | Where-Object { $ids -contains $_.Pid }
}
function Wait-Window([scriptblock]$find, [string]$what) {
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  do { $w = & $find; if ($w) { return $w }; Start-Sleep -Milliseconds 500 } while ((Get-Date) -lt $deadline)
  Write-Host "  $what did not appear" -ForegroundColor Yellow; return $null
}
function Move-Into($win, $x, $y, $w, $h) {
  if (-not $win) { return }
  $hwnd = $win.Handle
  [void][Win]::ShowWindow($hwnd, 9)   # restore if minimized/maximized
  Start-Sleep -Milliseconds 150
  # Windows 10/11 frames have invisible borders: measure them and compensate, so the windows touch exactly
  $outer = New-Object Win+RECT; $vis = New-Object Win+RECT
  [void][Win]::GetWindowRect($hwnd, [ref]$outer)
  if ([Win]::DwmGetWindowAttribute($hwnd, 9, [ref]$vis, 16) -eq 0) {
    $x -= ($vis.L - $outer.L); $y -= ($vis.T - $outer.T)
    $w += ($vis.L - $outer.L) + ($outer.R - $vis.R); $h += ($vis.T - $outer.T) + ($outer.B - $vis.B)
  }
  $ok = [Win]::SetWindowPos($hwnd, [IntPtr]::Zero, $x, $y, $w, $h, 0x0014)   # no z-order change, no activate
  if (-not $ok -and $NoLaunch) { Write-Host "  could not move '$($win.Title)'" -ForegroundColor Yellow }
}

# --- right-most monitor, 2x2 grid ---
$screen = [System.Windows.Forms.Screen]::AllScreens | Sort-Object { $_.Bounds.X } | Select-Object -Last 1
$a = $screen.WorkingArea
$hw = [int][math]::Floor($a.Width / 2); $hh = [int][math]::Floor($a.Height / 2)
$cells = @{
  TL = @($a.X, $a.Y, $hw, $hh); TR = @(($a.X + $hw), $a.Y, ($a.Width - $hw), $hh)
  BL = @($a.X, ($a.Y + $hh), $hw, ($a.Height - $hh)); BR = @(($a.X + $hw), ($a.Y + $hh), ($a.Width - $hw), ($a.Height - $hh))
}
Write-Host "  Arranging windows on $($screen.DeviceName) ($($a.Width)x$($a.Height))..."

# --- 1+2. two Firefox windows: the dashboard (top left) and the stream pages (top right) ---
# Only opens what is missing. A window is recognized by the tab it shows, or remembered from the last time it was
# opened (so it also works while another tab is in front). Other browser windows are left alone.
$memory = Join-Path ([IO.Path]::GetTempPath()) 'void-windows.json'
$known = try { [IO.File]::ReadAllText($memory) | ConvertFrom-Json } catch { $null }
function Get-BrowserWindows { @(Get-AppWindows firefox | Where-Object { $_.Class -eq 'MozillaWindowClass' }) }
function Find-Browser([string]$title, $handle) {
  $all = Get-BrowserWindows
  $w = $all | Where-Object { $handle -and $_.Handle.ToInt64() -eq $handle } | Select-Object -First 1
  if (-not $w) { $w = $all | Where-Object { $_.Title -match $title } | Select-Object -First 1 }
  return $w
}
# Opens one new window with these pages as tabs and returns it
function Open-Browser([string[]]$pages, [string]$title, [string]$what) {
  $before = @(Get-BrowserWindows | ForEach-Object { $_.Handle })
  Start-Process $firefox -ArgumentList '-new-window', $pages[0]
  $isNew = { Get-BrowserWindows | Where-Object { $before -notcontains $_.Handle } }
  $w = Wait-Window { & $isNew | Select-Object -First 1 } $what
  if (-not $w) { return $null }
  # Firefox may bring back windows from last time as well: take the one that shows the page
  for ($n = 0; $n -lt 16; $n++) {
    $hit = & $isNew | Where-Object { $_.Title -match $title } | Select-Object -First 1
    if ($hit) { $w = $hit; break }
    Start-Sleep -Milliseconds 500
  }
  foreach ($p in ($pages | Select-Object -Skip 1)) { Start-Process $firefox -ArgumentList '-new-tab', $p; Start-Sleep -Milliseconds 800 }
  return $w
}
$dashTitle = '^Void dashboard'; $streamTitle = 'StreamElements|Stream.?Manager'
$dash = Find-Browser $dashTitle $known.dash
$other = Find-Browser $streamTitle $known.stream
if (-not $NoLaunch) {
  # the remembered window may still be there while its dashboard tab was closed: the hub knows
  if ($dash -and $dash.Title -notmatch $dashTitle -and $HubUrl) {
    $live = try { Invoke-RestMethod "$HubUrl/api/live/clients" -TimeoutSec 5 } catch { $null }
    if ($live -and $live.control -lt 1) { $dash = $null }
  }
  if (-not $dash -and $HubUrl) { $dash = Open-Browser @("$HubUrl/dashboard") $dashTitle 'Dashboard window' }
  if (-not $other) { $other = Open-Browser $StreamPages $streamTitle 'Stream pages window' }
  $ids = @{ dash = $(if ($dash) { $dash.Handle.ToInt64() }); stream = $(if ($other) { $other.Handle.ToInt64() }) }
  [IO.File]::WriteAllText($memory, ($ids | ConvertTo-Json))
}

# --- 3. OBS (normally started by Start Void already) ---
$obs = if ($NoLaunch) { Get-AppWindows obs64 | Where-Object { $_.Title -like 'OBS *' } | Select-Object -First 1 } else { Wait-Window { Get-AppWindows obs64 | Where-Object { $_.Title -like 'OBS *' } | Select-Object -First 1 } 'OBS' }

# --- 4. Discord: start it, or bring it back from the tray ---
$discord = Get-AppWindows Discord | Where-Object { $_.Title -like '*Discord*' } | Select-Object -First 1
if (-not $discord -and -not $NoLaunch) {
  $upd = "$env:LOCALAPPDATA\Discord\Update.exe"
  if (Test-Path $upd) { Start-Process $upd -ArgumentList '--processStart', 'Discord.exe' }
  $discord = Wait-Window { Get-AppWindows Discord | Where-Object { $_.Title -like '*Discord*' } | Select-Object -First 1 } 'Discord'
}

Move-Into $dash    @($cells.TL)[0] @($cells.TL)[1] @($cells.TL)[2] @($cells.TL)[3]
Move-Into $other   @($cells.TR)[0] @($cells.TR)[1] @($cells.TR)[2] @($cells.TR)[3]
Move-Into $discord @($cells.BL)[0] @($cells.BL)[1] @($cells.BL)[2] @($cells.BL)[3]
Move-Into $obs     @($cells.BR)[0] @($cells.BR)[1] @($cells.BR)[2] @($cells.BR)[3]
Write-Host '  Windows arranged.' -ForegroundColor Green
