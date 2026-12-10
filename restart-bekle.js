// node restart-bekle.js [id]  → o botun state dosyasında çalışan iş kalmayınca pm2 restart atar.
// id yoksa ana bot (pc-telegram, state.json). id "hepsi" ise her özel sohbet botu kendi işi ve kuyruğu boşalınca yenilenir.
const fs = require('fs'), cp = require('child_process'), path = require('path');
const id = (process.argv[2] || '').replace(/[^\w-]/g, '');
const dosyalar = id === 'hepsi'
  ? fs.readdirSync(__dirname).filter((f) => /^state(-[\w-]+)?\.json$/.test(f))
  : [id ? `state-${id}.json` : 'state.json'];
// Her bot ayrı beklenir; süre dolduğu için çalışan iş kesilmez.
const bekleyen = new Map(dosyalar.map((f) => [f, 0]));
const iv = setInterval(() => {
  for (const [f, sayi] of bekleyen) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8'));
      const busy = Object.values(s.chats ?? {}).some((c) => c.childPid || c.paralelPid?.length || c.tepki?.bekleyen?.length || c.tepki?.tur?.length || c.tepki?.paralel?.length || c.tepki?.tasma?.length);
      if (busy) { bekleyen.set(f, 0); continue; }
      if (sayi < 1) { bekleyen.set(f, sayi + 1); continue; }
      const suffix = f.slice(5, -5);
      if (!/^(?:-[\w-]+)?$/.test(suffix)) continue;
      bekleyen.delete(f);
      cp.exec(`pm2 restart pc-telegram${suffix}`, { cwd: __dirname, windowsHide: true }, (err) => {
        if (err) { console.error(err.message); process.exitCode = 1; }
        else console.log(`yenilendi: pc-telegram${suffix}`);
      });
    } catch { bekleyen.set(f, 0); }
  }
  if (!bekleyen.size) clearInterval(iv);
}, 3000);
