param(
  [Parameter(Mandatory=$true)][string]$TaskFile
)
# 通过 Windows Shell 的 IShellItemImageFactory 取「系统原生缩略图」
# 输出：OK<TAB>dst<TAB>w<TAB>h<TAB>cornerAlpha  /  NULL<TAB>src  /  ERR<TAB>src<TAB>msg
# cornerAlpha 用于判断返回的是真实画面（不透明）还是文件类型图标（四角透明）
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ShellThumb {
  [StructLayout(LayoutKind.Sequential)]
  public struct SIZE { public int cx; public int cy; }
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IShellItemImageFactory {
    void GetImage(SIZE size, int flags, out IntPtr phbm);
  }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
  public static extern void SHCreateItemFromParsingName(string pszPath, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItemImageFactory ppv);
  public static System.Drawing.Bitmap GetThumb(string path, int size) {
    IShellItemImageFactory f;
    SHCreateItemFromParsingName(path, IntPtr.Zero, new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), out f);
    IntPtr hbm = IntPtr.Zero;
    SIZE s; s.cx = size; s.cy = size;
    f.GetImage(s, 0x4, out hbm); // SIIGBF_THUMBNAILONLY
    if (hbm == IntPtr.Zero) return null;
    return System.Drawing.Image.FromHbitmap(hbm);
  }
}
'@ -ReferencedAssemblies System.Drawing

$raw = Get-Content -LiteralPath $TaskFile -Raw -Encoding UTF8
$tasks = $raw | ConvertFrom-Json
foreach ($t in $tasks) {
  try {
    $bmp = [ShellThumb]::GetThumb([string]$t.src, [int]$t.size)
    if ($null -ne $bmp) {
      $w = $bmp.Width
      $h = $bmp.Height
      $a = 255
      try { $a = $bmp.GetPixel(1, 1).A } catch { $a = 255 }
      $bmp.Save([string]$t.dst, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp.Dispose()
      Write-Output ("OK`t" + $t.dst + "`t" + $w + "`t" + $h + "`t" + $a)
    } else {
      Write-Output ("NULL`t" + $t.src)
    }
  } catch {
    Write-Output ("ERR`t" + $t.src + "`t" + $_.Exception.Message)
  }
}
