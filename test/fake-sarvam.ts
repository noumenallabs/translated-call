// A stand-in for api.sarvam.ai, shaped as its API reference describes (read 25 Dec 2026). It replaces this
// process's fetch and WebSocket for that host only. It proves the wiring, not Sarvam's behaviour or quality.

export type FakeRequest = { path: string; key: string; body: Record<string, any> };

type Listener = (ev: any) => void;

export class FakeStt {
  readyState = 0;
  audioBytes = 0;
  utterances = 0;
  readonly url: URL;
  readonly protocols: string[];
  private listeners: Record<string, Listener[]> = {};
  constructor(url: string, protocols: string[]) {
    this.url = new URL(url);
    this.protocols = protocols;
    queueMicrotask(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.fire("open", {});
      this.message({ event: "session.begin", request_id: "r" });
    });
  }
  addEventListener(type: string, listener: Listener): void {
    (this.listeners[type] ??= []).push(listener);
  }
  send(data: string): void {
    const msg = JSON.parse(data);
    if (msg.event === "audio_input") this.audioBytes += Buffer.from(msg.audio, "base64").length;
  }
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.fire("close", { code });
  }
  /** As if this had been heard and the speaker then paused. */
  hear(text: string): void {
    this.message({ event: "vad.speech_start", utterance_idx: this.utterances });
    this.message({ event: "transcript.partial", utterance_idx: this.utterances, text });
    this.message({ event: "vad.speech_end", utterance_idx: this.utterances });
    this.message({ event: "transcript.final", utterance_idx: this.utterances++, text });
  }
  message(m: object): void {
    this.fire("message", { data: JSON.stringify(m) });
  }
  private fire(type: string, ev: unknown): void {
    for (const listener of this.listeners[type] ?? []) listener(ev);
  }
}

/** Answers for a translation: what was asked for, by the line without its number placeholders. */
export type FakeTranslations = Record<string, string>;

export function fakeSarvam(translations: FakeTranslations) {
  const sockets: FakeStt[] = [];
  const requests: FakeRequest[] = [];
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  /** Set to make chat completions fail, as when the model is down. */
  const state = { chatDown: false };

  const translate = (text: string) => {
    const [line, answer] = Object.entries(translations).find(([line]) => text.includes(line)) ?? [];
    if (!line) throw new Error("fake Sarvam has no translation for that line");
    return answer!;
  };

  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host !== "api.sarvam.ai") return realFetch(input, init);
    const body = JSON.parse(init.body);
    requests.push({ path: url.pathname, key: init.headers["api-subscription-key"], body });
    if (url.pathname === "/text-to-speech/stream") {
      // Half a second of a 440 Hz tone, in two pieces.
      const pcm = Buffer.alloc(24000);
      for (let i = 0; i < 12000; i++) pcm.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * 440 * i) / 24000)), i * 2);
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(pcm.subarray(0, 12001)));
          c.enqueue(new Uint8Array(pcm.subarray(12001)));
          c.close();
        },
      }));
    }
    if (url.pathname === "/v2/chat/completions") {
      if (state.chatDown) return Response.json({ error: { code: "internal_server_error", message: "down" } }, { status: 500 });
      const line = String(body.messages[1].content).split("\n").at(-1)!;
      const kept = line.match(/⟦N\d+⟧/g) ?? [];
      const text = translate(line.replace(/⟦N\d+⟧/g, "#")).replace(/#/g, () => kept.shift()!);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ text }) } }] });
    }
    if (url.pathname === "/translate") {
      const kept = String(body.input).match(/⟦N\d+⟧/g) ?? [];
      const text = translate(String(body.input).replace(/⟦N\d+⟧/g, "#")).replace(/#/g, () => kept.shift()!);
      return Response.json({ translated_text: text });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  globalThis.WebSocket = function (url: string, protocols: string[]) {
    if (new URL(url).host !== "api.sarvam.ai") return new realWebSocket(url, protocols);
    const socket = new FakeStt(url, protocols);
    sockets.push(socket);
    return socket;
  } as any;

  return {
    sockets,
    requests,
    state,
    /** The open speech stream for a language, e.g. "en-IN". */
    stream: (language: string) => sockets.findLast((s) => s.readyState === 1 && s.url.searchParams.get("language_code") === language),
    restore() {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realWebSocket;
    },
  };
}
