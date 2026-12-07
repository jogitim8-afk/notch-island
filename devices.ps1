# Device pickers for quick settings: Wi-Fi networks, Bluetooth devices and sound outputs.
# Started on first use; reads JSON requests on stdin ({ id, cmd, ... }) and answers { id, ok, ... }.
# Quits by itself after two idle minutes, so nothing extra runs while you play.
param([int]$ParentPid = 0)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential)] public struct PROPERTYKEY { public Guid fmtid; public int pid; }
[StructLayout(LayoutKind.Explicit, Size = 24)] public struct PROPVARIANT { [FieldOffset(0)] public short vt; [FieldOffset(8)] public IntPtr p; [FieldOffset(8)] public int i; }
[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPropertyStore { int GetCount(out int c); int GetAt(int i, out PROPERTYKEY k); [PreserveSig] int GetValue(ref PROPERTYKEY k, out PROPVARIANT v); }
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice2 { [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore ps); [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id); [PreserveSig] int GetState(out int s); }
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection2 { [PreserveSig] int GetCount(out int c); [PreserveSig] int Item(int i, out IMMDevice2 d); }
[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator2 { [PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection2 c); [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice2 d); [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice2 d); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator2 {}

// Undocumented but stable since Windows 7: the interface Windows' own sound panel uses to pick the default device.
[ComImport, Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPolicyConfig {
  int GetMixFormat(); int GetDeviceFormat(); int ResetDeviceFormat(); int SetDeviceFormat(); int GetProcessingPeriod(); int SetProcessingPeriod();
  int GetShareMode(); int SetShareMode(); int GetPropertyValue(); int SetPropertyValue();
  [PreserveSig] int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string id, int role);
}
[ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")] class PolicyConfigClient {}

// Device topology, to reach a Bluetooth audio device's driver and ask it to (dis)connect.
[ComImport, Guid("9c2c4058-23f5-41de-877a-df3af236a09e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IConnector { int GetType(out int t); int GetDataFlow(out int f); int ConnectTo(IntPtr c); int Disconnect(); int IsConnected(out bool b);
  [PreserveSig] int GetConnectedTo(out IConnector c); int GetConnectorIdConnectedTo(out IntPtr s); [PreserveSig] int GetDeviceIdConnectedTo([MarshalAs(UnmanagedType.LPWStr)] out string id); }
[ComImport, Guid("2A07407E-6497-4A18-9787-32F79BD0D98F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDeviceTopology { [PreserveSig] int GetConnectorCount(out int c); [PreserveSig] int GetConnector(int i, out IConnector c); }
[ComImport, Guid("AE2DE0E4-5BCA-4F2D-AA46-5D13F8FDB3A9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPart { int GetName(out IntPtr s); int GetLocalId(out int i); int GetGlobalId(out IntPtr s); int GetPartType(out int t); int GetSubType(out Guid g);
  int GetControlInterfaceCount(out int c); int GetControlInterface(int i, out IntPtr c); int EnumPartsIncoming(out IntPtr p); int EnumPartsOutgoing(out IntPtr p);
  int GetTopologyObject(out IntPtr t); [PreserveSig] int Activate(int ctx, ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[StructLayout(LayoutKind.Sequential)] public struct KSPROPERTY { public Guid Set; public int Id; public int Flags; }
[ComImport, Guid("28F54685-06FD-11D2-B27A-00A0C9223196"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IKsControl { [PreserveSig] int KsProperty(ref KSPROPERTY p, int len, IntPtr data, int dataLen, out int ret); }

public static class Dev {
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref PROPVARIANT v);
  static readonly Guid DeviceProps = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0");
  static string Str(IPropertyStore ps, Guid g, int pid) {
    var k = new PROPERTYKEY { fmtid = g, pid = pid }; PROPVARIANT v;
    if (ps.GetValue(ref k, out v) != 0) return null;
    string s = v.vt == 31 ? Marshal.PtrToStringUni(v.p) : null; PropVariantClear(ref v); return s;
  }
  static int Int(IPropertyStore ps, Guid g, int pid) {
    var k = new PROPERTYKEY { fmtid = g, pid = pid }; PROPVARIANT v;
    if (ps.GetValue(ref k, out v) != 0) return -1;
    int r = v.vt == 19 || v.vt == 3 ? v.i : -1; PropVariantClear(ref v); return r;
  }
  static IMMDeviceEnumerator2 En() { return (IMMDeviceEnumerator2)new MMDeviceEnumerator2(); }

  // Active outputs: id, name, form factor (1 speakers, 3 headphones, 4 headset, 9 HDMI/monitor), default?
  public static List<object[]> Outputs() {
    var list = new List<object[]>(); var e = En();
    string def = null; IMMDevice2 dd; if (e.GetDefaultAudioEndpoint(0, 1, out dd) == 0) dd.GetId(out def);
    IMMDeviceCollection2 c; if (e.EnumAudioEndpoints(0, 1, out c) != 0) return list;
    int n; c.GetCount(out n);
    for (int i = 0; i < n; i++) {
      IMMDevice2 d; if (c.Item(i, out d) != 0) continue;
      string id; d.GetId(out id); IPropertyStore ps; if (d.OpenPropertyStore(0, out ps) != 0) continue;
      list.Add(new object[] { id, Str(ps, DeviceProps, 14) ?? id, Int(ps, new Guid("1da5d803-d492-4edd-8c23-e0c0ffee7f0e"), 0), id == def });
    }
    return list;
  }
  public static bool SetDefault(string id) {
    var pc = (IPolicyConfig)new PolicyConfigClient(); bool ok = true;
    for (int role = 0; role < 3; role++) ok &= pc.SetDefaultEndpoint(id, role) == 0;
    return ok;
  }

  // Ask every Bluetooth audio driver whose id holds this address to connect (id 0) or disconnect (id 1).
  // Returns { drivers reached, requests accepted }.
  public static int[] BtAudio(string address, bool connect) {
    var e = En(); int done = 0, reached = 0; var seen = new HashSet<string>();
    var btAudio = new Guid("7FA06C40-B8F6-4C7E-8556-E8C33A12E54D");
    var iidTopo = new Guid("2A07407E-6497-4A18-9787-32F79BD0D98F"); var iidKs = new Guid("28F54685-06FD-11D2-B27A-00A0C9223196");
    for (int flow = 0; flow < 2; flow++) {
      IMMDeviceCollection2 c; if (e.EnumAudioEndpoints(flow, 0xF, out c) != 0) continue;
      int n; c.GetCount(out n);
      for (int i = 0; i < n; i++) {
        try {
          IMMDevice2 d; if (c.Item(i, out d) != 0) continue;
          object o; if (d.Activate(ref iidTopo, 23, IntPtr.Zero, out o) != 0) continue;
          var topo = (IDeviceTopology)o; IConnector con; if (topo.GetConnector(0, out con) != 0) continue;
          string ks; if (con.GetDeviceIdConnectedTo(out ks) != 0 || ks == null) continue;
          if (ks.ToLowerInvariant().IndexOf(address) < 0 || !seen.Add(ks)) continue;
          // The Bluetooth driver is itself a device: open it and talk to it directly (what Windows' own Connect button does).
          IMMDevice2 drv; if (e.GetDevice(ks, out drv) != 0) continue;
          object ko; if (drv.Activate(ref iidKs, 23, IntPtr.Zero, out ko) != 0) continue;
          reached++;
          var prop = new KSPROPERTY { Set = btAudio, Id = connect ? 0 : 1, Flags = 1 }; int ret;
          if (((IKsControl)ko).KsProperty(ref prop, Marshal.SizeOf(typeof(KSPROPERTY)), IntPtr.Zero, 0, out ret) == 0) done++;
        } catch {}
      }
    }
    return new int[] { reached, done };
  }
}
'@

$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$asTaskA = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
function Await($op, [type]$type, [int]$ms = 8000) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); if (-not $t.Wait($ms)) { throw 'Windows took too long to answer' }; $t.Result }
function AwaitA($op, [int]$ms = 8000) { $t = $asTaskA.Invoke($null, @($op)); if (-not $t.Wait($ms)) { throw 'Windows took too long to answer' } }
$null = [Windows.Devices.WiFi.WiFiAdapter, Windows.Devices.WiFi, ContentType = WindowsRuntime]
$null = [Windows.Devices.Bluetooth.BluetoothDevice, Windows.Devices.Bluetooth, ContentType = WindowsRuntime]
$null = [Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType = WindowsRuntime]
$null = [Windows.Security.Credentials.PasswordCredential, Windows.Security.Credentials, ContentType = WindowsRuntime]

# ----- Wi-Fi -----
$script:wifi = $null; $script:nets = @{}
function Wifi-Adapter {
  if (-not $script:wifi) {
    $null = Await ([Windows.Devices.WiFi.WiFiAdapter]::RequestAccessAsync()) ([Windows.Devices.WiFi.WiFiAccessStatus])
    $all = Await ([Windows.Devices.WiFi.WiFiAdapter]::FindAllAdaptersAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.WiFi.WiFiAdapter]])
    if ($all.Count) { $script:wifi = $all[0] }
  }
  $script:wifi
}
function Wifi-List {
  $a = Wifi-Adapter
  if (-not $a) { return @{ ok = $true; adapter = $false; networks = @() } }
  try { AwaitA ($a.ScanAsync()) 6000 } catch {}
  $cur = $null
  try { $p = Await ($a.NetworkAdapter.GetConnectedProfileAsync()) ([Windows.Networking.Connectivity.ConnectionProfile]); if ($p) { $cur = $p.WlanConnectionProfileDetails.GetConnectedSsid() } } catch {}
  $known = @{}
  (netsh wlan show profiles) -match ':\s*(.+)$' | ForEach-Object { if ($_ -match 'Profile\s*:\s*(.+)$') { $known[$Matches[1].Trim()] = $true } }
  $script:nets = @{}
  $list = foreach ($n in ($a.NetworkReport.AvailableNetworks | Sort-Object NetworkRssiInDecibelMilliwatts -Descending)) {
    if (-not $n.Ssid -or $script:nets.ContainsKey($n.Ssid)) { continue }   # hidden networks, and the same network on other bands
    $script:nets[$n.Ssid] = $n
    $auth = "$($n.SecuritySettings.NetworkAuthenticationType)"
    @{ ssid = $n.Ssid; bars = [int]$n.SignalBars; secure = ($auth -notmatch '^(None|Open80211)$'); enterprise = ($auth -match 'Rsna$|Wpa$|Ieee8021x|Wpa3Enterprise'); known = [bool]$known[$n.Ssid]; current = ($n.Ssid -eq $cur) }
  }
  @{ ok = $true; adapter = $true; current = $cur; networks = @($list) }
}
function Wifi-Connect($ssid, $password) {
  $a = Wifi-Adapter; if (-not $a) { throw 'No Wi-Fi adapter' }
  $n = $script:nets[$ssid]; if (-not $n) { $null = Wifi-List; $n = $script:nets[$ssid] }
  if (-not $n) { throw "Can't see $ssid right now" }
  $kind = [Windows.Devices.WiFi.WiFiReconnectionKind]::Automatic
  $r = if ($password) {
    $cred = New-Object Windows.Security.Credentials.PasswordCredential; $cred.Password = $password
    Await ($a.ConnectAsync($n, $kind, $cred)) ([Windows.Devices.WiFi.WiFiConnectionResult]) 20000
  } else { Await ($a.ConnectAsync($n, $kind)) ([Windows.Devices.WiFi.WiFiConnectionResult]) 20000 }
  $status = "$($r.ConnectionStatus)"
  @{ ok = ($status -eq 'Success'); status = $status }
}

# ----- Bluetooth -----
function Bt-List {
  $sel = [Windows.Devices.Bluetooth.BluetoothDevice]::GetDeviceSelectorFromPairingState($true)
  $infos = Await ([Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync($sel)) ([Windows.Devices.Enumeration.DeviceInformationCollection])
  $list = foreach ($i in $infos) {
    try {
      $d = Await ([Windows.Devices.Bluetooth.BluetoothDevice]::FromIdAsync($i.Id)) ([Windows.Devices.Bluetooth.BluetoothDevice])
      $major = "$($d.ClassOfDevice.MajorClass)"
      @{ name = $i.Name; address = $d.BluetoothAddress.ToString('x12'); connected = ("$($d.ConnectionStatus)" -eq 'Connected'); kind = $major; audio = ($major -eq 'AudioVideo') }
      $d.Dispose()
    } catch {}
  }
  @{ ok = $true; devices = @($list | Sort-Object { -[int]$_.connected }, { $_.name }) }
}

# ----- Sound outputs -----
function Audio-List { @{ ok = $true; outputs = @([Dev]::Outputs() | ForEach-Object { @{ id = $_[0]; name = $_[1]; form = $_[2]; current = $_[3] } }) } }

function Handle($c) {
  switch ($c.cmd) {
    'wifi.list'       { Wifi-List }
    'wifi.connect'    { Wifi-Connect ([string]$c.ssid) ([string]$c.password) }
    'wifi.disconnect' { $a = Wifi-Adapter; if ($a) { $a.Disconnect() }; @{ ok = $true } }
    'bt.list'         { Bt-List }
    'bt.connect'      { $n = [Dev]::BtAudio(([string]$c.address).ToLowerInvariant(), $true); @{ ok = ($n[1] -gt 0); reached = $n[0]; done = $n[1] } }
    'bt.disconnect'   { $n = [Dev]::BtAudio(([string]$c.address).ToLowerInvariant(), $false); @{ ok = ($n[1] -gt 0); reached = $n[0]; done = $n[1] } }
    'audio.list'      { Audio-List }
    'audio.set'       { @{ ok = [Dev]::SetDefault([string]$c.device) } }
    default           { @{ ok = $false; error = 'unknown command' } }
  }
}

$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
$pending = $stdin.ReadLineAsync(); $idleSince = Get-Date
while ($true) {
  if ($pending.Wait(500)) {
    $line = $pending.Result; if ($null -eq $line) { break }
    $idleSince = Get-Date
    $req = $null; try { $req = $line | ConvertFrom-Json } catch {}
    if ($req) {
      $res = try { Handle $req } catch { @{ ok = $false; error = $_.Exception.Message } }
      $res.id = $req.id
      [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress -Depth 5)); [Console]::Out.Flush()
    }
    $pending = $stdin.ReadLineAsync()
  }
  if (((Get-Date) - $idleSince).TotalSeconds -gt 120) { break }
  if ($ParentPid -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }
}
