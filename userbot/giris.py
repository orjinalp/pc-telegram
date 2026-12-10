# Telegram hesabına kullanıcı olarak giriş (Telethon). Oturum userbot/hesap.session dosyasına yazılır.
#   python giris.py kod-iste              -> kod Telegram uygulamasına gelir
#   python giris.py kod 12345 [sifre2fa]  -> girişi tamamlar
# Ayarlar ../.env içinden: TG_PHONE (+90...), isteğe bağlı TG_API_ID / TG_API_HASH (my.telegram.org).
# Not: kodu Telegram sohbetine düz yazarsan Telegram kodu iptal eder; rakamları ayırarak yaz (8-0-9-6-5 gibi).
import sys, os, json, asyncio
from telethon import TelegramClient
from telethon.errors import SessionPasswordNeededError

HERE = os.path.dirname(os.path.abspath(__file__))
ENV = {}
try:
    for satir in open(os.path.join(HERE, '..', '.env'), encoding='utf-8'):
        if '=' in satir and not satir.lstrip().startswith('#'):
            k, v = satir.strip().split('=', 1); ENV[k] = v
except FileNotFoundError:
    pass
ayar = lambda k, d=None: os.environ.get(k) or ENV.get(k) or d
API_ID = int(ayar('TG_API_ID', '2040'))   # verilmezse Telegram Desktop'un herkese açık anahtarı
API_HASH = ayar('TG_API_HASH', 'b18441a1ff607e10a989891a5462e627')
TEL = ayar('TG_PHONE')
OTURUM = os.path.join(HERE, ayar('TG_SESSION', 'kullanici'))

async def main():
    if not TEL: print('.env içinde TG_PHONE yok (+905xx...)'); return
    c = TelegramClient(OTURUM, API_ID, API_HASH, device_model='PC', system_version='Windows 11', app_version='5.0')
    await c.connect()
    if sys.argv[1] == 'kod-iste':
        r = await c.send_code_request(TEL)
        json.dump({'hash': r.phone_code_hash}, open(os.path.join(HERE, 'hash.json'), 'w'))
        print('kod gönderildi, tür:', type(r.type).__name__)
    else:
        h = json.load(open(os.path.join(HERE, 'hash.json')))['hash']
        kod = ''.join(ch for ch in sys.argv[2] if ch.isdigit())   # "8&09'6"5" gibi ayrılmış yazımı da kabul et
        try:
            await c.sign_in(TEL, kod, phone_code_hash=h)
        except SessionPasswordNeededError:
            if len(sys.argv) < 4: print('2FA şifresi gerekli'); return
            await c.sign_in(password=sys.argv[3])
        me = await c.get_me()
        print('giriş tamam:', me.first_name, me.id)
    await c.disconnect()

asyncio.run(main())
