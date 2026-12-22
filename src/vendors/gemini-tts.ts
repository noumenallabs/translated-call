// Gemini text to speech, used for the spoken notice when there is no Sarvam key.
// https://ai.google.dev/gemini-api/docs/generate-content/speech-generation
//
// Only fixed lines are spoken with it, so each is kept in memory and asked for once.

import type { TtsChunk, TtsProvider } from "./types.ts";

export const GEMINI_TTS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
export const DEFAULT_GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
const VOICE = "Kore";

export function createGeminiTtsProvider(opts: {
  apiKey: string;
  model?: string;
  url?: string;
  fetch?: typeof fetch;
}): TtsProvider {
  const model = opts.model ?? DEFAULT_GEMINI_TTS_MODEL;
  const request = opts.fetch ?? fetch;
  const spoken = new Map<string, TtsChunk[]>();

  return {
    async *synthesize({ text, signal }) {
      const known = spoken.get(text);
      if (known) {
        yield* known;
        return;
      }
      const res = await request(`${opts.url ?? GEMINI_TTS_URL}/${model}:streamGenerateContent?alt=sse`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { voice: VOICE } },
          },
        }),
        signal,
      });
      if (!res.ok || !res.body) {
        // The body names the problem (model, quota, key); it holds nothing anyone said.
        console.warn(`gemini-tts: ${res.status} ${(await res.text().catch(() => "")).slice(0, 300)}`);
        throw new Error(`gemini_tts_${res.status}`);
      }

      const chunks: TtsChunk[] = [];
      let held: TtsChunk | null = null;
      let pending = "";
      const decoder = new TextDecoder();
      for await (const bytes of res.body) {
        pending += decoder.decode(bytes, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          for (const part of JSON.parse(line.slice(5)).candidates?.[0]?.content?.parts ?? []) {
            const data = part.inlineData?.data;
            if (!data) continue;
            if (held) {
              chunks.push(held);
              yield held;
            }
            const sampleRate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType ?? "")?.[1]) || 24000;
            held = { pcm16: Buffer.from(data, "base64"), sampleRate, isFinal: false };
          }
        }
      }
      if (!held) throw new Error("gemini_tts_no_audio");
      held.isFinal = true;
      chunks.push(held);
      spoken.set(text, chunks);
      yield held;
    },
  };
}
