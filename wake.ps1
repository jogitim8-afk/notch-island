# Offline wake word with Windows' built-in speech recognizer. Prints "WAKE" when it hears "Jonny" / "Hey Jonny".
# A dictation grammar runs alongside as a "garbage" model, so ordinary speech wins over the wake word
# instead of being forced into it. Exits by itself when the parent Electron process is gone.
param([int]$ParentPid = 0, [string]$TestWav = '', [double]$MinConfidence = 0.6, [string]$Name = 'Jonny', [switch]$Music)
Add-Type -AssemblyName System.Speech
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$r = New-Object System.Speech.Recognition.SpeechRecognitionEngine ([Globalization.CultureInfo]'en-US')
$names = New-Object System.Speech.Recognition.Choices
# The assistant's name (Settings > Personality). Jonny also answers to the common "Johnny" spelling.
$n = ($Name -replace '[^\p{L}\p{N} ]', '').Trim().ToLower(); if (-not $n) { $n = 'jonny' }
$spellings = if ($n -eq 'jonny') { @('jonny', 'johnny') } else { @($n) }
$names.Add([string[]]($spellings | ForEach-Object { $_; "hey $_"; "okay $_"; "yo $_" }))
$wake = New-Object System.Speech.Recognition.Grammar (New-Object System.Speech.Recognition.GrammarBuilder $names)
$wake.Name = 'wake'
$r.LoadGrammar($wake)
# The same phrase with anything around it, so "hey Jonny" is still caught inside music or a longer sentence.
$gb = New-Object System.Speech.Recognition.GrammarBuilder; $gb.AppendWildcard(); $gb.Append($names); $gb.AppendWildcard()
$spot = New-Object System.Speech.Recognition.Grammar $gb; $spot.Name = 'spot'
$r.LoadGrammar($spot)
$r.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
$r.BabbleTimeout = [TimeSpan]::FromSeconds(2)
$r.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(300)

# Listens continuously and reacts to partial results too: with music playing there's never a pause,
# so waiting for the end of a phrase (the old way) meant the wake word was never heard.
Add-Type -ReferencedAssemblies System.Speech -TypeDefinition @"
using System; using System.Speech.Recognition; using System.Text.RegularExpressions;
public static class Spot {
  public static double Min; public static Regex Name; public static bool Debug;
  // While music plays (the app says so on stdin), the voice is buried and the recognizer is never sure:
  // then hearing the name at all is enough.
  public static volatile bool Music;
  static DateTime last = DateTime.MinValue;
  public static void Hook(SpeechRecognitionEngine r) {
    r.SpeechHypothesized += (s, e) => Check(e.Result, "partial");
    r.SpeechRecognized += (s, e) => Check(e.Result, "final");
  }
  static void Check(RecognitionResult res, string kind) {
    if (res == null) return;
    string g = res.Grammar == null ? "" : res.Grammar.Name;
    bool named = Name.IsMatch(res.Text);
    // A clean "hey Jonny" passes at the normal bar; one heard inside other sound needs to be a bit surer,
    // and partial guesses surer again, so lyrics and chatter don't wake him.
    double need = g == "wake" ? Min : Min + (kind == "partial" ? 0.15 : 0.08);
    bool hit = (Music && named && res.Confidence >= 0.04) || named && (g == "wake" || g == "spot" || (g != "" && Regex.IsMatch(res.Text, @"\b(hey|okay|yo)\s+\w+", RegexOptions.IgnoreCase))) && res.Confidence >= need;
    if (Debug) Console.WriteLine("heard " + kind + ": " + res.Text + " (" + g + " " + Math.Round(res.Confidence, 2) + ")" + (hit ? " -> WAKE" : ""));
    if (!hit || (DateTime.Now - last).TotalSeconds < 3) { Console.Out.Flush(); return; }
    last = DateTime.Now;
    Console.WriteLine("WAKE " + Math.Round(res.Confidence, 2)); Console.Out.Flush();
  }
}
"@
[Spot]::Min = $MinConfidence; [Spot]::Debug = [bool]$TestWav; [Spot]::Music = [bool]$Music
# The app writes "music 1" / "music 0" when music starts or stops.
$stdin = New-Object System.IO.StreamReader ([Console]::OpenStandardInput())
$pending = $stdin.ReadLineAsync()
[Spot]::Name = New-Object System.Text.RegularExpressions.Regex ('\b(' + (($spellings | ForEach-Object { [regex]::Escape($_) }) -join '|') + ')\b'), 'IgnoreCase'
[Spot]::Hook($r)

if ($TestWav) { $r.SetInputToWaveFile($TestWav) } else { $r.SetInputToDefaultAudioDevice() }
$done = $false
$null = Register-ObjectEvent -InputObject $r -EventName RecognizeCompleted -Action { $global:doneRec = $true }
[Console]::Out.WriteLine('READY'); [Console]::Out.Flush()
$r.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)

while ($true) {
  Start-Sleep -Milliseconds 400
  while ($pending.IsCompleted) { $l = $pending.Result; if ($null -eq $l) { break }; if ($l -match '^music (\d)') { [Spot]::Music = $Matches[1] -eq '1' }; $pending = $stdin.ReadLineAsync() }
  if ($ParentPid -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { exit }
  if ($global:doneRec) { if ($TestWav) { exit }; $global:doneRec = $false; try { $r.SetInputToDefaultAudioDevice(); $r.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple) } catch { Start-Sleep 1 } }
}
