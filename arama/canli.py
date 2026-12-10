# Telegram sesli arama ↔ Codex canlı ses (ChatGPT aboneliği, API anahtarı yok).
# İkinci hesabın oturumu (userbot/codex.session) açık durur; izinli kişi arayınca (ya da ara.txt'ye id yazılınca) görüşme
# açılır. Görüşme sesi WebRTC ile Codex'in realtime v3 oturumuna (codex app-server → thread/realtime/start) akar,
# modelin sesi görüşmeye geri basılır. Codex'in iş yapması gerekirse realtime oturum işi kendi Codex thread'ine devreder.
# Çalıştır: python canli.py
import asyncio, fractions, json, os, sys, time
import numpy as np
GIZLI = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW: pm2 altında her alt süreç yeni terminal açmasın
from av import AudioFrame
from aiortc import RTCPeerConnection, RTCSessionDescription, MediaStreamTrack
from telethon import TelegramClient
from pytgcalls import PyTgCalls, filters
from pytgcalls.types import MediaStream, RecordStream, ChatUpdate, Device, Direction, ExternalMedia
from pytgcalls.types.raw import AudioParameters

HERE = os.path.dirname(os.path.abspath(__file__))
PPS = os.path.abspath(os.path.join(HERE, '..', '..'))
CODEX_JS = os.path.join(os.environ.get('APPDATA', ''), 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
SES = os.environ.get('SES', 'cove')         # v3 sesleri: juniper, maple, spruce, ember, vale, breeze, arbor, sol, cove
ORAN = 48000
KARE = ORAN // 100 * 2                      # 10 ms mono s16le = 960 bayt
ENV = {}
try:
    for s in open(os.path.join(HERE, '..', '.env'), encoding='utf-8'):
        if '=' in s and not s.lstrip().startswith('#'): k, v = s.strip().split('=', 1); ENV[k] = v
except FileNotFoundError: pass
OTURUM_ADI = ENV.get('ARAMA_OTURUM', 'codex')   # userbot/<ad>.session
OTURUM = os.path.join(HERE, '..', 'userbot', OTURUM_ADI)
IZINLI = {int(x) for x in (ENV.get('ARAMA_IZINLI') or ENV.get('TELEGRAM_ALLOWED', '').split(',')[0].split(':')[0]).split(',') if x.strip().isdigit()}
TALIMAT = ('Kullanıcıyla Telegram üzerinden telefonda canlı konuşuyorsun. Her zaman Türkçe konuş; kullanıcının sözü başka dil gibi anlaşılsa da Türkçe yanıt ver. Doğal ve kısa konuş. '
           'Bilgisayarda bir şey yapman ya da bakman gerekirse işi Codex\'e devret ve sonucu sesli özetle.')

def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

client = TelegramClient(OTURUM, 2040, 'b18441a1ff607e10a989891a5462e627',
                        device_model='PC', system_version='Windows 11', app_version='5.0')
app = PyTgCalls(client)

class TelegramdanGelen(MediaStreamTrack):
    """Görüşmeden gelen sesi (48 kHz mono) 20 ms'lik karelerle WebRTC'ye verir; ses yoksa sessizlik."""
    kind = 'audio'
    def __init__(self):
        super().__init__(); self.tampon = bytearray(); self.pts = 0; self.t0 = None
    async def recv(self):
        n = ORAN // 50
        if self.t0 is None: self.t0 = time.monotonic()
        bekle = self.t0 + self.pts / ORAN - time.monotonic()
        if bekle > 0: await asyncio.sleep(bekle)
        if len(self.tampon) > ORAN * 2 // 2: del self.tampon[:-ORAN // 5 * 2]   # 0,5 sn'den fazla birikirse eskiyi at
        if len(self.tampon) >= n * 2: veri = bytes(self.tampon[:n * 2]); del self.tampon[:n * 2]
        else: veri = bytes(n * 2)
        f = AudioFrame.from_ndarray(np.frombuffer(veri, np.int16).reshape(1, -1), format='s16', layout='mono')
        f.sample_rate = ORAN; f.pts = self.pts; f.time_base = fractions.Fraction(1, ORAN); self.pts += n
        return f

class Codex:
    """codex app-server ile realtime oturum: JSON-RPC stdio + WebRTC."""
    def __init__(self): self.p = None; self.no = 0; self.bekleyen = {}; self.sdp = None; self.pc = None; self.tid = None
    async def istek(self, method, params):
        self.no += 1; f = asyncio.get_event_loop().create_future(); self.bekleyen[self.no] = f
        self.p.stdin.write((json.dumps({'jsonrpc': '2.0', 'id': self.no, 'method': method, 'params': params}) + '\n').encode())
        await self.p.stdin.drain(); return await asyncio.wait_for(f, 60)
    async def _oku(self):
        async for s in self.p.stdout:
            try: m = json.loads(s)
            except ValueError: continue
            if 'id' in m and m['id'] in self.bekleyen:
                self.bekleyen.pop(m['id']).set_result(m); continue
            met, pr = m.get('method', ''), m.get('params') or {}
            if met == 'thread/realtime/sdp': self.sdp.set_result(pr['sdp'])
            elif met == 'thread/realtime/transcript/done': log(pr.get('role'), ':', (pr.get('text') or pr.get('transcript') or '')[:200])
            elif met == 'thread/realtime/error': log('realtime hata:', pr.get('message', '')[:300])
            elif met == 'thread/realtime/closed': log('realtime kapandı:', pr.get('reason'))
            elif 'id' in m and 'method' in m:          # sunucudan onay isteği: görüşmede soracak kimse yok, reddet
                log('onay isteği reddedildi:', met)
                self.p.stdin.write((json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': {'decision': 'decline'}}) + '\n').encode())
    async def _hata(self):
        async for s in self.p.stderr:
            t = s.decode(errors='replace').strip()
            if 'ERROR' in t: log('codex:', t[-300:])
    async def hazirla(self):
        """app-server + thread aramadan önce açılır; görüşmede yalnız realtime başlar."""
        self.p = await asyncio.create_subprocess_exec('node', CODEX_JS, 'app-server', cwd=PPS, creationflags=GIZLI, limit=2 ** 24,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        asyncio.create_task(self._oku()); asyncio.create_task(self._hata())
        await self.istek('initialize', {'clientInfo': {'name': 'tg-arama', 'version': '0.1'}, 'capabilities': {'experimentalApi': True}})
        self.p.stdin.write(b'{"jsonrpc":"2.0","method":"initialized"}\n')
        log('codex: app-server hazır')
        t = await self.istek('thread/start', {'cwd': PPS})   # Codex'in varsayılan sandbox'ı
        self.tid = t['result']['thread']['id']
        self.giris = TelegramdanGelen(); self.cikis = None
        self.pc = RTCPeerConnection(); self.pc.addTrack(self.giris); self.pc.createDataChannel('oai-events')
        @self.pc.on('track')
        def iz(track):
            async def topla():
                while True:
                    try: f = await track.recv()
                    except Exception: return
                    a = f.to_ndarray()
                    if a.dtype != np.int16: a = (np.clip(a, -1, 1) * 32767).astype(np.int16)
                    a = a.reshape(-1, len(f.layout.channels))[:, 0] if len(f.layout.channels) > 1 else a.reshape(-1)
                    if f.sample_rate != ORAN: a = np.interp(np.arange(0, len(a), f.sample_rate / ORAN), np.arange(len(a)), a).astype(np.int16)
                    if self.cikis: self.cikis(a.tobytes())
                    if g: g.giden += a.nbytes; g.tepe_giden = max(g.tepe_giden, int(np.abs(a).max(initial=0)))
            asyncio.ensure_future(topla())
        await self.pc.setLocalDescription(await self.pc.createOffer())
    async def baslat(self, giris, cikis):
        self.giris.tampon = giris.tampon; self.cikis = cikis   # görüşmenin tamponu ortak
        self.sdp = asyncio.get_event_loop().create_future()
        await self.istek('thread/realtime/start', {'threadId': self.tid, 'outputModality': 'audio', 'version': 'v3', 'voice': SES,
            'transport': {'type': 'webrtc', 'sdp': self.pc.localDescription.sdp}, 'realtimeStartInstructions': TALIMAT})
        await self.pc.setRemoteDescription(RTCSessionDescription(await asyncio.wait_for(self.sdp, 30), 'answer'))
        log('codex canlı ses bağlandı, thread', self.tid)
    async def kapat(self):
        try:
            if self.tid: await asyncio.wait_for(self.istek('thread/realtime/stop', {'threadId': self.tid}), 5)
        except Exception: pass
        if self.pc: await self.pc.close()
        if self.p:
            try: self.p.kill()
            except ProcessLookupError: pass

class Gorusme:
    def __init__(self, chat):
        self.chat = chat; self.cikis = bytearray(); self.giris = TelegramdanGelen(); self.codex = None; self.isler = []
        self.gelen = 0; self.giden = 0; self.tepe_gelen = 0; self.tepe_giden = 0   # teşhis: Telegram'dan gelen / Codex'ten gelen bayt

g: Gorusme | None = None
hazir: asyncio.Task | None = None   # bir sonraki görüşme için önceden açılan Codex

async def _yeni_codex():
    c = Codex(); await c.hazirla(); log('codex hazır bekliyor'); return c

def isit():
    global hazir
    hazir = asyncio.create_task(_yeni_codex())

async def codex_al():
    global hazir
    t, hazir = hazir, None
    try:
        if t: return await t
    except Exception as e: log('hazır codex açılamamıştı', type(e).__name__, e)
    c = Codex(); await c.hazirla(); return c

async def yayinci():
    """Her 10 ms'de görüşmeye bir kare basar: Codex'in sesi varsa o, yoksa sessizlik."""
    sessiz = bytes(KARE); t0 = time.monotonic(); n = 0
    while g:
        if len(g.cikis) >= KARE: kare = bytes(g.cikis[:KARE]); del g.cikis[:KARE]
        else: kare = sessiz
        try: await app.send_frame(g.chat, Device.MICROPHONE, kare)
        except Exception: pass
        n += 1
        bekle = t0 + n * 0.01 - time.monotonic()
        if bekle > 0: await asyncio.sleep(bekle)
        elif bekle < -0.2: t0 = time.monotonic(); n = 0

async def sayac():
    while g:
        await asyncio.sleep(5)
        if g: g_ = g
        if g: log(f'ses: telegramdan {g.gelen} B tepe {g.tepe_gelen}, codexten {g.giden} B tepe {g.tepe_giden}, webrtc', g.codex.pc.connectionState if g.codex and g.codex.pc else '-')

@app.on_update(filters.stream_frame(Direction.INCOMING))
async def gelen_ses(_, u):
    if not g or u.chat_id != g.chat: return
    for f in u.frames: g.giris.tampon += f.frame; g.gelen += len(f.frame); g.tepe_gelen = max(g.tepe_gelen, int(np.abs(np.frombuffer(f.frame, np.int16)).max(initial=0)))

async def baglan(chat):
    global g
    g = Gorusme(chat)
    ses = AudioParameters(ORAN, 1)
    log('bağlanıyor')
    try:
        await app.play(chat, MediaStream(ExternalMedia.AUDIO, ses))
        log('görüşme açıldı')
        await app.record(chat, RecordStream(True, ses))
    except Exception as e:
        log('görüşme kurulamadı', type(e).__name__, e); g = None; return
    g.isler.append(asyncio.create_task(yayinci()))
    g.isler.append(asyncio.create_task(sayac()))
    bu = g
    try:
        c = await codex_al()
        if g is not bu: await c.kapat(); return   # bu arada kapatıldı
        bu.codex = c
        await c.baslat(bu.giris, lambda b: bu.cikis.extend(b) if g is bu else None)
    except Exception as e: log('codex bağlanamadı', type(e).__name__, e)

@app.on_update(filters.chat_update(ChatUpdate.Status.INCOMING_CALL))
async def gelen_arama(_, u):
    if u.chat_id not in IZINLI: log('izinsiz arama, açılmadı:', u.chat_id); return
    if g: log('zaten görüşmedeyim'); return
    log('arama geldi:', u.chat_id); await baglan(u.chat_id)

@app.on_update(filters.chat_update(ChatUpdate.Status.DISCARDED_CALL | ChatUpdate.Status.LEFT_CALL))
async def kapandi(_, u):
    global g
    if not g or u.chat_id != g.chat: return
    log('görüşme bitti'); eski, g = g, None
    for t in eski.isler: t.cancel()
    if eski.codex: await eski.codex.kapat()
    isit()

async def ara_istekleri():
    """ara.txt'ye izinli bir kullanıcı id'si yazılınca o kişiyi arar."""
    yol = os.path.join(HERE, 'ara.txt')
    while True:
        await asyncio.sleep(1)
        if not os.path.exists(yol): continue
        hedef = open(yol, encoding='utf-8').read().strip(); os.remove(yol)
        if not hedef.isdigit() or int(hedef) not in IZINLI: log('ara.txt geçersiz:', hedef); continue
        if g: log('zaten görüşmedeyim'); continue
        log('arıyorum:', hedef); await baglan(int(hedef))

async def main():
    await client.connect()
    if not await client.is_user_authorized():
        log('Telegram arama hesabının oturumu kapalı. userbot/' + OTURUM_ADI + ' için yeniden giriş gerekli.')
        await client.disconnect()
        return 78
    await app.start()
    me = await client.get_me()
    log(f'hazır: {me.first_name} ({me.id}) aranmayı bekliyor')
    isit()
    await ara_istekleri()

if __name__ == '__main__':
    sys.exit(asyncio.get_event_loop().run_until_complete(main()))
