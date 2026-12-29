import { resolve } from "node:path";
import { computerReport } from "./computer.ts";
import { createTranslator } from "./vendors/translator.ts";
import { localRecognition, localTranslation } from "./vendors/local-pipeline.ts";
import { localWorker } from "./vendors/local-worker.ts";
import { withLocalPhrases } from "./vendors/local-phrases.ts";
import { GEMINI_LIVE_MODELS } from "./vendors/gemini-live.ts";
import type { TtsProvider } from "./vendors/types.ts";

// No cloud recognizer, chat translator, or speculative paid fallback is constructed.
export async function hybridVendors(root: string, python: string, voice: TtsProvider, timeoutMs: number, clips = "") {
  if (!root.trim()) throw Error("Set LOCAL_MODELS to the local speech model directory.");
  const speech = localWorker("recognition", resolve(root), python);
  const translation = localWorker("translation", resolve(root), python);
  const close = () => { speech.close(); translation.close(); };
  try {
    await Promise.all([speech.started, translation.started]);
    return {
      close,
      vendors: {
        computer: computerReport(resolve(root), [speech, translation]),
        stt: localRecognition(speech.request),
        translator: createTranslator({ primary: localTranslation(translation.request), timeoutMs }),
        tts: clips ? withLocalPhrases(voice, "cache/local-phrases", clips) : voice,
        noKey: [...GEMINI_LIVE_MODELS],
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
