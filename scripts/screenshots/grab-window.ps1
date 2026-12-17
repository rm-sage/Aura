<#
.SYNOPSIS
  Captures Aura's main window (or any top-level window) to a PNG.

.DESCRIPTION
  Uses user32 PrintWindow with PW_RENDERFULLCONTENT (2), which asks DWM for
  the composed content of the window, so the DirectComposition surface of
  WebView2 and the libmpv child window are both included. When the
  PrintWindow bitmap comes back blank (a single colour everywhere), it falls
  back to bringing the window to the foreground and copying its rectangle
  from the screen. The screen copy is refused (the script throws) unless the
  window really is in front and on top across its rectangle afterwards:
  Windows' foreground lock often denies SetForegroundWindow to a process
  started from a script, and the copy would then save whatever covers it.

  The process is made per-monitor DPI aware (V2) first, so every rectangle is
  in PHYSICAL pixels. -Crop is in physical pixels of the grabbed window bitmap
  (origin = the window's top-left corner, which for Aura's undecorated window
  is also the client origin; the geometry line printed on stdout says so).

  The last line written to stdout is one JSON object describing the window
  geometry and what was saved, for capture.mjs to parse.

.PARAMETER Out
  PNG path to write. Required unless -InfoOnly.

.PARAMETER Hwnd
  Window handle (decimal or 0x hex). Wins over -ProcessId and the title search.

.PARAMETER ProcessId
  Process whose main window to capture.

.PARAMETER Title
  Main window title to look for (default "Aura"). Process name "aura" is
  preferred when several windows share the title.

.PARAMETER Crop
  "x,y,w,h" in physical window pixels. Clamped to the bitmap.

.PARAMETER MaxWidth
  Downscale (high quality bicubic, aspect preserved) when wider than this.

.PARAMETER Method
  auto (default): PrintWindow, screen copy when blank. print: PrintWindow
  only. screen: screen copy only (shows the real composited result, including
  the Mica backdrop, but needs the window unobscured on screen).

.PARAMETER InfoOnly
  Print the geometry JSON and exit without capturing.

.PARAMETER ClientSize
  "WxH": size the window so its client area is WxH physical pixels, print the
  geometry JSON (with "placement", the state before the change) and exit.
  Never activates the window; refuses a minimized or fullscreen one.

.PARAMETER Placement
  The "placement" string of an earlier -ClientSize: put the window back.
#>
[CmdletBinding()]
param(
  [string]$Out,
  [string]$Hwnd,
  [int]$ProcessId = 0,
  [string]$Title = "Aura",
  [string]$Crop,
  [int]$MaxWidth = 0,
  [ValidateSet("auto", "print", "screen")]
  [string]$Method = "auto",
  [switch]$InfoOnly,
  [string]$ClientSize,
  [string]$Placement
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

if (-not ("AuraGrab.Native" -as [type])) {
  Add-Type -Namespace AuraGrab -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct POINT { public int X; public int Y; }
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct PLACEMENT { public int Length; public int Flags; public int ShowCmd; public POINT Min; public POINT Max; public RECT Normal; }

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool GetWindowPlacement(System.IntPtr hwnd, ref PLACEMENT p);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetWindowPlacement(System.IntPtr hwnd, ref PLACEMENT p);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetWindowPos(System.IntPtr hwnd, System.IntPtr after, int x, int y, int cx, int cy, uint flags);

[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetProcessDpiAwarenessContext(System.IntPtr value);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool PrintWindow(System.IntPtr hwnd, System.IntPtr hdc, uint flags);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool GetWindowRect(System.IntPtr hwnd, out RECT rect);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool GetClientRect(System.IntPtr hwnd, out RECT rect);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool ClientToScreen(System.IntPtr hwnd, ref POINT pt);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsWindow(System.IntPtr hwnd);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsWindowVisible(System.IntPtr hwnd);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool IsIconic(System.IntPtr hwnd);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetForegroundWindow(System.IntPtr hwnd);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetForegroundWindow();
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr WindowFromPoint(POINT pt);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern System.IntPtr GetAncestor(System.IntPtr hwnd, uint flags);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern uint GetDpiForWindow(System.IntPtr hwnd);
'@
}

# Per-monitor aware V2 (DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4).
# Returns false when the process already has an awareness set (for example a
# host that declared it in its manifest); that is fine as long as it is
# per-monitor, which the physical-size check in capture.mjs verifies.
[void][AuraGrab.Native]::SetProcessDpiAwarenessContext([IntPtr](-4))

function Resolve-Window {
  if ($Hwnd) {
    $v = if ($Hwnd -match '^0x') { [Convert]::ToInt64($Hwnd.Substring(2), 16) } else { [int64]$Hwnd }
    return [IntPtr]$v
  }
  if ($ProcessId -gt 0) {
    $p = Get-Process -Id $ProcessId -ErrorAction Stop
    if ($p.MainWindowHandle -eq [IntPtr]::Zero) { throw "Process $ProcessId has no main window." }
    return $p.MainWindowHandle
  }
  $cands = @(Get-Process | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.MainWindowTitle -eq $Title })
  if ($cands.Count -eq 0) { throw "No window titled '$Title' found. Is Aura running? (or pass -Hwnd / -ProcessId)" }
  $pref = @($cands | Where-Object { $_.ProcessName -ieq "aura" })
  if ($pref.Count -gt 0) { $cands = $pref }
  if ($cands.Count -gt 1) {
    $ids = ($cands | ForEach-Object { $_.Id }) -join ", "
    Write-Warning "Several windows titled '$Title' (pids $ids); using the first. Pass -ProcessId to choose."
  }
  return $cands[0].MainWindowHandle
}

function Get-Geometry([IntPtr]$h) {
  $wr = New-Object AuraGrab.Native+RECT
  $cr = New-Object AuraGrab.Native+RECT
  [void][AuraGrab.Native]::GetWindowRect($h, [ref]$wr)
  [void][AuraGrab.Native]::GetClientRect($h, [ref]$cr)
  $pt = New-Object AuraGrab.Native+POINT
  [void][AuraGrab.Native]::ClientToScreen($h, [ref]$pt)
  $dpi = 0
  try { $dpi = [int][AuraGrab.Native]::GetDpiForWindow($h) } catch { $dpi = 0 }
  [ordered]@{
    hwnd     = $h.ToInt64()
    windowX  = $wr.Left
    windowY  = $wr.Top
    width    = $wr.Right - $wr.Left
    height   = $wr.Bottom - $wr.Top
    # Client origin inside the window bitmap, and the client size (physical).
    clientX  = $pt.X - $wr.Left
    clientY  = $pt.Y - $wr.Top
    clientW  = $cr.Right - $cr.Left
    clientH  = $cr.Bottom - $cr.Top
    dpi      = $dpi
  }
}

# A bitmap is "blank" when a grid of samples all read the same colour (what
# PrintWindow returns for a surface it could not render: all black or all
# white). A real Aura frame always has UI on it, so 1-colour-everywhere is a
# safe signal.
function Test-Blank([System.Drawing.Bitmap]$bmp) {
  $first = $null
  for ($iy = 1; $iy -le 9; $iy++) {
    for ($ix = 1; $ix -le 9; $ix++) {
      $x = [int]($bmp.Width * $ix / 10); $y = [int]($bmp.Height * $iy / 10)
      $c = $bmp.GetPixel([Math]::Min($x, $bmp.Width - 1), [Math]::Min($y, $bmp.Height - 1)).ToArgb()
      if ($null -eq $first) { $first = $c } elseif ($c -ne $first) { return $false }
    }
  }
  return $true
}

function Grab-Print([IntPtr]$h, [int]$w, [int]$hh) {
  # 24 bpp: PrintWindow leaves the alpha channel undefined (often 0 for a
  # transparent WebView2 window), which would save a see-through PNG.
  $bmp = New-Object System.Drawing.Bitmap $w, $hh, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $ok = $false
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $hdc = $g.GetHdc()
      try { $ok = [AuraGrab.Native]::PrintWindow($h, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
    } finally { $g.Dispose() }
  } catch { $ok = $false }
  if (-not $ok) { $bmp.Dispose(); return $null }
  return $bmp
}

# True when $h is the foreground window AND owns the screen at the centre and
# near each corner of its rectangle (a topmost window or one partly off
# screen fails the point test even when $h has the foreground).
function Test-OnTop([IntPtr]$h, $geo) {
  if ([AuraGrab.Native]::GetForegroundWindow() -ne $h) { return $false }
  $in = 8
  $xs = @(($geo.windowX + $in), ($geo.windowX + [int]($geo.width / 2)), ($geo.windowX + $geo.width - 1 - $in))
  $ys = @(($geo.windowY + $in), ($geo.windowY + [int]($geo.height / 2)), ($geo.windowY + $geo.height - 1 - $in))
  foreach ($pair in @(@(0, 0), @(2, 0), @(1, 1), @(0, 2), @(2, 2))) {
    $pt = New-Object AuraGrab.Native+POINT
    $pt.X = $xs[$pair[0]]; $pt.Y = $ys[$pair[1]]
    $at = [AuraGrab.Native]::WindowFromPoint($pt)
    if ($at -eq [IntPtr]::Zero) { return $false }
    # GA_ROOT (2): the hit is usually a child (WebView2, the mpv host).
    if ([AuraGrab.Native]::GetAncestor($at, 2) -ne $h) { return $false }
  }
  return $true
}

function Grab-Screen([IntPtr]$h, $geo) {
  # The return value is not trusted on its own: Windows can refuse the
  # foreground change (the foreground lock) or another window can stay on
  # top, so the result is checked after the switch has had time to land.
  [void][AuraGrab.Native]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 400
  if (-not (Test-OnTop $h $geo)) {
    throw "The window is not in front of everything on screen, so a screen copy would save whatever covers it. Bring Aura to the front (and fully on screen) and retry, or use -Method print."
  }
  $bmp = New-Object System.Drawing.Bitmap $geo.width, $geo.height, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.CopyFromScreen($geo.windowX, $geo.windowY, 0, 0, (New-Object System.Drawing.Size $geo.width, $geo.height))
  } finally { $g.Dispose() }
  return $bmp
}

$h = Resolve-Window
if (-not [AuraGrab.Native]::IsWindow($h)) { throw "Handle $h is not a window." }
$geo = Get-Geometry $h

if ($InfoOnly) {
  ($geo | ConvertTo-Json -Compress)
  exit 0
}

if ($ClientSize -or $Placement) {
  if ([AuraGrab.Native]::IsIconic($h)) { throw "The window is minimized. Restore it from Aura's own taskbar button or tray and retry." }
  $pl = New-Object AuraGrab.Native+PLACEMENT
  $pl.Length = [System.Runtime.InteropServices.Marshal]::SizeOf($pl)
  [void][AuraGrab.Native]::GetWindowPlacement($h, [ref]$pl)
  if ($Placement) {
    $v = $Placement.Split(",") | ForEach-Object { [int]$_ }
    if ($v.Count -ne 5) { throw "-Placement must be 'show,left,top,right,bottom'." }
    $pl.Flags = 0; $pl.ShowCmd = $v[0]
    $n = New-Object AuraGrab.Native+RECT
    $n.Left = $v[1]; $n.Top = $v[2]; $n.Right = $v[3]; $n.Bottom = $v[4]
    $pl.Normal = $n
    [void][AuraGrab.Native]::SetWindowPlacement($h, [ref]$pl)
  } else {
    if ($ClientSize -notmatch '^(\d+)x(\d+)$') { throw "-ClientSize must be WxH, e.g. 1920x1080." }
    $cw = [int]$Matches[1]; $ch = [int]$Matches[2]
    # Aura's fullscreen is its own Win32 state (CLAUDE.md "Windowing"): resizing under it breaks it.
    Add-Type -AssemblyName System.Windows.Forms
    $mon = [System.Windows.Forms.Screen]::FromHandle($h).Bounds
    if ($pl.ShowCmd -ne 3 -and $geo.width -ge $mon.Width -and $geo.height -ge $mon.Height) { throw "Aura is fullscreen. Leave fullscreen and retry." }
    $n = $pl.Normal
    $before = @($pl.ShowCmd, $n.Left, $n.Top, $n.Right, $n.Bottom) -join ","
    if ($pl.ShowCmd -eq 3) {
      $pl.Flags = 0; $pl.ShowCmd = 4 # SW_SHOWNOACTIVATE: the normal rect, without taking focus
      [void][AuraGrab.Native]::SetWindowPlacement($h, [ref]$pl)
    }
    # Twice: the frame around the client area is only known once it is restored.
    foreach ($pass in 1, 2) {
      Start-Sleep -Milliseconds 250
      $geo = Get-Geometry $h
      # SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
      [void][AuraGrab.Native]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, $cw + $geo.width - $geo.clientW, $ch + $geo.height - $geo.clientH, 0x16)
    }
  }
  Start-Sleep -Milliseconds 400
  $geo = Get-Geometry $h
  if ($before) { $geo["placement"] = $before }
  ($geo | ConvertTo-Json -Compress)
  exit 0
}
if (-not $Out) { throw "-Out is required." }
if ([AuraGrab.Native]::IsIconic($h)) {
  # Restoring Aura from outside skips its own unpark path (CLAUDE.md
  # "Windowing"), so never do it here: ask the user to restore it.
  throw "The window is minimized. Restore it (from Aura's own taskbar button or tray) and retry."
}
if ($geo.width -le 0 -or $geo.height -le 0) { throw "The window has an empty rectangle." }

$used = $null
$bmp = $null
if ($Method -ne "screen") {
  $bmp = Grab-Print $h $geo.width $geo.height
  if ($null -ne $bmp -and -not (Test-Blank $bmp)) { $used = "print" }
  elseif ($Method -eq "print") {
    throw "PrintWindow returned a blank bitmap (try -Method screen)."
  } else {
    if ($null -ne $bmp) { $bmp.Dispose() }
    $bmp = $null
  }
}
if ($null -eq $bmp) {
  $bmp = Grab-Screen $h $geo
  $used = "screen"
  if (Test-Blank $bmp) { Write-Warning "The screen copy is a single colour too; the window may be covered or off screen." }
}

try {
  if ($Crop) {
    $p = $Crop.Split(",") | ForEach-Object { [int][Math]::Round([double]$_.Trim()) }
    if ($p.Count -ne 4) { throw "-Crop must be 'x,y,w,h'." }
    $x = [Math]::Max(0, $p[0]); $y = [Math]::Max(0, $p[1])
    $r = [Math]::Min($bmp.Width, $p[0] + $p[2]); $b = [Math]::Min($bmp.Height, $p[1] + $p[3])
    if ($r -le $x -or $b -le $y) { throw "-Crop $Crop lies outside the $($bmp.Width)x$($bmp.Height) bitmap." }
    $rect = New-Object System.Drawing.Rectangle $x, $y, ($r - $x), ($b - $y)
    $cropped = $bmp.Clone($rect, $bmp.PixelFormat)
    $bmp.Dispose(); $bmp = $cropped
  }
  if ($MaxWidth -gt 0 -and $bmp.Width -gt $MaxWidth) {
    $nw = $MaxWidth
    $nh = [int][Math]::Round($bmp.Height * $MaxWidth / $bmp.Width)
    $small = New-Object System.Drawing.Bitmap $nw, $nh, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($small)
    $attr = New-Object System.Drawing.Imaging.ImageAttributes
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
      $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
      # TileFlipXY stops the bicubic kernel from sampling transparent black
      # past the edge, which would leave a dark 1 px fringe.
      $attr.SetWrapMode([System.Drawing.Drawing2D.WrapMode]::TileFlipXY)
      $g.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $nw, $nh), 0, 0, $bmp.Width, $bmp.Height,
        [System.Drawing.GraphicsUnit]::Pixel, $attr)
    } finally { $attr.Dispose(); $g.Dispose() }
    $bmp.Dispose(); $bmp = $small
  }
  # Resolve against PowerShell's location, not the .NET process directory
  # (they differ after a Set-Location), so a relative -Out lands where asked.
  $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Out)
  $dir = [System.IO.Path]::GetDirectoryName($full)
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
  $bmp.Save($full, [System.Drawing.Imaging.ImageFormat]::Png)
  $geo["method"] = $used
  $geo["out"] = $full
  $geo["outW"] = $bmp.Width
  $geo["outH"] = $bmp.Height
  ($geo | ConvertTo-Json -Compress)
} finally {
  if ($null -ne $bmp) { $bmp.Dispose() }
}
