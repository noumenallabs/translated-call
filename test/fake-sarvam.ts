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
  /** Set by the stand-in: what is heard when sound is followed by silence. */
  heard?: (language: string) => string | undefined;
  private sounding = false;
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
    if (msg.event !== "audio_input") return;
    const audio = Buffer.from(msg.audio, "base64");
    this.audioBytes += audio.length;
    if (!this.heard) return;
    const silent = audio.every((byte) => byte === 0);
    if (silent && this.sounding) {
      const text = this.heard(this.url.searchParams.get("language_code")!);
      if (text) queueMicrotask(() => this.hear(text));
    }
    this.sounding = !silent;
  }
  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.fire("close", { code });
  }
  /** As if this had been heard and the speaker then paused. */
  hear(text: string, language?: string): void {
    this.message({ event: "vad.speech_start", utterance_idx: this.utterances });
    this.message({ event: "transcript.partial", utterance_idx: this.utterances, text });
    this.message({ event: "vad.speech_end", utterance_idx: this.utterances });
    this.message({ event: "transcript.final", utterance_idx: this.utterances++, text, ...(language && { language }) });
  }
  message(m: object): void {
    this.fire("message", { data: JSON.stringify(m) });
  }
  private fire(type: string, ev: unknown): void {
    for (const listener of this.listeners[type] ?? []) listener(ev);
  }
}

/** What goes wrong with one request. They are used in order, one a request, and then the path works again. */
export type Fault = {
  /** Answer after this long. A request that is cancelled meanwhile is counted in `cancelled`. */
  delayMs?: number;
  /** Answer with this HTTP status. */
  status?: number;
  /** Sent as `Retry-After`, in seconds. */
  retryAfter?: number;
  /** For a voice: the start of it arrives and then the connection breaks. */
  cut?: boolean;
};

/** Answers for a translation: what was asked for, by the line. */
export type FakeTranslations = Record<string, string>;

export function fakeSarvam(translations: FakeTranslations) {
  const sockets: FakeStt[] = [];
  const requests: FakeRequest[] = [];
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  /** Set to make chat completions fail, as when the model is down. */
  /** refused: the HTTP status every request to a path gets, e.g. 402 when the credit is used up. */
  const state = {
    chatDown: false,
    refused: {} as Record<string, number>,
    /** Scripted faults by path. */
    faults: {} as Record<string, Fault[]>,
    cancelled: [] as string[],
    /** Lets the speech streams hear by themselves: called with the stream's language after each stretch of sound. */
    hears: undefined as ((language: string) => string | undefined) | undefined,
  };

  const translate = (text: string) => {
    const [line, answer] = Object.entries(translations).find(([line]) => text.includes(line)) ?? [];
    if (!line) throw new Error("fake Sarvam has no translation for that line");
    return answer!;
  };

  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.host !== "api.sarvam.ai") {
      // A test never reaches a real service: nothing but this computer.
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") throw new Error(`test tried to reach ${url.hostname}`);
      return realFetch(input, init);
    }
    const body = JSON.parse(init.body);
    requests.push({ path: url.pathname, key: init.headers["api-subscription-key"], body });
    const fault = state.faults[url.pathname]?.shift();
    if (fault?.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, fault.delayMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          state.cancelled.push(url.pathname);
          reject(new DOMException("aborted", "AbortError"));
        }, { once: true });
      });
    }
    const status = fault?.status ?? state.refused[url.pathname];
    if (status) {
      const headers: Record<string, string> = fault?.retryAfter === undefined ? {} : { "retry-after": String(fault.retryAfter) };
      return Response.json({ error: { code: "refused", message: "refused" } }, { status, headers });
    }
    if (url.pathname === "/text-to-speech/stream") {
      // Half a second of a 440 Hz tone, in two pieces.
      const pcm = Buffer.alloc(24000);
      for (let i = 0; i < 12000; i++) pcm.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * 440 * i) / 24000)), i * 2);
      if (fault?.cut) {
        let pieces = 0;
        return new Response(new ReadableStream({
          async pull(c) {
            // Two pieces, as the server holds one back to know which is the last.
            if (pieces++ < 2) return c.enqueue(new Uint8Array(pcm.subarray(0, 12000)));
            await new Promise((resolve) => setTimeout(resolve, 20));
            c.error(new Error("connection lost"));
          },
        }));
      }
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
      return Response.json({ choices: [{ message: { content: JSON.stringify({ text }) } }], usage: { prompt_tokens: 100, completion_tokens: 20 } });
    }
    if (url.pathname === "/translate") {
      const text = translate(String(body.input));
      return Response.json({ translated_text: text });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  globalThis.WebSocket = function (url: string, protocols: string[]) {
    if (new URL(url).host !== "api.sarvam.ai") return new realWebSocket(url, protocols);
    const socket = new FakeStt(url, protocols);
    socket.heard = state.hears;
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
