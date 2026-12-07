# Long-lived helper: reads one JSON command per line on stdin, writes one JSON reply per line.
# Uses Windows UI Automation (the accessibility tree) so the agent can click things by name.
param([int]$ParentPid = 0)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Console]::InputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class W32 {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
}
'@
$A = [Windows.Automation.AutomationElement]
$CT = [Windows.Automation.ControlType]
$wanted = @($CT::Button, $CT::Hyperlink, $CT::MenuItem, $CT::TabItem, $CT::ListItem, $CT::CheckBox,
  $CT::RadioButton, $CT::Edit, $CT::ComboBox, $CT::TreeItem, $CT::SplitButton, $CT::Document) |
  ForEach-Object { New-Object Windows.Automation.PropertyCondition($A::ControlTypeProperty, $_) }
$cond = New-Object Windows.Automation.AndCondition(
  (New-Object Windows.Automation.OrCondition($wanted)),
  (New-Object Windows.Automation.PropertyCondition($A::IsOffscreenProperty, $false)))
$script:items = @()

function Reply($obj) { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 4)); [Console]::Out.Flush() }

function Get-Window {
  $h = [W32]::GetForegroundWindow()
  if ($h -eq [IntPtr]::Zero) { return $null }
  $A::FromHandle($h)
}

function List-Items {
  $win = Get-Window
  if (-not $win) { return @{ ok = $false; error = 'No active window.' } }
  $found = $win.FindAll([Windows.Automation.TreeScope]::Descendants, $cond)
  $script:items = @()
  $out = @()
  foreach ($e in $found) {
    try { $n = $e.Current.Name; $t = $e.Current.ControlType.ProgrammaticName -replace 'ControlType\.', '' } catch { continue }
    if (-not $n -and $t -ne 'Edit') { continue }
    if ($n.Length -gt 60) { $n = $n.Substring(0, 60) + '…' }
    $script:items += $e
    $out += "$($script:items.Count - 1): [$t] $n"
    if ($script:items.Count -ge 120) { break }
  }
  @{ ok = $true; window = $win.Current.Name; items = $out }
}

function Click-Item([int]$i) {
  if ($i -lt 0 -or $i -ge $script:items.Count) { return @{ ok = $false; error = 'No item with that number. List the screen again.' } }
  $e = $script:items[$i]
  $name = $e.Current.Name
  $p = $null
  if ($e.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); return @{ ok = $true; did = "pressed $name" } }
  if ($e.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $p.Select(); return @{ ok = $true; did = "selected $name" } }
  if ($e.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $p.Toggle(); return @{ ok = $true; did = "toggled $name" } }
  if ($e.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { $p.Expand(); return @{ ok = $true; did = "opened $name" } }
  # Fallback: a real mouse click in the middle of it (also focuses text boxes).
  $r = $e.Current.BoundingRectangle
  if ($r.IsEmpty) { return @{ ok = $false; error = 'That item has no position on screen.' } }
  [W32]::SetCursorPos([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2)) | Out-Null
  [W32]::mouse_event(0x2, 0, 0, 0, [UIntPtr]::Zero); [W32]::mouse_event(0x4, 0, 0, 0, [UIntPtr]::Zero)
  @{ ok = $true; did = "clicked $name" }
}

function Type-Text([string]$text) {
  # SendKeys treats + ^ % ~ ( ) { } [ ] as commands; wrap each in braces so they type literally.
  $safe = [regex]::Replace($text, '[+^%~(){}\[\]]', { param($m) '{' + $m.Value + '}' })
  [System.Windows.Forms.SendKeys]::SendWait($safe)
  @{ ok = $true; did = 'typed' }
}

function List-Windows {
  $wins = $A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
  @{ ok = $true; windows = @($wins | ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique) }
}

function Switch-Window([string]$title) {
  $wins = $A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
  $hit = $wins | Where-Object { $_.Current.Name -like "*$title*" } | Select-Object -First 1
  if (-not $hit) { return @{ ok = $false; error = "No open window matches '$title'." } }
  $h = [IntPtr]$hit.Current.NativeWindowHandle
  if ([W32]::IsIconic($h)) { [W32]::ShowWindow($h, 9) | Out-Null }
  [W32]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [W32]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)  # Alt tap lets us take focus
  [W32]::SetForegroundWindow($h) | Out-Null
  @{ ok = $true; did = "switched to $($hit.Current.Name)" }
}

Reply @{ ok = $true; ready = $true }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { exit }
  if ($ParentPid -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { exit }
  try {
    $c = $line | ConvertFrom-Json
    switch ($c.cmd) {
      'list'    { Reply (List-Items) }
      'click'   { Reply (Click-Item ([int]$c.i)) }
      'type'    { Reply (Type-Text ([string]$c.text)) }
      'keys'    { [System.Windows.Forms.SendKeys]::SendWait([string]$c.keys); Reply @{ ok = $true; did = 'pressed keys' } }
      'windows' { Reply (List-Windows) }
      'switch'  { Reply (Switch-Window ([string]$c.title)) }
      default   { Reply @{ ok = $false; error = "unknown command $($c.cmd)" } }
    }
  } catch { Reply @{ ok = $false; error = $_.Exception.Message } }
}
