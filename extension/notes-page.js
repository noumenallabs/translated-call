// Voice messages, in WhatsApp Web's own page: says which messages are voice messages, hands over their sound, and sends
// a translated one with WhatsApp's own code. It acts only when notes.js asks. No network, no UI.
(() => {
  if (window.top !== window) return;

  const need = (name) => window.require(name);
  const collections = () => need('WAWebCollections');
  const serialized = (id) => id?._serialized ?? String(id);

  /** The message a row of the chat stands for. A row carries the whole id, or only its last part. */
  function message(id) {
    const { Msg } = collections();
    return Msg.get(id) ?? Msg.getModelsArray().find((m) => m.id?.id === id);
  }

  const openChat = () => collections().Chat.getActive?.() ?? null;

  function chat() {
    const open = openChat();
    if (!open) return null;
    const id = serialized(open.id);
    // Voice replies are for one person: not groups, channels or status.
    const single = id.endsWith('@c.us') || id.endsWith('@lid');
    return { id, name: String(open.formattedTitle ?? open.name ?? ''), single };
  }

  /* ---------- their voice message ---------- */

  function which(ids) {
    const found = ids.map((id) => [id, message(id)]).filter(([, m]) => m);
    return {
      known: found.map(([id]) => id),
      voice: found.filter(([, m]) => (m.type === 'ptt' || m.type === 'audio') && !m.id.fromMe).map(([id]) => id),
    };
  }

  async function audio(id) {
    const m = message(id);
    if (!m) throw new Error('gone');
    const held = () => m.mediaData?.mediaBlob;
    if (!held()) await m.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true });
    let blob = held()?.forceToBlob?.();
    if (!blob) {
      const { downloadManager } = need('WAWebDownloadManager');
      const data = await downloadManager.downloadAndMaybeDecrypt({
        directPath: m.directPath, encFilehash: m.encFilehash, filehash: m.filehash, mediaKey: m.mediaKey,
        mediaKeyTimestamp: m.mediaKeyTimestamp, type: m.type, signal: new AbortController().signal,
      });
      blob = new Blob([data]);
    }
    return { sound: await blob.arrayBuffer() };
  }

  /* ---------- the reply ---------- */

  const CRC = new Uint32Array(256).map((_, n) => {
    let c = n << 24;
    for (let i = 0; i < 8; i++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    return c >>> 0;
  });

  /** One page of an Ogg file. `granule` counts samples at 48 kHz up to the end of the page. */
  function oggPage(packets, { granule, sequence, flags }) {
    const lacing = [];
    for (const p of packets) {
      for (let left = p.length; left >= 255; left -= 255) lacing.push(255);
      lacing.push(p.length % 255);
    }
    const page = new Uint8Array(27 + lacing.length + packets.reduce((n, p) => n + p.length, 0));
    const view = new DataView(page.buffer);
    page.set([79, 103, 103, 83, 0, flags]); // "OggS"
    view.setBigUint64(6, BigInt(granule), true);
    view.setUint32(14, 1, true); // the one stream
    view.setUint32(18, sequence, true);
    page[26] = lacing.length;
    page.set(lacing, 27);
    let at = 27 + lacing.length;
    for (const p of packets) {
      page.set(p, at);
      at += p.length;
    }
    let crc = 0;
    for (const byte of page) crc = ((crc << 8) ^ CRC[(crc >>> 24) ^ byte]) >>> 0;
    view.setUint32(22, crc, true);
    return page;
  }

  /** WhatsApp's voice messages are Opus in an Ogg file, which the browser can encode but not write. */
  async function ogg(samples, sampleRate) {
    const packets = [];
    let head = null;
    let failed = null;
    const encoder = new AudioEncoder({
      output: (chunk, meta) => {
        const description = meta?.decoderConfig?.description;
        if (description) head = new Uint8Array(/** @type {ArrayBuffer} */ (description).slice(0));
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        packets.push({ bytes, length: Math.round(((chunk.duration ?? 20_000) * 48) / 1000) });
      },
      error: (e) => (failed = e),
    });
    encoder.configure({ codec: 'opus', sampleRate, numberOfChannels: 1, bitrate: 32_000 });
    encoder.encode(new AudioData({ format: 'f32', sampleRate, numberOfFrames: samples.length, numberOfChannels: 1, timestamp: 0, data: samples }));
    await encoder.flush();
    encoder.close();
    if (failed || !packets.length) throw new Error('encode');

    const text = (s) => new TextEncoder().encode(s);
    if (!head) {
      head = new Uint8Array(19);
      head.set(text('OpusHead'));
      head.set([1, 1, 56, 1], 8); // version, one channel, 312 samples of lead-in
      new DataView(head.buffer).setUint32(12, sampleRate, true);
    }
    const tags = new Uint8Array(16); // "OpusTags", an empty vendor name, no comments
    tags.set(text('OpusTags'));
    const pages = [
      oggPage([head], { granule: 0, sequence: 0, flags: 2 }),
      oggPage([tags], { granule: 0, sequence: 1, flags: 0 }),
    ];
    let granule = 0;
    for (let i = 0; i < packets.length; i += 50) {
      const group = packets.slice(i, i + 50);
      granule += group.reduce((n, p) => n + p.length, 0);
      pages.push(oggPage(group.map((p) => p.bytes), { granule, sequence: pages.length, flags: i + 50 >= packets.length ? 4 : 0 }));
    }
    return new Blob(pages, { type: 'audio/ogg; codecs=opus' });
  }

  /** The bars WhatsApp draws: 64 heights up to 100. */
  function waveform(samples) {
    const bars = new Float32Array(64);
    const each = Math.max(1, Math.floor(samples.length / 64));
    for (let i = 0; i < samples.length; i++) {
      const bar = Math.min(63, Math.floor(i / each));
      bars[bar] += Math.abs(samples[i]) / each;
    }
    const top = Math.max(...bars) || 1;
    return new Uint8Array(bars.map((v) => Math.round((v / top) * 100)));
  }

  async function send({ chatId, pcm, sampleRate }) {
    // Only into the chat it was recorded for, and only while that one is open.
    const open = openChat();
    if (!open || serialized(open.id) !== chatId) throw new Error('other-chat');
    const whole = new Int16Array(pcm);
    const samples = Float32Array.from(whole, (v) => v / 32768);
    const blob = await ogg(samples, sampleRate);
    const data = await need('WAWebMediaOpaqueData').createFromData(blob, blob.type);
    const prep = need('WAWebPrepRawMedia').prepRawMedia(data, {
      isPtt: true,
      precomputedFields: { duration: Math.ceil(samples.length / sampleRate), waveform: waveform(samples) },
    });
    const result = await prep.sendToChat({ chat: open, options: {} });
    const outcome = result?.messageSendResult ?? result;
    if (typeof outcome === 'string' && outcome !== 'OK') throw new Error('not-sent');
    const last = open.msgs?.getModelsArray?.().at(-1);
    return { ids: last?.id?.fromMe ? [serialized(last.id), last.id.id] : [] };
  }

  const ACTIONS = { which: (m) => which(m.ids), chat: () => ({ chat: chat() }), audio: (m) => audio(m.id), send };

  window.addEventListener('message', async (e) => {
    if (e.source !== window || e.origin !== location.origin || e.data?.__tc !== 'note-ext') return;
    const { action, req } = e.data;
    if (!Object.hasOwn(ACTIONS, action)) return;
    let reply;
    try {
      reply = { ok: true, ...(await ACTIONS[action](e.data)) };
    } catch (err) {
      reply = { ok: false, error: String(err?.message ?? err).slice(0, 80) };
    }
    window.postMessage({ __tc: 'note-page', req, ...reply }, location.origin);
  });
})();
