import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { durumSorusu, durumKaydet, anlikDurum } from './run-status.mjs';

test('gündelik durum soruları; yeni iş ve karma mesajlar ayrılır', () => {
  for (const text of ['napıyon', 'la napıyon mk', 'NAPIYORSUN?', 'naptın?', 'ne yapıyorsun', 'cevap niye vermiyin bana', 'orada mısın?', 'bitti mi']) assert.equal(durumSorusu(text), true, text);
  for (const text of ['naptın? sonra logoyu değiştir', 'ne yaptın raporunu dosyaya yaz', 'bu fonksiyon ne yapıyor', 'sunucuyu yeniden başlat', 'dur', '']) assert.equal(durumSorusu(text), false, text);
});

test('yalnız görünen çıktı kullanılır; eski bilgiye yaş eklenir', () => {
  const r = { started: Date.now() - 180000 };
  durumKaydet(r, { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'gizli' }, { type: 'tool_use', name: 'Bash', input: { command: 'secret-command', description: 'Bot yanıtını bekle ve oku' } }] } }, 'claude');
  assert.equal(r.durumNotu, 'Bot yanıtını bekle ve oku');
  durumKaydet(r, { parent_tool_use_id: 'x', type: 'assistant', message: { content: [{ type: 'text', text: 'alt ajan' }] } }, 'claude');
  assert.equal(r.durumNotu, 'Bot yanıtını bekle ve oku');
  assert.match(anlikDurum(r, 2, Date.now() + 120000), /2 dk önce/);
  assert.doesNotMatch(anlikDurum(r), /secret-command|gizli|alt ajan/);
  durumKaydet(r, { type: 'item.started', item: { type: 'command_execution', command: 'secret' } }, 'codex');
  assert.equal(r.durumNotu, 'Komut çalıştırılıyor.');
});

// handle'ı bot.mjs'ten kesip sahte bağımlılıklarla çalıştırır.
function handleKur({ run, ekle, isEnCok = 2, cwd = 'proje' } = {}) {
  const source = fs.readFileSync(new URL('./bot.mjs', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('async function handle(chat, msg)'), source.indexOf('\nasync function poll()'));
  const [, desen, bayrak] = source.match(/const PARALEL_ISTEK = \/(.*)\/([a-z]*);/);
  const t = { sent: [], reactions: [], read: [], started: [], queue: [], paraleller: new Map(), cs: { cwd }, run };
  if (run) Object.assign(run, { cwd: run.cwd ?? cwd, ekle });
  t.context = vm.createContext({
    runs: new Map(run ? [[1, run]] : []), queues: new Map([[1, t.queue]]), chatState: () => t.cs, save: () => {}, tasmalar: new Map(), IS_EN_COK: isEnCok,
    yonetici: () => true, DUR: /^dur$/, terminalMi: () => false, PARALEL_ISTEK: new RegExp(desen, bayrak),
    send: async (chat, text) => t.sent.push(text), tepkiKoy: (chat, mid, emoji) => t.reactions.push([mid, emoji]),
    tepkiOkundu: (chat, mid) => t.read.push(mid), durumSorusu, anlikDurum, paraleller: t.paraleller, tekSatir: (x, n) => String(x).slice(0, n),
    tumIsler: (chat) => [t.context.runs.get(chat), ...(t.paraleller.get(chat) ?? [])].filter(Boolean),
    startRun: (chat, prompt, hop, P) => { t.started.push([prompt, P?.mid]); const l = t.paraleller.get(chat) ?? new Set(); l.add({ prompt, P, started: Date.now() }); t.paraleller.set(chat, l); },
  });
  vm.runInContext(handler, t.context);
  return t;
}

test('handle: durum sorusu anında yanıtlanır, işe dokunmaz', async () => {
  const run = { started: Date.now(), durumNotu: 'Test sürüyor.', prompt: 'ana iş' };
  const t = handleKur({ run, ekle: () => { throw new Error('ekleme olmamalı'); } });
  await t.context.handle(1, { text: 'napıyon', message_id: 7 });
  assert.match(t.sent[0], /Test sürüyor/);
  assert.equal(t.context.runs.get(1), run);
  assert.deepEqual(t.read, []);
  assert.deepEqual(t.reactions, [[7, '👍']]);
  assert.deepEqual(t.started, []);
});

test('handle: iş sürerken gelen mesaj süren konuşmaya canlı eklenir, bildirim yok', async () => {
  const eklenen = [];
  const t = handleKur({ run: { started: Date.now(), prompt: 'ana iş' }, ekle: (p) => (eklenen.push(p), true) });
  t.cs.tepki = { tur: [], bekleyen: [8] };
  await t.context.handle(1, { text: 'logoyu yeşil yap', message_id: 8 });
  assert.deepEqual(eklenen, ['logoyu yeşil yap']);
  assert.deepEqual(t.read, [8]);
  assert.deepEqual(t.sent, []);
  assert.deepEqual(t.queue, []);
  assert.deepEqual(t.started, []);
  assert.deepEqual(t.cs.tepki, { tur: [8], bekleyen: [] });   // 👀 süren turun oldu
});

test('handle: girdi kapalıysa ya da klasör farklıysa kuyruğa girer, bildirim yok', async () => {
  const t = handleKur({ run: { started: Date.now(), prompt: 'ana iş' }, ekle: () => false });
  await t.context.handle(1, { text: 'menüyü düzelt', message_id: 9 });
  assert.deepEqual(t.queue, ['menüyü düzelt']);
  const t2 = handleKur({ run: { started: Date.now(), prompt: 'ana iş', cwd: 'baska' }, ekle: () => { throw new Error('farklı klasöre eklenmemeli'); } });
  await t2.context.handle(1, { text: 'menüyü düzelt', message_id: 9 });
  assert.deepEqual(t2.queue, ['menüyü düzelt']);
  assert.deepEqual([...t.sent, ...t2.sent], []);
});

test('handle: "paralel" geçen mesaj ayrı iş açar, sınırda sıraya girer', async () => {
  const t = handleKur({ run: { started: Date.now(), prompt: 'ana iş' }, ekle: () => { throw new Error('ekleme olmamalı'); } });
  await t.context.handle(1, { text: 'paralel: logoyu yeşil yap', message_id: 8 });
  assert.deepEqual(t.started, [['paralel: logoyu yeşil yap', 8]]);
  assert.match(t.sent[0], /Paralel başlatıldı/);
  await t.context.handle(1, { text: 'ayrı iş olarak menüyü düzelt', message_id: 9 });
  assert.equal(t.started.length, 1);
  assert.equal(JSON.stringify(t.context.tasmalar.get(1)), JSON.stringify([{ prompt: 'ayrı iş olarak menüyü düzelt', mid: 9 }]));
  assert.equal(JSON.stringify(t.cs.tepki.tasma), '[9]');
  assert.match(t.sent[1], /Sıraya alındı/);
  await t.context.handle(1, { text: 'napıyon', message_id: 10 });
  assert.match(t.sent[2], /2 iş sürüyor/);
  assert.match(t.sent[2], /Sırada 1 iş bekliyor/);
});

test('handle: iş yokken mesaj yeni iş başlatır', async () => {
  const t = handleKur();
  await t.context.handle(1, { text: 'merhaba', message_id: 5 });
  assert.deepEqual(t.started, [['merhaba', undefined]]);
  assert.deepEqual(t.read, [5]);
});
