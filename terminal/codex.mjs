// Telegram terminalinde codex'i başlatır: node codex.mjs <ayar.json>  (ayar: { args: [...] }; bot yazar)
// cmd satırında tırnak/özel karakter derdi olmasın diye argümanlar (uzun Telegram bağlamı dahil) dosyadan okunur.
// codex.cmd yerine npm paketinin codex.js'i doğrudan çalıştırılır; bulunamazsa CODEX_BIN (varsayılan codex) kabukla.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const { args = [] } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8').replace(/^﻿/, ''));
let prefix = '';   // npm global klasörü node sürümünden ayrı olabilir (~/.npmrc)
try { prefix = fs.readFileSync(path.join(process.env.USERPROFILE || process.env.HOME || '', '.npmrc'), 'utf8').match(/^\s*prefix\s*=\s*(.+?)\s*$/m)?.[1] ?? ''; } catch {}
const js = process.env.CODEX_JS || [path.dirname(process.execPath), prefix, process.env.APPDATA && path.join(process.env.APPDATA, 'npm')]
  .filter(Boolean).map((k) => path.join(k, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')).find((a) => fs.existsSync(a)) || '';
const c = fs.existsSync(js)
  ? spawn(process.execPath, [js, ...args], { stdio: 'inherit' })
  : spawn(process.env.CODEX_BIN || 'codex', args.map((a) => `"${String(a).replace(/"/g, '\\"')}"`), { stdio: 'inherit', shell: true });
for (const s of ['SIGINT', 'SIGBREAK']) process.on(s, () => {});   // Ctrl+C codex'e gider, başlatıcı onunla birlikte kapanır
c.on('exit', (code) => process.exit(code ?? 0));
c.on('error', (e) => { console.error('codex açılamadı:', e.message); process.exit(1); });
