// Yalnız durum sorularını ayır; iş içeren takip mesajları kuyrukta kalmalı.
export function durumSorusu(text) {
  const s = text.toLocaleLowerCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i')
    .replace(/[^a-z0-9\s]/g, ' ').trim().replace(/\s+/g, ' ')
    .replace(/^(?:la|lan|ya|abi|kanka|alo|hey)\s+/, '').replace(/\s+(?:ya|la|lan|abi|mk|amk)$/, '');
  return /^(?:napiyon|napiyosun|napiyorsun|napion|napiosun|napionuz|nap(?:i|ti|tiy)on|naptin|ne yaptin|ne yapiyon|ne yapiyosun|ne yapiyorsun|ne durumdasin|ne durumda|durum ne|son durum|durum|bitti mi|bitmedi mi|hala calisiyor musun|calisiyor musun|orada misin|ord[a-z]* misin|ses ver|cevap ver|neden cevap vermiyorsun|niye cevap vermiyorsun|cevap niye vermiy(?:on|osun|orsun|in)(?: bana)?|neden konusmuyorsun|niye konusmuyorsun|takildin mi|dondu mu|takildi mi|ne oldu|noldu)$/.test(s);
}

export function durumKaydet(run, event, provider) {
  // Alt ajan çıktıları ve düşünce blokları kullanıcıya yansıtılmaz.
  if (event.parent_tool_use_id) return;
  let note;
  if (provider === 'codex') {
    const item = event.item;
    if (item?.type === 'agent_message' && event.type === 'item.completed') note = item.text;
    else if (event.type === 'item.started') note = ({ command_execution: 'Komut çalıştırılıyor.', file_change: 'Dosyalar düzenleniyor.', mcp_tool_call: 'Araç yanıtı bekleniyor.' })[item?.type];
  } else if (provider === 'claude' && event.type === 'assistant') {
    for (const block of event.message?.content ?? []) {
      if (block.type === 'text') note = block.text;
      if (block.type === 'tool_use') note = block.input?.description || ({ Read: 'Dosya okunuyor.', Edit: 'Dosya düzenleniyor.', Write: 'Dosya yazılıyor.', Bash: 'Komut çalıştırılıyor.', Grep: 'Kod taranıyor.', Glob: 'Dosyalar aranıyor.' })[block.name] || 'Araç yanıtı bekleniyor.';
    }
  }
  if (note?.trim()) {
    run.durumNotu = note.replace(/\[\[[\s\S]*?\]\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 420);
    run.durumAt = Date.now();
  }
}

export function anlikDurum(run, queueLength = 0, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - run.started) / 1000));
  const duration = seconds < 60 ? `${seconds} sn` : `${Math.floor(seconds / 60)} dk`;
  const age = run.durumAt ? Math.max(0, Math.floor((now - run.durumAt) / 1000)) : 0;
  return `Buradayım. İş sürüyor (${duration}).` +
    (run.durumNotu ? `\nSon bilgi${age >= 60 ? ` (${Math.floor(age / 60)} dk önce)` : ''}: ${run.durumNotu}` : '\nHenüz ara bilgi gelmedi.') +
    (queueLength ? `\n${queueLength} takip mesajın iş bitince işlenecek.` : '');
}
