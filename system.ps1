# Long-lived system helper. Emits JSON lines:
#   {"t":"fg", ...}       when the active window changes (for the slim island and the taskbar's auto-hide)
#   {"t":"windows", ...}  when the list of open app windows changes (for the taskbar)
#   {"t":"stats", ...}    every 2 s: cpu, ram, battery, volume, mute, mic mute, wifi, bluetooth
# Reads JSON commands on stdin (see Run-Command). If Windows' taskbar was hidden, it is ALWAYS put back
# when this helper exits, including when the app crashes (the parent-process check below).
param([int]$ParentPid = 0, [int]$OriginalBarState = -1)
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms, System.Runtime.WindowsRuntime
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class Win {
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct APPBARDATA { public int cbSize; public IntPtr hWnd; public uint uCallbackMessage; public uint uEdge; public RECT rc; public IntPtr lParam; }
  [StructLayout(LayoutKind.Sequential)] public struct MEMSTAT { public uint dwLength, dwMemoryLoad; public ulong a, b, c, d, e, f, g; }

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int size);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder s, ref int size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO mi);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string c, string t);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr p, IntPtr after, string c, string t);
  [DllImport("shell32.dll")] static extern IntPtr SHAppBarMessage(uint msg, ref APPBARDATA d);
  [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MEMSTAT m);

  static string Text(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  static string Class(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }

  public static string ExePath(IntPtr h) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    IntPtr p = OpenProcess(0x1000, false, pid);
    if (p == IntPtr.Zero) return "";
    var s = new StringBuilder(1024); int n = 1024;
    string r = QueryFullProcessImageName(p, 0, s, ref n) ? s.ToString() : "";
    CloseHandle(p); return r;
  }

  // Same rules as Windows' own taskbar: visible, unowned, not a tool window, not cloaked, has a title.
  public static bool IsAppWindow(IntPtr h) {
    if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return false;
    int ex = GetWindowLong(h, -20);
    if ((ex & 0x80) != 0 && (ex & 0x40000) == 0) return false;
    int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return false;
    if (Text(h).Length == 0) return false;
    string c = Class(h);
    return c != "Progman" && c != "WorkerW" && c != "Shell_TrayWnd";
  }

  // Windows' own Start, search, notification and quick-settings panels: while one is open it needs its taskbar.
  public static bool ShellPanelOpen() {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return false;
    string c = Class(h);
    if (c == "Shell_TrayWnd" || c == "Shell_SecondaryTrayWnd" || c == "Windows.UI.Core.CoreWindow" || c == "XamlExplorerHostIslandWindow") return true;
    string exe = System.IO.Path.GetFileName(ExePath(h)).ToLowerInvariant();
    return exe == "startmenuexperiencehost.exe" || exe == "searchhost.exe" || exe == "searchapp.exe" || exe == "shellexperiencehost.exe" || exe == "shellhost.exe";
  }

  public static List<object[]> AppWindows() {
    var list = new List<object[]>();
    EnumWindows((h, l) => {
      if (IsAppWindow(h)) list.Add(new object[] { h.ToInt64(), Text(h), ExePath(h), IsIconic(h) });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  // 0 = desktop/none, 1 = normal, 2 = covers the top edge (maximized, snapped full-height or placed at the top), 3 = fullscreen
  // -1 means "one of Jonny's own windows": the caller keeps the last real answer.
  public static int ForegroundCover(int islandX, int ownPid) {
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) return 0;
    uint fpid; GetWindowThreadProcessId(h, out fpid);
    if (ownPid != 0 && fpid == (uint)ownPid) return -1;
    string c = Class(h);
    if (c == "Progman" || c == "WorkerW" || c == "Shell_TrayWnd" || c == "Shell_SecondaryTrayWnd") return 0;
    RECT r; if (!GetWindowRect(h, out r)) return 0;
    var mi = new MONITORINFO(); mi.cbSize = Marshal.SizeOf(mi);
    GetMonitorInfo(MonitorFromWindow(h, 2), ref mi);
    var m = mi.rcMonitor;
    // Maximized first: with Windows' taskbar hidden a maximized window also fills the screen,
    // but it's an app, not a fullscreen game.
    if (IsZoomed(h)) return 2;
    if (r.L <= m.L && r.T <= m.T && r.R >= m.R && r.B >= m.B) return 3;
    if (r.T <= m.T + 8 && r.L < islandX && r.R > islandX) return 2;
    return 1;
  }

  public static void Activate(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero); // Alt tap: lets us take focus
    SetForegroundWindow(h);
  }

  // ----- Windows' taskbar -----
  public static int GetAppBarState() { var d = new APPBARDATA(); d.cbSize = Marshal.SizeOf(d); return SHAppBarMessage(4, ref d).ToInt32(); }
  public static void SetAppBarState(int state) {
    var d = new APPBARDATA(); d.cbSize = Marshal.SizeOf(d); d.hWnd = FindWindow("Shell_TrayWnd", null); d.lParam = (IntPtr)state;
    SHAppBarMessage(10, ref d);
  }
  public static IntPtr[] TaskbarWindows() {
    var l = new List<IntPtr>();
    IntPtr main = FindWindow("Shell_TrayWnd", null); if (main != IntPtr.Zero) l.Add(main);
    IntPtr s = IntPtr.Zero;
    while ((s = FindWindowEx(IntPtr.Zero, s, "Shell_SecondaryTrayWnd", null)) != IntPtr.Zero) l.Add(s);
    return l.ToArray();
  }
  public static bool TaskbarVisible() { foreach (var h in TaskbarWindows()) if (IsWindowVisible(h)) return true; return false; }
  public static void ShowTaskbar(bool show) { foreach (var h in TaskbarWindows()) ShowWindow(h, show ? 5 : 0); }

  // ----- CPU / RAM -----
  static long pIdle, pKernel, pUser;
  public static int Cpu() {
    long i, k, u; GetSystemTimes(out i, out k, out u);
    long di = i - pIdle, total = (k - pKernel) + (u - pUser);
    pIdle = i; pKernel = k; pUser = u;
    return total <= 0 ? 0 : (int)Math.Round(100.0 * (total - di) / total);
  }
  public static int Ram() { var m = new MEMSTAT(); m.dwLength = (uint)Marshal.SizeOf(m); GlobalMemoryStatusEx(ref m); return (int)m.dwMemoryLoad; }
}

// ----- Core Audio: speaker volume/mute and mic mute -----
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int NotImpl1(); [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice dev); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr p); int UnregisterControlChangeNotify(IntPtr p); int GetChannelCount(out uint c);
  int SetMasterVolumeLevel(float l, ref Guid g);
  [PreserveSig] int SetMasterVolumeLevelScalar(float l, ref Guid g);
  int GetMasterVolumeLevel(out float l);
  [PreserveSig] int GetMasterVolumeLevelScalar(out float l);
  int SetChannelVolumeLevel(uint c, float l, ref Guid g); int SetChannelVolumeLevelScalar(uint c, float l, ref Guid g);
  int GetChannelVolumeLevel(uint c, out float l); int GetChannelVolumeLevelScalar(uint c, out float l);
  [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, ref Guid g);
  [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool m);
}
public static class Audio {
  static IAudioEndpointVolume Endpoint(int flow) {
    var e = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
    IMMDevice d; if (e.GetDefaultAudioEndpoint(flow, 1, out d) != 0) return null;
    var iid = typeof(IAudioEndpointVolume).GUID; object o;
    d.Activate(ref iid, 23, IntPtr.Zero, out o);
    return (IAudioEndpointVolume)o;
  }
  public static int GetVolume() { var v = Endpoint(0); if (v == null) return -1; float l; v.GetMasterVolumeLevelScalar(out l); return (int)Math.Round(l * 100); }
  public static void SetVolume(int pct) { var v = Endpoint(0); if (v == null) return; var g = Guid.Empty; v.SetMasterVolumeLevelScalar(Math.Max(0, Math.Min(100, pct)) / 100f, ref g); }
  public static bool GetMute(int flow) { var v = Endpoint(flow); if (v == null) return false; bool m; v.GetMute(out m); return m; }
  public static void SetMute(int flow, bool mute) { var v = Endpoint(flow); if (v == null) return; var g = Guid.Empty; v.SetMute(mute, ref g); }
}

// ----- Turning other apps down while you talk to Jonny (and back up after), with a smooth fade -----
[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 { int NotImpl1(); int NotImpl2(); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e); }
[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int n); [PreserveSig] int GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)] out object s); }
[ComImport, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 {
  int N1(); int N2(); int N3(); int N4(); int N5(); int N6(); int N7(); int N8(); int N9();
  [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetProcessId(out uint pid);
  [PreserveSig] int IsSystemSoundsSession();
}
// Sessions here don't hand out ISimpleAudioVolume (E_NOINTERFACE), but per-channel volume works the same.
[ComImport, Guid("1C158861-B533-4B30-B1CF-E853E51C59B8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IChannelAudioVolume { [PreserveSig] int GetChannelCount(out uint n); [PreserveSig] int SetChannelVolume(uint i, float l, ref Guid g); [PreserveSig] int GetChannelVolume(uint i, out float l); }
public static class Duck {
  static readonly Dictionary<string, float[]> saved = new Dictionary<string, float[]>();
  static float[] Get(IChannelAudioVolume v) { uint n; v.GetChannelCount(out n); var a = new float[n]; for (uint i = 0; i < n; i++) v.GetChannelVolume(i, out a[i]); return a; }
  static void Set(IChannelAudioVolume v, float[] a) { var g = Guid.Empty; for (uint i = 0; i < a.Length; i++) v.SetChannelVolume(i, a[i], ref g); }
  static int gen = 0;
  // Every app playing sound except Jonny himself (electron.exe) and Windows' system sounds.
  // ponytail: skips any electron.exe, add a pid check if another plain-Electron app ever matters
  static List<KeyValuePair<string, IChannelAudioVolume>> Sessions() {
    var list = new List<KeyValuePair<string, IChannelAudioVolume>>();
    var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom(); IMMDevice d;
    if (en.GetDefaultAudioEndpoint(0, 1, out d) != 0) return list;
    var iid = typeof(IAudioSessionManager2).GUID; object o;
    if (d.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) return list;
    IAudioSessionEnumerator se; if (((IAudioSessionManager2)o).GetSessionEnumerator(out se) != 0) return list;
    int n; se.GetCount(out n);
    for (int i = 0; i < n; i++) {
      try {
        object so; if (se.GetSession(i, out so) != 0) continue;
        var c = (IAudioSessionControl2)so;
        if (c.IsSystemSoundsSession() == 0) continue;
        uint pid; c.GetProcessId(out pid);
        try { if (System.Diagnostics.Process.GetProcessById((int)pid).ProcessName.Equals("electron", StringComparison.OrdinalIgnoreCase)) continue; } catch { continue; }
        string id; c.GetSessionInstanceIdentifier(out id);
        list.Add(new KeyValuePair<string, IChannelAudioVolume>(id, (IChannelAudioVolume)so));
      } catch {}
    }
    return list;
  }
  // level < 1: fade everything down to that share of its own volume; level 1: fade back to where each app was.
  public static void To(float level, int ms) {
    int my = System.Threading.Interlocked.Increment(ref gen);
    var t = new System.Threading.Thread(() => {
      try {
        var ss = Sessions(); var from = new Dictionary<string, float[]>();
        lock (saved) { foreach (var s in ss) { var v = Get(s.Value); from[s.Key] = v; if (level < 1 && !saved.ContainsKey(s.Key)) saved[s.Key] = v; } Keep(); }
        int steps = Math.Max(1, ms / 25);
        for (int k = 1; k <= steps; k++) {
          if (gen != my) return;
          double x = (double)k / steps; x = x * x * (3 - 2 * x);
          foreach (var s in ss) {
            float[] orig; lock (saved) { if (!saved.TryGetValue(s.Key, out orig)) continue; }
            var a = from[s.Key]; var now = new float[Math.Min(a.Length, orig.Length)];
            for (int c = 0; c < now.Length; c++) { float target = level < 1 ? orig[c] * level : orig[c]; now[c] = (float)(a[c] + (target - a[c]) * x); }
            Set(s.Value, now);
          }
          System.Threading.Thread.Sleep(25);
        }
        if (level >= 1 && gen == my) lock (saved) { saved.Clear(); Keep(); }
      } catch {}
    });
    t.IsBackground = true; t.SetApartmentState(System.Threading.ApartmentState.MTA); t.Start();
  }
  // Straight back, no fade: used when the helper is closing.
  public static void RestoreNow() {
    System.Threading.Interlocked.Increment(ref gen);
    lock (saved) {
      if (saved.Count == 0) return;
      foreach (var s in Sessions()) { float[] o; if (saved.TryGetValue(s.Key, out o)) Set(s.Value, o); }
      saved.Clear(); Keep();
    }
  }
  // The original volumes also wait in a file while they're turned down: if Jonny is killed, Windows ends this
  // helper with it (no chance to restore), so the next start puts them back from the file.
  static readonly string File = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "jonny-ducked.txt");
  static void Keep() {
    try {
      if (saved.Count == 0) { System.IO.File.Delete(File); return; }
      var lines = new List<string>();
      foreach (var kv in saved) lines.Add(kv.Key + "	" + string.Join(",", Array.ConvertAll(kv.Value, f => f.ToString(System.Globalization.CultureInfo.InvariantCulture))));
      System.IO.File.WriteAllLines(File, lines);
    } catch {}
  }
  public static void Recover() {
    try {
      if (!System.IO.File.Exists(File)) return;
      lock (saved) {
        foreach (var l in System.IO.File.ReadAllLines(File)) { var p = l.Split('	'); if (p.Length == 2) saved[p[0]] = Array.ConvertAll(p[1].Split(','), x => float.Parse(x, System.Globalization.CultureInfo.InvariantCulture)); }
      }
      RestoreNow();
      System.IO.File.Delete(File);
    } catch {}
  }
  public static bool Active { get { lock (saved) return saved.Count > 0; } }
  public static string Levels() { var o = new List<string>(); foreach (var s in Sessions()) { var v = Get(s.Value); o.Add(v.Length > 0 ? Math.Round(v[0], 2).ToString() : "-"); } return string.Join(",", o); }
}

// ----- How loud the PC is right now, ~30 times a second, for the music animation (only while it's switched on) -----
[ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioMeterInformation { [PreserveSig] int GetPeakValue(out float p); }
public static class Meter {
  static volatile bool on; static System.Threading.Thread t;
  public static void Set(bool v) {
    on = v;
    if (v && (t == null || !t.IsAlive)) { t = new System.Threading.Thread(Loop); t.IsBackground = true; t.SetApartmentState(System.Threading.ApartmentState.MTA); t.Start(); }
  }
  static IAudioMeterInformation Open() {
    var en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom(); IMMDevice d;
    if (en.GetDefaultAudioEndpoint(0, 1, out d) != 0) return null;
    var iid = typeof(IAudioMeterInformation).GUID; object o;
    return d.Activate(ref iid, 23, IntPtr.Zero, out o) == 0 ? (IAudioMeterInformation)o : null;
  }
  static void Loop() {
    IAudioMeterInformation m = null; int n = 0;
    while (on) {
      try {
        if (m == null || ++n % 150 == 0) m = Open(); // reopened now and then, in case the output device changed
        float p = 0; if (m != null) m.GetPeakValue(out p);
        Console.Out.WriteLine("{\"t\":\"lvl\",\"v\":" + Math.Round(p, 3).ToString(System.Globalization.CultureInfo.InvariantCulture) + "}");
        Console.Out.Flush();
      } catch { m = null; }
      System.Threading.Thread.Sleep(33);
    }
  }
}

// ----- Power mode: Efficiency / Balanced / Best performance -----
// Windows 11's power-mode overlay only works on the Balanced plan, and PCs set to the classic
// High performance plan (like this one) ignore it. So "performance" uses that plan where it exists.
public static class PowerMode {
  [DllImport("powrprof.dll")] static extern uint PowerGetEffectiveOverlayScheme(out Guid g);
  [DllImport("powrprof.dll")] static extern uint PowerSetActiveOverlayScheme(Guid g);
  [DllImport("powrprof.dll")] static extern uint PowerGetActiveScheme(IntPtr root, out IntPtr g);
  [DllImport("powrprof.dll")] static extern uint PowerSetActiveScheme(IntPtr root, ref Guid g);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  static readonly Guid Eff = new Guid("961cc777-2547-4f9d-8174-7d86181b8a7a"), Perf = new Guid("ded574b5-45a0-4f42-8737-46345c09c238");
  static readonly Guid Balanced = new Guid("381b4222-f694-41f0-9685-ff5bb260df2e"), HighPerf = new Guid("8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c"),
    Ultimate = new Guid("e9a42b02-d5df-448d-aa00-03f14749eb61"), Saver = new Guid("a1841308-3541-4fab-bc81-f71556f20b4a");
  static Guid Plan() { IntPtr p; if (PowerGetActiveScheme(IntPtr.Zero, out p) != 0) return Guid.Empty; var g = (Guid)Marshal.PtrToStructure(p, typeof(Guid)); LocalFree(p); return g; }
  public static string Get() {
    var plan = Plan();
    if (plan == HighPerf || plan == Ultimate) return "performance";
    if (plan == Saver) return "efficiency";
    Guid g; if (PowerGetEffectiveOverlayScheme(out g) != 0) return null;
    return g == Eff ? "efficiency" : g == Perf ? "performance" : "balanced";
  }
  public static void Set(string m) {
    if (m == "performance") { var hp = HighPerf; if (Plan() == HighPerf || Plan() == Ultimate || PowerSetActiveScheme(IntPtr.Zero, ref hp) == 0) return; }
    var plan = Plan();
    if (plan == HighPerf || plan == Ultimate || plan == Saver) { var b = Balanced; PowerSetActiveScheme(IntPtr.Zero, ref b); }
    PowerSetActiveOverlayScheme(m == "efficiency" ? Eff : m == "performance" ? Perf : Guid.Empty);
  }
}
'@

# ----- WinRT radios (Wi-Fi, Bluetooth) -----
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
function Await($op, [type]$type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); if (-not $t.Wait(3000)) { throw 'WinRT call timed out' }; $t.Result }
$script:radios = @()
function Radio-State([string]$kind) { $r = $script:radios | Where-Object { "$($_.Kind)" -eq $kind } | Select-Object -First 1; if ($r) { "$($r.State)" -eq 'On' } else { $null } }
function Set-Radio([string]$kind, [bool]$on) {
  if (-not $script:radios.Count) { Init-Radios }
  $r = $script:radios | Where-Object { "$($_.Kind)" -eq $kind } | Select-Object -First 1
  if ($r) { $null = Await ($r.SetStateAsync($(if ($on) { 'On' } else { 'Off' }))) ([Windows.Devices.Radios.RadioAccessStatus]) }
}

# ----- Brightness (laptop screens; most desktop monitors don't allow it) -----
function Get-Brightness { try { (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1).CurrentBrightness } catch { $null } }
function Set-Brightness([int]$v) { try { Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{ Timeout = 1; Brightness = [byte]$v } | Out-Null } catch {} }

function Emit($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 5)); [Console]::Out.Flush() }

# ----- Windows' taskbar hide/restore (with a guaranteed restore on exit) -----
# The app passes Windows' original setting in, so even a freshly restarted helper puts it back exactly.
$script:hidTaskbar = $false
$script:originalBarState = if ($OriginalBarState -ge 0) { $OriginalBarState } else { [Win]::GetAppBarState() }
function Restore-Taskbar([switch]$Force) {
  if (-not $script:hidTaskbar -and -not $Force) { return }
  [Win]::SetAppBarState($script:originalBarState); [Win]::ShowTaskbar($true); $script:hidTaskbar = $false
}
function Hide-Taskbar {
  [Win]::SetAppBarState(1); [Win]::ShowTaskbar($false); $script:hidTaskbar = $true
}
Emit @{ t = 'hello'; barState = [Win]::GetAppBarState(); taskbarVisible = [Win]::TaskbarVisible() }
# Radios after hello: Windows can be slow (or silent) answering the access request.
function Init-Radios {
try {
  $null = [Windows.Devices.Radios.Radio, Windows.System.Devices, ContentType = WindowsRuntime]
  $null = Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])
  $script:radios = @(Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]]))
} catch {}
}
Init-Radios

$script:islandX = [int]([System.Windows.Forms.Screen]::PrimaryScreen.Bounds.X + [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width / 2)
function Run-Command($c) {
  switch ($c.cmd) {
    'activate'  { $h = [IntPtr][long]$c.hwnd; if ([Win]::GetForegroundWindow() -eq $h -and -not [Win]::IsIconic($h) -and $c.toggle) { [Win]::ShowWindow($h, 6) | Out-Null } else { [Win]::Activate($h) } }
    'minimize'  { [Win]::ShowWindow([IntPtr][long]$c.hwnd, 6) | Out-Null }
    'close'     { [Win]::PostMessage([IntPtr][long]$c.hwnd, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
    'volume'    { [Audio]::SetVolume([int]$c.value) }
    'mute'      { [Audio]::SetMute(0, [bool]$c.value) }
    'micMute'   { [Audio]::SetMute(1, [bool]$c.value) }
    'radio'     { Set-Radio ([string]$c.kind) ([bool]$c.value) }
    'brightness' { Set-Brightness ([int]$c.value) }
    'powermode' { [PowerMode]::Set([string]$c.mode) }
    'taskbar'   { if ($c.hide) { Hide-Taskbar } else { Restore-Taskbar -Force } }
    'islandX'   { $script:islandX = [int]$c.value }
    'duck'      { [Duck]::To([float]$c.level, [int]$c.ms) }
    'unduck'    { [Duck]::To(1, [int]$c.ms) }
    'meter'     { [Meter]::Set([bool]$c.on) }
  }
  $script:forceStats = $true
}

$stdin = New-Object System.IO.StreamReader ([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$pending = $stdin.ReadLineAsync()
# A program's own name ("Task Manager", not "Taskmgr"), read once per program.
$script:exeNames = @{}
function Get-ExeName([string]$exe) {
  if (-not $exe) { return '' }
  if (-not $script:exeNames.ContainsKey($exe)) {
    $n = ''; try { $n = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe).FileDescription } catch {}
    $script:exeNames[$exe] = if ($n) { $n.Trim() } else { '' }
  }
  $script:exeNames[$exe]
}
[Duck]::Recover()   # music left turned down by a crash comes back up
$lastFg = ''; $lastWins = ''; $tick = 0; $script:forceStats = $true
$null = [Win]::Cpu()
try {
  while ($true) {
    if ($ParentPid -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }
    while ($pending.IsCompleted) {
      if ($null -eq $pending.Result) { throw 'stdin closed' }
      try { Run-Command ($pending.Result | ConvertFrom-Json) } catch {}
      $pending = $stdin.ReadLineAsync()
    }

    # Active window: every 150 ms
    $fgH = [Win]::GetForegroundWindow()
    $cover = [Win]::ForegroundCover($script:islandX, $ParentPid)
    if ($cover -ge 0) {
      $fg = @{ t = 'fg'; cover = $cover; hwnd = $fgH.ToInt64() } | ConvertTo-Json -Compress
      if ($fg -ne $lastFg) { [Console]::Out.WriteLine($fg); [Console]::Out.Flush(); $lastFg = $fg }
    }

    # Clipboard: tell the app only when something new was copied (a counter, so this costs nothing).
    $seq = [Win]::GetClipboardSequenceNumber()
    if ($seq -ne $lastSeq) { Emit @{ t = 'clip' }; $lastSeq = $seq }

    # Windows' taskbar sometimes comes back by itself (Explorer restarts, Start menu): hide it again.
    # ...but never while Windows' own Start or search is open: hiding it then breaks that panel.
    if ($script:hidTaskbar -and ($tick % 7 -eq 0) -and -not [Win]::ShellPanelOpen() -and [Win]::TaskbarVisible()) { [Win]::ShowTaskbar($false) }

    # Open windows: every ~600 ms
    if ($tick % 4 -eq 0) {
      $wins = @([Win]::AppWindows() | ForEach-Object { @{ hwnd = $_[0]; title = $_[1]; exe = $_[2]; min = $_[3]; desc = (Get-ExeName $_[2]) } })
      $j = @{ t = 'windows'; list = $wins; active = $fgH.ToInt64() } | ConvertTo-Json -Compress -Depth 4
      if ($j -ne $lastWins) { [Console]::Out.WriteLine($j); [Console]::Out.Flush(); $lastWins = $j }
    }

    # Stats: every ~2 s, or right after a command
    if ($script:forceStats -or $tick % 13 -eq 0) {
      $p = [System.Windows.Forms.SystemInformation]::PowerStatus
      $bat = if ("$($p.BatteryChargeStatus)" -match 'NoSystemBattery|Unknown') { $null } else { @{ pct = [int]($p.BatteryLifePercent * 100); charging = ("$($p.PowerLineStatus)" -eq 'Online') } }
      Emit @{ t = 'stats'; cpu = [Win]::Cpu(); ram = [Win]::Ram(); battery = $bat; volume = [Audio]::GetVolume(); muted = [Audio]::GetMute(0);
        micMuted = [Audio]::GetMute(1); wifi = (Radio-State 'WiFi'); bluetooth = (Radio-State 'Bluetooth'); brightness = $(if ($tick % 130 -eq 0 -or $script:forceStats) { Get-Brightness } else { -2 }); powerMode = [PowerMode]::Get() }
      $script:forceStats = $false
    }
    $tick++
    Start-Sleep -Milliseconds 150
  }
} catch {
  # stdin closed or anything else: fall through to the restore
} finally {
  try { [Duck]::RestoreNow() } catch {}
  Restore-Taskbar
}
