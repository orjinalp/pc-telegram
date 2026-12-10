// Telegram köprüsü sağlık denetimi. Salt okunur: hiçbir süreci yeniden başlatmaz, hiçbir dosyayı değiştirmez.
// Kullanım: node izleyici.mjs   → her bot için durum satırları; sorun varsa çıkış kodu 2.
// Bakar: pm2 süreci çalışıyor mu · terminal açılışı takıldı mı (state) · son 60 dk'da "⏸ sessiz" (ekranda takılı tur olabilir)
// kapanışı, köprü/gönderim hataları · cevapsız soru/izin sayısı (logs/out*.log'daki "soru/izin açık|kapandı" satırları).
// Ekran görüntüsü için: powershell -ExecutionPolicy Bypass -File terminal/ekran.ps1 -Baslik "<Ad> · <bot>" -Cikti <png>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DK = 60 * 1000, now = Date.now(), SON_SAAT = 60 * DK, GUN = 24 * 60 * DK;
const canli = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const oku = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const saat = (t) => new Date(t).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });

// her state dosyası bir bot: state.json = ana (pm2 pc-telegram, out.log); state-<id>.json = pc-telegram-<id>, out-<id>.log
const botlar = fs.readdirSync(HERE).filter((f) => /^state(-[\w-]+)?\.json$/.test(f)).map((f) => {
  const id = f.match(/^state-([\w-]+)\.json$/)?.[1] ?? '';
  return { ad: id || 'ana', state: f, log: id ? `out-${id}.log` : 'out.log', pm2: id ? `pc-telegram-${id}` : 'pc-telegram' };
});

let pm2 = [];
try { pm2 = JSON.parse(execSync('pm2 jlist', { encoding: 'utf8', windowsHide: true, shell: true, stdio: ['ignore', 'pipe', 'ignore'] })); } catch {}

const satirlar = (log) => oku(path.join(HERE, 'logs', log)).split(/\r?\n/).map((s) => {
  const m = s.match(/(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/);   // satır: "<yerel>: <ISO Z> <mesaj>"
  return m ? { t: Date.parse(m[1]), msg: m[2] } : null;
}).filter((x) => x && now - x.t < GUN);

let sorunVar = false;
for (const b of botlar) {
  const sorunlar = [], bilgi = [];
  const sp = pm2.find((x) => x.name === b.pm2);
  const durum = sp?.pm2_env?.status ?? 'yok';
  if (durum !== 'online') sorunlar.push(`süreç ${durum} (${b.pm2})`);

  let st = {};
  try { st = JSON.parse(oku(path.join(HERE, b.state)) || '{}'); } catch { sorunlar.push(`${b.state} okunamadı`); }
  for (const [chat, cs] of Object.entries(st.chats ?? {})) {
    const t = cs.terminal;
    if (!t) continue;
    if (!t.pid && now - (t.acilis || 0) > 90 * 1000) sorunlar.push(`chat ${chat}: terminal 90 sn'dir bağlanamadı (Claude açılışta bir onay/seçim ekranında takılmış olabilir)`);
    else if (t.pid) bilgi.push(`chat ${chat}: terminal ${canli(t.pid) ? 'açık' : 'kapanmış (pid ' + t.pid + ', bir sonraki mesajda yeniden açılır)'}`);
  }

  const L = satirlar(b.log);
  const sessizSon = L.filter((x) => now - x.t < SON_SAAT && /^tur bitti/.test(x.msg) && x.msg.includes('sessiz'));
  if (sessizSon.length) sorunlar.push(`son 60 dk'da ${sessizSon.length} tur sessizlikten kapandı (son: ${saat(sessizSon.at(-1).t)}); ekranda takılı kalmış olabilir, ekran görüntüsüne bak`);
  const hataSaat = L.filter((x) => now - x.t < SON_SAAT && /hata|açılamadı|gönderim/.test(x.msg) && !/tg hata getUpdates|tg hata sendChatAction/.test(x.msg));
  if (hataSaat.length) sorunlar.push(`son 60 dk'da ${hataSaat.length} hata: ${hataSaat.at(-1).msg.slice(0, 120)}`);
  const tgHata = L.filter((x) => now - x.t < SON_SAAT && /^tg hata/.test(x.msg)).length;
  if (tgHata) bilgi.push(`son 60 dk Telegram ağ hatası: ${tgHata} (ECONNRESET genelde zararsız)`);

  // cevapsız soru/izin: açılıp hiç kapanmamış olanlar (hook köprüde bekliyor)
  const acik = new Map();
  for (const x of L) {
    const a = x.msg.match(/^(soru|izin) açık (\S+)/), k = x.msg.match(/^(soru|izin) kapandı (\S+)/);
    if (a) acik.set(a[2], x.t); else if (k) acik.delete(k[2]);
    else if (x.msg.startsWith('bot başladı')) acik.clear();   // yeniden başlatmada bekleyenler bellekten gider
  }
  for (const [id, t] of acik) if (now - t > 10 * DK) bilgi.push(`cevapsız soru/izin ${id} (${Math.round((now - t) / DK)} dk önce açıldı)`);

  const ozet = `[${b.ad}] süreç: ${durum}`;
  if (sorunlar.length) sorunVar = true;
  console.log(ozet);
  for (const s of sorunlar) console.log(`  ⚠️ ${s}`);
  for (const s of bilgi) console.log(`  · ${s}`);
  if (!sorunlar.length) console.log('  ✅ sorun yok');
}
process.exit(sorunVar ? 2 : 0);
