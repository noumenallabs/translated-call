import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { renderTemplate } from "../config.ts";
import { DEFAULT_VOICES, greetingFor, SARVAM_CODE } from "../languages.ts";
import { normalizePcmLoudness } from "./sarvam-tts.ts";
import type { TtsProvider } from "./types.ts";

// Only application-owned strings. Never populate this from calls or customer names.
const phrases = {
  ta: ["வணக்கம்.", "நன்றி."],
  ml: ["നമസ്കാരം.", "നന്ദി."],
  bn: ["নমস্কার।", "ধন্যবাদ।"],
  od: ["ନମସ୍କାର।", "ଧନ୍ୟବାଦ।"],
};
export type TinyLanguage = keyof typeof phrases;
type Match = { languageCode: string; voice: string; pace: number; text: string };
const key = (p: Match) => JSON.stringify([p.languageCode, p.voice, p.pace, p.text]);

export function fixedLines(lang: TinyLanguage) {
  const lines = phrases[lang].map(text => ({ text, pace: 0.9 }));
  for (const promiseNothingKept of [false, true]) {
    const template = greetingFor(lang, { sharesWithGoogle: false, promiseNothingKept });
    lines.push({ text: renderTemplate(template, {}), pace: 0.85 });
  }
  return lines.flatMap(line => (["female", "male"] as const).map(gender => ({
    ...line, gender, languageCode: SARVAM_CODE[lang], voice: DEFAULT_VOICES[lang][gender],
  })));
}

// Bind review to the exact audio AND prompt so changing a privacy notice invalidates old clips.
export function clipId(line: Match, wav: Buffer) {
  return createHash("sha256").update(key(line)).update(wav).digest("hex");
}

function samples(wav: Buffer) {
  if (wav.length < 4844 || wav.toString("latin1", 0, 4) !== "RIFF" ||
      wav.readUInt32LE(4) !== wav.length - 8 || wav.toString("latin1", 8, 16) !== "WAVEfmt " ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
      wav.readUInt32LE(24) !== 24000 || wav.readUInt32LE(28) !== 48000 ||
      wav.readUInt16LE(32) !== 2 || wav.readUInt16LE(34) !== 16 ||
      wav.toString("latin1", 36, 40) !== "data" || wav.readUInt32LE(40) !== wav.length - 44 ||
      wav.length % 2) return;
  const pcm = new Int16Array((wav.length - 44) / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = wav.readInt16LE(44 + 2 * i);
  if (pcm.some(x => Math.abs(x) > 100)) return Buffer.from(normalizePcmLoudness(pcm).buffer);
}

export function withLocalPhrases(cloud: TtsProvider, dir: string, approved: string): TtsProvider {
  const clips = new Map<string, Buffer>();
  const lines = (Object.keys(phrases) as TinyLanguage[]).flatMap(fixedLines);
  for (const id of new Set(approved.split(",").map(x => x.trim()))) {
    if (!/^[0-9a-f]{64}$/.test(id)) continue;
    try {
      const path = join(dir, id + ".wav");
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > 48_000 * 45 + 44) continue;
      const wav = readFileSync(path);
      const line = lines.find(l => clipId(l, wav) === id);
      if (!line) continue;
      const audio = samples(wav);
      if (audio) clips.set(key(line), audio);
    } catch {
      // Missing or unreadable assets leave the original route intact.
    }
  }
  if (!clips.size) return cloud;
  return {
    ...cloud,
    async *synthesize(opts) {
      opts.signal?.throwIfAborted();
      const audio = clips.get(key(opts));
      if (!audio) return yield* cloud.synthesize(opts);
      opts.onLocalPlayback?.();
      for (let i = 0; i < audio.length; i += 4800) {
        opts.signal?.throwIfAborted();
        yield { pcm16: Buffer.from(audio.subarray(i, i + 4800)), sampleRate: 24000, isFinal: i + 4800 >= audio.length };
      }
    },
  };
}
