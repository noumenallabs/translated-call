// Speech to text for a recording: one request for under 30 seconds of sound. Used for voice messages.
import { SARVAM_CODE, type Lang } from "../languages.ts";
import { heardSeconds, type OnCost } from "../prices.ts";
import type { Direction } from "./types.ts";

export const DEFAULT_SARVAM_FILE_STT_URL = "https://api.sarvam.ai/speech-to-text";

export type Transcriber = (opts: { pcm16: Buffer; direction: Direction; language: Lang; onCost?: OnCost }) => Promise<string>;

/** A WAV file around 16 kHz mono PCM16. */
export function wavFile(pcm: Buffer, rate = 16_000): Buffer {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

export function createSarvamTranscriber(opts: { apiKey: string; apiUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch }): Transcriber {
  const { apiKey, apiUrl = DEFAULT_SARVAM_FILE_STT_URL, timeoutMs = 30_000, fetchImpl = fetch } = opts;
  return async ({ pcm16, direction, language, onCost }) => {
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(wavFile(pcm16))], { type: "audio/wav" }), "message.wav");
    form.set("model", "saaras:v4");
    // As on a call: the owner word for word, the customer with English words kept in English.
    form.set("mode", direction === "stylist" ? "verbatim" : "codemix");
    form.set("language_code", SARVAM_CODE[language]);
    const res = await fetchImpl(apiUrl, {
      method: "POST",
      headers: { "api-subscription-key": apiKey },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Never include the response text in errors.
    if (!res.ok) throw new Error(`Sarvam STT HTTP ${res.status}`);
    const body = (await res.json()) as { transcript?: unknown };
    if (typeof body.transcript !== "string") throw new Error("Sarvam STT returned no transcript");
    onCost?.(heardSeconds(pcm16.length / 32_000));
    return body.transcript;
  };
}
