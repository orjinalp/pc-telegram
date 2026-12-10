# BotFather'dan kullanıcı hesabıyla yeni bot açar ve anahtarı ../botlar/<id>.env dosyasına yazar (anahtar ekrana basılmaz).
#   python botfather.py yeni <id> "<Görünen Ad>" <kullanici_adi_bot>
# Sonra: pm2 startOrRestart ecosystem.config.cjs  → pc-telegram-<id> süreci başlar.
import sys, os, re, asyncio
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
TOKEN_RE = re.compile(r'\d{6,}:[\w-]{30,}')

async def soyle(c, metin, bekle=4):
    son = (await c.get_messages('BotFather', limit=1))[0].id
    await c.send_message('BotFather', metin)
    for _ in range(bekle * 2):
        await asyncio.sleep(0.5)
        m = await c.get_messages('BotFather', limit=1)
        if m and m[0].id > son and not m[0].out:
            return m[0].raw_text
    return ''

async def foto(kadi, yol):   # python botfather.py foto <kullanici_adi_bot> <resim.jpg>
    c = TelegramClient(OTURUM, API_ID, API_HASH, device_model='PC', system_version='Windows 11', app_version='5.0')
    await c.connect()
    await soyle(c, '/cancel')
    print('1:', (await soyle(c, '/setuserpic'))[:80])
    print('2:', (await soyle(c, '@' + kadi.lstrip('@')))[:80])
    son = (await c.get_messages('BotFather', limit=1))[0].id
    await c.send_file('BotFather', yol)
    for _ in range(20):
        await asyncio.sleep(0.5)
        m = await c.get_messages('BotFather', limit=1)
        if m and m[0].id > son and not m[0].out: print('3:', m[0].raw_text[:120]); break
    await c.disconnect()

async def main():
    if len(sys.argv) == 4 and sys.argv[1] == 'foto':
        return await foto(sys.argv[2], sys.argv[3])
    if len(sys.argv) < 5 or sys.argv[1] != 'yeni':
        print('kullanım: python botfather.py yeni <id> "<Ad>" <kullanici_adi_bot>'); return
    _, _, bid, ad, kadi = sys.argv[:5]
    hedef = os.environ.get('BOTFATHER_HEDEF') or os.path.join(HERE, '..', 'botlar', f'{bid}.env')   # grup botu: botlar/ dışına (yoksa bot.mjs süreci açılır)
    if os.path.exists(hedef): print('zaten var:', hedef); return
    c = TelegramClient(OTURUM, API_ID, API_HASH, device_model='PC', system_version='Windows 11', app_version='5.0')
    await c.connect()
    if not await c.is_user_authorized(): print('userbot girişi yok (giris.py)'); return
    await soyle(c, '/cancel')
    print('1:', (await soyle(c, '/newbot'))[:80])
    print('2:', (await soyle(c, ad))[:80])
    yanit = await soyle(c, kadi, 8)
    t = TOKEN_RE.search(yanit)
    if not t: print('anahtar alınamadı:', yanit[:300]); await c.disconnect(); return
    os.makedirs(os.path.dirname(hedef), exist_ok=True)
    with open(hedef, 'w', encoding='utf-8') as f:
        f.write(f'# @{kadi} ({ad})\nTELEGRAM_API_KEY={t.group(0)}\n')
    print('tamam: @' + kadi, '->', os.path.normpath(hedef))
    await c.disconnect()

asyncio.run(main())
