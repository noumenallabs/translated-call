// Lab adapter. The caller supplies a transport. There is deliberately no HTTP or credential default.
import { DEFAULT_VOICES, langOfCode } from "../src/languages.ts";
import type { TtsProvider } from "../src/vendors/types.ts";
import { normalizePcmLoudness } from "../src/vendors/sarvam-tts.ts";
import { GOOGLE_USD_PER_CHAR } from "./speech-options.ts";

type Request = {
  input: { text: string };
  voice: { languageCode: string; name: string };
  audioConfig: { audioEncoding: "LINEAR16"; sampleRateHertz: number; speakingRate: number };
};
type Transport = (body: Request, signal?: AbortSignal) => Promise<{ audioContent: string }>;

// Google LINEAR16 includes a WAV container. Never play header bytes or truncated sound.
function decode(encoded: string): Buffer {
  const invalid = () => new Error("Invalid Google voice audio");
  if (typeof encoded !== "string" || encoded.length > 8_000_000) throw invalid();
  const file = Buffer.from(encoded, "base64");
  if (file.length < 44 || file.toString("base64") !== encoded || file.toString("ascii", 0, 4) !== "RIFF" ||
      file.readUInt32LE(4) !== file.length - 8 || file.toString("ascii", 8, 12) !== "WAVE") throw invalid();
  let validFormat = false;
  for (let at = 12; at + 8 <= file.length;) {
    const tag = file.toString("ascii", at, at + 4);
    const size = file.readUInt32LE(at + 4);
    const start = at + 8;
    if (start + size > file.length) throw invalid();
    if (tag === "fmt ") {
      validFormat = size >= 16 && file.readUInt16LE(start) === 1 && file.readUInt16LE(start + 2) === 1 &&
        file.readUInt32LE(start + 4) === 24000 && file.readUInt16LE(start + 14) === 16;
    }
    if (tag === "data") {
      if (!validFormat || !size || size % 2) throw invalid();
      const samples = new Int16Array(size / 2);
      for (let i = 0; i < samples.length; i++) samples[i] = file.readInt16LE(start + 2 * i);
      return Buffer.from(normalizePcmLoudness(samples).buffer);
    }
    at = start + size + size % 2;
  }
  throw invalid();
}

export function googleVoiceCandidate(transport: Transport): TtsProvider {
  return {
    name: "google-standard",
    async *synthesize({ text, languageCode, voice, pace, signal, onCost }) {
      signal?.throwIfAborted();
      const lang = langOfCode(languageCode);
      if (!lang || lang === "od") throw Error("Unsupported Google Standard language");
      const pair = DEFAULT_VOICES[lang];
      const suffix = voice === pair.female ? "A" : voice === pair.male ? "B" : null;
      if (!suffix || !text.trim() || Buffer.byteLength(text) > 5000 || !Number.isFinite(pace) || pace < 0.25 || pace > 2)
        throw Error("Unsupported Google Standard request");
      const response = await transport({
        input: { text }, voice: { languageCode, name: languageCode + "-Standard-" + suffix },
        audioConfig: { audioEncoding: "LINEAR16", sampleRateHertz: 24000, speakingRate: pace },
      }, signal);
      onCost?.({ usd: [...text].length * GOOGLE_USD_PER_CHAR });
      signal?.throwIfAborted();
      const pcm = decode(response.audioContent);
      const bytes = 4800; // Split a complete response into 100 ms playback frames.
      for (let i = 0; i < pcm.length; i += bytes) {
        signal?.throwIfAborted();
        yield { pcm16: pcm.subarray(i, i + bytes), sampleRate: 24000, isFinal: i + bytes >= pcm.length };
      }
    },
  };
}
