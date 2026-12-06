# widgets/native.ps1 - the two things Node can't reach: Windows' media session
# (what Apple Music is playing) and the wallpaper, blurred once for the glass cards.
#
# Started and supervised by bridge.mjs. Prints one JSON line per change or second of
# playback; the bridge turns it into music.txt. Exits when the bridge goes away.
# Keep this file ASCII: PowerShell 5.1 reads a BOM-less script as ANSI.
param([Parameter(Mandatory)][string]$OutDir, [int]$ParentPid = 0,
      [string]$AppMatch = '^AppleInc\.AppleMusicWin')

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime, System.Drawing, System.Windows.Forms

# --- WinRT async from PowerShell 5.1 ---
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, $type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  if (-not $t.Wait(3000)) { throw 'timed out' }
  $t.Result
}
$Manager = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$Props = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
$Stream = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]
# By reflection: PowerShell can't match a WinRT object to the overload itself.
$asStream = [System.IO.WindowsRuntimeStreamExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsStream' -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1
$mgr = Await ($Manager::RequestAsync()) $Manager

function Session { $mgr.GetSessions() | Where-Object { $_.SourceAppUserModelId -match $AppMatch } | Select-Object -First 1 }

# --- artwork: alternate two names, so a skin never reads a half-written file ---
$script:artKey = ''; $script:art = ''; $script:slot = 0
function Artwork($p, $key) {
  if ($key -eq $script:artKey -and $script:art) { return $script:art }
  if ($key -ne $script:artKey) { $script:artKey = $key; $script:art = ''; $script:artTries = 0 }
  if ($script:artTries -ge 8 -or -not $p.Thumbnail) { return '' }   # it often lands a beat after the title
  $script:artTries++
  try {
    $s = $asStream.Invoke($null, @((Await ($p.Thumbnail.OpenReadAsync()) $Stream)))
    try { $img = [Drawing.Image]::FromStream($s)
      $side = [Math]::Min($img.Width, $img.Height)
      $bmp = New-Object Drawing.Bitmap 192, 192
      $g = [Drawing.Graphics]::FromImage($bmp); $g.InterpolationMode = 'HighQualityBicubic'
      $src = New-Object Drawing.Rectangle (($img.Width - $side) / 2), (($img.Height - $side) / 2), $side, $side
      $g.DrawImage($img, (New-Object Drawing.Rectangle 0, 0, 192, 192), $src, 'Pixel')
      $script:slot = 1 - $script:slot
      $file = Join-Path $OutDir "art-$($script:slot).png"
      $bmp.Save($file, [Drawing.Imaging.ImageFormat]::Png)
      $g.Dispose(); $bmp.Dispose(); $img.Dispose()
      $script:art = $file
    } finally { $s.Dispose() }
  } catch { [Console]::Error.WriteLine("artwork: $_") }
  $script:art
}

function NowPlaying {
  $s = Session
  if (-not $s) { return @{ state = 'off' } }
  $p = Await ($s.TryGetMediaPropertiesAsync()) $Props
  if (-not $p.Title) { return @{ state = 'off' } }
  $playing = "$($s.GetPlaybackInfo().PlaybackStatus)" -eq 'Playing'
  $t = $s.GetTimelineProperties()
  $len = ($t.EndTime - $t.StartTime).TotalSeconds
  $pos = ($t.Position - $t.StartTime).TotalSeconds
  # Apps report the position now and then, not continuously: carry it forward.
  if ($playing -and $t.LastUpdatedTime.Year -gt 2000) { $pos += ([DateTimeOffset]::Now - $t.LastUpdatedTime).TotalSeconds }
  @{ state = $(if ($playing) { 'playing' } else { 'paused' }); title = $p.Title; artist = $p.Artist
     album = $p.AlbumTitle; pos = [Math]::Round([Math]::Max(0, [Math]::Min($pos, $len))); len = [Math]::Round($len)
     art = (Artwork $p "$($p.Title)|$($p.Artist)|$($p.AlbumTitle)") }
}

# --- clicks: the Music skin drops one word in music.cmd ---
$cmdFile = Join-Path $OutDir 'music.cmd'
function OpenMusic { Start-Process 'shell:AppsFolder\AppleInc.AppleMusicWin_nzyj5cx40ttqa!App' }
function RunCommand {
  if (-not [IO.File]::Exists($cmdFile)) { return $false }
  $c = [IO.File]::ReadAllText($cmdFile).Trim(); [IO.File]::Delete($cmdFile)
  $s = Session
  if ($c -eq 'open' -or ($c -eq 'toggle' -and -not $s)) { OpenMusic }
  elseif ($s) {
    switch ($c) {
      'toggle' { [void](Await ($s.TryTogglePlayPauseAsync()) ([bool])) }
      'next'   { [void](Await ($s.TrySkipNextAsync()) ([bool])) }
      'prev'   { [void](Await ($s.TrySkipPreviousAsync()) ([bool])) }
    }
  }
  $true
}

# --- glass: the wallpaper, cropped to the screen the way Windows "Fill" does, then blurred ---
$script:wallKey = ''
function Glass {
  $f = Join-Path $env:APPDATA 'Microsoft\Windows\Themes\TranscodedWallpaper'   # whatever is showing now
  if (-not (Test-Path $f)) { $f = (Get-ItemProperty 'HKCU:\Control Panel\Desktop').WallPaper }
  if (-not $f -or -not (Test-Path $f)) { return }
  $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds
  $key = "$f|$((Get-Item $f).LastWriteTimeUtc.Ticks)|$($b.Width)x$($b.Height)"
  if ($key -eq $script:wallKey) { return }
  $ms = New-Object IO.MemoryStream (, [IO.File]::ReadAllBytes($f))     # never hold the file open
  $cur = New-Object Drawing.Bitmap $ms
  $scale = [Math]::Max($b.Width / $cur.Width, $b.Height / $cur.Height)
  $w = $b.Width / $scale; $h = $b.Height / $scale
  $src = New-Object Drawing.RectangleF (($cur.Width - $w) / 2), (($cur.Height - $h) / 2), $w, $h
  # Shrinking averages neighbours, growing back interpolates: a cheap wide blur.
  foreach ($d in 4, 12, 36, 12, 4, 1) {
    $n = New-Object Drawing.Bitmap ([int]($b.Width / $d)), ([int]($b.Height / $d)), ([Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [Drawing.Graphics]::FromImage($n)
    $g.InterpolationMode = 'HighQualityBicubic'; $g.PixelOffsetMode = 'HighQuality'
    $a = New-Object Drawing.Imaging.ImageAttributes; $a.SetWrapMode('TileFlipXY')   # no dark rim at the edges
    $g.DrawImage($cur, (New-Object Drawing.Rectangle 0, 0, $n.Width, $n.Height), [single]$src.X, [single]$src.Y, [single]$src.Width, [single]$src.Height, [Drawing.GraphicsUnit]::Pixel, $a)
    $g.Dispose(); $cur.Dispose(); $cur = $n
    $src = New-Object Drawing.RectangleF 0, 0, $n.Width, $n.Height
  }
  $tmp = Join-Path $OutDir 'glass.tmp'
  $cur.Save($tmp, [Drawing.Imaging.ImageFormat]::Png); $cur.Dispose(); $ms.Dispose()
  Move-Item -Force $tmp (Join-Path $OutDir 'glass.png')
  $script:wallKey = $key
}

$tick = 0; $last = ''
while ($true) {
  if ($tick % 40 -eq 0) {
    if ($ParentPid -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }
    try { Glass } catch { [Console]::Error.WriteLine("glass: $_") }
  }
  $clicked = $false
  try { $clicked = RunCommand } catch { [Console]::Error.WriteLine("music command: $_") }
  if ($clicked -or $tick % 4 -eq 0) {
    try { $line = NowPlaying | ConvertTo-Json -Compress } catch { $line = $last }
    if ($line -ne $last) { [Console]::Out.WriteLine($line); [Console]::Out.Flush(); $last = $line }
  }
  $tick++
  Start-Sleep -Milliseconds 250
}
