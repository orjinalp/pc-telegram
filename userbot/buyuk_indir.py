# Bot API 20 MB'tan büyük dosyayı vermiyor (getFile: file is too big). Aynı bot MTProto ile (Telethon, bot girişi) 2 GB'a kadar indirebilir.
#   python buyuk_indir.py <chat_id> <mesaj_id> <cikti_yolu>
# Bot anahtarı TELEGRAM_API_KEY ortam değişkeninden (bot.mjs verir). Oturum: userbot/bot-<BOT_ID|ana>.session
import sys, os, asyncio
from telethon import TelegramClient
from telethon.tl.functions.messages import GetMessagesRequest
from telethon.tl.types import InputMessageID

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
TOKEN = ayar('TELEGRAM_API_KEY')
OTURUM = os.path.join(HERE, 'bot-' + (ayar('BOT_ID') or 'ana'))

async def main(chat, mid, cikti):
    c = TelegramClient(OTURUM, API_ID, API_HASH, receive_updates=False)
    await c.start(bot_token=TOKEN)
    try:
        # get_messages(chat, …) bot oturumunda özel sohbetin mesajını bulmuyor; botun kutusundan kimlikle alınır, sohbeti kontrol edilir
        r = await c(GetMessagesRequest([InputMessageID(mid)]))
        m = next((x for x in r.messages if getattr(getattr(x, 'peer_id', None), 'user_id', None) == chat or getattr(x, 'chat_id', None) == chat), None)
        if not m or not m.media: print('mesaj/dosya yok', file=sys.stderr); sys.exit(2)
        os.makedirs(os.path.dirname(cikti), exist_ok=True)
        await c.download_media(m, file=cikti)
        print(cikti)
    finally:
        await c.disconnect()

asyncio.run(main(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]))
