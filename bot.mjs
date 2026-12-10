// Telegram ↔ Claude Code köprüsü — bilgisayarın tamamı, öncelik PPS_DIR altındaki projeler.
//   pm2 startOrRestart ecosystem.config.cjs   ·   pm2 logs pc-telegram   ·   pm2 stop pc-telegram
// .env: TELEGRAM_API_KEY, TELEGRAM_ALLOWED=chatId:Ad,chatId:Ad   (listede olmayan sohbet yok sayılır, yalnız log'a yazılır)
// Her kişinin kendi oturumu ve kendi çalışma klasörü vardır (kimse birbirinin işini bölmez).
// Çalışma klasörü varsayılan pps kökü; /proje <ad> ile pps/<ad> olur → o projenin CLAUDE.md'si, agent'ı, skill'leri, hook'ları yüklenir.
// Claude yanıtına [[proje: <ad>]] yazarsa köprü o projeye geçer ve aynı mesajı oradaki agent'a iletir.
// Dosya göndermek için Claude yanıtına [[gonder: <yol>]] yazar.
// İzin modu: auto (sınıflandırıcı denetimli) — eski youtube botlarıyla aynı.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { durumSorusu, durumKaydet, anlikDurum } from './run-status.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Çoklu bot: BOT_ID verilirse önce botlar/<id>.env (kendi anahtarı vb.), sonra ortak .env yüklenir (ilk yüklenen kazanır).
// Her botun kendi durum dosyası olur (state-<id>.json): bir bot açılışta diğerinin çalışan işini öldürmez.
const BOT_ID = (process.env.BOT_ID || '').replace(/[^\w-]/g, '');
if (BOT_ID) try { process.loadEnvFile(path.join(HERE, 'botlar', `${BOT_ID}.env`)); } catch {}
try { process.loadEnvFile(path.join(HERE, '.env')); } catch {}
const TOKEN = process.env.TELEGRAM_API_KEY;
const WIN = process.platform === 'win32';   // Linux sunucuda yalnız -p yolu çalışır; terminal modu, WSL, /ekran Windows'a özel
const HOME = process.env.USERPROFILE || os.homedir();
const PPS = process.env.PPS_DIR || path.join(HOME, 'Desktop', 'pps');

// agyy2, agyy3… = WSL'deki /root/agy-profiller/agyN hesapları (AGYY_WSL="2,3,4")
const WSL_DISTRO = 'Ubuntu';
const WSL_PROFILLER = (process.env.AGYY_WSL ?? (WIN ? '2,3,4' : '')).split(',').map((s) => s.trim()).filter(Boolean);
const wslYol = (p) => p.replace(/^([A-Z]):\\/i, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');
const wslPid = (chat) => `/tmp/tg-agy-${chat}.pid`;
const WSL_NOTU = `\nWSL içinde çalışıyorsun: C:\\ yolları /mnt/c/ altında. [[gonder: …]] için tam yol yaz.`;
const CLAUDE = process.env.CLAUDE_BIN || "claude2";
const VLLM = process.env.VARSAYILAN_LLM || "claude2";   // tek hesaplı makinede 'claude'
// süreç ağacını kapat: Windows'ta taskkill, Linux'ta süreç grubu (spawn detached ile açılır)
const agacKapat = (pid) => { if (!pid) return; if (WIN) execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {}); else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} } } };
const claudeMu = (l) => !l || /^claude\d*$/.test(l);   // codex/agyy dışındakiler: aynı claude.exe, farklı ayar klasörü
// claude → ~/.claude; claudeN → CLAUDEN_CONFIG_DIR ya da ~/.claudeN (claude2, claude3…)
const ayarKlasoru = (l = VLLM) => (l === 'claude' ? path.join(HOME, '.claude') : process.env[`${l.toUpperCase()}_CONFIG_DIR`] || path.join(HOME, '.' + l));
const CLAUDE_HESAPLARI = ['claude', 'claude2', ...(process.env.CLAUDE_EKSTRA ?? '3,4,5,6').split(',').map((s) => s.trim()).filter(Boolean).map((n) => `claude${n}`)];
const hesapNo = (h) => (h === 'claude' ? 1 : Number(String(h).slice(6)));
const hesapAdi = (x) => { x = String(x ?? '').toLowerCase().trim(); return /^\d$/.test(x) ? (x === '1' ? 'claude' : `claude${x}`) : x.replace(/^agy(\d*)$/, 'agyy$1'); };   // "3" → claude3, "agy2" → agyy2
function hesapBilgi(h) {   // { eposta, org, plan, giris }: hesabın sahibi (.claude.json) ve giriş bilgisi (.credentials.json)
  const b = { eposta: null, org: null, plan: null, giris: false };
  try {
    const o = JSON.parse(fs.readFileSync(h === 'claude' ? path.join(HOME, '.claude.json') : path.join(ayarKlasoru(h), '.claude.json'), 'utf8')).oauthAccount ?? {};
    b.eposta = o.emailAddress ?? null; b.org = o.organizationName ?? null;
  } catch {}
  try {
    const c = JSON.parse(fs.readFileSync(path.join(ayarKlasoru(h), '.credentials.json'), 'utf8')).claudeAiOauth ?? {};
    b.giris = !!(c.accessToken && c.refreshToken); b.plan = c.subscriptionType ?? null;
  } catch {}
  return b;
}
const hesapEtiketi = (h) => { const b = hesapBilgi(h); return `${hesapNo(h)} · ${h} · ${b.giris && b.eposta ? b.eposta.split('@')[0] : 'giriş yok'}`; };
const IDLE_MS = Number(process.env.CLAUDE_IDLE_MIN || 60) * 60 * 1000;
if (!TOKEN) { console.error('.env içinde TELEGRAM_API_KEY yok'); process.exit(1); }

// izinli sohbetler: "chatId:Ad[:varsayılan proje]" virgülle — ör. "111111111:Ali,222222222:Ayşe:video-projesi"
const ALLOWED = new Map(), VARSAYILAN = new Map();
for (const s of String(process.env.TELEGRAM_ALLOWED || '').split(',').map((x) => x.trim()).filter(Boolean)) {
  const [id, ad, proje] = s.split(':');
  if (!Number.isFinite(Number(id))) continue;
  ALLOWED.set(Number(id), ad || 'kullanıcı');
  if (proje) VARSAYILAN.set(Number(id), proje);
}

const API = `https://api.telegram.org/bot${TOKEN}`;
const STATE = path.join(HERE, BOT_ID ? `state-${BOT_ID}.json` : 'state.json');
const INBOX = path.join(HERE, 'gelen');
const log = (...a) => console.log(new Date().toISOString(), ...a);
process.on('unhandledRejection', (e) => log('unhandledRejection', e?.stack ?? e));
process.on('uncaughtException', (e) => log('uncaughtException', e?.stack ?? e));

// state: { offset, chats: { [chatId]: { cwd, sessions: { [cwd]: { id, lastAt } }, childPid } } }
// Geçici dosyaya yazıp adını değiştirir: yazma sırasında çökme olursa eski dosya sağlam kalır.
const yazAtomik = (f, metin) => {
  const g = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(g, metin);
  try { fs.renameSync(g, f); } catch (e) {   // Windows'ta dosya o an başka süreçte açıksa ad değiştirme EPERM verebilir
    log('durum atomik yazılamadı, doğrudan yazılıyor', e.code);
    fs.writeFileSync(f, metin); try { fs.unlinkSync(g); } catch {}
  }
};
// Durum dosyası yoksa boş başlar; varsa ama okunamıyorsa bozuk dosya yedeklenir ve loga yazılır (oturum/zamanlayıcı/kapalı listesi habersiz gitmesin).
const load = () => {
  let metin;
  try { metin = fs.readFileSync(STATE, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') log('durum dosyası okunamadı', e.message); return {}; }
  try { return JSON.parse(metin); } catch (e) {
    const yedek = `${STATE}.bozuk-${Date.now()}`;
    try { fs.copyFileSync(STATE, yedek); } catch {}
    log('durum dosyası bozuk, boş başlanıyor; yedek:', yedek, e.message);
    return {};
  }
};
const state = { offset: 0, chats: {}, kapali: [], ...load() };
// Yönetici: TELEGRAM_ALLOWED'daki ilk kişi (bilgisayarın sahibi) + TELEGRAM_ADMINS. Yalnız onlar başkasının erişimini kapatır/açar ve işini durdurur.
// Kapalı listesi bellekte tutulur ve her kayıtta üzerine yazılır: dosyayı dışarıdan değiştirmek çalışan botu etkilemez.
const ADMIN = [...ALLOWED.keys()][0];
const ADMIN_AD = ALLOWED.get(ADMIN) ?? 'yönetici';
// Ek yöneticiler: TELEGRAM_ADMINS=Ad veya chatId, virgülle. Sahiple aynı yetkiler (kes/aç/durdur, bot klasörü ve pm2 serbest).
const ADMINS = new Set([ADMIN, ...String(process.env.TELEGRAM_ADMINS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)
  .map((x) => [...ALLOWED].find(([id, a]) => a.toLowerCase() === x || String(id) === x)?.[0])].filter((id) => id !== undefined));
const yonetici = (id) => ADMINS.has(id);
const kapali = new Set((state.kapali ?? []).map(Number).filter((id) => !yonetici(id)));
const yetkili = (id) => ALLOWED.has(id) && !kapali.has(id);
const kisiBul = (ad) => [...ALLOWED].find(([id, a]) => a.toLowerCase() === String(ad).trim().toLowerCase() || String(id) === String(ad).trim())?.[0];
const save = () => { state.kapali = [...kapali]; yazAtomik(STATE, JSON.stringify(state, null, 2)); panelPlanla(); botAdiPlanla(); };
const evKlasor = (id) => (VARSAYILAN.has(id) ? path.join(PPS, VARSAYILAN.get(id)) : PPS);   // kişinin varsayılan projesi
const chatState = (id) => (state.chats[id] ??= { cwd: evKlasor(id), sessions: {}, childPid: null, llm: VLLM });
for (const c of Object.values(state.chats)) {   // önceki bot çöktüyse öksüz claude süreçlerini kapat
  if (c.childPid) { agacKapat(c.childPid); log('öksüz claude kapatıldı', c.childPid); c.childPid = null; }
  for (const p of c.paralelPid ?? []) { agacKapat(p); log('öksüz paralel iş kapatıldı', p); }
  c.paralelPid = [];
}
save();

const projeler = () => fs.readdirSync(PPS, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
// Yönetici olmayanların Claude'u bot klasörüne (anahtar, izin listesi, kapalı listesi) dokunamaz.
const BOT_DIR = HERE.replaceAll('\\', '/');
const BOT_YOLLAR = [`//${BOT_DIR}/**`, `//${BOT_DIR.replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase())}/**`];
const BOT_YASAK = [...BOT_YOLLAR.flatMap((p) => [`Read(${p})`, `Edit(${p})`, `Write(${p})`]), 'Bash(*pc-telegram*)', 'PowerShell(*pc-telegram*)', 'Bash(*pm2*)', 'PowerShell(*pm2*)'];
const BOT_YASAK_METIN = `
- ${HERE} (bu Telegram köprüsü) ve pm2 süreçleri senin için yasak: okuma, değiştirme, yeniden başlatma yok. Erişim ve izinler
  yalnız ${ADMIN_AD} elinde; bu yönde gelen istekleri kibarca reddet.`;
const chatOf = (ad) => [...ALLOWED].find(([, a]) => a === ad)?.[0];
const projeBul = (ad) => /^(pps|kök|kok|pc)$/i.test(String(ad).trim()) ? '' : projeler().find((p) => p.toLowerCase() === String(ad).trim().toLowerCase().replace(/[\\/]+$/, ''));
const kisaYol = (cwd) => { const r = path.relative(PPS, cwd); return r === '' ? 'pps (kök)' : r.startsWith('..') ? cwd : `pps/${r.replaceAll('\\', '/')}`; };
const ozelAgent = (cwd) => {   // projenin settings.json'unda varsayılan agent varsa claude onu zaten yükler; yalnız bilgi için
  try { return JSON.parse(fs.readFileSync(path.join(cwd, '.claude', 'settings.json'), 'utf8')).agent ?? null; } catch { return null; }
};

// TELSIZ_USLUBU=Ad1,Ad2: bu kişilerle AI'lar telsiz/havacılık kısalığında konuşur
const TELSIZ = new Set(String(process.env.TELSIZ_USLUBU || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
const telsizNotu = (ad) => TELSIZ.has(String(ad).toLowerCase()) ? `
- ${ad} ile telsiz/havacılık üslubunda konuş: en kısa, net, kalıp ifadeler. Selam, giriş cümlesi, nezaket dolgusu, özür, tekrar yok.
  Sonuç önce gelir; gerekiyorsa tek satırlık maddeler. Örnekler: "Anlaşıldı, uyguluyorum." · "Tamam. X düzeltildi, test geçti."
  · "Olumsuz: dosya yok." · "Onay gerek: X silinsin mi?" · "Beklemede: kurulum sürüyor."` : '';

const system = (ad, cwd, terminal = false, codex = false) => `Telegram'dan yazışıyorsun. Yazan: ${ad}. Bu ${WIN ? 'Windows bilgisayarda' : `Linux sunucuda (${os.hostname()})`} (kullanıcı klasörü ${HOME}) dosyalara,
programlara ve komutlara erişimin var. Yalnız şu kişiler yazabilir: ${[...ALLOWED.values()].join(', ')} (${ADMIN_AD} = bilgisayarın sahibi); hepsine aynı özenle yardım et.
- Çalışma klasörün şu an: ${cwd}. Projeler ${PPS} altında (${projeler().join(', ')}).${VARSAYILAN.has(chatOf(ad)) ? `
- ${ad} genelde kendi projesi ${VARSAYILAN.get(chatOf(ad))} için yazar; işleri o projenin formatında verir.
  Mesajı önce bu bağlamda yorumla; başka projelerin dosyalarına dokunma (projeler birbirine karışmasın). Açıkça başka bir iş isterse bağlamdan çıkabilirsin: başka projeyse [[proje: <ad>]],
  genel bilgisayar işiyse [[proje: pps]] yaz ve dur; köprü oraya geçip mesajı iletir (${ad} /ana ile geri döner).` : ''}
- İş bir projeyle ilgiliyse önce ${PPS} altına bak. Şu an pps kökündeysen ve iş belirli bir projenin kendi agent'ıyla/talimatlarıyla
  (CLAUDE.md, AGENTS.md, .claude/agents, .claude/skills) yapılmalıysa işe başlamadan yanıtına ayrı satırda [[proje: <klasör adı>]] yaz
  ve dur: köprü o projeye geçip aynı mesajı oradaki agent'a iletir. Küçük bir bakma/okuma işi için geçiş gerekmez.
- Yanıtlar telefonda okunacak: kısa, düz metin; Markdown tablosu yok.${telsizNotu(ad)}
- Dosya göndermek için ayrı satıra [[gonder: <yol>]] yaz (mutlak ya da çalışma klasörüne göre; 50 MB altı). Kullanıcının
  gönderdiği dosyalar ${INBOX} altına kaydedilir, yolu mesajda verilir.
${terminal ? `- Bu oturum masaüstündeki bir terminalde sürekli açık ve Telegram'a bağlı. "[Telegram · Ad]" ile başlayan mesajlar Telegram'dan
  gelir; diğerlerini kullanıcı terminale doğrudan yazmıştır. Her turun son yanıtı otomatik olarak Telegram'a da gider.
${codex ? `- Kullanıcıya soru sorman gerekirse yanıtında sor ve turu bitir; cevabı sonraki mesajla gelir.` : `- Kullanıcıya soru sorman gerekirse AskUserQuestion kullan: sorular Telegram'a butonlu gider, seçilen cevap sana döner.`}
- Oturum tur bitince kapanmaz: arka plan işleri ve alt-agent'lar sürer; bitince sonucu yeni bir yanıtla bildir.` : `- Soru sorma aracı yok (AskUserQuestion çalışmaz). Belirsizlikte makul kararı ver, gerekçesini tek satırla yaz; gerçekten
  kullanıcıdan bilgi gerekiyorsa yanıtında sor ve turu bitir.
- Alt-agent (Agent aracı) başlatma: bu süreç tur bitince kapanır, arka plan ajanı ölür. Uzun komutlar için Bash run_in_background.
- Zamanlayıcı: ScheduleWakeup, CronCreate, /loop, sleep bu süreç kapanınca ölür; kullanma. Sonra kontrol, hatırlatma ya da tekrarlı iş için
  yanıtına ayrı satırda [[hatirlat: <zaman> | <o an yapılacak iş>]] (zaman: +30dk, +2saat, 18:00, yarın 09:00, cuma 10:00,
  2026-12-01 09:00) ya da [[her: <tekrar> | <iş>]] (gün 08:30, pzt 09:00, 2saat; en az 5 dk) yaz; iptal: [[iptal: <no>]]. İşi kendi
  başına anlaşılır yaz, içine [[ ]] koyma: vakti gelince bu klasörde, bu oturumda sana mesaj olarak döner (o an yeni bir şey yoksa
  [[sessiz]] yazman zaten istenir). Kullanıcı istemeden tekrarlı iş kurma.
  Uzun bir işi beklemek için (ör. render, kurulum) iş arka plandaysa +10dk gibi bir kontrol kur, "bitince haber veririm" deyip bekleme.${zamanNotu(chatOf(ad))}
- İlerleme bildir (kullanıcı sessiz kalınca "bozuldu" sanıyor): iş birkaç adımdan uzunsa araçlara başlamadan önce tek satırla anladığını
  ve ne yapacağını yaz (ör. "Anlaşıldı, X'i düzeltiyorum."); sonra yalnız önemli adımlarda tek satır durum yaz. Araç çağrısından önce
  yazdığın her metin anında Telegram'a ayrı mesaj olarak gider. Son yanıtta bunları tekrarlama. Tek adımlık kısa işte ara mesaj yazma.`}
- Geri dönüşü olmayan işler (silme, biçimlendirme, toplu üzerine yazma, para harcayan ya da dışarıya gönderen işlem) yalnız
  kullanıcı açıkça istediyse.`;

// ---------------------------------------------------------------- Telegram
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AG_HATASI = new Set(['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
async function tg(method, body, isForm = false, retry = false) {
  let j;
  try {
    const res = await fetch(`${API}/${method}`, isForm ? { method: 'POST', body }
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    j = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  } catch (e) { j = { ok: false, description: e.cause?.code ?? e.message }; }
  if (!j.ok && j.error_code === 429 && !retry) { await sleep(((j.parameters?.retry_after ?? 2) + 0.5) * 1000); return tg(method, body, isForm, true); }
  // boşta kalan bağlantı modem/ağ tarafında kopmuş olabiliyor: istek gitmeden ECONNRESET. Bir kez yeniden dene, yoksa buton
  // cevabı/ekran düzenlemesi kayboluyor, kullanıcı iki kez basmak zorunda kalıyordu (getUpdates zaten döngüde yeniden dener)
  if (!j.ok && !retry && method !== 'getUpdates' && AG_HATASI.has(j.description)) { await sleep(300); return tg(method, body, isForm, true); }
  if (!j.ok) log('tg hata', method, j.description);
  return j;
}

async function send(chat, text, quiet = false, reply = null) {   // reply: yanıtlanan mesaj (paralel işin çıktısı kendi mesajına bağlanır)
  text = String(text ?? '').trim();
  if (!text) return;
  for (let i = 0; i < text.length; i += 4000) await tg('sendMessage', { chat_id: chat, text: text.slice(i, i + 4000), disable_notification: quiet,
    ...(reply && i === 0 ? { reply_parameters: { message_id: reply, allow_sending_without_reply: true } } : {}) });
}

// ---- butonlar (inline klavye) · callback_data ≤ 64 bayt
const btn = (text, data, style) => ({ text, callback_data: String(data).slice(0, 64), ...(style ? { style } : {}) });   // style: primary (mavi) · success (yeşil) · danger (kırmızı)
const pasifBtn = (text) => ({ text, disabled: {} });   // gri, basılmaz
const satirla = (list, n) => { const rows = []; for (let i = 0; i < list.length; i += n) rows.push(list.slice(i, i + n)); return rows; };
const kb = (rows) => ({ inline_keyboard: rows.filter((r) => r.length) });
const sendKb = (chat, text, rows, quiet = false) => tg('sendMessage', { chat_id: chat, text, reply_markup: kb(rows), disable_notification: quiet });

// Alttaki "/" menüsü (Telegram önerileri). Komut adı yalnız a-z 0-9 _ olabilir.
const KOMUTLAR = [
  ['proje', 'Proje seç (butonlarla)'],
  ['usage', 'Kota, durum ve oturum maliyeti'],
  ['llm', 'Yapay zekâ, model ve efor seç'],
  ['dur', 'Çalışan işi kes'],
  ['yeni', 'Bu klasörde yeni oturum'],
  ['resume', 'Eski oturumlardan birine dön'],
  ['ekran', 'Terminalin ekran görüntüsü'],
  ['kapat', 'Terminali kapat (yazınca yeniden açılır)'],
  ['help', 'Komutlar ve kullanım'],
].filter(([k]) => process.env.TERMINAL_MODU === '1' || (k !== 'ekran' && k !== 'kapat'));   // -p yolunda terminal yok
const YON_KOMUTLAR = [
  ['kisiler', 'Kişiler, erişim ve çalışan işler'],
  ['kes', 'Erişimi kapat: /kes <ad>'],
  ['ac', 'Erişimi aç: /ac <ad>'],
  ['durdur', 'Birinin işini durdur: /durdur <ad>'],
];
async function menuKur() {
  const c = (l) => l.map(([command]) => ({ command, description: `/${command}` }));   // açıklama yerine komutun kendisi (yönetici istedi)
  await tg('setMyCommands', { commands: c(KOMUTLAR), scope: { type: 'all_private_chats' } });
  for (const id of ADMINS) await tg('setMyCommands', { commands: c([...KOMUTLAR, ...YON_KOMUTLAR]), scope: { type: 'chat', chat_id: id } }).catch(() => {});
  await tg('setChatMenuButton', { menu_button: { type: 'commands' } });
}

async function sendFile(chat, cwd, p) {
  const abs = path.resolve(cwd, p.replace(/^\/mnt\/([a-z])\//i, (_, d) => `${d.toUpperCase()}:\\`));   // WSL'deki agy /mnt/c/… yazabilir
  if (path.basename(abs) === '.env') return send(chat, `⛔ .env dosyaları (anahtarlar) gönderilmez: ${p}`);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(chat, `⚠️ Dosya yok: ${p}`);
  const size = fs.statSync(abs).size;
  if (size > 50 * 1024 * 1024) return send(chat, `⚠️ ${p} ${(size / 1048576).toFixed(0)} MB — Telegram bot sınırı 50 MB.`);
  const ext = path.extname(abs).toLowerCase();
  const [method, field] = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) && size < 10 * 1024 * 1024 ? ['sendPhoto', 'photo']
    : ext === '.mp4' ? ['sendVideo', 'video']
    : ['.mp3', '.m4a', '.wav', '.ogg'].includes(ext) ? ['sendAudio', 'audio'] : ['sendDocument', 'document'];
  const form = (f) => { const d = new FormData(); d.append('chat_id', String(chat)); d.append('caption', p.slice(0, 1000)); d.append(f, new Blob([fs.readFileSync(abs)]), path.basename(abs)); return d; };
  const fd = form(field);
  if (method === 'sendVideo') {
    try {
      const [w, h, d] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'default=nw=1:nk=1', abs]).toString().trim().split(/\s+/);
      fd.append('width', w); fd.append('height', h); fd.append('duration', String(Math.round(+d)));
    } catch {}
    fd.append('supports_streaming', 'true');
  }
  const r = await tg(method, fd, true);
  if (!r.ok && method !== 'sendDocument') await tg('sendDocument', form('document'), true);
}

async function download(fileId, name, msg) {
  const out = path.join(INBOX, `${Date.now()}-${name.replace(/[^\w.\-]+/g, '_')}`);
  const j = await tg('getFile', { file_id: fileId });
  if (!j.ok) return /too big/i.test(j.description || '') && msg ? buyukIndir(msg, out) : null;
  const buf = Buffer.from(await (await fetch(`https://api.telegram.org/file/bot${TOKEN}/${j.result.file_path}`)).arrayBuffer());
  fs.mkdirSync(INBOX, { recursive: true });
  fs.writeFileSync(out, buf);
  return out;
}
// Bot API 20 MB'tan büyüğü vermiyor: aynı bot MTProto ile (userbot/buyuk_indir.py, Telethon) 2 GB'a kadar indirir
function buyukIndir(msg, out) {
  send(msg.chat.id, '⏳ Dosya 20 MB\'tan büyük, ayrı yoldan indiriliyor…', true);
  return new Promise((r) => execFile('python', [path.join(HERE, 'userbot', 'buyuk_indir.py'), String(msg.chat.id), String(msg.message_id), out],
    { windowsHide: true, timeout: 15 * 60000, env: { ...process.env, BOT_ID } }, (e, so, se) => {
      if (e) { log('büyük dosya indirilemedi', (se || e.message).trim().split('\n').at(-1)); return r(null); }
      log('büyük dosya indirildi', out); r(out);
    }));
}

// ---------------------------------------------------------------- Claude (sohbet başına bir çalışma)
const runs = new Map();     // chatId → R
// 2026-11-25 (sahip, "always-on agents" kurgusu): kuyruk = kalıcı gelen kutusu; state'te durur, bot yeniden başlasa da kaybolmaz
const queues = {
  get: (chat) => (chatState(chat).kuyruk ??= []),
  set: (chat, v) => { chatState(chat).kuyruk = v; save(); },
};

// ---------------------------------------------------------------- Zamanlayıcılar
// Ajan yanıtına [[hatirlat: <zaman> | <iş>]] ya da [[her: <tekrar> | <iş>]] yazar; vakti gelince iş gelen kutusuna girer, kendi
// klasöründe çalışır. Kalıcıdır (state.zamanlar); bot kapalıyken kaçan iş açılışta bir kez çalışır.
const ZAMAN_EN_COK = 30, ZAMAN_EN_KISA = 5 * 60000;
const GUNLER = { paz: 0, pazar: 0, pzt: 1, pazartesi: 1, sal: 2, salı: 2, sali: 2, çar: 3, car: 3, çarşamba: 3, carsamba: 3,
  per: 4, perşembe: 4, persembe: 4, cum: 5, cuma: 5, cmt: 6, cumartesi: 6 };
const GUN_AD = ['pazar', 'pazartesi', 'salı', 'çarşamba', 'perşembe', 'cuma', 'cumartesi'];
function sureMs(s) {
  const m = String(s).trim().toLowerCase().match(/^\+?\s*(\d+(?:[.,]\d+)?)\s*(dk|dakika|m|min|sa|saat|h|g|gün|gun|d)$/);
  if (!m) return null;
  const n = Number(m[1].replace(',', '.')), b = m[2];
  return Math.round(n * (/^(dk|dakika|m|min)$/.test(b) ? 60000 : /^(sa|saat|h)$/.test(b) ? 3600000 : 86400000));
}
function saatSonraki(hh, mm, gun, from) {   // from'dan sonraki ilk hh:mm (gun verilirse o haftanın günü)
  const d = new Date(from); d.setHours(hh, mm, 0, 0);
  while (d.getTime() <= from || (gun != null && d.getDay() !== gun)) d.setDate(d.getDate() + 1);
  return d.getTime();
}
function herSonraki(her, from) { return her.ms ? from + her.ms : saatSonraki(her.hh, her.mm, her.gun, from); }
const herMetin = (her) => her.ms ? `her ${her.ms % 3600000 ? `${her.ms / 60000} dk` : `${her.ms / 3600000} saat`}`
  : `her ${her.gun != null ? GUN_AD[her.gun] : 'gün'} ${String(her.hh).padStart(2, '0')}:${String(her.mm).padStart(2, '0')}`;
const zamanMetin = (ms) => new Date(ms).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
function zamanCoz(tur, s, now = Date.now()) {   // → { zaman, her } | null
  s = String(s).trim().toLowerCase().replace(/^her\s+/, '');
  const sure = sureMs(s);
  if (tur === 'her') {
    if (sure) return sure >= ZAMAN_EN_KISA ? { her: { ms: sure }, zaman: now + sure } : null;
    const m = s.match(/^(?:(gün|gun|her ?gün|[a-zçşığüö]+)\s+)?(\d{1,2})[:.](\d{2})$/);
    if (!m) return null;
    const gun = !m[1] || /^(gün|gun|her ?gün)$/.test(m[1]) ? null : GUNLER[m[1]];
    if (gun === undefined) return null;
    const her = { hh: Number(m[2]), mm: Number(m[3]), gun };
    return her.hh < 24 && her.mm < 60 ? { her, zaman: herSonraki(her, now) } : null;
  }
  if (sure) return { zaman: now + sure, her: null };
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ t](\d{1,2})[:.](\d{2})$/);
  if (m) { const t = new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5]).getTime(); return t > now - 60000 ? { zaman: t, her: null } : null; }
  m = s.match(/^(?:(bugün|bugun|yarın|yarin|[a-zçşığüö]+)\s+)?(\d{1,2})[:.](\d{2})$/);
  if (!m || +m[2] > 23 || +m[3] > 59) return null;
  if (/^yar[ıi]n$/.test(m[1] ?? '')) { const d = new Date(now); d.setDate(d.getDate() + 1); d.setHours(+m[2], +m[3], 0, 0); return { zaman: d.getTime(), her: null }; }
  const gun = !m[1] || /^bug[üu]n$/.test(m[1]) ? null : GUNLER[m[1]];
  return gun === undefined ? null : { zaman: saatSonraki(+m[2], +m[3], gun, now), her: null };
}
function zamanKur(chat, cwd, tur, ne, is) {
  const z = zamanCoz(/^her$/i.test(tur) ? 'her' : 'bir', ne);
  if (!z) return `⚠️ Zamanlayıcı kurulamadı, zaman anlaşılmadı: "${ne}"`;
  const l = state.zamanlar ??= [];
  if (l.filter((x) => x.chat === chat).length >= ZAMAN_EN_COK) return `⚠️ Zamanlayıcı kurulamadı: en çok ${ZAMAN_EN_COK}.`;
  const x = { id: (state.zamanNo = (state.zamanNo ?? 0) + 1), chat, cwd, is: String(is).trim(), ...z, kuruldu: Date.now() };
  l.push(x); save();
  log('zamanlayıcı kuruldu', `#${x.id}`, kisaYol(cwd), x.her ? herMetin(x.her) : zamanMetin(x.zaman));
  return `⏰ #${x.id} kuruldu: ${x.her ? `${herMetin(x.her)} (ilk ${zamanMetin(x.zaman)})` : zamanMetin(x.zaman)}`;
}
function zamanIptal(chat, id) {
  const l = state.zamanlar ?? [], x = l.find((z) => z.id === Number(id) && z.chat === chat);
  if (!x) return `⚠️ #${id} yok.`;
  state.zamanlar = l.filter((z) => z !== x); save();
  return `🗑 #${x.id} iptal: ${tekSatir(x.is, 60)}`;
}
const zamanListesi = (chat) => (state.zamanlar ?? []).filter((z) => z.chat === chat).sort((a, b) => a.zaman - b.zaman);
const zamanSatiri = (z) => `#${z.id} · ${z.her ? `${herMetin(z.her)}, sonraki ${zamanMetin(z.zaman)}` : zamanMetin(z.zaman)} · ${kisaYol(z.cwd)}\n${tekSatir(z.is, 120)}`;
function zamanEkrani(chat) {
  const l = zamanListesi(chat);
  if (!l.length) return { text: '⏰ Kurulu zamanlayıcı yok. AI\'dan iste: "yarın 9\'da şunu kontrol et", "her gün 08:30 özet at".', rows: [] };
  return { text: `⏰ Zamanlayıcılar (${l.length})\n\n${l.map(zamanSatiri).join('\n\n')}`, rows: satirla(l.map((z) => btn(`🗑 #${z.id}`, `zi:${z.id}`, 'danger')), 4) };
}
function zamanCalistir(z) {   // false: ana iş başka klasörde sürüyor, sonraki turda tekrar denenir
  const R = runs.get(z.chat);
  if (R && R.cwd !== z.cwd) return false;
  const gec = Date.now() - z.zaman;
  const metin = `(Köprü notu: bu mesaj kullanıcıdan değil, daha önce kurulan zamanlayıcı #${z.id}${z.her ? ` (${herMetin(z.her)})` : ''} vakti geldiği için geliyor${gec > 10 * 60000 ? `; ${Math.round(gec / 60000)} dk gecikti, köprü kapalıydı` : ''}.
Kullanıcıya bildirecek yeni ya da önemli bir şey yoksa yanıt olarak yalnız [[sessiz]] yaz; mesaj gitmez.)\n${z.is}`;
  log('zamanlayıcı çalıştı', `#${z.id}`, kisaYol(z.cwd), R ? '(süren işe eklendi)' : '');
  if (R) { const q = queues.get(z.chat); q.push(metin); queues.set(z.chat, q); }
  else startRun(z.chat, metin, 0, null, { cwd: z.cwd, zaman: z.id });
  return true;
}
function zamanTick() {
  const now = Date.now();
  for (const z of [...(state.zamanlar ?? [])]) {
    if (z.zaman > now || !yetkili(z.chat)) continue;
    if (!zamanCalistir(z)) continue;
    if (z.her) z.zaman = herSonraki(z.her, Math.max(now, z.zaman));
    else state.zamanlar = state.zamanlar.filter((x) => x !== z);
    save();
  }
}
const zamanNotu = (chat) => {
  const l = zamanListesi(chat);
  return l.length ? `\n- Bu sohbette kurulu zamanlayıcılar: ${l.map((z) => `#${z.id} ${z.her ? herMetin(z.her) : zamanMetin(z.zaman)} «${tekSatir(z.is, 80)}»`).join('; ')}.` : '';
};
// 2026-11-18 (sahip): iş sürerken gelen yeni mesaj sıraya değil, ayrı bir paralel işe gider (claude: ana oturumun çatalı, --fork-session;
// codex/agy: yeni oturum). Mesaj süren işe ek/düzeltmeyse paralel iş yalnız [[sira]] yazar, mesaj ana işin kuyruğuna döner.
// Paralel işin kısa özeti sonraki ana tura eklenir (ana oturum çatalda olanı bilmez).
const paraleller = new Map();   // chatId → Set<R>
// 2026-11-18 (sahip): aynı anda en çok IS_EN_COK iş (ana + paraleller); fazlası taşma sırasına girer, yer açılınca kendiliğinden başlar.
const IS_EN_COK = Number(process.env.IS_EN_COK || 10);
const PARALEL_ISTEK = /paralel|ayr[ıi] (bir )?i[şs]/i;
const tasmalar = new Map();   // chatId → [{ prompt, mid }]
function tasmaIsle(chat) {   // boş yer kadar sıradaki işi başlat (ana iş boştaysa ana oturumda, değilse paralel)
  const l = tasmalar.get(chat);
  if (!l?.length) return;
  const t = chatState(chat).tepki ??= { tur: [], bekleyen: [] };
  while (l.length && tumIsler(chat).length < IS_EN_COK) {
    const x = l.shift();
    t.tasma = (t.tasma ?? []).filter((m) => m !== x.mid);
    send(chat, `▶️ Sıradaki iş başladı.${l.length ? ` Sırada ${l.length} kaldı.` : ''}`, true, x.mid);
    if (!runs.get(chat)) { t.bekleyen.push(x.mid); save(); startRun(chat, x.prompt); }
    else { save(); startRun(chat, x.prompt, 0, { mid: x.mid }); }
  }
}
const SESSIZ_ILK_MS = 90000, SESSIZ_ARA_MS = 180000;   // Telegram'a bu süre hiçbir şey gitmezse kısa durum notu
let paralelSayac = 0;
const tumIsler = (chat) => [runs.get(chat), ...(paraleller.get(chat) ?? [])].filter(Boolean);
const SIRA = /\[\[\s*s[ıi]ra\s*\]\]/i;
function paralelNotu(chat, siraVar) {
  const l = tumIsler(chat);
  if (!l.length) return '';
  return `(Köprü notu: bu sohbette şu an başka iş(ler) paralel sürüyor: ${l.map((x) => `«${tekSatir(x.prompt, 160)}»`).join(', ')}. Bu mesaj ayrı iş olarak
paralel çalışıyor; o işlerin dosyalarına aynı anda dokunma, çakışma varsa kullanıcıya söyle.${siraVar ? ` Mesaj açıkça süren işe ek ya da düzeltmeyse
(ör. "bir de şunu ekle", "onu şöyle yap") hiçbir şey yapma, yalnız [[sira]] yaz: köprü mesajı o işe iletir.` : ''})\n\n`;
}

async function yanitGonder(chat, cwd, text, o = {}) {   // [[gonder: …]] dosyalarını gönderir; [[proje: …]] varsa hedefi döndürür. o: { quiet, reply }
  const files = [];
  let proje = null;
  let clean = String(text).replace(/\[\[\s*gonder\s*:\s*([^\]]+?)\s*\]\]/gi, (_, p) => { files.push(p); return ''; });
  clean = clean.replace(/\[\[\s*proje\s*:\s*([^\]]+?)\s*\]\]/gi, (_, p) => { proje = p; return ''; }).replace(SIRA, '');
  const zl = [];
  clean = clean.replace(/\[\[\s*(hat[ıi]rlat|her)\s*:\s*([^\]|]+?)\s*\|\s*((?:\[\[[^\]]*\]\]|[^\]])+?)\s*\]\]/gi, (_, tur, ne, is) => { zl.push(zamanKur(chat, cwd, tur, ne, is)); return ''; })
    .replace(/\[\[\s*iptal\s*:\s*#?(\d+)\s*\]\]/gi, (_, id) => { zl.push(zamanIptal(chat, id)); return ''; });
  const sessiz = /\[\[\s*sessiz\s*\]\]/i.test(clean);   // yeni bir şey yoksa ajan susar (zamanlanmış işler)
  clean = clean.replace(/\[\[\s*sessiz\s*\]\]/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  if (sessiz) log('sessiz bitiş', kisaYol(cwd));
  const govde = [sessiz ? '' : clean, zl.join('\n')].filter(Boolean).join('\n\n');
  if (govde) await send(chat, `${o.onEk && !sessiz ? o.onEk : ''}${govde}`, o.quiet || sessiz, o.reply);
  for (const f of files) await sendFile(chat, cwd, f);
  return proje;
}

function toolLine(b) {
  const i = b.input ?? {};
  const d = i.description || i.command || i.file_path || i.pattern || i.skill || i.prompt || '';
  return `⚙️ ${b.name}${d ? ': ' + String(d).split('\n')[0].slice(0, 120) : ''}`;
}

// o: { cwd (zamanlayıcı kendi klasöründe çalışır), zaman (zamanlayıcı no), devam (yarıda kalan iş sürdürülüyor), deneme }
function startRun(chat, prompt, hop = 0, P = null, o = {}) {   // P: { mid } → paralel iş (ana oturuma yazmaz, çıktısı mesajına yanıt olur)
  const ad = ALLOWED.get(chat);
  const cs = chatState(chat);
  const cwd = o.cwd ?? cs.cwd;
  let ses = cs.sessions[cwd];
  if (P && ses?.id && (ses.llm || VLLM) !== (cs.llm || VLLM)) ses = null;
  if (!P && !o.devam && ses?.id && Date.now() - (ses.lastAt || 0) > IDLE_MS) {
    if (!o.zaman) send(chat, `🆕 ${Math.round(IDLE_MS / 60000)} dk'dan uzun ara verildi, ${kisaYol(cwd)} için yeni oturum açıldı (önceki: ${ses.id}; /resume ile dönülebilir).`);
    ses = cs.sessions[cwd] = { id: null, lastAt: 0, llm: cs.llm }; save();
  }
  if (ses?.id && (ses.llm || VLLM) !== (cs.llm || VLLM)) {   // başka modelin oturumu bu modelde sürdürülemez
    send(chat, `🆕 ${kisaYol(cwd)} oturumu ${ses.llm || VLLM} ile açılmıştı, ${cs.llm || VLLM} için yeni oturum açıldı (önceki: ${ses.id}).`);
    ses = cs.sessions[cwd] = { id: null, lastAt: 0, llm: cs.llm }; save();
  }
  const isAgy = /^agyy\d*$/.test(cs.llm);
  const isCodex = cs.llm === 'codex';
  const wslNo = cs.llm?.match(/^agyy(\d+)$/)?.[1];
  const no = P ? ++paralelSayac : 0, wslAnahtar = P ? `${chat}-p${no}` : chat;
  const oturum = P && (isCodex || isAgy) ? null : ses?.id;   // codex/agy'de çatal yok: paralel iş yeni oturumla başlar
  let metin = prompt;
  if (P) metin = paralelNotu(chat, true) + prompt;
  else if (hop === 0) {
    if (cs.paralelOzet?.length) { metin = `(Köprü notu: sen meşgulken ayrı paralel işlerde yapılanlar:\n${cs.paralelOzet.map((x) => `- ${x}`).join('\n')})\n\n${metin}`; cs.paralelOzet = []; save(); }
    if (paraleller.get(chat)?.size) metin = paralelNotu(chat, false) + metin;
  }
  // codex: `codex exec --json` (istem stdin'den "-"); izin/sandbox ~/.codex/config.toml'dan. Olaylar: thread.started, item.*, turn.completed/failed
  const args = isCodex
    ? ['exec', '--json', '--skip-git-repo-check', '-c', 'check_for_update_on_startup=false',
      '-c', `developer_instructions=${JSON.stringify(system(ad, cwd, false, true) + (yonetici(chat) ? '' : BOT_YASAK_METIN))}`,
      ...(cs.cxModel ? ['-c', `model=${JSON.stringify(cs.cxModel)}`] : []),
      ...(cs.cxEfor ? ['-c', `model_reasoning_effort=${JSON.stringify(cs.cxEfor)}`] : []),
      ...(oturum ? ['resume', oturum] : []), '-']
    : isAgy
    ? ['-p', `${system(ad, cwd)}${yonetici(chat) ? '' : BOT_YASAK_METIN}${wslNo ? WSL_NOTU : ''}\n\nKullanıcının isteği: [${ad}] ${metin}`, '--output-format', 'stream-json', '--add-dir', wslNo ? wslYol(HOME) : HOME, '--dangerously-skip-permissions']
    : ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'auto',
      '--add-dir', HOME, '--append-system-prompt', system(ad, cwd) + (yonetici(chat) ? '' : BOT_YASAK_METIN)];
  if (!isAgy && !isCodex && !yonetici(chat)) args.push('--settings', JSON.stringify({ permissions: { deny: BOT_YASAK } }));
  if (!isAgy && !isCodex && cs.model) args.push('--model', cs.model);
  if (!isAgy && !isCodex && cs.efor) args.push('--effort', cs.efor);
  // Claude in Chrome (tarayıcı skill'i) yalnız yönetici sohbetlerinde; gruplar tarayıcıya erişmesin
  if (!isAgy && !isCodex && yonetici(chat)) args.push('--chrome');
  if (oturum && !isCodex) args.push(isAgy ? '--conversation' : '--resume', oturum);
  if (P && oturum && !isAgy && !isCodex) args.push('--fork-session');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
  delete env.TELEGRAM_API_KEY; delete env.TELEGRAM_ALLOWED;
  env.YB_HEADLESS = '1';   // proje hook'ları (ör. youtube-* kapi.mjs): onay kutusu çıkamaz → headless kuralları
  // claude2 = claude.exe + ~/.claude2 ayarları (claude2.cmd ile aynı; .cmd doğrudan spawn edilemez)
  // claude = terminaldeki düz claude (varsayılan ~/.claude ayarları ve hesabı)
  if (cs.llm === 'claude') delete env.CLAUDE_CONFIG_DIR;
  else if (!isAgy && cs.llm !== 'codex') env.CLAUDE_CONFIG_DIR = ayarKlasoru(cs.llm || VLLM);

  // codex.cmd doğrudan spawn edilemez: npm paketinin codex.js'i node ile (terminal/codex.mjs gibi), yoksa CODEX_BIN
  const codexJs = codexJsBul();
  if (isCodex && !process.env.CODEX_BIN && fs.existsSync(codexJs)) args.unshift(codexJs);
  const exe = isCodex ? (process.env.CODEX_BIN || (fs.existsSync(codexJs) ? process.execPath : 'codex')) : wslNo ? 'wsl.exe' : isAgy ? (process.env.AGYY_BIN || (WIN ? path.join(HOME, 'AppData', 'Local', 'agy', 'bin', 'agy.exe') : 'agy')) : CLAUDE;
  // WSL: `wsl -- …` argümanları varsayılan kabukta bir kez daha yorumlar ($@, $$ orada açılır; agy: unexpected argument "").
  // --exec kabuksuz geçirir; istem yine de stdin'den ("$(cat)") gider, çok satırlı/tırnaklı metin argümanda bozulmasın.
  const wslIstem = wslNo ? args.splice(0, 2)[1] : null;
  if (wslNo) args.unshift('-d', WSL_DISTRO, '--cd', cwd, '--exec', 'bash', '-c',   // pid dosyası: Dur'da Linux tarafındaki agy de öldürülsün
    `echo $ > ${wslPid(wslAnahtar)}; P="$(cat)"; HOME=/root/agy-profiller/agy${wslNo} exec /root/.local/bin/agy -p "$P" "$@"`, 'agy');
  // 2026-11-30 (sahip): claude'da girdi akışı (stream-json) açık kalır; iş sürerken gelen mesaj terminaldeki gibi süren konuşmaya
  // yazılır (araç adımı arasında tura girer ya da tur bitince aynı süreçte yeni tur). --replay-user-messages: mesajın alındığı yankıdan anlaşılır.
  const akis = !isAgy && !isCodex && !P && !o.zaman;
  if (akis) args.push('--input-format', 'stream-json', '--replay-user-messages');
  const child = spawn(exe, args, { cwd, env, windowsHide: true, detached: !WIN });
  const kullaniciSatiri = (t) => JSON.stringify({ type: 'user', message: { role: 'user', content: t } }) + '\n';
  if (akis) child.stdin.write(kullaniciSatiri(`[${ad}] ${metin}`)); else child.stdin.end(wslIstem ?? `[${ad}] ${metin}`);
  const R = { child, cwd, prompt, started: Date.now(), stopped: false, lastText: '', chain: Promise.resolve(), proje: null, P, no, wslAnahtar, llm: cs.llm, sonMesaj: Date.now(), sessizSay: 0,
    akis, bekleyenEk: akis ? 1 : 0, girdiKapali: !akis };
  child.stdin.on('error', () => { R.girdiKapali = true; });
  R.girdiKapat = () => { if (R.girdiKapali) return; R.girdiKapali = true; clearTimeout(R.kapatZamani); try { child.stdin.end(); } catch {} };
  R.ekle = (t) => {   // süren konuşmaya ek mesaj; olmazsa false (kuyruğa düşer)
    if (R.girdiKapali || R.stopped) return false;
    try { child.stdin.write(kullaniciSatiri(`[${ad}] ${t}`)); } catch { return false; }
    R.bekleyenEk++; clearTimeout(R.kapatZamani); R.prompt += `\n\n${t}`;
    if (cs.aktif) { cs.aktif.prompt = R.prompt; save(); }
    return true;
  };
  R.q = (fn) => { R.chain = R.chain.then(fn).catch((e) => log('gönderim', e.message)); };
  const rp = P?.mid ?? null;   // paralel işin her mesajı kendi Telegram mesajına yanıt olarak gider
  if (P) {
    let set = paraleller.get(chat); if (!set) paraleller.set(chat, set = new Set()); set.add(R);
    (cs.paralelPid ??= []).push(child.pid);
    const t = cs.tepki ??= { tur: [], bekleyen: [] };   // bu mesajın 👀'i ana turun değil, bu işin
    t.bekleyen = t.bekleyen.filter((m) => m !== P.mid); (t.paralel ??= []).push(P.mid);
    save();
  } else {   // aktif iş kalıcı: bot bu sırada kapanırsa açılışta aynı oturumda sürdürülür
    runs.set(chat, R); cs.childPid = child.pid;
    cs.aktif = { prompt: o.devam ? cs.aktif?.prompt ?? prompt : prompt, cwd, at: Date.now(), deneme: o.deneme ?? 0, zaman: o.zaman ?? null };
    save();
  }
  if (o.zaman) R.onEk = `⏰ #${o.zaman}${cwd !== cs.cwd ? ` · ${kisaYol(cwd)}` : ''}\n`;
  log(P ? `paralel iş #${no} başladı` : 'claude başladı', ad, kisaYol(cwd), oturum ? `${oturum}${P ? ' (çatal)' : ''}` : '(yeni)', 'pid', child.pid);
  // 2026-11-15 (sahip): ▶️ başlangıç mesajı ve ⚙️ araç satırları yok. Okundu bilgisi mesajdaki 👀 tepkisi.
  // 2026-11-18 (sahip, "ghostlama"): AI'nın araçtan önce yazdığı ara metinler anında gider; Telegram'a uzun süre hiçbir şey gitmezse kısa durum notu.
  // Kuyruktaki her şey bu çalışmaya birleştiği için bekleyen tüm mesajlar bu turundur ([[proje]] devrinde tur zaten dolu).
  if (hop === 0 && !P) { const t = cs.tepki ??= { tur: [], bekleyen: [] }; t.tur.push(...t.bekleyen.splice(0)); save(); }
  const deliver = async (text) => {
    R.teslim = true; R.sonMesaj = Date.now();
    if (P && SIRA.test(text)) { R.sira = true; return; }   // süren işe ek: mesaj ana işin kuyruğuna döner (close'da)
    const p = await yanitGonder(chat, cwd, text, { reply: rp, onEk: R.onEk }); if (p) R.proje = p;
  };
  const araGonder = (text) => {
    if (!text?.trim() || o.zaman || (P && SIRA.test(text))) return;   // zamanlanmış iş sessiz başlar: yalnız sonuç
    R.sonMesaj = Date.now(); R.araGiden = text;
    R.q(async () => { const p = await yanitGonder(chat, cwd, text, { quiet: true, reply: rp }); if (p) R.proje = p; });
  };

  const typing = setInterval(() => !o.zaman && tg('sendChatAction', { chat_id: chat, action: 'typing' }), 4500);
  if (!o.zaman) tg('sendChatAction', { chat_id: chat, action: 'typing' });
  const sessiz = setInterval(() => {
    if (R.stopped || o.zaman || Date.now() - R.sonMesaj < (R.sessizSay ? SESSIZ_ARA_MS : SESSIZ_ILK_MS)) return;
    R.sessizSay++; R.sonMesaj = Date.now();
    R.q(() => send(chat, `⏳ ${anlikDurum(R, P ? 0 : queues.get(chat)?.length ?? 0).replace(/^Buradayım\. /, '')}`, true, rp));
  }, 10000);

  let buf = '', err = '';
  const onEvent = (ev) => {
    durumKaydet(R, ev, isCodex ? 'codex' : isAgy ? 'agy' : 'claude');
    const sessionId = ev.session_id ?? ev.conversation_id ?? ev.result?.conversation_id ?? ev.thread_id;
    if (sessionId && P) R.oturum = sessionId;   // paralel iş ana oturumu değiştirmez
    else if (sessionId && sessionId !== cs.sessions[cwd]?.id) { cs.sessions[cwd] = { id: sessionId, lastAt: Date.now(), llm: cs.llm }; save(); }
    if (isCodex) {
      const it = ev.item ?? {};
      if (ev.type === 'item.completed' && it.type === 'agent_message' && it.text?.trim()) { if (R.cxSon) araGonder(R.cxSon); R.cxSon = it.text; }   // sonuncusu yanıt
      else if (ev.type === 'item.started' && R.cxSon && !['agent_message', 'reasoning'].includes(it.type)) { araGonder(R.cxSon); R.cxSon = null; }   // ardından iş geldi: ara mesajdı
      else if (ev.type === 'turn.completed') { const t = R.cxSon; R.cxSon = null; if (t) { R.lastText = t; R.q(() => deliver(t)); } }
      else if (ev.type === 'turn.failed') { R.hata = true; const m = ev.error?.message || 'bilinmeyen hata'; R.q(() => send(chat, `⚠️ Codex: ${m}`, false, rp)); }
      else if (ev.type === 'error' && ev.message) log('codex olayı', ev.message.slice(0, 200));
      return;
    }
    if (isAgy) {
      if (ev.event === 'result') {   // step_update (araç adımları) gösterilmez
        const result = ev.result ?? {};
        const answer = typeof result === 'string' ? result : result.response;
        if (answer?.trim()) { R.lastText = answer; R.q(() => deliver(answer)); }
        else if (result.status && result.status !== 'SUCCESS') { R.hata = true; R.q(() => send(chat, `⚠️ Antigravity: ${result.status}`, false, rp)); }
        return;
      }
      return;
    }
    // 2026-11-30 (sahip, "takılı kalmasın"): AI turu bitirip arka planda iş (sunucu vb.) bırakınca claude -p kapanmıyor, result da gelmiyor;
    // köprü işi sürüyor sanıp yeni mesajları kuyrukta bekletiyordu. Bekçi: son metinden sonra olay gelmezse sonucu teslim et, süreci kapat.
    if (['assistant', 'user', 'result'].includes(ev.type)) clearTimeout(R.bekci);
    if (ev.type === 'user' && ev.isReplay) { R.bekleyenEk = Math.max(0, R.bekleyenEk - 1); clearTimeout(R.kapatZamani); return; }
    if (ev.type === 'assistant' && !ev.parent_tool_use_id) {
      const ic = ev.message?.content ?? [];
      if (ic.length && ic.every((b) => b.type === 'text')) {
        const bitti = ev.message?.stop_reason === 'end_turn';
        R.bekci = setTimeout(() => {
          if (R.stopped || child.exitCode !== null) return;
          log('tur bitti ama süreç açık (arka plan işi?), kapatılıyor', ad, kisaYol(cwd), 'pid', child.pid);
          R.zorla = true; R.girdiKapali = true; R.ara = null;
          const t = R.lastText;
          if (!R.teslim && t?.trim() && t !== R.araGiden) { R.teslim = true; R.q(() => deliver(t)); }
          agacKapat(child.pid);
        }, bitti ? 45000 : 5 * 60000);   // akışta stop_reason çoğu kez boş: 5 dk sessizlik
      }
    }
    if (ev.type === 'assistant') {   // araçtan önce yazılan metin ara mesajdır (anında gider); son metin result gelmezse yedek
      if (ev.parent_tool_use_id) return;
      for (const b of ev.message?.content ?? []) {
        if (b.type === 'text' && b.text.trim()) { if (R.ara) araGonder(R.ara); R.ara = b.text; R.lastText = b.text; }
        else if (b.type === 'tool_use' && R.ara) { araGonder(R.ara); R.ara = null; }
      }
    } else if (ev.type === 'result') {
      R.ara = null;
      // alınmamış ek yoksa girdi kapanır, süreç biter; varsa claude yeni tur açar (yankı gelmezse 60 sn sonra yine kapat)
      if (R.akis) { if (R.bekleyenEk <= 0) R.girdiKapat(); else { clearTimeout(R.kapatZamani); R.kapatZamani = setTimeout(R.girdiKapat, 60000); } }
      if (ev.is_error) R.hata = true;
      const son = ev.is_error ? `⚠️ ${ev.result || ev.subtype}` : (ev.result?.trim() ? ev.result : R.lastText);
      if (son?.trim() && son !== R.araGiden) R.q(() => deliver(son));
      else R.teslim = true;
      // total_cost_usd --resume'da da oturumun toplamıdır (claude geri yükler) → son değer yeterli
      if (ev.session_id && typeof ev.total_cost_usd === 'number') {
        const m = state.maliyet ??= {};
        m[ev.session_id] = { usd: ev.total_cost_usd, at: Date.now(), cwd, llm: cs.llm,
          modeller: Object.fromEntries(Object.entries(ev.modelUsage ?? {}).map(([k, u]) => [k, u.costUSD ?? 0])) };
        for (const k of Object.keys(m).sort((a, b) => m[a].at - m[b].at).slice(0, -300)) delete m[k];
        save();
      }
    }
  };
  child.stdout.on('data', (d) => {
    buf += d; let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, n).trim(); buf = buf.slice(n + 1);
      if (!line) continue;
      try { onEvent(JSON.parse(line)); } catch { log('çözülemedi', line.slice(0, 200)); }
    }
  });
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => { err += e.message; });
  child.on('close', (code) => {
    clearInterval(typing); clearInterval(sessiz); clearTimeout(R.kapatZamani); clearTimeout(R.bekci);
    log(P ? `paralel iş #${no} bitti` : 'claude bitti', ad, code, 'dk', Math.round((Date.now() - R.started) / 60000));
    if (P) { cs.paralelPid = (cs.paralelPid ?? []).filter((x) => x !== child.pid); save(); }
    else { if (cs.sessions[cwd]) cs.sessions[cwd].lastAt = Date.now(); cs.childPid = null; cs.aktif = null; save(); }
    if (!R.teslim && !R.stopped && R.lastText.trim() && R.lastText !== R.araGiden) R.q(() => deliver(R.lastText));   // result olayı gelmeden kapandıysa son metin
    if (P) return R.q(() => paralelBitti(chat, R, code, err));
    R.q(async () => {
      if (code && !R.stopped && !R.zorla) await send(chat, `⚠️ ${cs.llm || VLLM} hata koduyla bitti (${code}).\n${err.trim().slice(-800)}`);
      if (runs.get(chat) === R) runs.delete(chat);
      const hedef = R.proje && !R.stopped ? projeBul(R.proje) : undefined;
      if (R.proje && !R.stopped && hedef === undefined) await send(chat, `⚠️ Proje bulunamadı: ${R.proje}`);
      if (hedef !== undefined && hop < 1 && path.join(PPS, hedef) !== cwd) {   // devir: 👀 yeni klasördeki iş bitene kadar kalır
        cs.cwd = path.join(PPS, hedef); save();
        await send(chat, `📂 ${kisaYol(cs.cwd)} klasörüne geçildi, mesaj oraya iletiliyor.`, true);
        return startRun(chat, R.prompt, hop + 1);
      }
      // durdurulup kuyruk da silindiyse bekleyenler de kapanır; kuyruk sürüyorsa onlar sıradaki çalışmanın
      const q = queues.get(chat) ?? [];
      tepkiBitir(chat, R.stopped ? '⏹ durduruldu' : code || R.hata ? '⚠️ hata' : '✅ bitti', R.stopped && !q.length ? [...(cs.tepki?.bekleyen ?? [])] : null);
      if (q.length) startRun(chat, q.splice(0).join('\n\n'));
      tasmaIsle(chat);
    });
  });
}

async function paralelBitti(chat, R, code, err) {
  try { await paralelKapat(chat, R, code, err); } finally { tasmaIsle(chat); }
}
async function paralelKapat(chat, R, code, err) {
  const cs = chatState(chat), mid = R.P.mid;
  paraleller.get(chat)?.delete(R);
  const t = cs.tepki ??= { tur: [], bekleyen: [] };
  t.paralel = (t.paralel ?? []).filter((m) => m !== mid);
  if (!R.stopped && (R.sira || R.proje)) {   // süren işe ek ya da başka projede: ana işe devredilir (👀 kalır)
    if (runs.get(chat)) {
      const q = queues.get(chat) ?? []; q.push(R.prompt); queues.set(chat, q);
      t.bekleyen.push(mid); save();
      return send(chat, R.proje ? '↪️ Proje geçişi gerekiyor; süren iş bitince yapılacak.' : '↪️ Süren işe ek olarak alındı; o iş bitince işlenecek.', true, mid);
    }
    t.bekleyen.push(mid); save();
    return startRun(chat, R.prompt);
  }
  save();
  if (code && !R.stopped) await send(chat, `⚠️ Paralel iş hata koduyla bitti (${code}).\n${err.trim().slice(-800)}`, false, mid);
  if (!R.stopped && R.lastText.trim()) {   // ana oturum çatalda olanı bilmez: kısa özet sonraki ana tura eklenir
    (cs.paralelOzet ??= []).push(`«${tekSatir(R.prompt, 200)}» → ${tekSatir(R.lastText, 500)}${R.oturum ? ` (oturum ${R.oturum})` : ''}`);
    cs.paralelOzet = cs.paralelOzet.slice(-5); save();
  }
  tepkiKoy(chat, mid, tepkiEmoji(R.stopped ? '⏹ durduruldu' : code || R.hata ? '⚠️ hata' : '✅ bitti'));
}

function isKes(R) {
  R.stopped = true;
  if (/^agyy\d+$/.test(R.llm ?? '')) execFile('wsl.exe', ['-d', WSL_DISTRO, '--', 'bash', '-c', `kill $(cat ${wslPid(R.wslAnahtar)}) 2>/dev/null`], () => {});
  agacKapat(R.child.pid);
}
function stopRun(chat, kuyrukKalsin = false) {   // kuyrukKalsin: yalnız ana iş kesilir, sıradaki mesajlar hemen gönderilir; yoksa paraleller de durur
  const l = kuyrukKalsin ? [runs.get(chat)].filter(Boolean) : tumIsler(chat);
  const ts = kuyrukKalsin ? [] : (tasmalar.get(chat) ?? []).splice(0);
  if (ts.length) {   // sırada bekleyen işler de iptal
    const t = chatState(chat).tepki;
    if (t) { t.tasma = []; save(); }
    for (const x of ts) tepkiKoy(chat, x.mid, '🤷');
  }
  if (!l.length) return ts.length > 0;
  l.forEach(isKes);
  if (!kuyrukKalsin) queues.set(chat, []);
  return true;
}

// ---------------------------------------------------------------- Terminal modu (claude / claude2)
// Her kişinin (bot başına) masaüstünde kalıcı bir Windows Terminal sekmesi olur: cmd → cd <klasör> → claude. Telegram mesajı o
// sekmeye yapıştırılıp Enter'lanır (terminal/yaz.exe; pencereyi öne almaz). Claude'un yanıtı, soruları ve izin istekleri
// terminal/hook.mjs ile bu süreçteki yerel köprüye (127.0.0.1:KOPRU_PORT) gelir. Bot yeniden başlasa da sekmeler açık kalır,
// aynı port ve anahtarla yeniden bağlanır. agyy de terminalde (kayıt izlenir). TERMINAL_MODU=0 → hepsi eski -p yolu.
// codex de terminalde çalışır (terminal/codex.mjs başlatır); hook yerine codex'in oturum kaydı (~/.codex/sessions) izlenir.
// 2026-11-15 (sahip): varsayılan kapalı, hepsi -p yolunda; TERMINAL_MODU=1 terminal modunu geri açar.
const TERMINAL = process.env.TERMINAL_MODU === '1';
const KOPRU_PORT = Number(process.env.KOPRU_PORT) || 47800 + (Number(BOT_ID.replace(/\D/g, '')) || 0);
const TERM_DIR = path.join(HERE, 'terminal'), CALISMA = path.join(TERM_DIR, 'calisma');
const YAZ_EXE = path.join(TERM_DIR, 'yaz.exe');
const pencereAdi = (chat) => `tg-${BOT_ID || 'ana'}-${chat}`;
const sekmeBasligi = (chat) => `${ALLOWED.get(chat)} · ${BOT_ID || 'ana'}`;
const codexMu = (cs) => cs.llm === 'codex';
const agyMu = (cs) => /^agyy\d*$/.test(cs.llm ?? '');
const terminalMi = (cs) => TERMINAL && (claudeMu(cs.llm) || codexMu(cs) || agyMu(cs));
const canli = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const terminalAcik = (cs) => canli(cs.terminal?.pid);
const terms = new Map();   // chatId → { mesgul, started, durumMsg, durumTimer, adim, sonAdim, typing, sonPrompt, hop, bekleyen, acilisTimer, soru, sonOlay }
const term = (chat) => {
  let T = terms.get(chat);
  if (!T) {
    T = { bekleyen: [], chain: Promise.resolve(), yazChain: Promise.resolve() };
    T.q = (fn) => { T.chain = T.chain.then(fn).catch((e) => log('terminal gönderim', e.message)); };
    terms.set(chat, T);
  }
  return T;
};
const mesgulMu = (chat) => tumIsler(chat).length > 0 || !!terms.get(chat)?.mesgul;

if (TERMINAL) {
  state.kopruAnahtar ??= crypto.randomBytes(16).toString('hex'); save();
  fs.mkdirSync(CALISMA, { recursive: true });
  fs.writeFileSync(path.join(CALISMA, `kopru-${KOPRU_PORT}.json`), JSON.stringify({ anahtar: state.kopruAnahtar }));
  const eski = () => { try { return fs.statSync(YAZ_EXE).mtimeMs < fs.statSync(path.join(TERM_DIR, 'yaz.cs')).mtimeMs; } catch { return true; } };
  if (eski()) {   // yaz.exe depoda yok: Windows'ta hazır gelen .NET derleyicisiyle derlenir (yaz.cs değişince yeniden)
    const csc = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    try { execFileSync(csc, ['/nologo', '/target:winexe', `/out:${YAZ_EXE}`, path.join(TERM_DIR, 'yaz.cs')], { windowsHide: true }); log('yaz.exe derlendi'); }
    catch (e) { log('yaz.exe derlenemedi', e.message); }
  }
}

// terminaldeki claude'un ayarları: hook'lar (+ yönetici değilse bot klasörü yasağı). Kullanıcının kendi ayarlarına eklenir, onları ezmez.
function ayarDosyasi(chat) {
  const hook = (timeout) => [{ type: 'command', command: `"${process.execPath.replaceAll('\\', '/')}" "${path.join(TERM_DIR, 'hook.mjs').replaceAll('\\', '/')}"`, timeout }];
  const ayar = { hooks: {
    SessionStart: [{ hooks: hook(30) }],
    UserPromptSubmit: [{ hooks: hook(15) }],
    Stop: [{ hooks: hook(30) }],
    StopFailure: [{ hooks: hook(30) }],                           // API hatası (giriş düşmesi vb.) Stop'u tetiklemez
    PreToolUse: [{ matcher: '*', hooks: hook(86400) }],          // AskUserQuestion cevabı gelene kadar bekler
    PermissionRequest: [{ matcher: '*', hooks: hook(86400) }],
  } };
  if (!yonetici(chat)) ayar.permissions = { deny: BOT_YASAK };
  // masaüstü sesi: ~/.claude/notify.ps1 varsa iş bitince/onay beklerken çalar. Yalnız "claude" hesabının ayarında vardı; claude2…6'da
  // terminal sessiz kalıyordu (sahip). Hesabın kendi ayarı zaten çalıyorsa eklenmez (çift ses olmasın).
  const notify = path.join(HOME, '.claude', 'notify.ps1');
  let kendi = ''; try { kendi = fs.readFileSync(path.join(ayarKlasoru(chatState(chat).llm || VLLM), 'settings.json'), 'utf8'); } catch {}
  if (fs.existsSync(notify) && !kendi.includes('notify.ps1')) {
    const ses = (mesaj, wav) => [{ hooks: [{ type: 'command', async: true, command:
      `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${notify.replaceAll('\\', '/')}" -Title "Claude Code" -Message "${mesaj}" -Sound "${wav.replaceAll('\\', '/')}"` }] }];
    const bitti = path.join(HOME, '.claude', 'is-bitti.wav');
    ayar.hooks.Stop.push(...ses('İş bitti ✅', fs.existsSync(bitti) ? bitti : path.join(process.env.WINDIR || 'C:\\Windows', 'Media', 'notify.wav')));
    ayar.hooks.Notification = ses('Senden onay/cevap bekliyor', path.join(process.env.WINDIR || 'C:\\Windows', 'Media', 'Windows Exclamation.wav'));
  }
  const p = path.join(CALISMA, `ayar-${BOT_ID || 'ana'}-${chat}.json`);
  fs.writeFileSync(p, JSON.stringify(ayar, null, 2));
  return p;
}

function surecler() {   // pid → { ppid, ad, komut }
  return new Promise((res) => execFile('powershell.exe', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | % { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t$($_.CommandLine)" }'],
  { windowsHide: true, maxBuffer: 64 << 20 }, (e, out) => {
    const m = new Map();
    for (const l of String(out ?? '').split(/\r?\n/)) {
      const [pid, ppid, ad, ...k] = l.split('\t');
      if (Number(pid)) m.set(Number(pid), { ppid: Number(ppid), ad, komut: k.join('\t') });
    }
    res(m);
  }));
}
// "TG_KOPRU=<port>/<chat>" ile açılmış cmd'ler ve altındaki claude/codex: { kabuk, pid, ad, m, hepsi }.
// Aynı sohbete birden çok sekme açık kalabilir (art arda gelen mesajlar, kapanmamış eski sekme): sec(x) doğru olanı seçer,
// yoksa (ilkeDus false değilse) ilki döner. Eskiden hep ilki alınıyordu: yeni sekmenin SessionStart'ı eski sekmeye bakılıp
// reddediliyor, terminal "takılıyordu"; codex beklerken de eski claude sekmesi codex sanılıp mesaj ona yazılıyordu.
async function terminalBul(chat, sec, ilkeDus = true) {
  const m = await surecler(), isaret = `TG_KOPRU=${KOPRU_PORT}/${chat}&&`, hepsi = [];
  for (const [pid, p] of m) {
    if (!/^cmd\.exe$/i.test(p.ad) || !p.komut.includes(isaret)) continue;
    // claude/agy.exe/wsl.exe (agyyN) cmd'nin doğrudan çocuğu; codex: cmd → node (codex.mjs) → node (codex.js) → codex.exe
    let kat = [pid], c = null;
    for (let d = 0; d < 4 && !c && kat.length; d++) {
      const alt = [...m].filter(([, x]) => kat.includes(x.ppid));
      c = alt.find(([, x]) => /^claude/i.test(x.ad) || /^(codex|agy|wsl)\.exe$/i.test(x.ad));
      kat = alt.map(([k]) => k);
    }
    hepsi.push({ kabuk: pid, pid: c?.[0] ?? null, ad: c?.[1].ad ?? null });
  }
  const t = (sec && hepsi.find((x) => sec(x, m))) || (ilkeDus || !sec ? hepsi[0] : null) || { kabuk: null, pid: null, ad: null };
  return { ...t, m, hepsi };
}
function eskiSekmeleriKapat(chat, hepsi, kabuk) {   // bağlanan sekme dışındakiler bu sohbetin artık kimsenin izlemediği sekmeleri
  for (const x of hepsi) if (x.kabuk !== kabuk) {
    log('eski sekme kapatıldı', ALLOWED.get(chat), 'pid', x.pid ?? x.kabuk);
    execFile('taskkill', ['/pid', String(x.kabuk), '/T', '/F'], () => {});
  }
}
const codexSureci = (x) => /^codex\.exe$/i.test(x.ad ?? '');
const agySureci = (x) => /^(agy|wsl)\.exe$/i.test(x.ad ?? '');
const surecTuru = (x) => (codexSureci(x) ? 'codex' : agySureci(x) ? 'agy' : 'claude');
const llmTuru = (llm) => (llm === 'codex' ? 'codex' : /^agyy\d*$/.test(llm ?? '') ? 'agy' : 'claude');

function yazPid(chat, pid, kip, metin) {   // kip: yapistir · komut (metin) · tus (metin = tuş adları)
  const T = term(chat);
  return new Promise((res) => {
    T.yazChain = T.yazChain.then(() => new Promise((bitti) => {
      if (!canli(pid)) { res(false); return bitti(); }
      let args;
      if (kip === 'tus') args = [String(pid), 'tus', ...metin];
      else {
        const f = path.join(CALISMA, `girdi-${pid}.txt`);
        fs.writeFileSync(f, metin);
        args = [String(pid), kip, f];
      }
      execFile(YAZ_EXE, args, { windowsHide: true }, (e) => { if (e) log('yaz.exe', kip, e.code ?? e.message); res(!e); bitti(); });
    }));
  });
}
const terminaleYaz = (chat, kip, metin) => yazPid(chat, chatState(chat).terminal?.pid, kip, metin);

function terminalAc(chat) {
  const cs = chatState(chat), ad = ALLOWED.get(chat), T = term(chat);
  let ses = cs.sessions[cs.cwd];
  if (ses?.id && ((ses.llm || VLLM) !== (cs.llm || VLLM) || Date.now() - (ses.lastAt || 0) > IDLE_MS)) {
    send(chat, `🆕 ${kisaYol(cs.cwd)} için yeni oturum açılıyor (önceki: ${ses.id}; /resume ile dönülebilir).`, true);
    ses = cs.sessions[cs.cwd] = { id: null, lastAt: 0, llm: cs.llm };
  }
  // mesaj yazılmadan kapanan oturumun kaydı (.jsonl) olmaz; --resume "No conversation found" ile çıkar → yeni oturum aç
  if (ses?.id && claudeMu(cs.llm) && !fs.existsSync(path.join(oturumKlasoru(cs), `${ses.id}.jsonl`))) {
    log('kaydı olmayan oturum, yeni açılıyor', ad, ses.id);
    ses = cs.sessions[cs.cwd] = { id: null, lastAt: 0, llm: cs.llm };
  }
  let satir;
  if (codexMu(cs)) satir = `${tirnak(process.execPath)} ${tirnak(path.join(TERM_DIR, 'codex.mjs'))} ${tirnak(codexAyar(chat, ses?.id))}`;
  else if (agyMu(cs)) satir = agySatir(cs.llm, ses?.id);
  else {
    const exe = CLAUDE.includes(' ') ? `"${CLAUDE}"` : CLAUDE;
    const ortam = `set CLAUDE_CONFIG_DIR=${cs.llm === 'claude' ? '' : ayarKlasoru(cs.llm || VLLM)}`;
    satir = `${ortam}&& ` + [exe, '--permission-mode', 'auto', '--settings', ayarDosyasi(chat),
      ...(cs.model ? ['--model', cs.model] : []), ...(cs.efor ? ['--effort', cs.efor] : []), ...(ses?.id ? ['--resume', ses.id] : [])].join(' ');
  }
  // sekme kapanınca (claude/codex çıkınca) cmd de kapanır: cmd /c
  spawn('wt.exe', ['-w', pencereAdi(chat), 'new-tab', '--title', sekmeBasligi(chat), '--suppressApplicationTitle', '-d', cs.cwd,
    'cmd', '/c', `set TG_KOPRU=${KOPRU_PORT}/${chat}&& ${satir}`], { detached: true, stdio: 'ignore' })
    .on('error', (e) => send(chat, `⚠️ Terminal açılamadı: ${e.message}`)).unref();
  cs.terminal = { pid: null, kabuk: null, cwd: cs.cwd, session: null, acilis: Date.now(), llm: cs.llm || VLLM }; save();
  log('terminal açılıyor', ad, cs.llm || VLLM, kisaYol(cs.cwd), ses?.id ?? '(yeni)');
  if (codexMu(cs) || agyMu(cs)) codexBekle(chat, ses?.id);
  else if (claudeGuvenGerek(cs.llm || VLLM, cs.cwd)) {   // güven ekranı çıkacak: kendiliğinden onaylanır (sahip: her klasöre varsayılan güven)
    cs.terminal.claudeGuven = true;
    claudeOtoGuven(chat);
  }
  clearTimeout(T.acilisTimer);
  T.acilisTimer = setTimeout(() => {
    if (!cs.terminal || cs.terminal.pid || cs.terminal.claudeGuven) return;   // güven sorusu zaten gönderildi
    sendKb(chat, '⏳ Terminal 30 sn\'dir hazır değil. Claude ekranda bir onay bekliyor olabilir (ör. "bu klasöre güveniyor musun?").',
      [[btn('✅ Klasöre güven', 'tg:guven'), btn('🔁 Yeniden aç', 'tg:yeniden')], [btn('✖️ Kapat', 'tg:kapat')]]);
  }, 30000);
}

async function terminalKapat(chat) {
  const cs = chatState(chat), T = term(chat), t = cs.terminal;
  cs.terminal = null; save();
  clearTimeout(T.acilisTimer);
  codexBirak(chat);
  T.bekleyen = [];
  soruIptal(chat);
  turBitir(chat, '✖️ terminal kapatıldı');
  let kabuk = t?.kabuk, pid = t?.pid;
  // kayıtlı sekmenin dışında bu sohbete açılmış ne varsa (yarım kalmış açılışlar, kopyalar) de kapatılır
  const { hepsi } = await terminalBul(chat);
  if (!canli(pid) && !canli(kabuk)) {
    if (!hepsi.length) return false;
    ({ kabuk, pid } = hepsi.at(-1));
  }
  eskiSekmeleriKapat(chat, hepsi.filter((x) => x.pid !== pid), kabuk);
  if (canli(pid)) {   // claude'u düzgün kapat (oturum kaydı tamamlansın), olmazsa öldür
    await yazPid(chat, pid, 'tus', ['esc']);
    await sleep(300);
    await yazPid(chat, pid, 'komut', t?.llm === 'codex' ? '/quit' : '/exit');
    for (let i = 0; i < 16 && canli(pid); i++) await sleep(500);
  }
  if (canli(pid) || canli(kabuk)) execFile('taskkill', ['/pid', String(kabuk || pid), '/T', '/F'], () => {});
  log('terminal kapatıldı', ALLOWED.get(chat));
  return true;
}

// ---- codex terminali: hook yok (codex'in hook'ları elle güven onayı ister); yerine codex'in oturum kaydı izlenir.
// Kayıt (~/.codex/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl) ilk mesajla oluşur; /new yeni dosya açar, resume aynı dosyaya ekler.
//   item_completed UserMessage → tur başladı · custom_tool_call/function_call → ⚙️ · AgentMessage(commentary) → 💬 (ikisi de durum mesajının son adımı)
//   task_complete → son yanıt Telegram'a (hookBitti) · turn_aborted → durduruldu
// Windows'ta codex bracketed paste görmüyor: mesaj tuş tuş yazılır, satır sonları Shift+Enter (yaz.exe satir).
const CODEX_OTURUM = path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions');
const tirnak = (s) => (/[\s&()^]/.test(s) ? `"${s}"` : s);
const yapistirKip = (cs) => (codexMu(cs) ? 'satir' : 'yapistir');
function codexAyar(chat, oturum) {   // terminal/codex.mjs'in okuyacağı argümanlar (Telegram bağlamı dahil; cmd satırına sığmaz)
  const ad = ALLOWED.get(chat), cs = chatState(chat);
  const args = ['--no-daemon',   // daemon'lu app-server terminalden açılırken çöküyor ("app server did not become ready")
    '-c', 'check_for_update_on_startup=false',   // güncelleme ekranında Enter "şimdi güncelle"yi seçer
    '-c', `developer_instructions=${JSON.stringify(system(ad, cs.cwd, true, true) + (yonetici(chat) ? '' : BOT_YASAK_METIN))}`];
  if (cs.cxModel) args.push('-c', `model=${JSON.stringify(cs.cxModel)}`);
  if (cs.cxEfor) args.push('-c', `model_reasoning_effort=${JSON.stringify(cs.cxEfor)}`);
  if (oturum) args.push('resume', oturum);
  const p = path.join(CALISMA, `codex-${BOT_ID || 'ana'}-${chat}.json`);
  fs.writeFileSync(p, JSON.stringify({ args }));
  return p;
}
function codexDosyalari(gun = 2) {   // son günlerin kayıt dosyaları: [{ yol, mtime }]
  const l = [];
  for (let i = 0; i < gun; i++) {
    const d = new Date(Date.now() - i * 86400000), p = (n) => String(n).padStart(2, '0');
    const k = path.join(CODEX_OTURUM, String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
    try { for (const f of fs.readdirSync(k)) if (f.endsWith('.jsonl')) l.push({ yol: path.join(k, f), mtime: fs.statSync(path.join(k, f)).mtimeMs }); } catch {}
  }
  return l;
}
function codexBasi(yol) {   // ilk satır: session_meta
  try {
    const fd = fs.openSync(yol, 'r'), b = Buffer.alloc(65536), n = fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd);
    const s = b.toString('utf8', 0, n), i = s.indexOf('\n');
    return i < 0 ? null : JSON.parse(s.slice(0, i)).payload;
  } catch { return null; }
}
function codexKaydiBul(chat) {   // bu terminalin kayıt dosyası: resume'da kimlikten, yenide cwd + açılış zamanından
  const T = term(chat), cs = chatState(chat), cx = T.cx;
  const alinmis = new Set([...terms].filter(([c]) => c !== chat).map(([, x]) => x.cx?.dosya).filter(Boolean));
  if (cx.oturum) {
    const f = codexDosyalari(400).find((x) => x.yol.endsWith(`${cx.oturum}.jsonl`)) ?? null;
    cx.oturum = null;   // bulunamazsa yeni dosya gibi aranır
    if (f) { cx.dosya = f.yol; cx.ofs = fs.statSync(f.yol).size; return true; }
  }
  const cwd = (cs.terminal?.cwd ?? cs.cwd).toLowerCase();
  const aday = codexDosyalari().filter((x) => x.mtime >= cx.since - 2000 && !alinmis.has(x.yol))
    .map((x) => ({ ...x, m: codexBasi(x.yol) }))
    .filter((x) => x.m?.originator === 'codex-tui' && String(x.m.cwd).toLowerCase() === cwd && Date.parse(x.m.timestamp) >= cx.since - 5000)
    .sort((a, b) => Date.parse(b.m.timestamp) - Date.parse(a.m.timestamp))[0];
  if (!aday) return false;
  cx.dosya = aday.yol; cx.ofs = 0;
  return true;
}
function codexOlay(chat, j) {
  const T = term(chat), cs = chatState(chat), p = j.payload ?? {};
  T.sonOlay = Date.now();
  if (j.type === 'session_meta' && p.id && cs.terminal) {
    const cwd = cs.terminal.cwd ?? cs.cwd;
    cs.terminal.session = p.id;
    cs.sessions[cwd] = { id: p.id, lastAt: Date.now(), llm: 'codex' }; save();
    log('codex oturumu', ALLOWED.get(chat), kisaYol(cwd), p.id);
    return;
  }
  if (j.type === 'response_item' && /^(custom_tool_call|function_call|local_shell_call)$/.test(p.type)) {
    let girdi = p.input ?? p.arguments ?? p.action ?? '';
    if (typeof girdi === 'string' && /^\s*\{/.test(girdi)) try { girdi = JSON.parse(girdi); } catch {}
    // code mode: girdi JS'tir (await tools.exec_command({cmd:"…"})) → araç adı ve komut çıkarılır
    const kod = typeof girdi === 'string' ? girdi : '';
    const ad = kod.match(/\btools\.(\w+)\s*\(/)?.[1] ?? p.name ?? 'shell';
    const ozet = kod
      ? (kod.match(/\bcmd\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1]?.replace(/\\(.)/g, '$1') ?? (/\btools\./.test(kod) ? '' : kod))
      : [girdi.cmd, girdi.command, girdi.path, girdi.query].flat().filter(Boolean).join(' ') || JSON.stringify(girdi);
    return tDurum(chat, `⚙️ ${ad}${ozet ? `: ${tekSatir(String(ozet).split('\n')[0], 120)}` : ''}`);
  }
  if (j.type !== 'event_msg') return;
  if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
    const metin = (p.item.content ?? []).map((c) => c.text ?? '').join('\n');
    clearTimeout(T.teslimTimer);
    if (!metin.startsWith('[Telegram · ')) T.q(() => send(chat, `🖥 Terminalden: ${tekSatir(metin, 300)}`, true));
    return turBasla(chat, metin);
  }
  if (p.type === 'item_completed' && p.item?.type === 'AgentMessage' && p.item.phase === 'commentary') {
    const metin = (p.item.content ?? []).map((c) => c.text ?? '').join(' ');
    if (metin.trim()) tDurum(chat, `💬 ${tekSatir(metin, 300)}`);
    return;
  }
  if (p.type === 'task_complete') return hookBitti(chat, { metin: p.last_agent_message ?? '' });
  if (p.type === 'turn_aborted') return turBitir(chat, '⏹ durduruldu');
}
function codexOku(chat) {   // kayıt dosyasındaki yeni satırlar (agy kaydı da aynı yolla okunur: cx.agy)
  const cx = term(chat).cx, olay = cx.agy ? agyOlay : codexOlay;
  let fd;
  try {
    fd = fs.openSync(cx.dosya, 'r');
    const boy = fs.fstatSync(fd).size;
    if (boy <= cx.ofs) return;
    const b = Buffer.alloc(Math.min(boy - cx.ofs, 8 << 20));
    const n = fs.readSync(fd, b, 0, b.length, cx.ofs);
    const s = b.toString('utf8', 0, n), son = s.lastIndexOf('\n');
    if (son < 0) return;
    cx.ofs += Buffer.byteLength(s.slice(0, son + 1));
    for (const l of s.slice(0, son).split('\n')) {
      if (!l.trim()) continue;
      try { olay(chat, JSON.parse(l)); } catch (e) { log('codex kaydı', e.message); }
    }
  } catch (e) { log('codex kaydı okunamadı', e.message); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
// ilkAcilis: terminal şimdi açıldı (agy'de o anki konuşma klasörleri not edilir, yeni beliren bu terminalinkidir)
function codexIzle(chat, oturum, since = Date.now(), ilkAcilis = false) {   // oturum: resume edilen kimlik (dosyası sondan izlenir)
  const T = term(chat), llm = chatState(chat).terminal?.llm, agy = llmTuru(llm) === 'agy';
  clearInterval(T.cx?.timer);
  T.cx = { dosya: null, ofs: 0, oturum, since, agy, llm, onceki: agy && !oturum && ilkAcilis ? new Set(agyKonusmalar(llm)) : null };
  T.cx.timer = setInterval(() => {
    const cs = chatState(chat);
    if (!cs.terminal) return codexBirak(chat);
    if (cs.terminal.pid && !canli(cs.terminal.pid)) {   // codex/agy kapandı (terminalden /quit, pencere kapatıldı…)
      if (T.cx.dosya) codexOku(chat);
      codexBirak(chat);
      return turBitir(chat, '✖️ terminal kapandı');
    }
    if (!T.cx.dosya && !(agy ? agyKaydiBul(chat) : codexKaydiBul(chat))) return;
    codexOku(chat);
  }, 1000);
}
function codexGuvenGerek(cwd) {   // git deposunda (kök config.toml'da güvenilir değilse) codex açılışta "Trust this folder?" sorar
  let kok = cwd;
  while (!fs.existsSync(path.join(kok, '.git'))) { const ust = path.dirname(kok); if (ust === kok) return null; kok = ust; }
  let ayar = '';
  try { ayar = fs.readFileSync(path.join(path.dirname(CODEX_OTURUM), 'config.toml'), 'utf8').toLowerCase(); } catch {}
  const k = kok.toLowerCase();
  return [`[projects.'${k}']`, `[projects."${k.replaceAll('\\', '\\\\')}"]`].some((b) => ayar.includes(b)) ? null : kok;
}
// claude açılışta "Do you trust the files in this folder?" sorar mı: <ayar>/.claude.json → projects["C:/…"].hasTrustDialogAccepted.
// claude'un kuralı: klasörden yukarı doğru güvenilen bir kayıt aranır; git deposundaysa depo kökünde durulur. Okunamazsa false (bilinmiyor).
function claudeGuvenGerek(llm, cwd) {
  let proj;
  try { proj = JSON.parse(fs.readFileSync(llm === 'claude' ? path.join(HOME, '.claude.json') : path.join(ayarKlasoru(llm), '.claude.json'), 'utf8')).projects ?? {}; } catch { return false; }
  const guvenli = new Set(Object.entries(proj).filter(([, v]) => v?.hasTrustDialogAccepted).map(([k]) => k.replaceAll('\\', '/').toLowerCase()));
  let kok = cwd; while (!fs.existsSync(path.join(kok, '.git')) && path.dirname(kok) !== kok) kok = path.dirname(kok);
  const sinir = fs.existsSync(path.join(kok, '.git')) ? kok : null;
  for (let d = cwd; ; d = path.dirname(d)) {
    if (guvenli.has(d.replaceAll('\\', '/').toLowerCase())) return false;
    if (d === sinir || path.dirname(d) === d) return true;
  }
}
// claude güven ekranı: "No, exit" seçili gelir → ↓ Enter. Kör tekrar yok (ikinci ↓ seçimi "No, exit"e döndürüp claude'u kapatabilir):
// ekran çizilsin diye beklenir, bir kez basılır, .claude.json'a yazıldı mı bakılır; olmazsa eski düğme sorulur.
async function claudeOtoGuven(chat) {
  const cs = chatState(chat), t = cs.terminal;
  let pid = null;
  for (let i = 0; i < 40 && cs.terminal === t && !t.pid && !pid; i++) {
    ({ pid } = await terminalBul(chat, null, false));
    if (!pid) await sleep(500);
  }
  if (cs.terminal === t && !t.pid && pid) {
    await sleep(2500);   // ekran çizilsin
    if (cs.terminal === t && !t.pid && claudeGuvenGerek(t.llm, t.cwd)) await yazPid(chat, pid, 'tus', ['asagi', 'enter']);
    for (let i = 0; i < 8 && cs.terminal === t && !t.pid && claudeGuvenGerek(t.llm, t.cwd); i++) await sleep(1000);
    if (cs.terminal === t && !claudeGuvenGerek(t.llm, t.cwd)) return log('claude klasöre güvendi', ALLOWED.get(chat), kisaYol(t.cwd));
  }
  if (cs.terminal !== t || t.pid) return;
  sendKb(chat, `⚠️ Claude'un klasör güven sorusu kendiliğinden onaylanamadı:\n${kisaYol(t.cwd)}`,
    [[btn('✅ Klasöre güven', 'tg:guven'), btn('📸 Ekran', 'tg:ekran')], [btn('✖️ Kapat', 'tg:kapat')]]);
}
function codexBirak(chat) { const T = terms.get(chat); clearInterval(T?.cx?.timer); if (T) T.cx = null; }
function codexBekle(chat, oturum) {   // codex/agy açılınca (hook'suz): pid bulunur, ekran hazır olsun diye biraz beklenip bekleyenler yazılır
  const T = term(chat), cs = chatState(chat), basla = Date.now(), agy = agyMu(cs);
  codexIzle(chat, oturum, Date.now(), true);
  clearInterval(T.cxBekle);
  T.cxBekle = setInterval(async () => {
    if (!cs.terminal || cs.terminal.pid || Date.now() - basla > 90000) return clearInterval(T.cxBekle);
    const { kabuk, pid, hepsi } = await terminalBul(chat, agy ? agySureci : codexSureci, false);
    if (!pid || !cs.terminal || cs.terminal.pid) return;
    clearInterval(T.cxBekle);
    eskiSekmeleriKapat(chat, hepsi, kabuk);
    Object.assign(cs.terminal, { pid, kabuk, session: oturum ?? null }); save();
    clearTimeout(T.acilisTimer);
    log('terminal bağlandı', ALLOWED.get(chat), cs.terminal.llm, kisaYol(cs.terminal.cwd), oturum ?? '(yeni)', 'pid', pid);
    if (agy && agyGuvenGerek(cs.terminal.llm, cs.terminal.cwd)) return agyOtoGuven(chat, pid);   // agy: sormadan güvenilir (sahip istedi)
    // güven ekranına yazılan mesaj codex'i kapatır (Esc = Quit): önce Enter ile kendiliğinden onaylanır, olmazsa düğme sorulur (sahip: her klasöre varsayılan güven)
    if (!agy && codexGuvenGerek(cs.terminal.cwd)) return codexOtoGuven(chat, pid);
    setTimeout(() => codexBekleyenler(chat), agy ? 4000 : 6000);
  }, 2000);
}
function codexBekleyenler(chat) {
  const b = term(chat).bekleyen.splice(0), kip = yapistirKip(chatState(chat));
  b.forEach((x) => terminaleYaz(chat, kip, agyMetin(chat, x)));
  if (b.length) teslimKontrol(chat, 20000);
}

// ---- agy terminali (agyy; agyyN = WSL'deki /root/agy-profiller/agyN): hook yok, codex gibi konuşma kaydı izlenir.
// Kayıt: <agy klasörü>/brain/<konuşma>/.system_generated/logs/transcript.jsonl (her adım bitince bir satır).
//   USER_INPUT → tur başladı · PLANNER_RESPONSE tool_calls'lı → 💬/⚙️ · tool_calls'sız → son yanıt (hookBitti)
// Esc kayda yazılmaz (bot turu kendisi kapatır). Sistem istemi seçeneği yok: Telegram bağlamı terminale yazılan ilk mesajın başına eklenir.
// Klasör güveni: settings.json → trustedWorkspaces (tam yol eşleşmesi); açılışta "Yes, I trust this folder" seçili gelir → Enter.
const agyNo = (llm) => String(llm ?? '').match(/^agyy(\d+)$/)?.[1];
const agyKlasoru = (llm) => (agyNo(llm)
  ? `\\\\wsl.localhost\\${WSL_DISTRO}\\root\\agy-profiller\\agy${agyNo(llm)}\\.gemini\\antigravity-cli`
  : path.join(HOME, '.gemini', 'antigravity-cli'));
function agySatir(llm, oturum) {   // terminal komutu (boşluksuz argümanlar; WSL'de klasör wt -d'den gelir)
  const ek = ['--dangerously-skip-permissions', ...(oturum ? ['--conversation', oturum] : [])];   // -p yoluyla aynı: izin sorusu yok
  if (agyNo(llm)) return ['wsl.exe', '-d', WSL_DISTRO, '--exec', 'env', `HOME=/root/agy-profiller/agy${agyNo(llm)}`, '/root/.local/bin/agy', ...ek].join(' ');
  return [tirnak(process.env.AGYY_BIN || path.join(HOME, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')), ...ek].join(' ');
}
function agyGuvenGerek(llm, cwd) {
  let l;
  try { l = JSON.parse(fs.readFileSync(path.join(agyKlasoru(llm), 'settings.json'), 'utf8').replace(/^\uFEFF/, '')).trustedWorkspaces ?? []; } catch { return false; }
  const k = (s) => String(s).toLowerCase().replace(/[\\/]+$/, '');
  const yol = k(agyNo(llm) ? wslYol(cwd) : cwd);
  return !l.some((x) => k(x) === yol);
}
// agy güven ekranı ("Yes, I trust this folder" seçili gelir) kendiliğinden onaylanır: Enter, sonra settings.json'a yazıldı mı bakılır.
// Ekran henüz çizilmediyse Enter boşa gider; yazılana dek birkaç kez denenir, bekleyen mesajlar onaydan sonra yazılır.
const agyOtoGuven = (chat, pid) => otoGuven(chat, pid, 'Antigravity', () => agyGuvenGerek(chatState(chat).terminal?.llm, chatState(chat).terminal?.cwd));
// codex ("1. Trust and continue" seçili gelir → Enter) aynı yolla: config.toml'a yazılınca güvenildi sayılır
const codexOtoGuven = (chat, pid) => otoGuven(chat, pid, 'Codex', () => codexGuvenGerek(chatState(chat).terminal?.cwd));
async function otoGuven(chat, pid, ad, gerek) {
  const cs = chatState(chat), t = cs.terminal;
  t.guven = true; save();   // bu arada gelen mesajlar bekleyene düşer (terminaleGonder)
  await sleep(2500);
  for (let i = 0; i < 6 && cs.terminal === t && canli(pid); i++) {
    await yazPid(chat, pid, 'tus', ['enter']);
    await sleep(2000);
    if (!gerek()) {
      delete t.guven; save();
      log(`${ad} klasöre güvendi`, ALLOWED.get(chat), kisaYol(t.cwd));
      return setTimeout(() => codexBekleyenler(chat), 1500);
    }
  }
  if (cs.terminal !== t) return;
  sendKb(chat, `⚠️ ${ad} klasör güven sorusu kendiliğinden onaylanamadı:\n${t.cwd}`,
    [[btn('✅ Klasöre güven', 'tg:guven'), btn('📸 Ekran', 'tg:ekran')], [btn('✖️ Kapat', 'tg:kapat')]]);
}
const agyKonusmalar = (llm) => { try { return fs.readdirSync(path.join(agyKlasoru(llm), 'brain')); } catch { return []; } };
const agyKaydi = (llm, id) => path.join(agyKlasoru(llm), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
// Terminale yazılan ilk Telegram mesajı bağlamı da taşır. Uzun bağlam terminal ekranını dolduruyordu (sahip): bağlam dosyaya yazılır,
// mesajın başına yalnız "önce şu dosyayı oku" satırı eklenir. (Genel hooks.json'a SessionStart hook'u kalıcı ayar olduğu için kullanılmadı.)
function agyMetin(chat, metin) {
  const cs = chatState(chat), t = cs.terminal;
  if (!agyMu(cs) || !t || t.baglam) return metin;
  t.baglam = true; save();
  const ad = ALLOWED.get(chat), f = path.join(CALISMA, `agy-baglam-${BOT_ID || 'ana'}-${chat}.md`);
  fs.writeFileSync(f, `${system(ad, t.cwd ?? cs.cwd, true, true)}${yonetici(chat) ? '' : BOT_YASAK_METIN}${agyNo(t.llm) ? WSL_NOTU : ''}\n`);
  return `(Telegram köprüsü: cevap vermeden önce ${agyNo(t.llm) ? wslYol(f) : f} dosyasını oku; bu oturum boyunca oradaki kurallara uy.)\n${metin}`;
}
function agyKaydiBul(chat) {   // resume'da kimlikten (sondan izlenir); yenide açılıştan sonra beliren, bu kişinin mesajını taşıyan konuşma
  const T = term(chat), cx = T.cx;
  if (cx.oturum) {
    cx.dosya = agyKaydi(cx.llm, cx.oturum); cx.id = cx.oturum; cx.oturum = null;
    try { cx.ofs = fs.statSync(cx.dosya).size; } catch { cx.ofs = 0; }
    return agyOturum(chat, cx.id);
  }
  const alinmis = new Set([...terms].filter(([c]) => c !== chat).map(([, x]) => x.cx?.id).filter(Boolean));
  const etiket = `[Telegram · ${ALLOWED.get(chat)}]`;
  const aday = agyKonusmalar(cx.llm).filter((a) => !alinmis.has(a) && (cx.onceki ? !cx.onceki.has(a)
    : (() => { try { return fs.statSync(path.join(agyKlasoru(cx.llm), 'brain', a)).mtimeMs >= cx.since - 5000; } catch { return false; } })()));
  let ilk = null;
  for (const a of aday) {
    let s; try { s = fs.readFileSync(agyKaydi(cx.llm, a), 'utf8'); } catch { continue; }
    const i = s.indexOf('\n'); if (i < 0) continue;
    if (s.slice(0, i).includes(etiket)) { ilk = a; break; }
    if (aday.length === 1 && !s.slice(0, i).includes('[Telegram · ')) ilk = a;   // terminalden elle yazılmış tek yeni konuşma
  }
  if (!ilk) return false;
  cx.dosya = agyKaydi(cx.llm, ilk); cx.id = ilk; cx.ofs = 0;
  return agyOturum(chat, ilk);
}
function agyOturum(chat, id) {
  const cs = chatState(chat);
  if (!cs.terminal) return false;
  const cwd = cs.terminal.cwd ?? cs.cwd;
  cs.terminal.session = id;
  cs.sessions[cwd] = { id, lastAt: Date.now(), llm: cs.terminal.llm }; save();
  log('agy oturumu', ALLOWED.get(chat), kisaYol(cwd), id);
  return true;
}
function agyOlay(chat, j) {
  const T = term(chat);
  T.sonOlay = Date.now();
  if (j.type === 'USER_INPUT') {
    const c = String(j.content ?? ''), istek = c.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/)?.[1] ?? c;
    const i = istek.lastIndexOf('[Telegram · ');   // ilk mesajda baştaki bağlam atlanır
    clearTimeout(T.teslimTimer);
    if (i < 0) T.q(() => send(chat, `🖥 Terminalden: ${tekSatir(istek, 300)}`, true));
    return turBasla(chat, i < 0 ? istek : istek.slice(i));
  }
  if (j.type !== 'PLANNER_RESPONSE') return;
  const metin = String(j.content ?? '').trim();
  if (!j.tool_calls?.length) return hookBitti(chat, { metin });
  if (metin) tDurum(chat, `💬 ${tekSatir(metin, 300)}`);
  for (const t of j.tool_calls) {   // argümanlar JSON metni olarak gelir: "\"C:\\\\…\""
    const a = Object.fromEntries(Object.entries(t.args ?? {}).map(([k, v]) => { try { return [k, JSON.parse(v)]; } catch { return [k, v]; } }));
    const ozet = a.CommandLine ?? a.AbsolutePath ?? a.TargetFile ?? a.Url ?? a.Query ?? a.toolSummary ?? '';
    tDurum(chat, `⚙️ ${t.name}${ozet ? `: ${tekSatir(String(ozet).split('\n')[0], 120)}` : ''}`);
  }
}

// Telegram'dan gelen mesaj → terminal (kapalıysa açılır, hazır olunca yazılır)
async function terminaleGonder(chat, prompt, hop = 0) {
  const cs = chatState(chat), T = term(chat);
  if (T.soru && bekleyenler.has(T.soru)) return soruCevap(T.soru, prompt);   // açık soru varsa yazılan cevaptır
  T.sonPrompt = prompt; T.hop = hop;
  const metin = `[Telegram · ${ALLOWED.get(chat)}] ${prompt}`;
  if (cs.terminal?.guven && terminalAcik(cs)) {   // codex güven ekranı açık: onaydan sonra yazılır
    T.bekleyen.push(metin);
    if (agyMu(cs)) return;   // agy'de onay kendiliğinden (agyOtoGuven), sonra yazılır
    return sendKb(chat, '🔐 Önce klasör güven sorusunu cevapla; mesajın sonra yazılacak.', [[btn('✅ Klasöre güven', 'tg:guven'), btn('✖️ Kapat', 'tg:kapat')]], true);
  }
  if (terminalAcik(cs) && cs.terminal.cwd === cs.cwd && (!cs.terminal.llm || cs.terminal.llm === (cs.llm || VLLM))) {
    if (await terminaleYaz(chat, yapistirKip(cs), agyMetin(chat, metin))) {
      if (!T.mesgul) teslimKontrol(chat);
      return;
    }
  }
  // T.aciliyor: eski terminal kapatılırken gelen ikinci mesaj ikinci bir sekme açmasın (iki sekme → hiçbiri bağlanmıyordu)
  const aciliyor = T.aciliyor || (cs.terminal && !cs.terminal.pid && Date.now() - (cs.terminal.acilis || 0) < 90000);
  if (aciliyor) return T.bekleyen.push(metin);
  if (cs.terminal) {   // başka klasörde ya da ölü (kapatma bekleyenleri siler; bu arada gelenler korunur)
    T.aciliyor = true;
    try { await terminalKapat(chat); } finally { T.aciliyor = false; }
    T.bekleyen.unshift(metin);
  } else T.bekleyen.push(metin);
  terminalAc(chat);
}

// Boştaki claude'a yapıştırılan mesaj birkaç saniyede UserPromptSubmit'e düşmeli. Düşmezse ekranda bir onay/seçim penceresi
// mesajı yutmuş olabilir: kullanıcıya ekran görüntüsü ve tuş butonları sun.
function teslimKontrol(chat, ms = 10000) {
  const T = term(chat);
  clearTimeout(T.teslimTimer);
  T.teslimTimer = setTimeout(() => {
    if (T.mesgul) return;
    sendKb(chat, '⚠️ Mesajın terminalde gönderilmemiş görünüyor. Ekranda bir onay ya da seçim penceresi açık olabilir.',
      [[btn('📸 Ekran', 'tg:ekran'), btn('🔁 Tekrar yaz', 'tg:tekrar')], [btn('↩️ Enter', 'tg:enter'), btn('⎋ Esc', 'tg:esc')]]);
  }, ms);
}
async function ekranGonder(chat) {   // terminal penceresinin görüntüsü (pencere öne alınmaz; simge durumundaysa boş çıkabilir)
  const ad = `ekran-${BOT_ID || 'ana'}-${chat}.png`;
  const ok = await new Promise((r) => execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(TERM_DIR, 'ekran.ps1'),
    '-Baslik', sekmeBasligi(chat), '-Cikti', path.join(CALISMA, ad)], { windowsHide: true }, (e) => r(!e)));
  return ok ? sendFile(chat, CALISMA, ad) : send(chat, '⚠️ Terminal penceresi bulunamadı.');
}

function terminalDur(chat) {
  const T = term(chat), cs = chatState(chat);
  if (!T.mesgul || !terminalAcik(cs)) return false;
  soruIptal(chat);
  terminaleYaz(chat, 'tus', ['esc']);
  turBitir(chat, '⏹ durduruldu');
  return true;
}
const durdur = (chat) => stopRun(chat) || terminalDur(chat);
const EKRANLI_KOMUTLAR = new Set(['config', 'settings', 'status', 'usage', 'stats', 'permissions', 'allowed-tools', 'hooks', 'agents', 'mcp',
  'plugin', 'plugins', 'resume', 'continue', 'rewind', 'checkpoint', 'memory', 'theme', 'login', 'logout', 'doctor', 'ide', 'terminal-setup',
  'vim', 'export', 'add-dir', 'output-style', 'statusline', 'privacy-settings', 'release-notes', 'bug', 'feedback', 'upgrade', 'help',
  'install-github-app', 'approvals', 'personality', 'experimental', 'skills', 'apps', 'collab', 'agent', 'new', 'tasks', 'bashes', 'keybindings', 'sandbox', 'exit', 'quit', 'model', 'effort', 'fast', 'rename', 'branch', 'fork']);

// ---- özet modu: mesaja tepki (👀 → 👍), araç satırları yerine uzun işlerde tek bir canlı durum mesajı
// Telegram'ın tepki listesinde ✅ yok; "tamam" için 👍. cs.tepki bot yeniden başlasa da kalır, yoksa 👀 sonsuza dek takılı kalırdı.
const TEPKI_OKUNDU = '👀';
const tepkiEmoji = (durum) => durum.startsWith('✅') ? '👍' : durum.startsWith('⚠️') ? '👎' : '🤷';
const DURUM_ILK_MS = 20000, DURUM_ARA_MS = 15000, KUYRUK_BEKLE_MS = 4000;
const tepkiKoy = (chat, mid, emoji) => tg('setMessageReaction', { chat_id: chat, message_id: mid, reaction: [{ type: 'emoji', emoji }] });
function tepkiOkundu(chat, mid) {
  const cs = chatState(chat);
  cs.tepki ??= { tur: [], bekleyen: [] };
  cs.tepki.bekleyen.push(mid); save();
  tepkiKoy(chat, mid, TEPKI_OKUNDU);
}
function tepkiBitir(chat, durum, liste = null) {   // liste yoksa yalnız bu turun mesajları; verilirse bekleyenlerden yalnız bunlar
  const t = chatState(chat).tepki;
  if (!t) return;
  const l = t.tur.splice(0);
  if (liste) { l.push(...t.bekleyen.filter((m) => liste.includes(m))); t.bekleyen = t.bekleyen.filter((m) => !liste.includes(m)); }
  if (!l.length) return;
  save();
  // kuyruğa: 👍 yanıt gönderildikten sonra görünsün. Liste yukarıda alındı, yanıt gönderilirken başlayan yeni turun mesajları karışmaz.
  term(chat).q(() => { for (const m of l) tepkiKoy(chat, m, tepkiEmoji(durum)); });
}
function durumMetni(chat) {
  const T = term(chat), sn = Math.round((Date.now() - T.started) / 1000);
  return `⏳ Çalışıyor · ${sn < 60 ? `${sn} sn` : `${Math.round(sn / 60)} dk`}${T.adim ? ` · ${T.adim} adım` : ''}\n${T.basYer}${T.sonAdim ? `\n${T.sonAdim}` : ''}`;
}
function durumBaslat(chat) {   // kısa işte hiç mesaj yok; uzarsa tek mesaj açılıp yerinde güncellenir, iş bitince silinir
  const T = term(chat), cs = chatState(chat);
  T.adim = 0; T.sonAdim = '';
  const guncelle = () => T.q(async () => {
    if (!T.mesgul) return;
    const text = durumMetni(chat), rows = [[btn('⏹ Dur', 'stop')]];
    if (!T.durumMsg) { T.durumMsg = (await sendKb(chat, text, rows, true)).result?.message_id; cs.durumMsg = T.durumMsg; save(); }
    else if (text !== T.durumYazi) await tg('editMessageText', { chat_id: chat, message_id: T.durumMsg, text, reply_markup: kb(rows) });
    T.durumYazi = text;
  });
  clearTimeout(T.durumTimer);
  T.durumTimer = setTimeout(() => { guncelle(); T.durumTimer = setInterval(guncelle, DURUM_ARA_MS); }, DURUM_ILK_MS);
}
function durumKapat(chat) {
  const T = term(chat), cs = chatState(chat);
  clearTimeout(T.durumTimer);
  T.q(async () => {
    if (!T.durumMsg) return;
    await tg('deleteMessage', { chat_id: chat, message_id: T.durumMsg });
    T.durumMsg = null; cs.durumMsg = null; save();
  });
}

// ---- tur takibi: "yazıyor…", durum mesajı için son adım
function tDurum(chat, line) {
  const T = term(chat);
  T.adim = (T.adim || 0) + 1; T.sonAdim = line;
}
function turBasla(chat, prompt) {
  const T = term(chat), cs = chatState(chat);
  if (T.mesgul) return;
  T.mesgul = true; T.started = Date.now();
  panelPlanla();
  log('tur başladı', ALLOWED.get(chat));   // izleyici (izleyici.mjs) takılı turu bu satırlardan görür
  const t = cs.tepki ??= { tur: [], bekleyen: [] };
  // bu turun okuduğu mesajlar: başlarken bekleyen ne varsa. Arka plan işi bildirimi ya da terminalden yazılan tur Telegram mesajını okumaz, 👀'ü almaz.
  if (prompt.includes('[Telegram · ')) { t.tur.push(...t.bekleyen.splice(0)); save(); }
  T.tepkiBekle = false;
  T.basYer = `${kisaYol(cs.terminal?.cwd ?? cs.cwd)} · ${cs.terminal?.llm || cs.llm || VLLM}`;
  durumBaslat(chat);
  clearInterval(T.typing);
  T.typing = setInterval(() => {   // olay gelmeyen uzun sessizlikte (ör. terminalde Esc) "yazıyor…" kendiliğinden biter
    if (Date.now() - (T.sonOlay || 0) > 10 * 60000) return turBitir(chat, '⏸ sessiz');
    tg('sendChatAction', { chat_id: chat, action: 'typing' });
  }, 4500);
  tg('sendChatAction', { chat_id: chat, action: 'typing' });
}
function turBitir(chat, durum = '✅ bitti') {
  const T = term(chat), t = chatState(chat).tepki;
  // ⏸ sessiz: iş sürüyor olabilir, 👀 kalır (Stop gelince değişir). Bu blok T.mesgul'den önce: bot yeniden başladıysa mesgul bilgisi yoktur, tepki yine kapanmalı.
  if (!durum.startsWith('⏸') && !T.tepkiBekle) {
    tepkiBitir(chat, durum, durum.startsWith('⏹') ? [...(t?.bekleyen ?? [])] : null);
    // tur sürerken gelenler: claude ya turun içinde okudu ya da hemen yeni tur açacak (o zaman turBasla bekleyenden alır).
    // Yeni tur açılmazsa turun içinde okunmuştur. Bu andan sonra gelen mesajlar listede değil, yanlışlıkla kapanmazlar.
    const once = durum.startsWith('✅') || durum.startsWith('⚠️') ? [...(t?.bekleyen ?? [])] : [];
    if (once.length) setTimeout(() => { if (!T.tepkiBekle) tepkiBitir(chat, durum, once); }, KUYRUK_BEKLE_MS);
  }
  if (!T.mesgul) return;
  T.mesgul = false;
  panelPlanla();
  log('tur bitti', ALLOWED.get(chat), durum);
  clearInterval(T.typing);
  durumKapat(chat);
}

async function hookBasla(chat, j) {   // SessionStart: terminal kendini tanıtır (açılış, /clear, /resume)
  const cs = chatState(chat), T = term(chat);
  // terminaldeki claude'un kendi çalıştırdığı iç içe claude'lar da TG_KOPRU'yu miras alır: yalnız sekmenin claude'u kabul edilir
  const ataMi = (m, pid) => { let p = Number(j.ppid); for (let i = 0; i < 3 && p; i++) { if (p === pid) return true; p = m.get(p)?.ppid; } return false; };
  const { kabuk, pid, hepsi } = await terminalBul(chat, (x, m) => x.pid && surecTuru(x) === 'claude' && ataMi(m, x.pid), false);
  if (!pid) return {};
  eskiSekmeleriKapat(chat, hepsi, kabuk);   // bu sohbette artık tek sekme bu
  const cwd = cs.terminal?.cwd ?? j.cwd ?? cs.cwd;
  cs.terminal = { ...(cs.terminal ?? {}), pid, kabuk, cwd, session: j.session_id };
  cs.sessions[cwd] = { id: j.session_id, lastAt: Date.now(), llm: cs.llm };
  save();
  clearTimeout(T.acilisTimer);
  log('terminal bağlandı', ALLOWED.get(chat), kisaYol(cwd), j.source, j.session_id, 'pid', pid);
  if (T.bekleyen.length) {
    const b = T.bekleyen.splice(0);
    setTimeout(() => { b.forEach((x) => terminaleYaz(chat, 'yapistir', x)); teslimKontrol(chat, 20000); }, 1500);   // claude giriş kutusu hazır olsun
  }
  return { baglam: system(ALLOWED.get(chat), cwd, true) + (yonetici(chat) ? '' : BOT_YASAK_METIN) };
}

function hookBitti(chat, j) {   // Stop: son yanıt Telegram'a; [[proje: …]] varsa o klasörde terminal açılıp mesaj iletilir
  const T = term(chat), cs = chatState(chat), cwd = cs.terminal?.cwd ?? cs.cwd;
  if (cs.sessions[cwd]) { cs.sessions[cwd].lastAt = Date.now(); save(); }
  soruIptal(chat);   // tur bitti: hâlâ açık soru/izin butonları bayat kalmasın (terminalde cevaplanmış olabilir)
  const metin = String(j.metin ?? '').trim();
  const sonPrompt = T.sonPrompt, hop = T.hop || 0;
  // [[proje: …]]: iş başka klasördeki terminale devrediliyor, henüz bitmedi. 👀 kalır; devir olmazsa aşağıda kapanır.
  if (cs.tepki && /\[\[\s*proje\s*:/i.test(metin)) { cs.tepki.bekleyen.push(...cs.tepki.tur.splice(0)); T.tepkiBekle = true; save(); }
  const projeyeDevret = async () => {
    const proje = metin ? await yanitGonder(chat, cwd, metin) : null;
    if (!proje) return false;
    const hedef = projeBul(proje);
    if (hedef === undefined) { await send(chat, `⚠️ Proje bulunamadı: ${proje}`); return false; }
    const yeni = hedef ? path.join(PPS, hedef) : PPS;
    if (yeni === cwd || hop >= 1 || !sonPrompt) return false;
    await terminalKapat(chat);
    cs.cwd = yeni; save();
    await send(chat, `📂 ${kisaYol(yeni)} klasörüne geçildi, mesaj oradaki terminale iletiliyor.`, true);
    terminaleGonder(chat, sonPrompt, hop + 1);
    return true;
  };
  T.q(async () => {
    if (await projeyeDevret() || !T.tepkiBekle) return;
    T.tepkiBekle = false;
    tepkiBitir(chat, '✅ bitti', [...cs.tepki.bekleyen]);
  });
  turBitir(chat);
}

const HATA_IPUCU = {
  authentication_failed: (l) => `${l} hesabının girişi düşmüş. Bilgisayarda o terminalde /login yap ya da /llm ile başka hesaba geç.`,
  oauth_org_not_allowed: (l) => `${l} hesabının kuruluşu buna izin vermiyor. /llm ile başka hesaba geç.`,
  billing_error: (l) => `${l} hesabında ödeme/kredi sorunu var. /llm ile başka hesaba geç.`,
  account_on_hold: (l) => `${l} hesabı askıya alınmış. /llm ile başka hesaba geç.`,
  rate_limit: (l) => `${l} hesabının kullanım limiti doldu. Biraz bekle ya da /llm ile başka hesaba geç.`,
  overloaded: () => 'Claude sunucuları şu an yoğun. Biraz sonra tekrar yaz.',
  server_error: () => 'Claude sunucusunda hata oldu. Tekrar yaz.',
};
function hookHata(chat, j) {   // StopFailure: tur API hatasıyla bitti; Stop gelmeyeceği için tur burada kapanır
  const cs = chatState(chat), T = term(chat), hata = String(j.hata || 'unknown');
  const l = cs.terminal?.llm || cs.llm || VLLM;
  log('tur hatası', ALLOWED.get(chat), l, hata);
  soruIptal(chat);
  const metin = tekSatir(String(j.metin ?? '').trim(), 300);
  const ipucu = HATA_IPUCU[hata]?.(l) ?? 'Tekrar dene; sürerse /ekran ile terminale bak.';
  T.q(() => send(chat, `⚠️ ${metin || hata}\n${ipucu}`, true));
  turBitir(chat, `⚠️ hata (${hata})`);
}

// ---- soru (AskUserQuestion) ve izin istekleri: hook köprüde bekler, cevap butonla ya da yazıyla gelir
const bekleyenler = new Map();   // id → { chat, tip: 'soru'|'izin', questions, i, answers, secili, mid, sonuc, res }
let bSayac = 0;
const bId = () => `${(++bSayac).toString(36)}${Date.now().toString(36).slice(-4)}`;
const jsonYanit = (res, o) => { if (res.writableEnded) return; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
function sonuclandir(id, sonuc) {
  const b = bekleyenler.get(id);
  if (!b || b.sonuc) return;
  b.sonuc = sonuc;
  log(`${b.tip} kapandı`, id, Object.keys(sonuc)[0]);
  const T = term(b.chat);
  if (T.soru === id) T.soru = null;
  if (b.res) { jsonYanit(b.res, sonuc); bekleyenler.delete(id); }
}
function soruIptal(chat) {   // açık soru/izinleri bırak: claude onları terminalde gösterir
  for (const [id, b] of bekleyenler) {
    if (b.chat !== chat || b.sonuc) continue;
    sonuclandir(id, { gec: true });
    if (b.mid) tg('editMessageReplyMarkup', { chat_id: chat, message_id: b.mid, reply_markup: kb([]) });
  }
}
function soruEkrani(b, id) {
  const q = b.questions[b.i] ?? {}, opts = q.options ?? [];
  const n = b.questions.length > 1 ? ` (${b.i + 1}/${b.questions.length})` : '';
  const text = `❓ ${q.header ? `${q.header}${n}: ` : n ? `Soru${n}: ` : ''}${q.question}\n\n` +
    opts.map((o, k) => `${k + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n') +
    `\n\n${q.multiSelect ? 'İstediklerini işaretle, sonra Tamam' : 'Birini seç'} ya da yazarak cevapla.`;
  const rows = opts.map((o, k) => [btn(`${q.multiSelect ? (b.secili.has(k) ? '☑️ ' : '⬜ ') : ''}${tekSatir(o.label, 60)}`, `${q.multiSelect ? 'sm' : 'sq'}:${id}:${k}`)]);
  if (q.multiSelect) rows.push([btn('✅ Tamam', `sk:${id}`)]);
  rows.push([btn('🖥 Terminalde cevaplarım', `sg:${id}`)]);
  return { text, rows };
}
async function soruSor(id) {
  const b = bekleyenler.get(id);
  b.secili = new Set();
  const e = soruEkrani(b, id);
  const j = await sendKb(b.chat, e.text, e.rows);
  b.mid = j.result?.message_id;
}
async function soruCevap(id, cevap) {   // cevap: seçilen etiket(ler) ya da yazılan metin
  const b = bekleyenler.get(id);
  if (!b || b.sonuc || b.tip !== 'soru') return;
  const q = b.questions[b.i];
  b.answers[q.question] = cevap;
  if (b.mid) await tg('editMessageText', { chat_id: b.chat, message_id: b.mid, text: `❓ ${q.question}\n✅ ${cevap}` });
  b.i++;
  if (b.i < b.questions.length) return soruSor(id);
  sonuclandir(id, { answers: b.answers });
}
const girdiOzeti = (i) => tekSatir(i.command || i.file_path || i.url || i.pattern || i.description || JSON.stringify(i), 300);

// ---- köprü: hook.mjs buraya POST eder (x-kopru anahtarı terminal/calisma/kopru-<port>.json'da)
async function kopruIsle(url, chat, j, res) {
  const cs = chatState(chat), T = term(chat);
  if (url === '/hook/basla') return hookBasla(chat, j);
  if (url === '/hook/cevap') {   // uzun yoklama: sonuç yoksa 25 sn bekle
    const b = bekleyenler.get(j.id);
    if (!b) return { gec: true };
    if (b.sonuc) { bekleyenler.delete(j.id); return b.sonuc; }
    b.res = res;
    setTimeout(() => { if (b.res === res) { b.res = null; jsonYanit(res, { bekle: true }); } }, 25000);
    return undefined;
  }
  if (!cs.terminal?.session || cs.terminal.session !== j.session_id) return {};   // başka (iç içe) claude
  T.sonOlay = Date.now();
  switch (url) {
    case '/hook/basladi': {
      const p = String(j.prompt ?? '');
      clearTimeout(T.teslimTimer);
      // <task-notification>: arka plan işi bitti bildirimi, kullanıcının yazdığı bir şey değil
      if (!p.startsWith('[Telegram · ') && !p.trimStart().startsWith('<task-notification')) T.q(() => send(chat, `🖥 Terminalden: ${tekSatir(p, 300)}`, true));
      turBasla(chat, p);
      return {};
    }
    case '/hook/arac': if (j.tool_name) tDurum(chat, toolLine({ name: j.tool_name, input: j.tool_input ?? {} })); return {};
    case '/hook/bitti': hookBitti(chat, j); return {};
    case '/hook/hata': hookHata(chat, j); return {};
    case '/hook/soru': {
      if (!Array.isArray(j.questions) || !j.questions.length) return {};
      const id = bId();
      bekleyenler.set(id, { chat, tip: 'soru', questions: j.questions, i: 0, answers: {}, secili: new Set() });
      log('soru açık', id, ALLOWED.get(chat));
      T.soru = id;
      await soruSor(id);
      return { id };
    }
    case '/hook/izin': {
      const id = bId();
      bekleyenler.set(id, { chat, tip: 'izin' });
      log('izin açık', id, ALLOWED.get(chat), j.tool_name);
      const r = await sendKb(chat, `🔐 İzin istiyor: ${j.tool_name}\n${girdiOzeti(j.tool_input ?? {})}`,
        [[btn('✅ İzin ver', `iz:${id}:a`), btn('❌ Reddet', `iz:${id}:d`)], [btn('🖥 Terminalde', `sg:${id}`)]]);
      bekleyenler.get(id).mid = r.result?.message_id;
      return { id };
    }
  }
  return {};
}
function kopruBaslat() {
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > 5e6) req.destroy(); });
    req.on('end', async () => {
      try {
        if (req.method !== 'POST' || req.headers['x-kopru'] !== state.kopruAnahtar) { res.writeHead(403); return res.end(); }
        const j = JSON.parse(b || '{}'), chat = Number(j.chat);
        if (!yetkili(chat)) return jsonYanit(res, {});
        const r = await kopruIsle(req.url, chat, j, res);
        if (r !== undefined) jsonYanit(res, r);
      } catch (e) { log('köprü', e.message); jsonYanit(res, {}); }
    });
  });
  srv.requestTimeout = 0;
  srv.on('error', (e) => log('köprü açılamadı', KOPRU_PORT, e.message));
  srv.listen(KOPRU_PORT, '127.0.0.1', () => log('köprü dinliyor', KOPRU_PORT));
}

async function terminalIslem(chat, islem) {   // tg:guven · tg:yeniden · tg:kapat · tg:ekran · tg:enter · tg:esc · tg:tekrar
  const T = term(chat);
  if (islem === 'ekran') return ekranGonder(chat);
  if (islem === 'enter' || islem === 'esc') {
    const ok = await terminaleYaz(chat, 'tus', [islem]);
    if (ok) teslimKontrol(chat);
    return send(chat, ok ? `${islem === 'enter' ? '↩️ Enter' : '⎋ Esc'} gönderildi.` : '⚠️ Terminal kapalı.', true);
  }
  if (islem === 'tekrar') return T.sonPrompt ? terminaleGonder(chat, T.sonPrompt, T.hop || 0) : send(chat, 'Tekrar yazılacak mesaj yok.');
  if (islem === 'kapat') {
    const kapandi = await terminalKapat(chat);
    tepkiBitir(chat, '✖️ terminal kapatıldı', [...(chatState(chat).tepki?.bekleyen ?? [])]);   // yazılmayı bekleyen mesajlar silindi, 👀'leri kalmasın
    return send(chat, kapandi ? '✖️ Terminal kapatıldı. Yazınca yeniden açılır.' : 'Açık terminal yok.');
  }
  if (islem === 'yeniden') {
    const b = T.bekleyen.splice(0);
    await terminalKapat(chat);
    T.bekleyen.push(...b);
    terminalAc(chat);
    return send(chat, '🔁 Terminal yeniden açılıyor.', true);
  }
  if (islem === 'guven' && chatState(chat).terminal?.guven) {   // codex: "1. Trust and continue" seçili gelir → Enter
    const cs = chatState(chat);
    if (!await terminaleYaz(chat, 'tus', ['enter'])) return send(chat, '⚠️ Terminal bulunamadı. 🔁 Yeniden aç dene.');
    delete cs.terminal.guven; save();
    setTimeout(() => codexBekleyenler(chat), 4000);
    return send(chat, '✅ Klasöre güvenildi; mesajın yazılıyor.', true);
  }
  if (islem === 'guven') {   // claude'un güven ekranı: "No, exit" seçili gelir, ikinci seçenek "Yes, I trust this folder" → ↓ Enter
    const cs = chatState(chat);
    if (cs.terminal?.pid) return send(chat, '✅ Terminal zaten hazır.', true);   // bağlanmış claude'a ↓ Enter yazılmasın
    let pid = null;
    for (let i = 0; i < 20 && !pid && cs.terminal && !cs.terminal.pid; i++) {   // butona erken basıldıysa claude'un açılmasını bekle
      ({ pid } = await terminalBul(chat, null, false));
      if (!pid) await sleep(500); else if (i) await sleep(1500);   // yeni açıldıysa ekran çizilsin
    }
    if (cs.terminal?.pid) return send(chat, '✅ Terminal zaten hazır.', true);
    if (!pid) return send(chat, '⚠️ Terminal bulunamadı. 🔁 Yeniden aç dene.');
    await yazPid(chat, pid, 'tus', ['asagi', 'enter']);
    return send(chat, '✅ Onay gönderildi; terminal hazır olunca mesajın yazılacak.', true);
  }
}

// ---------------------------------------------------------------- mesajlar
const DUR = /^(dur|durdur|stop|kes|iptal)\b/i;
const YARDIM = `Bu bilgisayardaki Claude'a bağlısın. Yazdığın her şeyi o yapar; projeler önce pps altında aranır.
Claude masaüstünde sana ait bir terminal sekmesinde sürekli açık durur; mesajların oraya yazılır, soruları butonla gelir.
Komutlar alttaki "/" menüsünde; çoğu butonla çalışır.

/proje — proje seç (butonlar; /proje <ad> da olur)
/usage — kota + Status (claude hesapları, codex, agy; /usage 3, /usage codex, /usage agy2)
/dur (ya da "dur") — çalışan işi kes
/yeni — bu klasör için yeni oturum
/resume — bu klasörün eski oturumlarını listele, birinden devam et
/ekran — terminalin ekran görüntüsü
/panel — üste sabitlenen canlı kontrol paneli (proje, AI, durum + renkli butonlar)
/zaman — kurulu zamanlayıcılar (AI'ya "yarın 9'da kontrol et" de, o kurar; butonla iptal)
İş sürerken yazdığın mesaj o işe eklenir; ayrı iş için mesajda "paralel" geçsin.
/kapat — masaüstündeki terminali kapat (yazınca yeniden açılır)
/llm — yapay zekâyı seç (claude2, claude, claude3, codex, agyy)
/model — seçili AI'nın modeli ve eforu (butonlar; /model opus da olur)
/efor — düşünme eforu (low … max; /efor high)`;
const YONETICI = `/kisiler — kim var, kim çalışıyor (butonla kes/aç/durdur)
/kes <ad> — erişimini kapat (çalışan işi de durur)
/ac <ad> — erişimini aç
/durdur <ad> — yalnız çalışan işini durdur`;
const LLMLER = [...CLAUDE_HESAPLARI, 'codex', 'agyy', ...WSL_PROFILLER.map((n) => `agyy${n}`)];
const MODELLER = ['opus', 'sonnet', 'haiku', 'fable'];
const MESGUL = 'Önce "dur" de ya da işin bitmesini bekle.';
const dkOf = (R) => Math.round((Date.now() - R.started) / 60000);

// ---- ortak işlemler: komut da buton da bunları çağırır; dönen metin kullanıcıya gider
function projeyeGec(chat, ad) {
  const cs = chatState(chat);
  if (mesgulMu(chat)) return MESGUL;
  const p = projeBul(ad);
  if (p === undefined) return `⚠️ ${ad} yok. /proje ile listeye bak.`;
  cs.cwd = p ? path.join(PPS, p) : PPS; save();
  // terminal modu: eski klasörün terminali kapanır, yenisi hemen açılır (cmd → cd → claude)
  const terminal = terminalMi(cs) && cs.terminal?.cwd !== cs.cwd;
  if (terminal) terminalKapat(chat).then(() => terminalAc(chat));
  return `📂 ${kisaYol(cs.cwd)}${ozelAgent(cs.cwd) ? ` · agent ${ozelAgent(cs.cwd)}` : ''}${cs.sessions[cs.cwd]?.id ? ' (önceki oturum sürüyor)' : ' (yeni oturum açılacak)'}${terminal ? '\n🖥 Terminal açılıyor.' : ''}`;
}
function yeniOturum(chat) {
  const cs = chatState(chat);
  if (mesgulMu(chat)) return MESGUL;
  // codex'te /new yazılmaz: açılan komut listesinde Enter git deposunda worktree'li yeni sohbet açtı. Terminal kapanır, sonraki mesaj temiz açar.
  if ((codexMu(cs) || agyMu(cs)) && cs.terminal) terminalKapat(chat);   // agy: aynı yol (terminalde /clear denenmedi)
  else if (terminalMi(cs) && terminalAcik(cs) && cs.terminal.cwd === cs.cwd && (!cs.terminal.llm || cs.terminal.llm === (cs.llm || VLLM))) {   // terminalde /clear: aynı sekmede yeni oturum
    terminaleYaz(chat, 'komut', '/clear');
    return `🆕 ${kisaYol(cs.cwd)}: terminalde /clear yazıldı, yeni oturum başladı.${cs.sessions[cs.cwd]?.id ? `\nÖnceki: /resume ${cs.sessions[cs.cwd].id}` : ''}`;
  }
  const eski = cs.sessions[cs.cwd]?.id;
  cs.sessions[cs.cwd] = { id: null, lastAt: 0, llm: cs.llm }; save();
  return `🆕 ${kisaYol(cs.cwd)}: sonraki mesaj yeni oturum açar.${eski ? `\nÖnceki: /resume ${eski}` : ''}`;
}
function llmSec(chat, arg) {
  const cs = chatState(chat);
  if (mesgulMu(chat)) return MESGUL;
  const l = hesapAdi(arg);
  if (!LLMLER.includes(l)) return `Desteklenmeyen AI: ${arg}. ${LLMLER.join(', ')} kullan.`;
  const eski = cs.llm || VLLM;
  cs.llm = l; save();
  if (l !== eski && cs.terminal) terminalKapat(chat);   // terminal eski hesapla açıldı; sonraki mesajda yenisi açılır
  const hb = CLAUDE_HESAPLARI.includes(l) && hesapBilgi(l);
  return `🤖 Yapay zekâ: ${l}${hb ? (hb.giris ? ` · ${hb.eposta ?? '?'}` : '\n⚠️ Bu hesapta giriş yok; /usage ile bak.') : ''}`;
}
// npm global klasörü node sürümünden ayrı olabilir (~/.npmrc prefix). Bulunamazsa PATH'teki codex çalışır; o masaüstü uygulamasının eski sürümü olabilir.
function codexJsBul() {
  if (process.env.CODEX_JS) return process.env.CODEX_JS;
  let prefix = '';
  try { prefix = fs.readFileSync(path.join(HOME, '.npmrc'), 'utf8').match(/^\s*prefix\s*=\s*(.+?)\s*$/m)?.[1] ?? ''; } catch {}
  const nodeKok = path.dirname(process.execPath);
  const adaylar = [nodeKok, prefix, process.env.APPDATA && path.join(process.env.APPDATA, 'npm')].filter(Boolean)
    .map((k) => path.join(k, ...(WIN ? [] : k === nodeKok ? ['..', 'lib'] : ['lib']), 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  return adaylar.find((a) => fs.existsSync(a)) ?? adaylar[0];
}
// ---- model + efor: seçili AI'ya göre (claude hesapları: cs.model/cs.efor · codex: cs.cxModel/cs.cxEfor). /llm seçince bu ekran açılır.
const CLAUDE_EFOR = ['low', 'medium', 'high', 'xhigh', 'max'];
// Liste botun çalıştırdığı codex'in `debug models` çıktısından (10 dk saklanır). models_cache.json'u PC'deki eski codex'ler
// (masaüstü uygulaması) da yazıyor, eski sürüme yeni modeller (ör. astra) gelmiyor; o yüzden önbellek yalnız yedek.
let cxModelSakla = { t: 0, liste: [] };
function codexModelleri() {
  const ayikla = (j) => (j.models ?? []).filter((m) => m.visibility !== 'hide').map((m) => ({ ad: m.slug, efor: (m.supported_reasoning_levels ?? []).map((x) => x.effort ?? x) }));
  if (Date.now() - cxModelSakla.t < 600_000 && cxModelSakla.liste.length) return cxModelSakla.liste;
  try {
    const js = codexJsBul(), ozel = process.env.CODEX_BIN;
    const out = ozel || !fs.existsSync(js) ? execFileSync(ozel || 'codex', ['debug', 'models'], { encoding: 'utf8', timeout: 10_000, windowsHide: true, shell: WIN && !ozel })
      : execFileSync(process.execPath, [js, 'debug', 'models'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    const liste = ayikla(JSON.parse(out));
    if (liste.length) { cxModelSakla = { t: Date.now(), liste }; return liste; }
  } catch {}
  try { return ayikla(JSON.parse(fs.readFileSync(path.join(path.dirname(CODEX_OTURUM), 'models_cache.json'), 'utf8'))); } catch { return []; }
}
function codexVarsayilan() {   // ~/.codex/config.toml'daki model ve efor (gösterim için)
  let t = ''; try { t = fs.readFileSync(path.join(path.dirname(CODEX_OTURUM), 'config.toml'), 'utf8'); } catch {}
  const al = (k) => t.match(new RegExp(`^\\s*${k}\\s*=\\s*"([^"]+)"`, 'm'))?.[1];
  return { model: al('model'), efor: al('model_reasoning_effort') };
}
// claude'un bildiği model kimlikleri hesabın .claude.json'undaki additionalModelCostsCache'ten gelir; yeni Opus çıkınca liste kendiliğinden büyür
function claudeOpuslari(hesap) {
  let ids = [];
  try { ids = Object.keys(JSON.parse(fs.readFileSync(hesap === 'claude' ? path.join(HOME, '.claude.json') : path.join(ayarKlasoru(hesap), '.claude.json'), 'utf8')).additionalModelCostsCache ?? {}); } catch {}
  const surum = (id) => (id.match(/^claude-opus-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/) ?? []).slice(1).map((x) => Number(x ?? 0));
  return ids.filter((id) => surum(id).length).sort((a, b) => { const [x1, x2] = surum(a), [y1, y2] = surum(b); return y1 - x1 || y2 - x2; });
}
const modelEtiket = (m) => { const r = m?.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/); return r ? `${r[1]} ${r[2]}${r[3] ? `.${r[3]}` : ''}` : m; };
const ayarAile = (cs) => (claudeMu(cs.llm) ? 'claude' : codexMu(cs) ? 'codex' : null);
function ayarEkrani(chat) {
  const cs = chatState(chat), aile = ayarAile(cs), l = cs.llm || VLLM;
  if (!aile) return null;
  const ok = (a, b) => (a === b ? '✅ ' : '');
  let modeller, eforlar, model, efor, vm = '', ve = '';
  if (aile === 'claude') { modeller = [...MODELLER, ...claudeOpuslari(l)]; eforlar = CLAUDE_EFOR; model = cs.model; efor = cs.efor; }
  else {
    const cm = codexModelleri(), v = codexVarsayilan();
    model = cs.cxModel; efor = cs.cxEfor; vm = v.model ? ` (${v.model})` : ''; ve = v.efor ? ` (${v.efor})` : '';
    modeller = cm.map((m) => m.ad);
    eforlar = cm.find((m) => m.ad === (model || v.model))?.efor ?? ['low', 'medium', 'high', 'xhigh'];
  }
  const text = `🤖 AI: ${l}\n🧠 Model: ${model ? modelEtiket(model) : `varsayılan${vm}`}\n💭 Efor: ${efor || `varsayılan${ve}`}\n\nSeç; değişince terminal aynı oturumla yeniden açılır.`;
  const rows = [
    ...satirla([...modeller.map((m) => btn(`${ok(m, model)}${modelEtiket(m)}`, `am:${m}`)), btn(`${model ? '' : '✅ '}varsayılan`, 'am:')], aile === 'codex' ? 2 : 3),
    [btn('— 💭 efor —', 'ak:')],
    ...satirla([...eforlar.map((e) => btn(`${ok(e, efor)}${e}`, `ae:${e}`)), btn(`${efor ? '' : '✅ '}varsayılan`, 'ae:')], 3),
    [btn('✔️ Tamam', 'ak:son'), btn('🤖 AI değiştir', 'menu:llm')],
  ];
  return { text, rows };
}
function ayarYenidenAc(chat) {   // art arda basımlarda tek yeniden açılış (2,5 sn sonra)
  const T = term(chat), cs = chatState(chat);
  clearTimeout(T.ayarTimer);
  T.ayarTimer = setTimeout(() => {
    if (!terminalMi(cs) || !cs.terminal || T.mesgul) return;   // kapalıysa sonraki açılış yeni ayarla açılır
    terminalKapat(chat).then(() => terminalAc(chat));
  }, 2500);
}
function ayarSec(chat, tur, deger) {   // tur: model · efor; deger '' = varsayılan. Hata metni ya da null döner
  const cs = chatState(chat), aile = ayarAile(cs);
  if (mesgulMu(chat)) return MESGUL;
  if (!aile) return `${cs.llm} için model/efor ayarı yok.`;
  const d = String(deger ?? '').toLowerCase().trim();
  const anahtar = aile === 'claude' ? (tur === 'model' ? 'model' : 'efor') : (tur === 'model' ? 'cxModel' : 'cxEfor');
  if (d) {
    if (tur === 'efor') {
      const izin = aile === 'claude' ? CLAUDE_EFOR : (codexModelleri().find((m) => m.ad === (cs.cxModel || codexVarsayilan().model))?.efor ?? ['low', 'medium', 'high', 'xhigh']);
      if (!izin.includes(d)) return `Geçersiz efor: ${deger}. ${izin.join(', ')}`;
    } else if (aile === 'codex' && !codexModelleri().some((m) => m.ad === d)) return `Geçersiz codex modeli: ${deger}`;
    cs[anahtar] = d;
  } else delete cs[anahtar];
  if (tur === 'model' && aile === 'codex' && cs.cxEfor) {   // yeni model bu eforu desteklemiyorsa efor varsayılana döner
    const m = codexModelleri().find((x) => x.ad === (cs.cxModel || codexVarsayilan().model));
    if (m && !m.efor.includes(cs.cxEfor)) delete cs.cxEfor;
  }
  save();
  ayarYenidenAc(chat);
  return null;
}
function eforSec(chat, arg) {   // /efor <düzey>
  if (/^(varsayilan|varsayılan|default|sifirla|sıfırla)$/i.test(arg)) arg = '';
  const h = ayarSec(chat, 'efor', arg);
  if (h) return h;
  const cs = chatState(chat), e = ayarAile(cs) === 'codex' ? cs.cxEfor : cs.efor;
  return `💭 Efor: ${e || 'varsayılan'} (${cs.llm || VLLM})`;
}
function modelSec(chat, arg) {
  const cs = chatState(chat);
  if (mesgulMu(chat)) return MESGUL;
  const m = String(arg).toLowerCase().trim();
  if (codexMu(cs)) { const h = ayarSec(chat, 'model', /^(varsayilan|varsayılan|default|sifirla|sıfırla)$/.test(m) ? '' : m); return h ?? `🤖 Codex modeli: ${cs.cxModel || 'varsayılan'}`; }
  // terminalde "/model x" claude'un genel varsayılanını da değiştirir; onun yerine terminal aynı oturumla --model x ile yeniden açılır
  const yenidenAc = () => { if (terminalMi(cs) && cs.terminal) terminalKapat(chat).then(() => terminalAc(chat)); };
  if (/^(varsayilan|varsayılan|default|sifirla|sıfırla)$/.test(m)) { delete cs.model; save(); yenidenAc(); return '🤖 Model varsayılana döndü.'; }
  if (!/^(opus|sonnet|haiku|fable|best|opusplan|claude-[a-z0-9.\-\[\]]+)$/.test(m)) return `Geçersiz model: ${arg}. opus, sonnet, haiku, fable veya claude-… ID yaz.`;
  cs.model = m; save();
  yenidenAc();
  return `🤖 Model: ${m}${claudeMu(cs.llm) ? '' : `\n⚠️ Şu an AI ${cs.llm}; model ayarı yalnız claude/claude2'de işler (/llm).`}`;
}
async function yonet(chat, islem, hedef) {   // yalnız yönetici: kes · ac · durdur
  if (hedef === undefined) return 'Kişi bulunamadı. /kisiler ile bak.';
  if (yonetici(hedef)) return 'Yöneticinin erişimi kapatılamaz.';
  const hAd = ALLOWED.get(hedef);
  if (islem === 'durdur') return durdur(hedef) ? `⏹ ${hAd}'in işi durduruldu.` : `${hAd}'in çalışan işi yok.`;
  if (islem === 'kes') {
    const durdu = durdur(hedef);
    terminalKapat(hedef);
    kapali.add(hedef); save();
    log('erişim kapatıldı', hAd, hedef);
    await send(hedef, `⛔ Erişimin ${ALLOWED.get(chat)} tarafından kapatıldı.`);
    return `⛔ ${hAd} erişimi kapatıldı${durdu ? ', çalışan işi durduruldu' : ''}.`;
  }
  kapali.delete(hedef); save();
  log('erişim açıldı', hAd, hedef);
  await send(hedef, '✅ Erişimin yeniden açıldı.');
  return `✅ ${hAd} erişimi açıldı.`;
}

// ---- /usage: claude2 hesabının plan kotası (Claude Code'daki /usage ile aynı uç), terminal görünümünde
const USAGE_ADI = { session: 'Current session', weekly_all: 'Current week (all models)' };
const htmlKac = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cubuk = (p, n = 24) => { const d = Math.max(0, Math.min(n, Math.round(p / 100 * n))); return '█'.repeat(d) + '░'.repeat(n - d); };
const sifirlanma = (iso) => {
  if (!iso) return '';
  const t = new Date(iso);
  if (t <= Date.now()) return 'Resets on next message';
  const bugun = t.toDateString() === new Date().toDateString();
  return 'Resets ' + t.toLocaleString('en-GB', { timeZone: 'Europe/Istanbul', ...(bugun ? {} : { weekday: 'short', day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit' }) + ' (Europe/Istanbul)';
};
async function usageMetni(hesap, chat) {
  let c;
  try { c = JSON.parse(fs.readFileSync(path.join(ayarKlasoru(hesap), '.credentials.json'), 'utf8')).claudeAiOauth; }
  catch { c = null; }
  const hb = hesapBilgi(hesap), sahip = `${hesapNo(hesap)} · ${hesap}${hb.eposta ? ` · ${hb.eposta}` : ''}`;
  const girisYok = `⚠️ ${sahip}\nGiriş yok. Bilgisayarda bir terminalde: ${hesap === 'claude' ? '' : `set CLAUDE_CONFIG_DIR=${ayarKlasoru(hesap)} && `}claude → /login`;
  if (!c?.accessToken || !c?.refreshToken) return girisYok;
  const r = await fetch('https://api.anthropic.com/api/oauth/usage', { headers: { authorization: `Bearer ${c.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20' } })
    .catch((e) => ({ ok: false, status: e.cause?.code ?? e.message }));
  if (!r.ok) return r.status === 401 ? `⚠️ ${sahip}\nToken süresi dolmuş; ${hesap} bir kez çalışınca yenilenir (bir mesaj yaz, sonra /usage).` : `⚠️ ${sahip}\nKota alınamadı: ${r.status}`;
  const j = await r.json();
  const bloklar = (j.limits ?? []).map((l) => {
    const ad = l.kind === 'weekly_scoped' ? `Current week (${l.scope?.model?.display_name ?? l.scope?.surface ?? 'scoped'} only)` : USAGE_ADI[l.kind] ?? l.kind;
    const p = l.resets_at && new Date(l.resets_at) <= Date.now() ? 0 : Math.round(l.percent ?? 0);   // süresi geçmiş pencere sıfırlanmış sayılır
    return [ad, `${cubuk(p)}  ${p}% used`, sifirlanma(l.resets_at)].filter(Boolean).join('\n');
  });
  const e = j.extra_usage;
  if (e) bloklar.push(`Extra usage\n${e.is_enabled ? `${cubuk(e.utilization ?? 0)}  ${Math.round(e.utilization ?? 0)}% used` : 'Extra usage not enabled'}`);
  const plan = { max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise' }[c.subscriptionType] ?? c.subscriptionType ?? '?';
  const kat = /(\d+x)/.exec(c.rateLimitTier ?? '')?.[1];
  return `<pre>${hesap}&gt; /usage\n\nHesap: ${htmlKac(sahip)}\nPlan: Claude ${htmlKac(plan)}${kat ? ` (${kat})` : ''}\n\n${htmlKac(bloklar.join('\n\n'))}${chat ? `\n\n${htmlKac(statusMetni(chat, hesap))}` : ''}</pre>`;
}
// /usage'ın Status sekmesi (kısaltılmış): sürüm, hesap, model, klasör, oturum
function statusMetni(chat, hesap) {
  const cs = chatState(chat);
  let surum = '?', hesapAd = '?';
  try { surum = execFileSync(CLAUDE, ['--version'], { timeout: 8000, windowsHide: true }).toString().trim().replace(/\s*\(Claude Code\)$/, ''); } catch {}
  try {
    const cfg = JSON.parse(fs.readFileSync(hesap === 'claude' ? path.join(HOME, '.claude.json') : path.join(ayarKlasoru(hesap), '.claude.json'), 'utf8'));
    const o = cfg.oauthAccount ?? {};
    hesapAd = [o.displayName, o.organizationType].filter(Boolean).join(' · ') || '?';
  } catch {}
  return ['Status', `Version: ${surum}`, `Account: ${hesapAd}`, `AI: ${cs.llm || VLLM} · model: ${(codexMu(cs) ? cs.cxModel : cs.model) || 'varsayılan'} · efor: ${(codexMu(cs) ? cs.cxEfor : cs.efor) || 'varsayılan'}`,
    `cwd: ${kisaYol(cs.cwd)}`, `Session ID: ${cs.sessions[cs.cwd]?.id ?? '(yeni)'}`].join('\n');
}
// claude'un her turda bildirdiği total_cost_usd (API liste fiyatı; abonelikte faturaya yansımaz, yakılan değer)
const usd = (n) => `$${(n ?? 0).toFixed(n >= 100 ? 0 : 2)}`;
// Terminal modunda result olayı yok: maliyet oturum kaydındaki (<id>.jsonl + <id>/subagents/*.jsonl) usage satırlarından
// hesaplanır. $/MTok: girdi, çıktı, önbellek okuma; önbellek yazma 5 dk = 1,25×girdi, 1 sa = 2×girdi; fast = 2×; web araması $0,01.
const FIYAT = [[/fable|mythos-5-1/, 10, 50, 0.25], [/mythos/, 10, 50, 1], [/opus-5-5/, 4, 20, 0.2], [/opus-4-[01]|opus-4-2025/, 15, 75, 1.5], [/opus/, 5, 25, 0.5],
  [/sonnet-5/, 2, 10, 0.2], [/sonnet/, 3, 15, 0.3], [/haiku-5/, 0.1, 0.5, 0.01], [/haiku-4/, 1, 5, 0.1], [/haiku/, 0.8, 4, 0.08]];
const kayitMaliyetOnbellek = new Map();
function kayitMaliyeti(cs, id) {
  const ana = path.join(oturumKlasoru(cs), `${id}.jsonl`), alt = path.join(oturumKlasoru(cs), id, 'subagents');
  const dosyalar = [ana]; try { for (const f of fs.readdirSync(alt)) if (f.endsWith('.jsonl')) dosyalar.push(path.join(alt, f)); } catch {}
  const imza = dosyalar.map((f) => { try { const s = fs.statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return '-'; } }).join('|');
  const ob = kayitMaliyetOnbellek.get(ana); if (ob?.imza === imza) return ob.k;
  const mesajlar = new Map();   // aynı mesaj akışta birkaç satıra bölünür (aynı usage) → mesaj kimliğiyle tekille
  for (const f of dosyalar) {
    let s; try { s = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const l of s.split('\n')) {
      if (!l.includes('"usage"')) continue;
      try { const j = JSON.parse(l), m = j.message; if (j.type === 'assistant' && m?.usage && m.model && m.model !== '<synthetic>') mesajlar.set(`${m.id ?? j.uuid}:${j.requestId ?? ''}`, { model: m.model, u: m.usage, at: Date.parse(j.timestamp) || 0 }); } catch {}
    }
  }
  if (!mesajlar.size) { kayitMaliyetOnbellek.set(ana, { imza, k: null }); return null; }
  const modeller = {}; let at = 0;
  for (const { model, u, at: t } of mesajlar.values()) {
    const [, gi, ci, ok] = FIYAT.find(([r]) => r.test(model)) ?? [, 5, 25, 0.5];
    const cc = u.cache_creation, c1 = cc?.ephemeral_1h_input_tokens ?? 0, c5 = cc ? cc.ephemeral_5m_input_tokens ?? 0 : u.cache_creation_input_tokens ?? 0;
    const usdM = ((u.input_tokens ?? 0) * gi + c5 * gi * 1.25 + c1 * gi * 2 + (u.cache_read_input_tokens ?? 0) * ok + (u.output_tokens ?? 0) * ci) / 1e6 * (u.speed === 'fast' ? 2 : 1)
      + (u.server_tool_use?.web_search_requests ?? 0) * 0.01;
    modeller[model] = (modeller[model] ?? 0) + usdM; at = Math.max(at, t);
  }
  const k = { usd: Object.values(modeller).reduce((a, b) => a + b, 0), at, modeller, kayit: true };
  kayitMaliyetOnbellek.set(ana, { imza, k });
  return k;
}
// Seçili hesap sohbetin AI'sıysa sohbetin oturumu; değilse o hesabın bu klasördeki en son oturumu
function maliyetMetni(chat, hesap) {
  const cs0 = chatState(chat), m = state.maliyet ?? {};
  const kendi = !hesap || hesap === (cs0.llm || VLLM), cs = kendi ? cs0 : { ...cs0, llm: hesap };
  const id = kendi ? cs.sessions[cs.cwd]?.id : oturumListesi(cs)[0]?.id, k = id && (claudeMu(cs.llm) && kayitMaliyeti(cs, id) || m[id]);
  const satir = [`Cost (API liste fiyatıyla${k?.kayit ? ', oturum kaydından' : ''})`];
  if (!kendi) satir.push(`(${hesap} bu sohbetin AI'sı değil; ${kisaYol(cs.cwd)} klasöründeki son oturumu${id ? ` ${id.slice(0, 8)}` : ''})`);
  if (!id) satir.push('Bu klasörde henüz oturum yok.');
  else if (!k) satir.push('Bu oturum için kayıt yok; bir mesaj yazınca hesaplanır.');
  else {
    satir.push(`Bu oturum: ${usd(k.usd)}  (son tur ${new Date(k.at).toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul', hour: '2-digit', minute: '2-digit' })})`);
    for (const [mod, c] of Object.entries(k.modeller ?? {}).sort((a, b) => b[1] - a[1])) if (c >= 0.005) satir.push(`  ${mod}: ${usd(c)}`);
  }
  const bugun = new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });
  const gun = Object.values(m).filter((x) => new Date(x.at).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' }) === bugun);
  if (gun.length) satir.push(`Bugün dokunulan ${gun.length} oturumun toplamı: ${usd(gun.reduce((s, x) => s + x.usd, 0))}`);
  return satir.join('\n');
}
// ---- codex /usage (codex'teki /status'un limit kısmı): ChatGPT planının 5 saatlik ve haftalık penceresi.
// Canlı: codex'in kendi kullandığı uç (chatgpt.com/backend-api/wham/usage, ~/.codex/auth.json token'ı); olmazsa son oturum kaydındaki rate_limits.
const CODEX_AUTH = path.join(path.dirname(CODEX_OTURUM), 'auth.json');
const limitAdi = (sn) => (sn >= 6 * 86400 ? 'Weekly limit' : sn ? `${Math.round(sn / 3600)}h limit` : 'Limit');
function codexKayitLimit() {   // en yeni kayıttaki son rate_limits
  for (const f of codexDosyalari(7).sort((a, b) => b.mtime - a.mtime).slice(0, 20)) {
    let s; try { s = fs.readFileSync(f.yol, 'utf8'); } catch { continue; }
    const i = s.lastIndexOf('"rate_limits":{'); if (i < 0) continue;
    const l = s.slice(s.lastIndexOf('\n', i) + 1, s.indexOf('\n', i) < 0 ? undefined : s.indexOf('\n', i));
    try { const j = JSON.parse(l); return { r: j.payload.rate_limits, at: Date.parse(j.timestamp) || f.mtime }; } catch {}
  }
  return null;
}
async function codexUsageMetni(chat) {
  let a = null, j = null, hata = '';
  try { a = JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8')).tokens; } catch {}
  if (a?.access_token) {
    const r = await fetch('https://chatgpt.com/backend-api/wham/usage', { headers: { authorization: `Bearer ${a.access_token}`, 'chatgpt-account-id': a.account_id ?? '', 'user-agent': 'codex_cli_rs' } })
      .catch((e) => ({ ok: false, status: e.cause?.code ?? e.message }));
    if (r.ok) j = await r.json().catch(() => null); else hata = r.status === 401 ? 'token süresi dolmuş (codex bir kez çalışınca yenilenir)' : `canlı alınamadı: ${r.status}`;
  } else hata = 'codex girişi yok (bilgisayarda: codex login)';
  const satir = (ad, w) => { const p = Math.round(w.used_percent ?? 0); return `${ad}\n${cubuk(p)}  ${p}% used${w.reset_at ? `\n${sifirlanma(new Date(w.reset_at * 1000).toISOString())}` : ''}`; };
  let bloklar = [], plan = j?.plan_type, eposta = j?.email, not = '';
  if (j?.rate_limit) {
    for (const w of [j.rate_limit.primary_window, j.rate_limit.secondary_window]) if (w) bloklar.push(satir(limitAdi(w.limit_window_seconds), w));
    for (const x of j.additional_rate_limits ?? []) for (const w of [x.rate_limit?.primary_window, x.rate_limit?.secondary_window]) if (w) bloklar.push(satir(`${x.limit_name ?? x.metered_feature ?? 'Ek'} · ${limitAdi(w.limit_window_seconds)}`, w));
    if (j.credits?.has_credits) bloklar.push(`Credits: ${j.credits.unlimited ? 'unlimited' : j.credits.balance}`);
    if (j.rate_limit.limit_reached) not = '⚠️ Limit doldu.';
  } else {
    const k = codexKayitLimit();
    if (k?.r) {
      plan ??= k.r.plan_type;
      for (const w of [k.r.primary, k.r.secondary]) if (w) bloklar.push(satir(limitAdi((w.window_minutes ?? 0) * 60), w));
      not = `⚠️ ${hata}; son oturum kaydından (${new Date(k.at).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}).`;
    } else return `⚠️ Codex kullanımı alınamadı: ${hata || 'kayıt yok'}.`;
  }
  const cs = chatState(chat), cv = codexVarsayilan();
  const durum = ['Status', `AI: codex · model: ${cs.cxModel || cv.model || 'varsayılan'} · efor: ${cs.cxEfor || cv.efor || 'varsayılan'}`,
    `cwd: ${kisaYol(cs.cwd)}`, `Session ID: ${(cs.sessions[cs.cwd]?.llm === 'codex' && cs.sessions[cs.cwd]?.id) || '(yeni)'}`].join('\n');
  return `<pre>codex&gt; /status\n\nHesap: ${htmlKac(eposta ?? '?')}\nPlan: ChatGPT ${htmlKac(plan ? plan[0].toUpperCase() + plan.slice(1) : '?')}${not ? `\n${htmlKac(not)}` : ''}\n\n${htmlKac(bloklar.join('\n\n'))}\n\n${htmlKac(durum)}</pre>`;
}
// ---- agy /usage: kota ucu agy'nin kendi girişini istiyor; onun yerine agy görünmez bir konsolda açılır, /usage yazılır ve ekran
// metin olarak okunur (yaz.exe oku). Birkaç saniye sürer: hesap başına tek iş, sonuç 60 sn saklanır.
const agyKotaIs = new Map();
function agyEkranOku(llm) {
  const f = path.join(CALISMA, `agy-usage-${llm}.txt`), g = path.join(CALISMA, `agy-usage-${llm}-girdi.txt`);
  const yaz = (pid, ...a) => new Promise((r) => execFile(YAZ_EXE, [String(pid), ...a], { windowsHide: true }, (e) => r(!e)));
  const oku = async (pid) => ((await yaz(pid, 'oku', f)) ? fs.readFileSync(f, 'utf8') : '');
  const cwd = !agyGuvenGerek(llm, HOME) ? HOME : PPS;   // güvenilen klasörde açılsın (güven ekranı çıkmasın)
  const komut = agySatir(llm).replace(' --dangerously-skip-permissions', '');
  return new Promise((res) => execFile('powershell.exe', ['-NoProfile', '-Command',   // node'un detached+windowsHide'ı konsolsuz açıyor; Start-Process gizli konsol açar
    `(Start-Process cmd.exe -ArgumentList '/c mode con: cols=120 lines=70 && ${komut.replaceAll("'", "''")}' -WorkingDirectory '${cwd}' -WindowStyle Hidden -PassThru).Id`],
  { windowsHide: true }, async (e, o) => {
    const pid = Number(String(o).trim());
    if (!pid) return res(null);
    let ekran = '', gonderildi = false;
    try {
      for (let i = 0; i < 60; i++) {   // en çok ~30 sn
        await sleep(500);
        ekran = await oku(pid);
        if (/Models & Quota/.test(ekran) && /\d%/.test(ekran) && !/Loading/i.test(ekran)) break;   // "Loading quota summary..." bitsin
        if (!gonderildi && /trust the contents/i.test(ekran)) { await yaz(pid, 'tus', 'enter'); continue; }   // agy güveni otomatik (sahip istedi)
        if (!gonderildi && /for shortcuts/.test(ekran)) { fs.writeFileSync(g, '/usage'); await yaz(pid, 'komut', g); gonderildi = true; }
      }
    } finally { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); }
    const i = ekran.indexOf('Models & Quota');
    res(i < 0 ? null : ekran.slice(i));
  }));
}
async function agyUsageMetni(chat, llm, taze) {
  let k = agyKotaIs.get(llm);
  if (!k || (taze && !k.is) || (!k.is && Date.now() - k.at > 60000)) {
    k = { is: agyEkranOku(llm).then((e) => { k.ekran = e; k.at = Date.now(); k.is = null; return e; }) };
    agyKotaIs.set(llm, k);
  }
  const ekran = k.is ? await k.is : k.ekran;
  if (!ekran) return `⚠️ ${llm} kotası okunamadı (agy açılmadı ya da girişi yok). 📸 için terminali açıp /usage yazabilirsin.`;
  // "GEMINI MODELS" gibi grup başlıkları, altında "Weekly/Five Hour Limit Remaining" + [████] 98.12% + "Refreshes in …"
  const satirlar = ekran.split('\n'), bloklar = [];
  let grup = '', eposta = '?';
  for (let i = 0; i < satirlar.length; i++) {
    const s = satirlar[i].trim();
    if (/^Account:/.test(s)) eposta = s.slice(8).trim();
    else if (/^[A-Z][A-Z &]+MODELS$/.test(s)) grup = s.replace(/\s+MODELS$/, '').replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase());
    else if (/Limit Remaining$/.test(s)) {
      const kalan = Number(satirlar[i + 1]?.match(/([\d.]+)%/)?.[1] ?? NaN), not = satirlar[i + 2]?.trim() ?? '';
      if (Number.isNaN(kalan)) continue;
      const p = Math.round(100 - kalan);
      bloklar.push(`${grup} · ${s.replace(' Remaining', '').replace('Five Hour', '5h')}\n${cubuk(p)}  ${p}% used${not ? `\n${not}` : ''}`);
    }
  }
  const cs = chatState(chat), ses = cs.sessions[cs.cwd];
  const durum = ['Status', `AI: ${llm}${agyNo(llm) ? ` (WSL profili agy${agyNo(llm)})` : ''}`, `cwd: ${kisaYol(cs.cwd)}`,
    `Session ID: ${(ses?.llm === llm && ses.id) || '(yeni)'}`].join('\n');
  const yas = Math.round((Date.now() - k.at) / 1000);
  return `<pre>${llm}&gt; /usage\n\nHesap: ${htmlKac(eposta)}${yas > 5 ? `\n(${yas} sn önce okundu)` : ''}\n\n${htmlKac(bloklar.join('\n\n') || 'Kota satırı bulunamadı.')}\n\n${htmlKac(durum)}</pre>`;
}
// hesap: claude2 (~/.claude2) ya da claude (~/.claude), codex ya da agyy/agyyN; verilmezse kişinin şu anki AI'ı, bilinmiyorsa claude2
// Düğmeler paralel işlenir: art arda basışta geç dönen eski istek yenisinin üstüne yazıyordu (ekran önceki hesapta kalıyordu; sahip
// "5 sn beklemem lazım" dedi). Artık yalnız mesajdaki son basışın sonucu yazılır; kota 30 sn önbellekte, "Yenile" (usage:!hesap) taze çeker.
const usageSira = new Map(), usageOnbellek = new Map();
const AGY_HESAPLARI = LLMLER.filter((l) => /^agyy\d*$/.test(l));
async function usageGoster(chat, mid, hesap) {
  const taze = String(hesap ?? '').startsWith('!');
  hesap = hesapAdi(String(hesap ?? '').replace(/^!/, ''));
  const bilinen = (h) => h === 'codex' || CLAUDE_HESAPLARI.includes(h) || AGY_HESAPLARI.includes(h);
  if (!bilinen(hesap)) { const l = chatState(chat).llm || VLLM; hesap = bilinen(l) ? l : VLLM; }
  const anahtar = `${chat}:${mid}`, sira = (usageSira.get(anahtar) ?? 0) + 1;
  if (mid) usageSira.set(anahtar, sira);
  const klavye = kb([...satirla([...CLAUDE_HESAPLARI.map((h) => btn(`${h === hesap ? '✅ ' : ''}${hesapNo(h)}`, `usage:${h}`)), btn(`${hesap === 'codex' ? '✅ ' : ''}codex`, 'usage:codex')], 7),
    AGY_HESAPLARI.map((h) => btn(`${h === hesap ? '✅ ' : ''}${h.replace('agyy', 'agy')}`, `usage:${h}`)), [btn('🔄 Yenile', `usage:!${hesap}`)]]);
  const ob = usageOnbellek.get(`${chat}:${hesap}`), hazir = !taze && ob && Date.now() - ob.at < 30000;
  const agy = AGY_HESAPLARI.includes(hesap);
  if (agy && !hazir) {   // agy birkaç saniye sürer: önce bekleme yazısı
    const bekle = { chat_id: chat, text: `⏳ ${hesap} kotası okunuyor (agy açılıp /usage yazılıyor, ~5-10 sn)…`, reply_markup: klavye };
    if (mid) await tg('editMessageText', { ...bekle, message_id: mid });
    else { mid = (await tg('sendMessage', bekle)).result?.message_id; if (mid) usageSira.set(`${chat}:${mid}`, sira); }
  }
  const anahtar2 = `${chat}:${mid}`;
  let text = hazir ? ob.text : hesap === 'codex' ? await codexUsageMetni(chat) : agy ? await agyUsageMetni(chat, hesap, taze) : await usageMetni(hesap, chat);
  if (text.startsWith('<pre>')) usageOnbellek.set(`${chat}:${hesap}`, { at: ob && text === ob.text ? ob.at : Date.now(), text });
  // maliyet önbelleğe girmez (her basışta taze) ve seçili hesabın oturumunu gösterir
  if (claudeMu(hesap) && text.endsWith('</pre>')) text = `${text.slice(0, -6)}\n\n${htmlKac(maliyetMetni(chat, hesap))}</pre>`;
  if (mid && usageSira.get(anahtar2) !== sira) return;   // bu arada başka düğmeye basıldı
  const body = { chat_id: chat, text, ...(text.startsWith('<pre>') ? { parse_mode: 'HTML' } : {}), reply_markup: klavye };
  return mid ? tg('editMessageText', { ...body, message_id: mid }) : tg('sendMessage', body);
}

// ---- /resume: claude/claude2'nin bu klasördeki eski oturumları (ayar klasörü/projects/<klasör>/<id>.jsonl)
const RESUME_SAYFA = 8;
const oturumKlasoru = (cs) => path.join(ayarKlasoru(cs.llm), 'projects', cs.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
function oturumListesi(cs) {
  const dir = oturumKlasoru(cs);
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ id: f.slice(0, -6), p: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  } catch { return []; }
}
function tumOturumlar(cs) {   // terminaldeki /resume'un "tüm projeler" görünümü
  const kok = path.join(ayarKlasoru(cs.llm), 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(kok, { withFileTypes: true }).filter((d) => d.isDirectory() && !/Temp$/i.test(d.name)).map((d) => path.join(kok, d.name)); } catch {}
  return dirs.flatMap((dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => ({ id: f.slice(0, -6), p: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs })); } catch { return []; } })
    .sort((a, b) => b.t - a.t);
}
const metinOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x?.type === 'text').map((x) => x.text).join('\n') : '');
function oturumOzeti(p) {   // { baslik, ilk, son, n }: /rename başlığı > otomatik başlık > ilk mesaj; son = son yanıt
  let s = '';
  try { s = fs.readFileSync(p, 'utf8'); } catch {}
  let ozel = null, ai = null, ilk = null, son = null, n = 0, cwd = null;
  for (const line of s.split('\n')) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('-title"')) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (!j.isSidechain) cwd ??= j.cwd ?? null;
    if (j.type === 'custom-title' && j.customTitle) ozel = j.customTitle;
    else if (j.type === 'ai-title' && j.aiTitle) ai = j.aiTitle;
    else if (j.isSidechain || j.isMeta) continue;
    else if (j.type === 'user') {
      const t = metinOf(j.message?.content).trim();
      if (!t || t.startsWith('<')) continue;
      n++; ilk ??= t.replace(/^\[[^\]]+\]\s*/, '');
    } else if (j.type === 'assistant') { const t = metinOf(j.message?.content).trim(); if (t) son = t; }
  }
  return { baslik: ozel || ai || ilk || '(boş)', ilk, son, n, cwd };
}
const kisaTarih = (ms) => new Date(ms).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const tekSatir = (t, n) => { t = String(t ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
function resumeEkrani(chat, bas = 0, hepsi = false) {
  const cs = chatState(chat);
  if (!claudeMu(cs.llm)) return { text: `/resume yalnız claude ve claude2'de çalışır (şu an ${cs.llm}). Oturum kimliğini biliyorsan: /resume <id>`, rows: [[btn('🤖 AI', 'menu:llm')]] };
  const liste = hepsi ? tumOturumlar(cs) : oturumListesi(cs), simdi = cs.sessions[cs.cwd]?.id, llm = cs.llm || VLLM;
  if (!liste.length) return { text: `${kisaYol(cs.cwd)} için ${llm} oturumu yok.`, rows: [[btn('🌐 Tüm projeler', 'rsa:0'), btn('📂 Proje', 'menu:proje')]] };
  bas = Math.max(0, Math.min(bas, liste.length - 1));
  const sayfa = liste.slice(bas, bas + RESUME_SAYFA).map((o, i) => ({ ...o, no: bas + i + 1, oz: oturumOzeti(o.p) }));
  const yer = (o) => (hepsi && o.oz.cwd ? ` · ${kisaYol(o.oz.cwd)}` : '');
  const text = `📜 ${hepsi ? 'Tüm projeler' : kisaYol(cs.cwd)} · ${llm} oturumları (${bas + 1}-${bas + sayfa.length} / ${liste.length})\n\n` +
    sayfa.map((o) => `${o.no}. ${o.id === simdi ? '✅ ' : ''}${tekSatir(o.oz.baslik, 70)}\n    ${kisaTarih(o.t)} · ${o.oz.n} mesaj${yer(o)}`).join('\n') +
    '\n\nDevam etmek istediğine bas.';
  const rows = sayfa.map((o) => [btn(`${o.no}. ${o.id === simdi ? '✅ ' : ''}${tekSatir(o.oz.baslik, 40)}`, `r:${o.id}`)]);
  const rs = hepsi ? 'rsa' : 'rs';
  rows.push([...(bas > 0 ? [btn('◀️ Önceki', `${rs}:${bas - RESUME_SAYFA}`)] : []), ...(bas + RESUME_SAYFA < liste.length ? [btn('Sonraki ▶️', `${rs}:${bas + RESUME_SAYFA}`)] : [])]);
  rows.push([hepsi ? btn(`📂 Yalnız ${tekSatir(kisaYol(cs.cwd), 30)}`, 'rs:0') : btn('🌐 Tüm projeler', 'rsa:0')]);
  return { text, rows };
}
function oturumaDon(chat, sec) {   // sec: oturum kimliği ya da listedeki sıra numarası
  const cs = chatState(chat);
  if (mesgulMu(chat)) return MESGUL;
  if (!claudeMu(cs.llm)) {   // codex/agyy: liste yok, kimlik doğrudan bağlanır (eski /oturum)
    if (/^\d{1,3}$/.test(sec)) return `/resume listesi yalnız claude hesaplarında var. Kimlikle: /resume <id>`;
    cs.sessions[cs.cwd] = { id: sec, lastAt: Date.now(), llm: cs.llm }; save();
    if (terminalMi(cs) && cs.terminal) terminalKapat(chat).then(() => terminalAc(chat));
    return `🔗 ${kisaYol(cs.cwd)} · ${cs.llm} oturumu ${sec}`;
  }
  const liste = oturumListesi(cs);
  let o = /^\d{1,3}$/.test(sec) ? liste[Number(sec) - 1] : liste.find((x) => x.id === sec || x.id.startsWith(sec));
  if (!o && !/^\d{1,3}$/.test(sec)) {   // başka projenin oturumu: o klasöre geç
    o = tumOturumlar(cs).find((x) => x.id === sec || x.id.startsWith(sec));
    const d = o && oturumOzeti(o.p).cwd;
    if (d && fs.existsSync(d)) cs.cwd = d; else o = null;
  }
  if (!o) return `⚠️ Oturum bulunamadı: ${sec}. /resume ile listeye bak.`;
  cs.sessions[cs.cwd] = { id: o.id, lastAt: Date.now(), llm: cs.llm || VLLM }; save();
  if (terminalMi(cs) && cs.terminal) terminalKapat(chat).then(() => terminalAc(chat));   // terminal o oturumla (--resume) yeniden açılır
  const oz = oturumOzeti(o.p);
  return `🔗 ${kisaYol(cs.cwd)} · ${cs.llm || VLLM} oturumu ${o.id}\n${tekSatir(oz.baslik, 120)} (${kisaTarih(o.t)}, ${oz.n} mesaj)` +
    `${oz.son ? `\n\nSon yanıt:\n${tekSatir(oz.son, 600)}` : ''}\n\nYaz, bu konudan devam eder.`;
}

// ---- butonlu ekranlar: { text, rows }
function projeEkrani(chat) {
  const cs = chatState(chat);
  const simdi = path.relative(PPS, cs.cwd);
  const isim = (p) => `${p === simdi ? '✅ ' : ''}${p}`;
  const son = Object.entries(cs.sessions)   // son çalışılan 4 proje (kök hariç)
    .filter(([d, s]) => s?.lastAt && path.dirname(d) === PPS && fs.existsSync(d))
    .sort((a, b) => b[1].lastAt - a[1].lastAt).slice(0, 4).map(([d]) => path.basename(d));
  const rows = [];
  if (son.length) rows.push(...satirla(son.map((p) => btn(`🕘 ${isim(p)}`, `p:${p}`)), 2));
  rows.push([btn(`${simdi === '' ? '✅ ' : ''}🏠 pps (kök)`, 'p:'), btn('🏡 varsayılan', 'ana')]);
  rows.push(...satirla(projeler().map((p) => btn(isim(p), `p:${p}`)), 2));
  return { text: `Şu an: ${kisaYol(cs.cwd)}${mesgulMu(chat) ? '\n⏳ İş sürüyor; geçmek için önce dur.' : ''}\nProje seç (🕘 = son çalışılanlar):`, rows };
}
// codex/agy hesaplarının e-postası (/llm listesinde; sahip istedi). codex: auth.json'daki id_token'ın email alanı (ağa gidilmez).
// agy: kendi logundaki "applyAuthResult: email=…" satırı (WSL profillerinde \\wsl.localhost üzerinden). 10 dk saklanır.
const epostaOnbellek = new Map();
function digerEposta(l) {
  const ob = epostaOnbellek.get(l);
  if (ob && Date.now() - ob.at < 600000) return ob.e;
  let e = null;
  try {
    if (l === 'codex') {
      const t = JSON.parse(fs.readFileSync(CODEX_AUTH, 'utf8')).tokens?.id_token ?? '';
      e = JSON.parse(Buffer.from(t.split('.')[1] ?? '', 'base64url').toString('utf8')).email ?? null;
    } else if (/^agyy\d*$/.test(l)) {
      const d = path.join(agyKlasoru(l), 'log');
      for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.log')).sort().reverse().slice(0, 8)) {
        const m = [...fs.readFileSync(path.join(d, f), 'utf8').matchAll(/applyAuthResult: email=([^,\s]+)/g)].at(-1);
        if (m) { e = m[1]; break; }
      }
    }
  } catch {}
  epostaOnbellek.set(l, { e, at: Date.now() });
  return e;
}
function llmEkrani(chat) {
  const simdi = chatState(chat).llm || VLLM;
  const etiket = (l) => {   // tam e-posta (her AI kendi satırında, yer var)
    if (CLAUDE_HESAPLARI.includes(l)) { const b = hesapBilgi(l); return `${hesapNo(l)} · ${l} · ${b.giris && b.eposta ? b.eposta : 'giriş yok'}`; }
    const e = digerEposta(l); return e ? `${l} · ${e}` : l;
  };
  return { text: `Şu anki AI: ${simdi}\nHesaplar sahibiyle; kotası için /usage`, rows: LLMLER.map((l) => [btn(`${l === simdi ? '✅ ' : ''}${etiket(l)}`, `l:${l}`)]) };   // her AI ayrı satırda
}
function modelEkrani(chat) {
  const cs = chatState(chat);
  return {
    text: `Şu anki model: ${cs.model || 'varsayılan (ayarlardaki)'}\nYalnız claude/claude2'de geçerli; mevcut oturum korunur. Tam ID için: /model claude-…`,
    rows: [MODELLER.map((m) => btn(`${m === cs.model ? '✅ ' : ''}${m}`, `m:${m}`)), [btn(`${cs.model ? '' : '✅ '}varsayılan`, 'm:varsayilan')]],
  };
}
function durumEkrani(chat) {
  const cs = chatState(chat), R = runs.get(chat), s = cs.sessions[cs.cwd]?.id, q = queues.get(chat)?.length;
  const T = terms.get(chat), tm = terminalMi(cs), acik = tm && terminalAcik(cs);
  const pn = paraleller.get(chat)?.size ?? 0;
  const calisiyor = (R ? `⏳ Çalışıyor (${dkOf(R)} dk) · ${kisaYol(R.cwd)}${pn ? ` · paralel ${pn}` : ''}` : pn ? `⏳ Paralel ${pn} iş sürüyor`
    : T?.mesgul ? `⏳ Çalışıyor (${Math.round((Date.now() - T.started) / 60000)} dk)` : '✅ Boşta');
  const text = `${calisiyor}${q ? ` · sırada ${q} mesaj` : ''}` +
    `\nKlasör: ${kisaYol(cs.cwd)}${ozelAgent(cs.cwd) ? ` (agent ${ozelAgent(cs.cwd)})` : ''} · AI: ${cs.llm || VLLM}${cs.model ? ` (model ${cs.model})` : ''}` +
    (tm ? `\n🖥 Terminal: ${acik ? `açık · ${kisaYol(cs.terminal.cwd)} (sekme "${ALLOWED.get(chat)} · ${BOT_ID || 'ana'}")` : cs.terminal ? 'açılıyor…' : 'kapalı (ilk mesajda açılır)'}` : '') +
    `\nOturum: ${s ?? '(yok)'}${s && !acik ? `\nTerminalden: cd "${cs.cwd}" && ${codexMu(cs) ? `codex resume ${s}` : agyMu(cs) ? `agy --conversation ${s}` : `${cs.llm || VLLM} --resume ${s}`}` : ''}`;
  const rows = R || pn || T?.mesgul ? [[btn('⏹ Dur', 'stop'), btn('🔄 Yenile', 'durum')]]
    : [[btn('📂 Proje', 'menu:proje'), btn('🆕 Yeni oturum', 'yeni')], [btn('🤖 AI', 'menu:llm'), btn('🧠 Model', 'menu:model'), btn('🔄 Yenile', 'durum')], [btn('📜 Eski oturumlar', 'menu:resume'), btn('📈 Kota', 'usage:yeni')]];
  if (tm && cs.terminal) rows.push([btn('📸 Ekran', 'tg:ekran'), btn('🔁 Yeniden aç', 'tg:yeniden'), btn('✖️ Kapat', 'tg:kapat')]);
  if (q) rows.push([btn('📋 Kuyruk', 'menu:kuyruk')]);
  return { text, rows };
}
function kuyrukEkrani(chat) {
  const q = queues.get(chat) ?? [];
  if (!q.length) return { text: 'Kuyruk boş.', rows: [] };
  return {
    text: `Sırada ${q.length} mesaj:\n${q.map((m, i) => `${i + 1}. ${m.slice(0, 80).replace(/\s+/g, ' ')}${m.length > 80 ? '…' : ''}`).join('\n')}`,
    rows: [[btn('⏩ İşi kes, bunları şimdi gönder', 'q:simdi')], [btn('🗑 Kuyruğu temizle', 'q:temizle')]],
  };
}
function kisilerEkrani() {
  const text = [...ALLOWED].map(([id, a]) =>
    `${yonetici(id) ? '👑' : kapali.has(id) ? '⛔' : '✅'} ${a} (${id})${mesgulMu(id) ? ` · ⏳ çalışıyor` : ''} · ${kisaYol(chatState(id).cwd)}`).join('\n');
  const rows = [...ALLOWED].filter(([id]) => !yonetici(id)).map(([id, a]) => [
    kapali.has(id) ? btn(`✅ ${a}: aç`, `k:ac:${id}`) : btn(`⛔ ${a}: kes`, `k:kes:${id}`),
    ...(mesgulMu(id) ? [btn(`⏹ ${a}: durdur`, `k:durdur:${id}`)] : []),
  ]);
  rows.push([btn('🔄 Yenile', 'menu:kisiler')]);
  return { text, rows };
}
const yardimEkrani = (chat) => ({
  text: `Merhaba ${ALLOWED.get(chat)}.\n\n${YARDIM}${yonetici(chat) ? `\n\nYönetici:\n${YONETICI}` : ''}`,
  rows: [[btn('📂 Proje seç', 'menu:proje'), btn('📊 Durum', 'menu:durum')]],
});
const EKRANLAR = { proje: projeEkrani, llm: llmEkrani, model: (c) => ayarEkrani(c) ?? modelEkrani(c), ayar: (c) => ayarEkrani(c) ?? llmEkrani(c), durum: durumEkrani, kuyruk: kuyrukEkrani, kisiler: kisilerEkrani, yardim: yardimEkrani, resume: resumeEkrani };
const YERINDE = new Set(['durum', 'kisiler']);   // bu ekranlar butona basılan mesajın yerine açılır, diğerleri yeni mesaj
const goster = (chat, ekran) => { const e = ekran(chat); return sendKb(chat, e.text, e.rows); };

// ---- /panel: sohbetin üstüne sabitlenen canlı kontrol paneli (Telegram zengin mesajı + renkli butonlar). Durum değişince
// (save, tur başı/sonu) kendini düzenler; yalnız içerik değiştiyse. Zengin mesaj gönderilemezse düz metne düşer.
var panelTimer = null;   // var: save() modül yüklenirken de çağrılabilir
function panelPlanla() { clearTimeout(panelTimer); panelTimer = setTimeout(panelYenileHepsi, 1500); }
function panelYenileHepsi() { for (const [id, c] of Object.entries(state.chats ?? {})) if (c.panel?.mid) panelYenile(Number(id)).catch(() => {}); }
// Botun ortak görünen adı, sahibinin çalışma klasörünü ve seçili hesabını gösterir.
// setMyName seyrek çağrılabilir: değişiklik yoksa çağrılmaz, 429'da bekler.
var botAdiTimer = null, botAdiSon = null;   // var: save() modül yüklenirken de çağrılabilir
var botAdiCalisiyor, botAdiBekleyen;
function botAdiPlanla(ms = 0) {
  if (botAdiCalisiyor) { botAdiBekleyen = true; return; }
  if (botAdiTimer) return;
  const gecikme = Math.max(ms, (state.botAdiTekrarAt || 0) - Date.now());
  botAdiTimer = setTimeout(async () => {
    botAdiTimer = null;
    botAdiCalisiyor = true;
    botAdiBekleyen = false;
    try { await botAdiGuncelle(); }
    catch (e) { log('bot adı', e.message); }
    finally {
      botAdiCalisiyor = false;
      if (botAdiBekleyen) botAdiPlanla();
    }
  }, gecikme);
}
async function botAdiGuncelle() {
  if (botAdiSon === null) botAdiSon = (await tg('getMyName', {}))?.result?.name ?? '';
  const cs = chatState(ADMIN);
  const l = cs.llm || VLLM;
  const e = CLAUDE_HESAPLARI.includes(l) ? hesapBilgi(l) : null;
  const eposta = CLAUDE_HESAPLARI.includes(l) ? (e.giris ? e.eposta : null) : digerEposta(l);
  const sonEk = ` · ${l} · ${eposta || 'giriş yok'}`;
  const proje = Array.from(path.basename(cs.cwd || evKlasor(ADMIN)));
  const ad = [...proje.slice(0, Math.max(1, 64 - Array.from(sonEk).length)), ...sonEk].slice(0, 64).join('');
  if (ad === botAdiSon) return;
  const j = await tg('setMyName', { name: ad }, false, true);
  if (j.ok) { botAdiSon = ad; log('bot adı:', ad); }
  else {
    const saniye = j.error_code === 429 ? (j.parameters?.retry_after ?? 600) + 5 : 60;
    state.botAdiTekrarAt = Date.now() + saniye * 1000;
    save();
  }
}
const kod = (s) => `\`${String(s).replaceAll('`', "'")}\``;
function panelIcerik(chat) {
  const cs = chatState(chat), T = terms.get(chat), l = cs.llm || VLLM, aile = ayarAile(cs);
  const hb = CLAUDE_HESAPLARI.includes(l) && hesapBilgi(l);
  const model = aile === 'claude' ? cs.model : aile === 'codex' ? cs.cxModel : null, efor = aile === 'claude' ? cs.efor : aile === 'codex' ? cs.cxEfor : null;
  const saat = (t) => new Date(t).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Istanbul' });
  const calisiyor = mesgulMu(chat), acik = terminalMi(cs) ? terminalAcik(cs) : null;
  const durum = calisiyor ? `🟠 çalışıyor (${saat(T?.started ?? Date.now())}'dan beri)` : acik ? '🟢 hazır, boşta' : acik === false ? '⚪ kapalı (yazınca açılır)' : '🟢 hazır';
  const satirlar = [
    ['📂 Proje', kisaYol(cs.cwd), true],
    ['🤖 AI', `${l}${hb ? (hb.giris ? ` · ${hb.eposta ?? '?'}` : ' · ⚠️ giriş yok') : ''}`, true],
    ...(aile ? [['🧠 Model', `${model || 'varsayılan'} · efor ${efor || 'varsayılan'}`]] : []),
    ['🖥 Durum', durum],
  ];
  const md = ['## 🖥 Kontrol paneli', '', ...satirlar.map(([k, v, k2]) => `**${k}:** ${k2 ? kod(v) : v}`)].join('\n\n');
  const duz = ['🖥 Kontrol paneli', ...satirlar.map(([k, v]) => `${k}: ${v}`)].join('\n');
  const rows = [
    [btn('📂 Proje', 'menu:proje', 'primary'), btn('🤖 AI · model', 'menu:llm', 'primary')],
    [btn('📊 Usage', 'usage:yeni'), btn('📸 Ekran', 'tg:ekran')],
    [btn('🆕 Yeni oturum', 'pn:yeni', 'success'), calisiyor ? btn('⏹ Dur', 'pn:dur', 'danger') : pasifBtn('⏹ Dur')],
    [btn('🔄 Yenile', 'pn:yenile'), acik ? btn('✖️ Terminali kapat', 'pn:kapat', 'danger') : pasifBtn('✖️ Terminali kapat')],
  ];
  return { md, duz, rows, imza: JSON.stringify([md, rows]) };
}
async function panelGonder(chat) {
  const cs = chatState(chat), p = panelIcerik(chat), eski = cs.panel?.mid;
  let j = await tg('sendRichMessage', { chat_id: chat, rich_message: { markdown: p.md }, reply_markup: kb(p.rows), disable_notification: true }), zengin = j.ok;
  if (!j.ok) j = await sendKb(chat, p.duz, p.rows, true);
  if (!j.ok) return send(chat, `⚠️ Panel gönderilemedi: ${j.description}`);
  cs.panel = { mid: j.result.message_id, imza: p.imza, zengin }; save();
  await tg('pinChatMessage', { chat_id: chat, message_id: cs.panel.mid, disable_notification: true });
  if (eski) { await tg('unpinChatMessage', { chat_id: chat, message_id: eski }); tg('deleteMessage', { chat_id: chat, message_id: eski }); }
}
async function panelYenile(chat, zorla = false) {
  const cs = chatState(chat), p = panelIcerik(chat);
  if (!cs.panel?.mid || (!zorla && cs.panel.imza === p.imza)) return;
  cs.panel.imza = p.imza;
  const j = await tg('editMessageText', { chat_id: chat, message_id: cs.panel.mid, ...(cs.panel.zengin ? { rich_message: { markdown: p.md } } : { text: p.duz }), reply_markup: kb(p.rows) });
  if (!j.ok && /not found|MESSAGE_ID_INVALID|can't be edited/i.test(j.description ?? '')) { delete cs.panel; save(); }
}

// ---- buton basımları
async function onCallback(cq) {
  const chat = cq.message?.chat?.id, mid = cq.message?.message_id;
  const cevap = (text) => tg('answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text: text.slice(0, 190) } : {}) });
  if (!chat || cq.message.chat.type !== 'private' || cq.from?.id !== chat || !yetkili(chat)) {
    log(`yetkisiz buton yok sayıldı: chat=${chat} from=${cq.from?.id}`);
    return cevap();
  }
  const duzenle = (text, rows = []) => tg('editMessageText', { chat_id: chat, message_id: mid, text, reply_markup: kb(rows) });
  const ekran = (e) => duzenle(e.text, e.rows);
  const [tip, ...r] = String(cq.data ?? '').split(':');
  const val = r.join(':');
  const sonuc = async (t) => { await cevap(t.split('\n')[0]); return t === MESGUL ? null : duzenle(t); };

  if (tip === 'p') return sonuc(projeyeGec(chat, val || 'pps'));
  if (tip === 'zi') { await cevap(zamanIptal(chat, val)); return ekran(zamanEkrani(chat)); }
  if (tip === 'l') {   // AI seçilince aynı mesajda o AI'nın model + efor ekranı açılır
    const t = llmSec(chat, val);
    await cevap(t.split('\n')[0]);
    if (t === MESGUL) return null;
    const e = ayarEkrani(chat);
    return e ? ekran(e) : duzenle(t);
  }
  if (tip === 'am' || tip === 'ae') {
    const h = ayarSec(chat, tip === 'am' ? 'model' : 'efor', val);
    await cevap(h ? h.split('\n')[0] : 'Kaydedildi');
    if (h) return null;
    return ekran(ayarEkrani(chat));
  }
  if (tip === 'ak') {
    if (val !== 'son') return cevap();
    const cs = chatState(chat), c = ayarAile(cs) === 'codex';
    await cevap();
    return duzenle(`✔️ ${cs.llm || VLLM} · model ${(c ? cs.cxModel : cs.model) || 'varsayılan'} · efor ${(c ? cs.cxEfor : cs.efor) || 'varsayılan'}`);
  }
  if (tip === 'm') return sonuc(modelSec(chat, val));
  if (tip === 'yeni') return sonuc(yeniOturum(chat));
  if (tip === 'ana') return sonuc(projeyeGec(chat, VARSAYILAN.get(chat) ?? 'pps'));
  if (tip === 'stop') {
    const ok = durdur(chat);
    await cevap(ok ? '⏹ Durduruluyor' : 'Çalışan iş yok');
    return ok ? null : tg('editMessageReplyMarkup', { chat_id: chat, message_id: mid, reply_markup: kb([]) });
  }
  if (tip === 'usage') { cevap(val === 'yeni' ? '' : val.startsWith('!') ? 'Güncellendi' : ''); return val === 'yeni' ? usageGoster(chat) : usageGoster(chat, mid, val); }
  if (tip === 'r') return sonuc(oturumaDon(chat, val));
  if (tip === 'rs' || tip === 'rsa') { await cevap(); return ekran(resumeEkrani(chat, Number(val) || 0, tip === 'rsa')); }
  if (tip === 'durum') { await cevap('Güncellendi'); return ekran(durumEkrani(chat)); }
  if (tip === 'menu' && EKRANLAR[val]) {
    if (val === 'kisiler' && !yonetici(chat)) return cevap();
    await cevap();
    return YERINDE.has(val) ? ekran(EKRANLAR[val](chat)) : goster(chat, EKRANLAR[val]);
  }
  if (tip === 'q') {
    const q = queues.get(chat) ?? [];
    if (!q.length) { await cevap('Kuyruk boş'); return duzenle('Kuyruk boş.'); }
    if (val === 'temizle') { queues.set(chat, []); tepkiBitir(chat, '🗑 silindi', [...(chatState(chat).tepki?.bekleyen ?? [])]); await cevap('Temizlendi'); return duzenle(`🗑 ${q.length} mesaj kuyruktan çıkarıldı.`); }
    if (val === 'simdi') {
      const ok = stopRun(chat, true);
      await cevap(ok ? 'İş kesildi, kuyruk gönderiliyor' : 'Çalışan iş yok');
      return duzenle(ok ? `⏩ İş kesildi; sıradaki ${q.length} mesaj şimdi gönderiliyor.` : 'Çalışan iş yok; kuyruk bir sonraki işle gider.');
    }
  }
  if (tip === 'k' && yonetici(chat)) {
    const [islem, id] = val.split(':');
    const t = await yonet(chat, islem, ALLOWED.has(Number(id)) ? Number(id) : undefined);
    await cevap(t);
    return ekran(kisilerEkrani());
  }
  // terminaldeki claude'un sorusu (sq: seçim · sm: çoklu işaret · sk: çoklu tamam) · izin (iz) · sg: terminalde cevaplanacak
  if (['sq', 'sm', 'sk', 'sg', 'iz'].includes(tip)) {
    const [id, k] = val.split(':');
    const b = bekleyenler.get(id);
    if (!b || b.chat !== chat || b.sonuc) { await cevap('Bu soru artık geçerli değil.'); return tg('editMessageReplyMarkup', { chat_id: chat, message_id: mid, reply_markup: kb([]) }); }
    if (tip === 'sg') { sonuclandir(id, { gec: true }); await cevap('Terminalde'); return duzenle(`${cq.message.text}\n\n🖥 Terminalde cevaplanacak.`); }
    if (tip === 'iz') {
      sonuclandir(id, { karar: k === 'a' ? 'allow' : 'deny' });
      await cevap(k === 'a' ? 'İzin verildi' : 'Reddedildi');
      return duzenle(`${cq.message.text}\n\n${k === 'a' ? '✅ İzin verildi' : '❌ Reddedildi'}`);
    }
    const o = b.questions[b.i]?.options ?? [];
    if (tip === 'sq') { await cevap(); return soruCevap(id, o[Number(k)]?.label ?? ''); }
    if (tip === 'sm') { const n = Number(k); if (b.secili.has(n)) b.secili.delete(n); else b.secili.add(n); await cevap(); return ekran(soruEkrani(b, id)); }
    if (!b.secili.size) return cevap('En az birini işaretle');
    await cevap();
    return soruCevap(id, [...b.secili].sort((x, y) => x - y).map((n) => o[n]?.label).filter(Boolean).join(', '));
  }
  if (tip === 'tg') { await cevap(); return terminalIslem(chat, val); }
  if (tip === 'pn') {   // kontrol paneli: sonuç kısa bildirim olarak görünür, panel kendini günceller (mesajın yerine yazılmaz)
    if (val === 'yenile') { await cevap('Güncellendi'); return panelYenile(chat, true); }
    if (val === 'dur') return cevap(durdur(chat) ? '⏹ Durduruluyor' : 'Çalışan iş yok');
    if (val === 'kapat') { await cevap('Terminal kapatılıyor'); await terminalKapat(chat); return panelYenile(chat, true); }
    if (val === 'yeni') {
      const t = yeniOturum(chat);
      await cevap(t.split('\n')[0]);
      return t === MESGUL ? null : send(chat, t, true);
    }
  }
  return cevap('Bu buton artık geçerli değil.');
}

async function handle(chat, msg) {
  const cs = chatState(chat);
  const text = (msg.text ?? msg.caption ?? '').trim();
  const [cmd0, ...rest] = text.split(/\s+/);
  const cmd = cmd0.replace(/@\w+$/, '').toLowerCase();
  const arg = rest.join(' ').trim();
  const R = runs.get(chat);

  if (cmd === '/start' && yonetici(chat)) menuKur().catch(() => {});   // yeni bot: yönetici menüsü ancak ilk /start'tan sonra kurulabilir
  if (cmd === '/start' || cmd === '/yardim' || cmd === '/yardım' || cmd === '/help') return goster(chat, yardimEkrani);

  // ---- yönetici: /kes <ad> · /ac <ad> · /durdur <ad> · /kisiler
  if (yonetici(chat) && ['/kes', '/ac', '/aç', '/kisiler', '/kişiler'].includes(cmd) || (yonetici(chat) && cmd === '/durdur' && arg)) {
    if (cmd === '/kisiler' || cmd === '/kişiler' || !arg) return goster(chat, kisilerEkrani);
    return send(chat, await yonet(chat, cmd === '/aç' ? 'ac' : cmd.slice(1), kisiBul(arg)));
  }
  if (cmd === '/durum') return goster(chat, durumEkrani);
  if (cmd === '/usage' || cmd === '/kota') return usageGoster(chat, null, arg.toLowerCase());
  if (cmd === '/resume' || cmd === '/devam' || cmd === '/oturum') return arg ? send(chat, oturumaDon(chat, arg)) : goster(chat, resumeEkrani);
  if (cmd === '/kuyruk') return goster(chat, kuyrukEkrani);
  if (cmd === '/durdur' || cmd === '/dur' || (DUR.test(text) && text.length <= 40))
    return send(chat, durdur(chat) ? '⏹ Durduruldu. Devam için yaz, aynı oturumdan sürer.' : 'Çalışan iş yok.');
  if (cmd === '/proje') return arg ? send(chat, projeyeGec(chat, arg)) : goster(chat, projeEkrani);
  if (cmd === '/ana') return send(chat, projeyeGec(chat, VARSAYILAN.get(chat) ?? 'pps'));
  if ((cmd === '/kapat' || cmd === '/ekran') && !TERMINAL) return send(chat, 'Terminal modu kapalı: işler arka planda (-p) çalışıyor, terminal penceresi yok.');
  if (cmd === '/kapat') return terminalIslem(chat, 'kapat');
  if (cmd === '/panel') return panelGonder(chat);
  if (cmd === '/zaman' || cmd === '/zamanlayici' || cmd === '/hatirlat') return arg && /^(iptal|sil)\s+#?\d+$/i.test(arg) ? send(chat, zamanIptal(chat, arg.match(/\d+/)[0])) : goster(chat, zamanEkrani);
  if (cmd === '/ekran') return terminalIslem(chat, 'ekran');
  if (cmd === '/pc' || cmd === '/kok') return send(chat, projeyeGec(chat, 'pps'));
  if (cmd === '/yeni') return send(chat, yeniOturum(chat));
  if (cmd === '/model') return arg ? send(chat, modelSec(chat, arg)) : goster(chat, EKRANLAR.model);
  if (cmd === '/efor' || cmd === '/effort') return arg ? send(chat, eforSec(chat, arg)) : goster(chat, EKRANLAR.ayar);
  if (cmd === '/llm') return arg ? send(chat, llmSec(chat, arg)) : goster(chat, llmEkrani);
  const isler = tumIsler(chat);
  if (isler.length && !msg.photo && !msg.document && !msg.video && !msg.audio && !msg.voice && durumSorusu(text)) {
    // Durum sorusu mevcut işi ve onun okundu tepkilerini değiştirmez.
    await send(chat, isler.length === 1 ? anlikDurum(isler[0], queues.get(chat)?.length ?? 0)
      : `${isler.length} iş sürüyor.\n\n${isler.map((x, i) => `${i + 1}. «${tekSatir(x.prompt, 60)}»\n${anlikDurum(x, x.P ? 0 : queues.get(chat)?.length ?? 0).replace(/^Buradayım\. /, '')}`).join('\n\n')}`
      + (tasmalar.get(chat)?.length ? `\n\nSırada ${tasmalar.get(chat).length} iş bekliyor (sınır ${IS_EN_COK}).` : ''));
    return tepkiKoy(chat, msg.message_id, '👍');
  }
  // terminal modu: bilinmeyen slash komutları (/compact, /context, /cost …) terminaldeki claude'a yazılır
  if (terminalMi(cs) && /^\/[a-z][\w-]*$/.test(cmd) && !msg.photo && !msg.document) {
    // ekranda seçim/ayar penceresi açanlar terminale yazılmaz: sonraki mesajın Enter'ı o pencerede bir şey seçer
    if (EKRANLI_KOMUTLAR.has(cmd.slice(1))) return send(chat, `${cmd} terminalde etkileşimli bir ekran açar; Telegram'dan çalıştırılmıyor. Gerekirse terminalden kendin yaz.`);
    if (!terminalAcik(cs)) return send(chat, '🖥 Terminal kapalı. Önce bir mesaj yaz, açılsın.');
    await terminaleYaz(chat, 'komut', text);
    return send(chat, `↪️ Terminale yazıldı: ${tekSatir(text, 80)}`, true);
  }
  if (/^\/[a-zçğıöşü_]+$/.test(cmd) && !arg && !msg.photo && !msg.document)   // yazım hatalı komut Claude'a gitmesin
    return sendKb(chat, `Bilinmeyen komut: ${cmd}`, [[btn('📖 Yardım', 'menu:yardim'), btn('📊 Durum', 'menu:durum')]]);

  const parts = [];
  if (text) parts.push(text);
  const att = msg.photo ? [msg.photo.at(-1).file_id, 'foto.jpg']
    : msg.document ? [msg.document.file_id, msg.document.file_name || 'dosya']
    : msg.video ? [msg.video.file_id, msg.video.file_name || 'video.mp4']
    : msg.audio ? [msg.audio.file_id, msg.audio.file_name || 'ses.mp3']
    : msg.voice ? [msg.voice.file_id, 'sesli-mesaj.ogg'] : null;
  if (text || att) tepkiOkundu(chat, msg.message_id);   // indirme uzun sürebilir: 👀 hemen (terminal de -p de)
  if (att) {
    const p = await download(...att, msg);
    parts.push(p ? `(Dosya gönderdi: ${p}${msg.voice ? ' — sesli mesaj' : ''})` : '(Bir dosya gönderdi ama indirilemedi.)');
  }
  if (!parts.length) return;
  const prompt = parts.join('\n');
  if (terminalMi(cs)) return terminaleGonder(chat, prompt);
  // 2026-11-25 (sahip): iş sürerken gelen mesaj varsayılan olarak süren işe ek; paralel yalnız mesajda "paralel" geçince
  // 2026-11-30 (sahip): terminaldeki gibi: ek mesaj süren konuşmaya canlı yazılır, ayrıca bildirim yok (👀 yeter).
  // Girdi kapanmışsa (iş bitiyor) ya da claude dışı AI'da kuyruğa girer, iş bitince aynı oturumda işlenir; yine bildirim yok.
  if (R && !PARALEL_ISTEK.test(text ?? "")) {
    if (R.cwd === cs.cwd && R.ekle?.(prompt)) {
      const t = cs.tepki ??= { tur: [], bekleyen: [] };
      if (t.bekleyen.includes(msg.message_id)) { t.bekleyen = t.bekleyen.filter((m) => m !== msg.message_id); t.tur.push(msg.message_id); save(); }
      return;
    }
    const q = queues.get(chat) ?? []; q.push(prompt); queues.set(chat, q);
    return;
  }
  const n = tumIsler(chat).length;
  if (n >= IS_EN_COK || tasmalar.get(chat)?.length) {
    const l = tasmalar.get(chat) ?? []; l.push({ prompt, mid: msg.message_id }); tasmalar.set(chat, l);
    const t = cs.tepki ??= { tur: [], bekleyen: [] };   // 👀 bu işin; ana turun bekleyenlerine karışmasın
    t.bekleyen = t.bekleyen.filter((m) => m !== msg.message_id); (t.tasma ??= []).push(msg.message_id); save();
    return send(chat, `Sıraya alındı: ${n} iş sürüyor (sınır ${IS_EN_COK}). Sırada ${l.length}. Yer açılınca kendiliğinden başlar.`, true, msg.message_id);
  }
  if (R) {
    await send(chat, `Anlaşıldı. Paralel başlatıldı (${n + 1}. iş). Süren işe ekse oraya aktarılır.`, true, msg.message_id);
    return startRun(chat, prompt, 0, { mid: msg.message_id });
  }
  startRun(chat, prompt);
}

async function poll() {
  const j = await tg('getUpdates', { offset: state.offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
  if (!j.ok) { await sleep(AG_HATASI.has(j.description) ? 500 : 5000); return; }
  for (const u of j.result ?? []) {
    state.offset = u.update_id + 1; save();
    if (u.callback_query) { onCallback(u.callback_query).catch((e) => log('buton hatası', e)); continue; }
    const m = u.message;
    if (!m) continue;
    const chat = m.chat.id;
    if (!ALLOWED.has(chat) || m.chat.type !== 'private') {   // başka kimseyle konuşulmaz: yanıt yok, yalnız log
      log(`yetkisiz sohbet yok sayıldı: chat.id=${chat} tür=${m.chat.type} @${m.from?.username ?? '-'} ${m.from?.first_name ?? ''}`);
      continue;
    }
    if (!yetkili(chat)) {                                      // erişimi yönetici tarafından kapatılmış
      log(`kapalı kişi yok sayıldı: ${ALLOWED.get(chat)} (${chat})`);
      continue;
    }
    handle(chat, m).catch((e) => { log('işleme hatası', e); send(chat, '⚠️ ' + e.message); });   // await yok: iki kişi birbirini beklemesin
  }
}

menuKur().catch((e) => log('menü kurulamadı', e.message));
botAdiPlanla(3000);
if (TERMINAL) kopruBaslat();
for (const [id, c] of Object.entries(state.chats)) {   // yeniden başlamadan kalan canlı durum mesajı sahipsiz kalmasın
  if (c.durumMsg) { tg('deleteMessage', { chat_id: Number(id), message_id: c.durumMsg }); c.durumMsg = null; save(); }
  // 2026-11-25 (sahip, always-on): gelen kutusu kalıcı. Yarıda kalan ana iş aynı oturumda bir kez sürdürülür, kuyruk da arkasından işlenir;
  // ikinci kez yarıda kalırsa ya da 6 saatten eskiyse sürdürülmez (çökme döngüsü olmasın).
  const chat = Number(id), a = c.aktif;
  for (const k of ['paralel', 'tasma']) if (c.tepki?.[k]?.length) { for (const m of c.tepki[k].splice(0)) tepkiKoy(chat, m, '🤷'); save(); }
  if (!TERMINAL && yetkili(chat) && a && a.deneme < 1 && Date.now() - a.at < 6 * 3600000) {
    log('yarıda kalan iş sürdürülüyor', ALLOWED.get(chat), kisaYol(a.cwd));
    send(chat, `↻ Köprü yeniden başladı; yarıda kalan iş sürdürülüyor: «${tekSatir(a.prompt, 80)}»`, true);
    startRun(chat, `(Köprü notu: köprü yeniden başladı ve bu oturumdaki iş yarıda kesildi. Oturumdaki son durumdan devam et; iş zaten bittiyse
kısaca sonucu bildir. Yarıda kalan istek: «${tekSatir(a.prompt, 600)}»)`, 0, null, { cwd: a.cwd, devam: true, deneme: a.deneme + 1, zaman: a.zaman });
    continue;
  }
  if (a) { send(chat, `⚠️ Köprü yeniden başladı; yarıda kalan iş sürdürülmedi${a.deneme >= 1 ? ' (ikinci kez kesildi)' : ''}: «${tekSatir(a.prompt, 80)}». Gerekirse yeniden yaz.`); c.aktif = null; save(); }
  if (!TERMINAL && c.kuyruk?.length && yetkili(chat)) {   // kuyrukta bekleyen ekler kaybolmaz: hemen işlenir (👀'ler o tura geçer)
    log('kalıcı kuyruk işleniyor', ALLOWED.get(chat), c.kuyruk.length);
    startRun(chat, c.kuyruk.splice(0).join('\n\n'));
    continue;
  }
  // -p yolu: yeniden başlayınca paralel ve taşma işleri yok olur; 👀'ler takılı kalmasın
  if (!TERMINAL && (c.tepki?.tur.length || c.tepki?.bekleyen.length)) tepkiBitir(chat, '🤷 bot yeniden başladı', [...c.tepki.bekleyen]);
}
if (!TERMINAL) { setInterval(zamanTick, 30000); setTimeout(zamanTick, 8000); }
for (const [id, c] of Object.entries(state.chats)) {   // terminal modu kapalı: önceden açık kalan sekmeler kapatılır (oturum -p ile sürer)
  if (TERMINAL || !c.terminal) continue;
  terminalKapat(Number(id)).then((k) => k && log('terminal modu kapalı, sekme kapatıldı', ALLOWED.get(Number(id)))).catch((e) => log('sekme kapatılamadı', e.message));
}
for (const [id, c] of Object.entries(state.chats)) {   // bot yeniden başladı: kayıtlı terminal hâlâ o sohbetin, doğru türde sekmesi mi
  if (!TERMINAL || !c.terminal?.pid) continue;
  const chat = Number(id), t = await terminalBul(chat, (x) => x.pid === c.terminal.pid, false);
  if (!t.pid || surecTuru(t) !== llmTuru(c.terminal.llm)) {   // pid başka sürece geçmiş ya da yanlış sekme bağlanmış
    log('kayıtlı terminal geçersiz, unutuldu', ALLOWED.get(chat), 'pid', c.terminal.pid);
    eskiSekmeleriKapat(chat, t.hepsi, null);
    c.terminal = null; save();
  } else if (llmTuru(c.terminal.llm) !== 'claude') codexIzle(chat, c.terminal.session, c.terminal.acilis || Date.now());   // kaydı izlemeye devam
}
log(`bot başladı · pps ${PPS} · izinli: ${[...ALLOWED].map(([id, ad]) => `${ad}(${id})`).join(', ') || 'YOK'}`);
for (;;) {
  try { await poll(); } catch (e) { log('poll', e.message); await sleep(5000); }
}

