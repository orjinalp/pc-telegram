// yaz.exe <pid> yapistir <metin.txt>  ·  yaz.exe <pid> komut <metin.txt>  ·  yaz.exe <pid> tus <esc|enter|asagi|yukari>...
// pid'in bağlı olduğu konsola (terminal sekmesi) klavye girişi yazar; pencereyi öne almaz, odağı çalmaz.
//   yapistir: metni "bracketed paste" olarak yapıştırır (çok satır tek mesaj kalır) ve Enter'a basar
//   komut:    metni tek tek tuş olarak yazar ve Enter'a basar (/clear, /model … gibi slash komutları için)
//   satir:    metni tuş olarak yazar, satır sonlarını Shift+Enter yapar, sonda Enter (codex: Windows'ta bracketed paste görmüyor)
//   tus:      sırayla tuşlar (esc: çalışan işi keser; asagi/enter: seçim ekranları)
//   oku:      konsolun görünen ekranını metin olarak <metin.txt>'ye yazar (agy /usage ekranı için)
// Derleme (bot ilk kullanımda kendisi yapar): csc /nologo /target:winexe /out:yaz.exe yaz.cs
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;

class Yaz {
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string ad, uint erisim, uint paylasim, IntPtr g, uint olustur, uint bayrak, IntPtr s);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool WriteConsoleInputW(IntPtr h, INPUT_RECORD[] k, uint n, out uint yazilan);

  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(IntPtr h, out CSBI i);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ReadConsoleOutputCharacterW(IntPtr h, StringBuilder s, uint n, int xy, out uint okunan);
  [StructLayout(LayoutKind.Sequential)]
  struct CSBI { public short bX, bY, cX, cY; public ushort attr; public short sol, ust, sag, alt, mX, mY; }

  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  struct INPUT_RECORD {
    [FieldOffset(0)] public ushort EventType;
    [FieldOffset(4)] public int bKeyDown;
    [FieldOffset(8)] public ushort wRepeatCount;
    [FieldOffset(10)] public ushort wVirtualKeyCode;
    [FieldOffset(12)] public ushort wVirtualScanCode;
    [FieldOffset(14)] public char UnicodeChar;
    [FieldOffset(16)] public uint dwControlKeyState;
  }

  static void Tus(List<INPUT_RECORD> l, char c, ushort vk) {
    foreach (int asagi in new[] { 1, 0 })
      l.Add(new INPUT_RECORD { EventType = 1, bKeyDown = asagi, wRepeatCount = 1, wVirtualKeyCode = vk, UnicodeChar = c });
  }
  static void Metin(List<INPUT_RECORD> l, string s) { foreach (char c in s) Tus(l, c, 0); }

  static int Main(string[] a) {
    if (a.Length < 2) return 2;
    FreeConsole();
    if (!AttachConsole(uint.Parse(a[0]))) return 3;
    if (a[1] == "oku") {
      if (a.Length < 3) return 2;
      IntPtr o = CreateFileW("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
      CSBI b;
      if (o == new IntPtr(-1) || !GetConsoleScreenBufferInfo(o, out b)) return 4;
      var sb = new StringBuilder();
      int en = b.sag - b.sol + 1;
      for (int y = b.ust; y <= b.alt; y++) {
        var satir = new StringBuilder(en); uint n;
        ReadConsoleOutputCharacterW(o, satir, (uint)en, (y << 16) | (ushort)b.sol, out n);
        sb.Append(satir.ToString(0, (int)Math.Min(n, (uint)satir.Length)).TrimEnd()).Append('\n');
      }
      File.WriteAllText(a[2], sb.ToString(), new UTF8Encoding(false));
      return 0;
    }
    IntPtr h = CreateFileW("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (h == new IntPtr(-1)) return 4;
    var l = new List<INPUT_RECORD>();
    if (a[1] == "tus") {
      for (int i = 2; i < a.Length; i++) {
        if (a[i] == "esc") Tus(l, '\x1b', 0x1B);
        else if (a[i] == "enter") Tus(l, '\r', 0x0D);
        else if (a[i] == "asagi") Tus(l, '\0', 0x28);
        else if (a[i] == "yukari") Tus(l, '\0', 0x26);
        else return 2;
        if (!Gonder(h, l)) return 5;
        l.Clear(); Thread.Sleep(150);
      }
      return 0;
    }
    if (a.Length < 3) return 2;
    string s = File.ReadAllText(a[2], Encoding.UTF8).Replace("\r\n", "\n").Replace('\r', '\n');
    if (a[1] == "yapistir") { Metin(l, "\x1b[200~"); Metin(l, s); Metin(l, "\x1b[201~"); }
    else if (a[1] == "komut") Metin(l, s.Replace("\n", " "));
    else if (a[1] == "satir") {   // codex: Windows'ta bracketed paste yok; satır sonu Shift+Enter (gönderilmez, alt satıra geçer)
      foreach (char c in s) {
        if (c == '\n') foreach (int asagi in new[] { 1, 0 })
          l.Add(new INPUT_RECORD { EventType = 1, bKeyDown = asagi, wRepeatCount = 1, wVirtualKeyCode = 0x0D, UnicodeChar = '\r', dwControlKeyState = 0x10 });
        else Tus(l, c, 0);
      }
    }
    else return 2;
    if (!Gonder(h, l)) return 5;
    {   // yazılan işlensin, sonra Enter
      Thread.Sleep(400);
      var e = new List<INPUT_RECORD>(); Tus(e, '\r', 0x0D);
      if (!Gonder(h, e)) return 5;
    }
    return 0;
  }
  static bool Gonder(IntPtr h, List<INPUT_RECORD> l) {
    var d = l.ToArray(); uint n;
    for (int i = 0; i < d.Length; i += 512) {
      var p = new INPUT_RECORD[Math.Min(512, d.Length - i)];
      Array.Copy(d, i, p, 0, p.Length);
      if (!WriteConsoleInputW(h, p, (uint)p.Length, out n)) return false;
    }
    return true;
  }
}
