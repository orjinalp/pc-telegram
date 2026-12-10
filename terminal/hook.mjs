// Telegram terminallerinin hook'ları → bot köprüsü (127.0.0.1). Ayar dosyalarına terminal/kur.mjs ekler.
// Yalnız bot'un açtığı terminalde iş yapar: orada cmd "set TG_KOPRU=<port>/<chatId>" ile claude'u başlatır. Diğer oturumlarda hemen çıkar.
//   SessionStart:      terminal kendini bota tanıtır (claude pid'i, oturum), Telegram bağlamı claude'a eklenir
//   UserPromptSubmit:  tur başladı (terminalden elle yazıldıysa Telegram'a da yansır)
//   PreToolUse:        durum mesajının son adımı (⚙️ …) · AskUserQuestion → Telegram butonları, seçilen cevap claude'a
//   PermissionRequest: izin sorusu → Telegram butonları
//   Stop:              turun son yanıtı Telegram'a
//   StopFailure:       tur API hatasıyla bitti (giriş düşmüş, limit, sunucu…): Stop yerine gelir, hata Telegram'a
// Köprüye ulaşılamazsa hiçbir şey yapmaz: claude normal davranır (soru/izin terminalde çıkar).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [PORT, CHAT] = String(process.env.TG_KOPRU || '').split('/');
if (!PORT || !CHAT) process.exit(0);

const cik = (o) => { if (o) process.stdout.write(JSON.stringify(o)); process.exit(0); };
let ANAHTAR = '';
try { ANAHTAR = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'calisma', `kopru-${PORT}.json`), 'utf8')).anahtar; } catch { cik(); }
const kopru = async (yol, govde, ms = 8000) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${yol}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-kopru': ANAHTAR },
    body: JSON.stringify({ chat: CHAT, ...govde }), signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
// soru/izin köprüde bekler: 25 sn'lik uzun yoklamalarla sonuç gelene kadar sor
const bekle = async (id) => { for (;;) { const c = await kopru('/hook/cevap', { id }, 60000); if (!c.bekle) return c; } };

let girdi = '';
for await (const p of process.stdin) girdi += p;
let h; try { h = JSON.parse(girdi); } catch { cik(); }
const ortak = { session_id: h.session_id, cwd: h.cwd };

try {
  switch (h.hook_event_name) {
    case 'SessionStart': {
      const r = await kopru('/hook/basla', { ...ortak, source: h.source, ppid: process.ppid }, 20000);
      cik(r.baglam ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: r.baglam } } : null);
    }
    case 'UserPromptSubmit': await kopru('/hook/basladi', { ...ortak, prompt: h.prompt ?? '' }); cik();
    case 'Stop': await kopru('/hook/bitti', { ...ortak, metin: h.last_assistant_message ?? '' }); cik();
    case 'StopFailure': await kopru('/hook/hata', { ...ortak, hata: h.error ?? 'unknown', metin: h.last_assistant_message ?? '' }); cik();
    case 'PreToolUse': {
      if (h.tool_name !== 'AskUserQuestion') {
        await kopru('/hook/arac', { ...ortak, tool_name: h.tool_name, tool_input: h.tool_input ?? {} });
        cik();
      }
      const { id } = await kopru('/hook/soru', { ...ortak, questions: h.tool_input?.questions ?? [] });
      if (!id) cik();
      const c = await bekle(id);
      if (!c.answers) cik();   // "terminalde cevaplayacağım" → soru terminalde çıkar
      cik({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...h.tool_input, answers: c.answers } } });
    }
    case 'PermissionRequest': {
      const { id } = await kopru('/hook/izin', { ...ortak, tool_name: h.tool_name, tool_input: h.tool_input ?? {} });
      if (!id) cik();
      const c = await bekle(id);
      if (c.karar === 'allow') cik({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
      if (c.karar === 'deny') cik({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Kullanıcı Telegram\'dan reddetti.' } } });
      cik();
    }
  }
} catch { cik(); }
cik();
