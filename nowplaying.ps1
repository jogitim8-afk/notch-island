# Prints a JSON line whenever what Windows shows in its media flyout changes:
# title, artist, playing, position/duration (seconds), updatedAt (unix ms) and, once per track, album art as a data URL.
# Exits by itself when the Electron process that started it is gone.
param([int]$ParentPid = 0)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Await($op, [type]$type) {
  $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result
}
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType = WindowsRuntime]
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])

Add-Type -AssemblyName System.Drawing
# Called through reflection: PowerShell can't hand the WinRT stream object to this method directly.
$asStream = [System.IO.WindowsRuntimeStreamExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsStreamForRead' -and $_.GetParameters().Count -eq 1 } | Select-Object -First 1

function Get-Art($props) {
  if (-not $props.Thumbnail) { return '' }
  try {
    $ras = Await ($props.Thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
    $src = $asStream.Invoke($null, @($ras))
    $ms = New-Object System.IO.MemoryStream; $src.CopyTo($ms); $src.Dispose()
    # Shrink to 240 px so it stays light over IPC.
    $img = [System.Drawing.Image]::FromStream($ms)
    $bmp = New-Object System.Drawing.Bitmap 240, 240
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = 'HighQualityBicubic'
    $g.DrawImage($img, 0, 0, 240, 240)
    $out = New-Object System.IO.MemoryStream
    $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $g.Dispose(); $bmp.Dispose(); $img.Dispose()
    'data:image/jpeg;base64,' + [Convert]::ToBase64String($out.ToArray())
  } catch { '' }
}

# Commands on stdin, one per line: toggle | next | previous | seek <seconds>
# (A raw stream reader: [Console]::In.ReadLineAsync blocks in Windows PowerShell.)
$stdin = New-Object System.IO.StreamReader ([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$pending = $stdin.ReadLineAsync()
function Run-Command([string]$line) {
  $s = $mgr.GetCurrentSession(); if (-not $s) { return }
  $parts = $line.Trim() -split ' '
  switch ($parts[0]) {
    'toggle'   { $null = Await ($s.TryTogglePlayPauseAsync()) ([bool]) }
    'next'     { $null = Await ($s.TrySkipNextAsync()) ([bool]) }
    'previous' { $null = Await ($s.TrySkipPreviousAsync()) ([bool]) }
    'seek'     { $ticks = [long]([double]$parts[1] * 10000000); $null = Await ($s.TryChangePlaybackPositionAsync($ticks)) ([bool]) }
  }
}

$last = ''; $lastTrack = $null; $fast = 0
while ($true) {
  if ($ParentPid -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { exit }
  while ($pending.IsCompleted) {
    if ($null -eq $pending.Result) { exit }  # stdin closed: parent is gone
    try { Run-Command $pending.Result; $fast = 8 } catch {}
    $pending = $stdin.ReadLineAsync()
  }
  $info = [ordered]@{ title = ''; artist = ''; playing = $false; position = 0; duration = 0; updatedAt = 0; app = ''; canSeek = $false }
  $props = $null
  try {
    $s = $mgr.GetCurrentSession()
    if ($s) {
      $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      $tl = $s.GetTimelineProperties()
      $info.title = $props.Title
      $info.artist = $props.Artist
      $info.playing = ($s.GetPlaybackInfo().PlaybackStatus -eq 'Playing')
      $info.position = [math]::Round($tl.Position.TotalSeconds, 1)
      $info.duration = [math]::Round(($tl.EndTime - $tl.StartTime).TotalSeconds, 1)
      $info.updatedAt = $tl.LastUpdatedTime.ToUnixTimeMilliseconds()
      $info.app = $s.SourceAppUserModelId
      $info.canSeek = $s.GetPlaybackInfo().Controls.IsPlaybackPositionEnabled
    }
  } catch {}
  $json = $info | ConvertTo-Json -Compress
  if ($json -ne $last) {
    $track = "$($info.title)|$($info.artist)"
    if ($track -ne $lastTrack -and $props) { $info.art = Get-Art $props; $lastTrack = $track; $json2 = $info | ConvertTo-Json -Compress } else { $json2 = $json }
    [Console]::Out.WriteLine($json2); [Console]::Out.Flush(); $last = $json
  }
  # Wake early when a command arrives, so buttons feel instant; right after one, look again quickly
  # so the new play/pause state shows as soon as the music app has switched.
  if ($fast -gt 0) { $fast--; Start-Sleep -Milliseconds 80; continue }
  for ($i = 0; $i -lt 10 -and -not $pending.IsCompleted; $i++) { Start-Sleep -Milliseconds 100 }
}
