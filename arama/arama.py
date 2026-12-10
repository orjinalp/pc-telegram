# Telegram sesli arama ↔ Codex. Yöneticinin hesabı (userbot/codex.session) bilgisayarda açık durur;
# izinli biri (sahip) bu hesabı Telegram'dan arayınca açar, konuşmayı Whisper ile yazıya çevirir, Codex'e verir,
# cevabı edge-tts ile seslendirip görüşmeye basar. Çalıştır: python arama.py
import asyncio, json, os, subprocess, sys, time, tempfile
import numpy as np
from telethon import TelegramClient
from pytgcalls import PyTgCalls, filters
from pytgcalls.types import MediaStream, RecordStream, ChatUpdate, Device, Direction, ExternalMedia
from pytgcalls.types.raw import AudioParameters
from faster_whisper import WhisperModel
import edge_tts

HERE = os.path.dirname(os.path.abspath(__file__))
PPS = os.path.abspath(os.path.join(HERE, '..', '..'))
OTURUM = os.path.join(HERE, '..', 'userbot', 'codex')
ENV = {}
try:
    for s in open(os.path.join(HERE, '..', '.env'), encoding='utf-8'):
        if '=' in s and not s.lstrip().startswith('#'): k, v = s.strip().split('=', 1); ENV[k] = v
except FileNotFoundError: pass
# arayabilecekler: ARAMA_IZINLI (id'ler, virgülle) yoksa TELEGRAM_ALLOWED'daki ilk kişi (sahip)
IZINLI = {int(x) for x in (ENV.get('ARAMA_IZINLI') or ENV.get('TELEGRAM_ALLOWED', '').split(',')[0].split(':')[0]).split(',') if x.strip().isdigit()}
SES = 'tr-TR-EmelNeural'   # AhmetNeural şu an ses döndürmüyor
CODEX_JS = r'C:\nvm4w\nodejs\node_modules\@openai\codex\bin\codex.js'
ORAN = 48000                                # görüşme sesi: 48 kHz mono s16le
KARE = ORAN // 100 * 2                      # 10 ms = 960 bayt
ESIK = float(os.environ.get('ESIK', 700))   # konuşma sayılacak RMS
UYDURMA = ('altyazı', 'abone ol', 'izlediğiniz için', 'm.k.')   # whisper'ın sessizlikte uydurduğu kalıplar
SESSIZLIK = 0.8                             # bu kadar sessizlik → cümle bitti
SES_NOTU = ('[Sesli telefon görüşmesi: kullanıcıyla telefonda konuşuyorsun. Onun sesi otomatik yazıya çevrilip sana geliyor, '
            'senin cevabın da sesli okunuyor; yani onu duyuyorsun, sesli mesaj ya da yazı lafı etme. Yazıya çevirmede '
            'anlamsız bir kelime gelirse kısa bir "efendim?" de. Türkçe, kısa, konuşur gibi '
            'cevap ver; Markdown, kod, tablo, emoji, uzun yol yazma. İş yapacaksan önce tek cümleyle ne yapacağını söyle, '
            'bitince sonucu bir iki cümleyle özetle.]\n\n')

def log(*a): print(time.strftime('%H:%M:%S'), *a, flush=True)

client = TelegramClient(OTURUM, 2040, 'b18441a1ff607e10a989891a5462e627',
                        device_model='PC', system_version='Windows 11', app_version='5.0')
app = PyTgCalls(client)
log('whisper yükleniyor…')
whisper = WhisperModel('small', device='cpu', compute_type='int8')   # cuda: cublas64_12.dll yok; small/cpu ~1 sn

class Gorusme:
    def __init__(self, chat):
        self.chat = chat
        self.cikis = bytearray()            # görüşmeye basılacak PCM
        self.konusma = bytearray()          # kullanıcının şu anki cümlesi
        self.son_ses = 0.0
        self.oturum = None                  # codex thread id
        self.codex = None
        self.isler = []

g: Gorusme | None = None

async def seslendir(metin):
    """Metni 48 kHz mono PCM'e çevirip çıkış kuyruğuna ekler."""
    if not g or not metin.strip(): return
    yol = tempfile.mktemp(suffix='.mp3')
    try:
        await edge_tts.Communicate(metin, SES, rate='+8%').save(yol)
        p = await asyncio.create_subprocess_exec('ffmpeg', '-loglevel', 'quiet', '-i', yol, '-f', 's16le', '-ac', '1',
                                                 '-ar', str(ORAN), 'pipe:1', stdout=subprocess.PIPE)
        pcm, _ = await p.communicate()
        if g: g.cikis += pcm
    except Exception as e: log('tts hata', e)
    finally:
        try: os.remove(yol)
        except OSError: pass

async def yayinci():
    """Her 10 ms'de bir kare basar: kuyrukta ses varsa onu, yoksa sessizlik."""
    sessiz = bytes(KARE); t0 = time.monotonic(); n = 0
    while g:
        kare = bytes(g.cikis[:KARE]) if len(g.cikis) >= KARE else sessiz
        if kare is not sessiz: del g.cikis[:KARE]
        try: await app.send_frame(g.chat, Device.MICROPHONE, kare)
        except Exception: pass
        n += 1
        bekle = t0 + n * 0.01 - time.monotonic()
        if bekle > 0: await asyncio.sleep(bekle)
        elif bekle < -0.2: t0 = time.monotonic(); n = 0      # geride kaldıysak yakalamaya çalışma

async def codex_sor(metin):
    args = [CODEX_JS, 'exec']
    if g.oturum: args += ['resume', g.oturum]
    args += ['--json', '--skip-git-repo-check', '-c', 'model_reasoning_effort="low"', '-']
    p = await asyncio.create_subprocess_exec('node', *args, cwd=PPS, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                             stderr=subprocess.DEVNULL)
    g.codex = p
    p.stdin.write(((SES_NOTU if not g.oturum else '') + metin).encode('utf-8')); p.stdin.close()
    async def oyalama():
        await asyncio.sleep(2.5)
        if g and not g.cikis: await seslendir('Hmm, bakıyorum.')
    oy = asyncio.create_task(oyalama())
    async for satir in p.stdout:
        try: e = json.loads(satir)
        except ValueError: continue
        if e.get('type') == 'thread.started': g.oturum = e['thread_id']
        elif e.get('type') == 'item.completed' and e['item'].get('type') == 'agent_message':
            oy.cancel(); log('codex:', e['item']['text']); await seslendir(e['item']['text'])
    oy.cancel(); await p.wait()
    if g: g.codex = None

async def cumle_bitti(pcm):
    try: await _cumle_bitti(pcm)
    except Exception as e: log('hata', type(e).__name__, e)

async def _cumle_bitti(pcm):
    a = np.frombuffer(pcm, np.int16).astype(np.float32)[::3] / 32768   # 48k → 16k
    if len(a) < 16000 * 0.6: return
    parcalar, _ = await asyncio.to_thread(lambda: list(whisper.transcribe(a, language='tr', beam_size=1, vad_filter=True)[0]))
    metin = ' '.join(s.text.strip() for s in parcalar if s.no_speech_prob < 0.6).strip()
    if not metin or any(k in metin.lower() for k in UYDURMA) or len(metin) < 3:
        if metin: log('atlandı:', metin)
        return
    log('kullanıcı:', metin)
    if g.codex:                                       # Codex hâlâ çalışıyorsa sözünü kes, yeni isteğe geç
        try: g.codex.kill()
        except ProcessLookupError: pass
    await codex_sor(metin)

@app.on_update(filters.stream_frame(Direction.INCOMING))
async def gelen_ses(_, u):
    if not g or u.chat_id != g.chat: return
    g.kare_say = getattr(g, 'kare_say', 0) + len(u.frames)
    if g.kare_say in (1, 500) or g.kare_say % 3000 == 0: log('gelen kare', g.kare_say, u.device, len(u.frames[0].frame))
    for f in u.frames:
        rms = float(np.sqrt(np.mean(np.frombuffer(f.frame, np.int16).astype(np.float32) ** 2))) if f.frame else 0
        simdi = time.monotonic()
        g.tepe = max(getattr(g, 'tepe', 0), rms)
        if g.kare_say % 500 == 0: log('rms tepe', round(g.tepe)); g.tepe = 0
        if rms > ESIK:
            if not g.konusma and g.cikis: g.cikis.clear()      # araya girdi: konuşmayı kes
            g.son_ses = simdi
        if g.konusma or rms > ESIK: g.konusma += f.frame
        if g.konusma and simdi - g.son_ses > SESSIZLIK:
            pcm = bytes(g.konusma); g.konusma.clear()
            g.isler.append(asyncio.create_task(cumle_bitti(pcm)))

@app.on_update(filters.chat_update(ChatUpdate.Status.INCOMING_CALL))
async def gelen_arama(_, u):
    global g
    if u.chat_id not in IZINLI:
        log('izinsiz arama, açılmadı:', u.chat_id); return
    if g: log('zaten görüşmedeyim'); return
    log('arama geldi:', u.chat_id)
    await baglan(u.chat_id, 'Alo, ben Codex. Dinliyorum.')

async def baglan(chat, karsilama):
    """Gelen aramayı açar ya da (görüşme yoksa) arar; karşı taraf açınca ses yollarını kurar."""
    global g
    g = Gorusme(chat)
    ses = AudioParameters(ORAN, 1)
    try:
        await app.play(chat, MediaStream(ExternalMedia.AUDIO, ses))
        await app.record(chat, RecordStream(True, ses))
    except Exception as e:
        log('bağlanamadı', type(e).__name__, e); g = None; return
    g.isler.append(asyncio.create_task(yayinci()))
    await seslendir(karsilama)

async def ara_istekleri():
    """ara.txt'ye bir kullanıcı id'si yazılınca o kişiyi arar (yalnız IZINLI)."""
    yol = os.path.join(HERE, 'ara.txt')
    while True:
        await asyncio.sleep(1)
        if not os.path.exists(yol): continue
        hedef = open(yol, encoding='utf-8').read().strip(); os.remove(yol)
        if not hedef.isdigit() or int(hedef) not in IZINLI: log('ara.txt geçersiz:', hedef); continue
        if g: log('zaten görüşmedeyim'); continue
        log('arıyorum:', hedef)
        await baglan(int(hedef), 'Alo, ben Codex. Seni ben aradım, dinliyorum.')

@app.on_update(filters.chat_update(ChatUpdate.Status.DISCARDED_CALL | ChatUpdate.Status.LEFT_CALL))
async def kapandi(_, u):
    global g
    if not g or u.chat_id != g.chat: return
    log('görüşme bitti')
    eski, g = g, None
    if eski.codex:
        try: eski.codex.kill()
        except ProcessLookupError: pass
    for t in eski.isler: t.cancel()

async def main():
    await app.start()
    me = await client.get_me()
    log(f'hazır: {me.first_name} ({me.id}) aranmayı bekliyor')
    await ara_istekleri()

if __name__ == '__main__':
    asyncio.get_event_loop().run_until_complete(main())
