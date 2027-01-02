// Voice messages worked out on this computer: listening, the voice, and for the fully offline choice the translation
// too. Each model is loaded the first time it is needed. Nothing here falls back to a paid service.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { langOfCode, type Lang } from "./languages.ts";
import { spokenNumbers } from "./numbers.ts";
import { localTranslation } from "./vendors/local-pipeline.ts";
import { localWorker } from "./vendors/local-worker.ts";
import type { Transcriber } from "./vendors/sarvam-file-stt.ts";
import { createTranslator } from "./vendors/translator.ts";
import type { TranslatorService, TtsProvider } from "./vendors/types.ts";

export type LocalNotes = {
  transcribe: Transcriber;
  tts: TtsProvider;
  translator: TranslatorService;
  /** Whether the files for these are on this computer. */
  has(needs: { voices: Lang[]; translation: boolean }): boolean;
  close(): void;
};

/** The translation models take a short sentence, and recognised speech may come with no full stops. */
const WORDS = 25;

export function shortSentences(text: string, lang: Lang): string[] {
  return text.split(/(?<!Rs\.)(?<!రూ\.)(?<=[.!?।])\s+/iu).flatMap((sentence) => {
    const words = sentence.split(/\s+/).filter(Boolean);
    const parts: string[] = [];
    while (words.length > WORDS) {
      const line = words.join(" ");
      const numbers = spokenNumbers(line, lang);
      const before = (count: number) => words.slice(0, count).join(" ").length;
      // Never inside a price: each part is translated on its own.
      let cut = WORDS;
      while (cut > 1 && numbers.some((n) => before(cut) > n.start && before(cut) < n.end)) cut--;
      parts.push(words.splice(0, cut > 1 ? cut : WORDS).join(" "));
    }
    if (words.length) parts.push(words.join(" "));
    return parts;
  });
}

export function createLocalNotes(root: string, python: string): LocalNotes {
  const workers = new Map<"recognition" | "translation" | "voice", ReturnType<typeof localWorker>>();
  /** A worker that stopped is started again at the next message. */
  async function ask(kind: "recognition" | "translation" | "voice", data: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    let worker = workers.get(kind);
    if (!worker) {
      worker = localWorker(kind, resolve(root), python);
      workers.set(kind, worker);
      worker.started.catch(() => {});
    }
    try {
      await worker.started;
      return await worker.request(data, signal);
    } finally {
      // A refused line leaves the worker running. A stopped one is let go.
      if (worker.stopped()) workers.delete(kind);
    }
  }

  const candidate = localTranslation((data, signal) => ask("translation", data, signal));
  const translator = createTranslator({
    primary: {
      ...candidate,
      async translate(input, signal, ...rest) {
        const parts: string[] = [];
        for (const part of shortSentences(input.text, input.src)) parts.push(await candidate.translate({ ...input, text: part }, signal, ...rest));
        return parts.join(" ");
      },
    },
    timeoutMs: 15_000,
  });

  // One translation at a time, with the models loaded: its time limit must not count waiting for either.
  let turn: Promise<unknown> = Promise.resolve();
  const inOrder: TranslatorService = {
    translate(...args) {
      const result = turn.then(async () => {
        await ask("translation", { ping: true }).catch(() => {}); // loads them; the refusal of the ping is expected
        return translator.translate(...args);
      });
      turn = result.catch(() => {});
      return result;
    },
  };

  return {
    translator: inOrder,
    async transcribe({ pcm16, direction, language }) {
      // As on a call, the owner's own language is pinned for Telugu and left open to it for English.
      const lang = direction === "stylist" && language === "en" ? "auto" : language;
      const text = await ask("recognition", { op: "file", lang, pcm: pcm16.toString("base64") });
      if (typeof text !== "string") throw new Error("Local recognition failed");
      return text;
    },
    tts: {
      name: "indic-tiny-tts",
      async *synthesize({ text, languageCode, voice }) {
        const result = (await ask("voice", { lang: langOfCode(languageCode), voice, text })) as { rate?: number; pcm?: string };
        if (!result?.pcm || !result.rate) throw new Error("Local voice failed");
        yield { pcm16: Buffer.from(result.pcm, "base64"), sampleRate: result.rate, isFinal: true };
      },
    },
    has({ voices, translation }) {
      const there = (...path: string[]) => existsSync(join(resolve(root), ...path));
      return (
        existsSync(python) &&
        there("libtinyasr.so") &&
        voices.every((lang) => there("tts", lang, "onnx", "vocoder.onnx") && there("tts", "runtime", "indic_tiny_tts")) &&
        (!translation || (there("en-indic", "encoder_model.onnx") && there("indic-en", "encoder_model.onnx")))
      );
    },
    close() {
      for (const worker of workers.values()) worker.close();
      workers.clear();
    },
  };
}
