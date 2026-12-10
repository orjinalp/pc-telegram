# Uçtan uca test: sahibin userbot oturumundan (userbot/<TG_SESSION>) Codex hesabını arar, bir soru okur, gelen sesi kaydeder.
#   python test_ara.py <aranacak_id> [soru metni]  → kayit.wav
import asyncio, os, sys, subprocess, time
from telethon import TelegramClient
from pytgcalls import PyTgCalls
from pytgcalls.types import MediaStream, RecordStream
from pytgcalls.types.raw import AudioParameters
import edge_tts

HERE = os.path.dirname(os.path.abspath(__file__))
HEDEF = int(sys.argv[1]); SORU = sys.argv[2] if len(sys.argv) > 2 else 'Merhaba, bana iki artı iki kaç eder söyler misin?'

async def main():
    await edge_tts.Communicate(SORU, 'tr-TR-EmelNeural').save(os.path.join(HERE, 'soru.mp3'))
    # soru 4 sn sessizlikten sonra başlasın (karşılama bitsin), sonra uzun sessizlik
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'quiet', '-f', 'lavfi', '-t', os.environ.get('GECIKME','4'), '-i', 'anullsrc=r=48000:cl=mono',
                    '-i', os.path.join(HERE, 'soru.mp3'), '-f', 'lavfi', '-t', '60', '-i', 'anullsrc=r=48000:cl=mono',
                    '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1', os.path.join(HERE, 'soru_tam.wav')], check=True)
    c = TelegramClient(os.path.join(HERE, '..', 'userbot', os.environ.get('TEST_OTURUM', 'test')), 2040, 'b18441a1ff607e10a989891a5462e627')
    app = PyTgCalls(c); await app.start()
    ses = AudioParameters(48000, 1)
    await app.play(HEDEF, MediaStream(os.path.join(HERE, 'soru_tam.wav'), ses))
    await app.record(HEDEF, RecordStream(os.path.join(HERE, 'kayit.wav'), ses))
    print('arama bağlandı', flush=True)
    await asyncio.sleep(float(os.environ.get('SURE', 50)))
    await app.leave_call(HEDEF); print('kapandı', flush=True)
    await asyncio.sleep(2)

asyncio.get_event_loop().run_until_complete(main())
