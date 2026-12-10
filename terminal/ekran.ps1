# Başlığında -Baslik geçen pencerenin görüntüsünü -Cikti dosyasına yazar. Pencereyi öne almaz (PrintWindow).
#   powershell -NoProfile -ExecutionPolicy Bypass -File ekran.ps1 -Baslik "Ali · b2" -Cikti C:\...\ekran.png
param([Parameter(Mandatory)][string]$Baslik, [Parameter(Mandatory)][string]$Cikti)
$src = @'
using System; using System.Text; using System.Drawing; using System.Runtime.InteropServices;
public class Pencere {
  public delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(P f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  public struct RECT { public int L, T, R, B; }
  public static IntPtr Bul(string t) { IntPtr r = IntPtr.Zero; EnumWindows((h, l) => { var s = new StringBuilder(256); GetWindowTextW(h, s, 256); if (s.ToString().Contains(t)) { r = h; return false; } return true; }, IntPtr.Zero); return r; }
  public static void Cek(IntPtr h, string yol) { RECT r; GetWindowRect(h, out r); var b = new Bitmap(r.R - r.L, r.B - r.T); using (var g = Graphics.FromImage(b)) { var dc = g.GetHdc(); PrintWindow(h, dc, 2); g.ReleaseHdc(dc); } b.Save(yol); }
}
'@
Add-Type -TypeDefinition $src -ReferencedAssemblies System.Drawing
# ölçekli ekranda (125%, 150%) DPI farkında olmayan süreç pencere boyutunu küçük okuyor, görüntü sağdan/alttan kesiliyordu
[void][Pencere]::SetProcessDPIAware()
$h = [Pencere]::Bul($Baslik)
if ($h -eq [IntPtr]::Zero) { Write-Error "pencere yok: $Baslik"; exit 1 }
# simge durumundaki pencere çizilmiyor, yalnız başlık çubuğu çıkıyordu: odak almadan geri aç, çek, yine küçült
$simge = [Pencere]::IsIconic($h)
if ($simge) { [void][Pencere]::ShowWindow($h, 4); Start-Sleep -Milliseconds 400 }   # SW_SHOWNOACTIVATE
try { [Pencere]::Cek($h, $Cikti) } finally { if ($simge) { [void][Pencere]::ShowWindow($h, 7) } }   # SW_SHOWMINNOACTIVE
