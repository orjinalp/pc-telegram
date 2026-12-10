# Codex app-server'ın realtime (ChatGPT abonelikli canlı ses) arayüzünü dener: metin yollar, gelen ses parçalarını sayar.
import asyncio, json, os, sys, base64, time
CODEX_JS = r'C:\nvm4w\nodejs\node_modules\@openai\codex\bin\codex.js'
PPS = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))

async def main():
    p = await asyncio.create_subprocess_exec('node', CODEX_JS, 'app-server', stdin=asyncio.subprocess.PIPE,
                                             stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, limit=2**24)
    no = 0; bekleyen = {}
    async def istek(method, params):
        nonlocal no; no += 1; f = asyncio.get_event_loop().create_future(); bekleyen[no] = f
        p.stdin.write((json.dumps({'jsonrpc': '2.0', 'id': no, 'method': method, 'params': params}) + '\n').encode()); await p.stdin.drain()
        return await asyncio.wait_for(f, 60)
    ses = bytearray(); bilgi = {}
    async def okuyucu():
        async for s in p.stdout:
            m = json.loads(s)
            if 'id' in m and m['id'] in bekleyen: bekleyen.pop(m['id']).set_result(m); continue
            met = m.get('method', '')
            if met == 'thread/realtime/outputAudio/delta':
                a = m['params']['audio']; ses.extend(base64.b64decode(a['data'])); bilgi.update(sr=a['sampleRate'], ch=a['numChannels'])
            elif met == 'thread/realtime/sdp': print('<- SDP geldi', len(json.dumps(m['params'])), list(m['params'].keys()), flush=True); bilgi['sdp'] = m['params']
            elif 'realtime' in met: print('<-', met, json.dumps(m.get('params'), ensure_ascii=False)[:300], flush=True)
    async def hata():
        async for s in p.stderr: print('ERR', s.decode(errors='replace').strip()[:300], flush=True)
    asyncio.create_task(okuyucu()); asyncio.create_task(hata())
    print(await istek('initialize', {'clientInfo': {'name': 'tg-arama', 'version': '0.1'}, 'capabilities': {'experimentalApi': True}}))
    p.stdin.write(b'{"jsonrpc":"2.0","method":"initialized"}\n')
    t = await istek('thread/start', {'cwd': PPS}); print('thread', json.dumps(t)[:300])
    tid = t['result']['thread']['id']
    from aiortc import RTCPeerConnection, RTCSessionDescription
    from aiortc.contrib.media import MediaPlayer
    pc = RTCPeerConnection(); oynatici = MediaPlayer(os.path.join(os.path.dirname(__file__), 'soru_tam.wav')); pc.addTrack(oynatici.audio); dc = pc.createDataChannel('oai-events')
    await pc.setLocalDescription(await pc.createOffer())
    globals()['PC'] = pc
    gelen = bytearray()
    @pc.on('track')
    def iz(track):
        async def topla():
            import numpy as np
            while True:
                try: f = await track.recv()
                except Exception: return
                a = f.to_ndarray()
                if f.format.name != 's16': a = (a * 32767).astype('int16')
                gelen.extend(a.reshape(-1, len(f.layout.channels))[:, 0].astype('int16').tobytes()); bilgi['rt_sr'] = f.sample_rate
        asyncio.ensure_future(topla())
    @dc.on('message')
    def dcmsg(m):
        try: t = json.loads(m)['type']
        except Exception: t = str(m)[:60]
        bilgi.setdefault('dc', []).append(t); print('DC', str(m)[:400], flush=True)
    r = await istek('thread/realtime/start', {'threadId': tid, 'outputModality': 'audio', 'transport': {'type': 'webrtc', 'sdp': pc.localDescription.sdp}, 'voice': 'cove', 'version': 'v3'})
    print('start', r)
    for _ in range(100):
        if 'sdp' in bilgi: break
        await asyncio.sleep(0.1)
    await pc.setRemoteDescription(RTCSessionDescription(bilgi['sdp']['sdp'], 'answer'))
    await asyncio.sleep(3)
    print(await istek('thread/realtime/appendText', {'threadId': tid, 'text': 'Merhaba! Kısaca kendini tanıt, Türkçe konuş.'}))
    await asyncio.sleep(30)
    bilgi.pop('sdp', None); print('ses bayt', len(ses), 'webrtc bayt', len(gelen), bilgi)
    open(os.path.join(os.path.dirname(__file__), 'rt_webrtc.pcm'), 'wb').write(gelen)
    if ses: open(os.path.join(os.path.dirname(__file__), 'rt.pcm'), 'wb').write(ses)
    await istek('thread/realtime/stop', {'threadId': tid}); p.kill()

asyncio.run(main())
