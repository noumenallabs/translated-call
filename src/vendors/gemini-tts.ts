// Gemini text to speech, used for the spoken notice when there is no Sarvam key.
// https://ai.google.dev/gemini-api/docs/generate-content/speech-generation
//
// Only fixed lines are spoken with it, so each is kept in memory and asked for once. The free tier
// allows very few requests a day, so lines marked safe to store (no names) are also kept on disk.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TtsChunk, TtsProvider } from "./types.ts";

export const GEMINI_TTS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
export const DEFAULT_GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
const VOICE = "Kore";

// The notice must be heard to its end, and one model has returned it cut off mid-sentence. In a real
// run whole notices took about 100 ms per written character and cut ones 35 to 55 ms.
const LEAST_MS_PER_CHARACTER = 65;
const characters = new Intl.Segmenter();

function isWhole(text: string, chunks: TtsChunk[]): boolean {
  const ms = chunks.reduce((sum, c) => sum + (c.pcm16.length / 2 / c.sampleRate) * 1000, 0);
  return ms >= [...characters.segment(text)].length * LEAST_MS_PER_CHARACTER;
}

export function createGeminiTtsProvider(opts: {
  apiKey: string;
  model?: string;
  url?: string;
  fetch?: typeof fetch;
  cacheDir?: string;
  /** Which lines may be written to disk. */
  mayStore?: (text: string) => boolean;
}): TtsProvider {
  const model = opts.model ?? DEFAULT_GEMINI_TTS_MODEL;
  const request = opts.fetch ?? fetch;
  const spoken = new Map<string, TtsChunk[]>();
  const fileFor = (text: string) =>
    opts.cacheDir && opts.mayStore?.(text)
      ? join(opts.cacheDir, `${createHash("sha256").update(`${model}\n${VOICE}\n${text}`).digest("hex")}.pcm`)
      : null;

  /** The file is the sample rate on one line, then the PCM16. */
  async function stored(file: string): Promise<TtsChunk[] | null> {
    try {
      const data = await readFile(file);
      const end = data.indexOf(10);
      const sampleRate = Number(data.subarray(0, end));
      if (end < 0 || !sampleRate) return null;
      return [{ pcm16: data.subarray(end + 1), sampleRate, isFinal: true }];
    } catch {
      return null;
    }
  }

  async function store(file: string, chunks: TtsChunk[]): Promise<void> {
    try {
      await mkdir(opts.cacheDir!, { recursive: true });
      const audio = Buffer.concat([Buffer.from(`${chunks[0]!.sampleRate}\n`), ...chunks.map((c) => c.pcm16)]);
      await writeFile(`${file}.tmp`, audio);
      await rename(`${file}.tmp`, file);
    } catch {
      console.warn("gemini-tts: could not save the greeting audio");
    }
  }

  return {
    name: "gemini-tts",
    async *synthesize({ text, signal }) {
      const file = fileFor(text);
      const known = spoken.get(text) ?? (file ? await stored(file) : null);
      if (known && isWhole(text, known)) {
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
      let finishReason = "";
      const decoder = new TextDecoder();
      for await (const bytes of res.body) {
        pending += decoder.decode(bytes, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const candidate = JSON.parse(line.slice(5)).candidates?.[0];
          finishReason = candidate?.finishReason ?? finishReason;
          for (const part of candidate?.content?.parts ?? []) {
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
      chunks.push(held);
      // Throwing before the last piece is passed on means the notice does not count as heard.
      if ((finishReason && finishReason !== "STOP") || !isWhole(text, chunks)) {
        console.warn(`gemini-tts: ${model} returned incomplete audio (${finishReason || "too short"})`);
        throw new Error("gemini_tts_incomplete");
      }
      held.isFinal = true;
      spoken.set(text, chunks);
      if (file) await store(file, chunks);
      yield held;
    },
  };
}
