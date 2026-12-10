# Botu kullanıcı hesabıyla uçtan uca denemek için (agent'lar test ederken kullanır).
#   python bottest.py yaz <bot> "<metin>"          mesaj gönderir
#   python bottest.py oku <bot> [adet]             son mesajları (butonlarıyla) yazar
#   python bottest.py bas <bot> <mesaj_id> <buton> butona basar (buton: sıra no ya da metnin bir parçası)
import sys, os, asyncio
from telethon import TelegramClient

HERE = os.path.dirname(os.path.abspath(__file__))
ENV = {}
try:
    for satir in open(os.path.join(HERE, '..', '.env'), encoding='utf-8'):
        if '=' in satir and not satir.lstrip().startswith('#'):
            k, v = satir.strip().split('=', 1); ENV[k] = v
except FileNotFoundError:
    pass
ayar = lambda k, d=None: os.environ.get(k) or ENV.get(k) or d
API_ID = int(ayar('TG_API_ID', '2040'))
API_HASH = ayar('TG_API_HASH', 'b18441a1ff607e10a989891a5462e627')
OTURUM = os.path.join(HERE, ayar('TG_SESSION', 'kullanici'))
sys.stdout.reconfigure(encoding='utf-8')

def butonlar(m):
    if not m.buttons: return ''
    return '\n   ' + ' | '.join(f'[{i}] {b.text}' for i, b in enumerate(b for satir in m.buttons for b in satir))

def tepkiler(m):
    r = m.reactions.results if m.reactions else []
    return ''.join(f' [{getattr(x.reaction, "emoticon", "?")}]' for x in r)

async def main(islem, bot, *a):
    c = TelegramClient(OTURUM, API_ID, API_HASH, device_model='PC', system_version='Windows 11', app_version='5.0')
    await c.connect()
    if bot.lstrip('-').isdigit(): bot = int(bot)   # grup id'si (-100…)
    try:
        if islem == 'yaz':
            m = await c.send_message(bot, a[0]); print('gönderildi', m.id)
        elif islem == 'oku':
            for m in reversed(await c.get_messages(bot, limit=int(a[0]) if a else 10)):
                print(f"{m.id} {'>>' if m.out else '<<'} {m.date:%H:%M:%S} {m.raw_text}{tepkiler(m)}{butonlar(m)}")
        elif islem == 'bas':
            m = await c.get_messages(bot, ids=int(a[0]))
            hepsi = [b for satir in (m.buttons or []) for b in satir]
            b = hepsi[int(a[1])] if a[1].isdigit() else next(x for x in hepsi if a[1].lower() in x.text.lower())
            await b.click(); print('basıldı:', b.text)
    finally:
        await c.disconnect()

asyncio.run(main(*sys.argv[1:]))
