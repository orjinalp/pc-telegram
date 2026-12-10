// pm2 startOrRestart ecosystem.config.cjs  ·  pm2 stop|restart|logs pc-telegram  ·  açılış: Startup/pc_telegram.bat
// Çoklu bot: botlar/<id>.env dosyası olan her id için ayrı süreç (pc-telegram-<id>), aynı bot.mjs, ayrı state-<id>.json ve log.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// .env'de CLAUDE_BIN / PPS_DIR verilirse onlar geçerli olur (pm2 env'i .env'den önce gelir, bu yüzden burada yalnız varsayılan)
const ortak = {
  CLAUDE_BIN: process.env.CLAUDE_BIN || (process.platform === 'win32' ? path.join(os.homedir(), '.local', 'bin', 'claude.exe') : 'claude'),
  PPS_DIR: process.env.PPS_DIR || path.join(os.homedir(), 'Desktop', 'pps'),
};
// Linux sunucuda yollar .env'den gelsin (pm2 env'i .env'i ezer)
if (process.platform !== 'win32') { if (!process.env.PPS_DIR) delete ortak.PPS_DIR; if (!process.env.CLAUDE_BIN) delete ortak.CLAUDE_BIN; }
const uygulama = (id) => ({
  name: id ? `pc-telegram-${id}` : 'pc-telegram',
  script: path.join(__dirname, 'bot.mjs'),
  cwd: __dirname,
  autorestart: true,
  restart_delay: 5000,
  max_restarts: 20,
  kill_timeout: 3000,
  out_file: path.join(__dirname, 'logs', id ? `out-${id}.log` : 'out.log'),
  error_file: path.join(__dirname, 'logs', id ? `err-${id}.log` : 'err.log'),
  time: true,
  env: id ? { ...ortak, BOT_ID: id } : ortak,
});

let ekBotlar = [];
try {
  ekBotlar = fs.readdirSync(path.join(__dirname, 'botlar'))
    .filter((f) => /^[\w-]+\.env$/.test(f)).map((f) => f.slice(0, -4)).sort();
} catch {}

// Proje grupları: gruplar/<id>.env olan her id için grup.mjs (pc-telegram-grup-<id>)
let gruplar = [];
try {
  gruplar = fs.readdirSync(path.join(__dirname, 'gruplar')).filter((f) => /^[\w-]+\.env$/.test(f)).map((f) => f.slice(0, -4)).sort();
} catch {}
const grup = (id) => ({
  name: `pc-telegram-grup-${id}`,
  script: path.join(__dirname, 'grup.mjs'),
  cwd: __dirname,
  autorestart: true,
  restart_delay: 5000,
  max_restarts: 20,
  kill_timeout: 3000,
  out_file: path.join(__dirname, 'logs', `grup-${id}.log`),
  error_file: path.join(__dirname, 'logs', `grup-${id}-err.log`),
  time: true,
  env: { ...ortak, GRUP: id },
});

// PATH'te python yoksa (açılışta pm2 bulamıyordu) kullanıcı kurulumundaki Python3xx'i kullan.
function pythonBul() {
  if (process.env.ARAMA_PYTHON) return process.env.ARAMA_PYTHON;
  if (process.platform !== 'win32') return 'python3';
  const kok = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python');
  try { for (const d of require('fs').readdirSync(kok).sort().reverse()) { const p = path.join(kok, d, 'python.exe'); if (require('fs').existsSync(p)) return p; } } catch {}
  return 'python';
}

const arama = {
  name: 'pc-telegram-arama',
  script: path.join(__dirname, 'arama', 'canli.py'),
  interpreter: pythonBul(),
  cwd: __dirname,
  autorestart: true,
  restart_delay: 10000,
  max_restarts: 5,
  stop_exit_codes: [78], // Telegram girişi yoksa yeniden başlatma döngüsüne girme.
  out_file: path.join(__dirname, 'logs', 'arama.log'),
  error_file: path.join(__dirname, 'logs', 'arama-err.log'),
  time: true,
  env: { PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
};

module.exports = { apps: [uygulama(''), ...ekBotlar.map(uygulama), ...gruplar.map(grup), arama] };
