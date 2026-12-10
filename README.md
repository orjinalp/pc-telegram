# pc-telegram

Telegram ↔ Claude Code köprüsü. Telefondan bir Telegram botuna yazarsın, bilgisayarındaki Claude Code (ya da codex / agy) işi yapar, yanıtı ve dosyaları sohbete geri gönderir.

AI, botun alt süreci olarak arka planda çalışır: Claude `claude -p --output-format stream-json [--resume]`, Codex `codex exec --json`, agy `agy -p`. Pencere açılmaz. Gelen mesaja 👀 tepkisi konur, iş bitince 👍 (hata 👎, durdurma 🤷) olur ve yalnız son yanıt gönderilir. Uzun işte AI önce tek satırla ne yapacağını, sonra önemli adımları yazar; 90 sn hiç ses çıkmazsa köprü "⏳ İş sürüyor" notu atar. "dur" ya da `/dur` işi keser. `/llm` ile AI, hesap, model ve efor seçilir (codex/agy kurulu olmalı).

- Her izinli kişinin kendi oturumu ve çalışma klasörü vardır; aynı anda çalışırlar, birbirini beklemez.
- İş sürerken yazılan mesaj süren konuşmaya canlı eklenir (claude); diğer AI'larda iş bitince aynı oturumda işlenir. Mesajda "paralel" ya da "ayrı iş" geçerse ayrı bir iş açılır (en çok `IS_EN_COK`, varsayılan 10). "napıyon", "bitti mi" gibi durum soruları anında yanıtlanır.
- Projeler `PPS_DIR` altında aranır. `/proje <ad>` ile o projeye geçilir; projenin `CLAUDE.md`, agent, skill ve hook'ları yüklenir.
- AI yanıtına `[[proje: <ad>]]` yazarsa köprü o projeye geçip mesajı oradaki agent'a iletir; `[[gonder: <yol>]]` yazarsa dosyayı gönderir.
- Zamanlayıcı: AI `[[hatirlat: +30dk | iş]]` ya da `[[her: gün 08:30 | iş]]` yazarsa iş vaktinde aynı klasörde çalışır; `/zaman` listeler ve iptal eder. Kuyruk ve zamanlar `state.json`'da kalıcıdır; bot iş sürerken kapanırsa açılışta iş bir kez sürdürülür.
- Komutlar Telegram'ın "/" menüsünde, çoğu butonla çalışır: `/proje /usage /llm /dur /yeni /resume /help` (pps kökü: /proje → 🏠 pps (kök)). Yönetici için: `/kisiler /kes /ac /durdur`.

Eski terminal modu (`.env`'de `TERMINAL_MODU=1`): her kişi × bot için masaüstünde kalıcı bir Windows Terminal penceresi açılır, mesaj o pencereye yazılır, sorular butonlu gelir; `/ekran` ve `/kapat` bu modda çalışır. Varsayılan değildir.

## Kurulum (Windows)

1. Gerekenler: Node.js 22+ (Node 24 önerilir), [pm2](https://pm2.keymetrics.io/) (`npm i -g pm2`), Claude Code CLI. İsteğe bağlı: Codex CLI, agy, Windows Terminal (`wt.exe`, yalnız terminal modu), ffprobe (video boyutu için), Python 3.10+ ve `pip install telethon` (userbot için).
2. Telegram'da @BotFather'dan bir bot aç, anahtarı al.
3. `.env.example` dosyasını `.env` adıyla kopyala ve doldur. Kendi chat id'ni öğrenmek için bota bir mesaj at; bot seni yok sayar ama `logs/out.log` içine `chat.id=...` yazar.
4. Başlat: `pm2 startOrRestart ecosystem.config.cjs`. Bilgisayar açılışında başlaması için aynı komutu Startup klasöründe bir `.bat` dosyasına koy.

## Userbot (isteğe bağlı)

`userbot/giris.py` senin Telegram hesabınla (bot olarak değil) giriş yapar. Bu oturum, normal bot API'sinin yapamadığı işler için kullanılır: grup açmak, BotFather ile konuşup yeni bot açmak gibi.

```
python userbot/giris.py kod-iste
python userbot/giris.py kod 1-2-3-4-5 [iki-adımlı-şifre]
```

Kodu Telegram üzerinden birine (bota da) düz yazarsan Telegram onu iptal eder. Rakamları ayırarak yaz. `userbot/*.session` dosyası hesabına tam erişim verir; paylaşma, depoya ekleme (`.gitignore` zaten dışlar).

## Güvenlik

- Yalnız `TELEGRAM_ALLOWED` listesindeki özel sohbetler dinlenir; diğerleri yalnız log'a yazılır.
- Claude `--permission-mode auto` ile çalışır (agy izin sormadan; codex `~/.codex/config.toml` ayarıyla). Yönetici olmayanların Claude'u bu klasöre ve pm2'ye dokunamaz.
- `.env`, `state.json`, oturum dosyaları, loglar ve gelen/giden dosyalar depoya girmez.
