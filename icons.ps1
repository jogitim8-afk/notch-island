# Icons exactly as Explorer shows them, 64 px with real transparency.
# stdin: one shell path per line (a file, or shell:AppsFolder\<AppID>). stdout: one JSON line per input.
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Drawing.Imaging; using System.IO; using System.Runtime.InteropServices;
public static class ShellIcon {
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int cx, cy; }
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr hbm); }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHCreateItemFromParsingName(string path, IntPtr bc, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory item);
  [StructLayout(LayoutKind.Sequential)] struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public short bmPlanes, bmBitsPixel; public IntPtr bmBits; }
  [StructLayout(LayoutKind.Sequential)] struct BMIH { public int biSize, biWidth, biHeight; public short biPlanes, biBitCount; public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant; }
  [StructLayout(LayoutKind.Sequential)] struct DIBSECTION { public BITMAP dsBm; public BMIH dsBmih; public int f0, f1, f2; public IntPtr dshSection; public int dsOffset; }
  [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int size, out DIBSECTION ds);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);

  // Returns a PNG as base64, or null.
  public static string Get(string path, int px) {
    var iid = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");
    IShellItemImageFactory f;
    if (SHCreateItemFromParsingName(path, IntPtr.Zero, ref iid, out f) != 0 || f == null) return null;
    IntPtr hbm;
    // 0x4 = icon only (never a file's content thumbnail); 0x1 = a bigger size is fine
    if (f.GetImage(new SIZE { cx = px, cy = px }, 0x4 | 0x1, out hbm) != 0 || hbm == IntPtr.Zero) { Marshal.ReleaseComObject(f); return null; }
    try {
      DIBSECTION ds;
      if (GetObject(hbm, Marshal.SizeOf(typeof(DIBSECTION)), out ds) == 0 || ds.dsBm.bmBits == IntPtr.Zero || ds.dsBm.bmBitsPixel != 32) return null;
      int w = ds.dsBm.bmWidth, h = ds.dsBm.bmHeight, stride = ds.dsBm.bmWidthBytes;
      var raw = new byte[stride * h];
      Marshal.Copy(ds.dsBm.bmBits, raw, 0, raw.Length);
      bool bottomUp = ds.dsBmih.biHeight > 0, anyAlpha = false;
      for (int i = 3; i < raw.Length; i += 4) if (raw[i] != 0) { anyAlpha = true; break; }
      using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
        var bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        var row = new byte[w * 4];
        for (int y = 0; y < h; y++) {
          Buffer.BlockCopy(raw, (bottomUp ? h - 1 - y : y) * stride, row, 0, w * 4);
          for (int x = 0; x < w * 4; x += 4) {
            int a = anyAlpha ? row[x + 3] : 255;   // old icons have no alpha at all: treat as solid
            if (anyAlpha && a > 0 && a < 255) {    // the shell hands back premultiplied colour
              row[x] = (byte)Math.Min(255, row[x] * 255 / a); row[x + 1] = (byte)Math.Min(255, row[x + 1] * 255 / a); row[x + 2] = (byte)Math.Min(255, row[x + 2] * 255 / a);
            }
            row[x + 3] = (byte)a;
          }
          Marshal.Copy(row, 0, bd.Scan0 + y * bd.Stride, w * 4);
        }
        bmp.UnlockBits(bd);
        using (var ms = new MemoryStream()) { bmp.Save(ms, ImageFormat.Png); return Convert.ToBase64String(ms.ToArray()); }
      }
    } finally { DeleteObject(hbm); Marshal.ReleaseComObject(f); }
  }
}
'@
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
while ($null -ne ($line = $stdin.ReadLine())) {
  $p = $line.Trim(); if (-not $p) { continue }
  $png = $null; try { $png = [ShellIcon]::Get($p, 64) } catch {}
  [Console]::Out.WriteLine((@{ key = $p; png = $png } | ConvertTo-Json -Compress)); [Console]::Out.Flush()
}
