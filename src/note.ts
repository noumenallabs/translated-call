// Voice messages: one recording in, its words and translation out, and the translation spoken when asked. Nothing is
// kept or logged. The extension sends one request per message (POST /note on the translator on this computer).
import { z } from "zod";
import type { AppConfig } from "./config.ts";
import { getPaceForListener, getVoiceForLang } from "./config.ts";
import { LANGS, SARVAM_CODE, type Lang } from "./languages.ts";
import type { LocalNotes } from "./local-notes.ts";
import type { VendorBundle } from "./server.ts";
import type { Direction } from "./vendors/types.ts";

const RATE = 16_000;
export const MAX_SECONDS = 5 * 60;
/** Sarvam takes under 30 seconds of sound at a time. */
const PIECE_SECONDS = 29;
/** The model on this computer takes under 20 seconds. */
const LOCAL_PIECE_SECONDS = 19;
/** A long message is cut at the quietest moment after this much of a piece. */
const CUT_AFTER = 0.62;
const AT_ONCE = 4;
/** A voice request that has not finished by then has stalled. */
const VOICE_MS = 30_000;
/** The longest text sent for one voice. */
const SPOKEN_LETTERS = 450;
export const MAX_NOTE_BYTES = Math.ceil((MAX_SECONDS * RATE * 2 * 4) / 3) + 10_000;

export const NoteSchema = z
  .object({
    /** "shopper": the customer's words for the owner. "stylist": the owner's words for the customer. */
    direction: z.enum(["shopper", "stylist"]),
    from: z.enum(LANGS),
    to: z.enum(LANGS),
    /** 16 kHz mono PCM16. Without it, `text` is what there is to translate. */
    pcmBase64: z.string().max(MAX_NOTE_BYTES).optional(),
    text: z.string().max(8000).optional(),
    /** Also translate the translation back, so the speaker can check it. */
    back: z.boolean().optional(),
    speak: z.boolean().optional(),
    /** Who does the work: Sarvam; this computer with Sarvam translating; or this computer alone. */
    engine: z.enum(["sarvam", "computer", "offline"]).optional(),
    gender: z.enum(["female", "male"]).optional(),
  })
  .refine((note) => Boolean(note.pcmBase64) !== Boolean(note.text), "one of pcmBase64 and text");
export type Note = z.infer<typeof NoteSchema>;

export type NoteResult =
  | { ok: true; heard: string; said: string; back?: string; audio?: { pcmBase64: string; sampleRate: number } }
  | { ok: false; code: "no_key" | "not_installed" | "no_words" | "too_long" | "failed" };

/** Cuts long sound at quiet moments into pieces short enough to be heard. */
export function pieces(pcm: Buffer, most = PIECE_SECONDS): Buffer[] {
  const out: Buffer[] = [];
  const window = RATE / 5; // 0.2 s, in samples
  const samples = Math.floor(pcm.length / 2);
  let start = 0;
  while (samples - start > most * RATE) {
    let cut = start + most * RATE;
    let quietest = Infinity;
    for (let at = start + Math.round(most * CUT_AFTER) * RATE; at + window <= start + most * RATE; at += window / 2) {
      let sum = 0;
      for (let i = at; i < at + window; i++) sum += Math.abs(pcm.readInt16LE(i * 2));
      if (sum < quietest) [quietest, cut] = [sum, at + window / 2];
    }
    out.push(pcm.subarray(start * 2, cut * 2));
    start = cut;
  }
  out.push(pcm.subarray(start * 2, samples * 2));
  return out;
}

/** Cuts text after sentences, or between words, so that no voice request is too long. */
export function spokenParts(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (part && part.length + word.length + 1 > SPOKEN_LETTERS) {
      const end = Math.max(...[".", "?", "!", "।"].map((mark) => part.lastIndexOf(mark)));
      const keep = end > part.length / 2 ? end + 1 : part.length;
      parts.push(part.slice(0, keep).trim());
      part = part.slice(keep).trim();
    }
    part += (part ? " " : "") + word;
  }
  if (part) parts.push(part);
  return parts;
}

async function inTurn<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
      while (next < items.length) {
        const at = next++;
        results[at] = await run(items[at]!);
      }
    }),
  );
  return results;
}

export async function handleNote(note: Note, vendors: VendorBundle, store: AppConfig["store"], local?: LocalNotes): Promise<NoteResult> {
  const { direction, from, to, engine = "sarvam" } = note;
  const here = engine !== "sarvam" ? local : undefined;
  if (engine !== "sarvam") {
    if (!here?.has({ voices: note.speak ? [to] : [], translation: engine === "offline" })) return { ok: false, code: "not_installed" };
  }
  // What this choice hands to Sarvam needs its key: all of it, only the translation, or nothing.
  if (engine !== "offline" && (vendors.pipeline === false || !vendors.transcribe)) return { ok: false, code: "no_key" };
  const transcribe = here?.transcribe ?? vendors.transcribe!;
  const translator = engine === "offline" ? here!.translator : vendors.translator;
  const tts = here?.tts ?? vendors.tts;

  // The owner's gender is the voice they chose. The customer's is the store's setting.
  const genderOf = (who: Direction) => (who === "stylist" ? (note.gender ?? store.pair.stylist.gender) : store.pair.shopper.gender);
  const translate = async (text: string, src: Lang, dst: Lang, speaker: Direction) => {
    const listener = speaker === "shopper" ? "stylist" : "shopper";
    const result = await translator.translate({
      direction: speaker,
      src,
      dst,
      speakerGender: genderOf(speaker),
      listenerGender: genderOf(listener),
      text,
      context: [],
    });
    if (result.flags.includes("failed")) throw new Error("translation_failed");
    return result.translatedText;
  };

  try {
    let heard: string[];
    if (note.pcmBase64) {
      const pcm = Buffer.from(note.pcmBase64, "base64");
      if (pcm.length > MAX_SECONDS * RATE * 2) return { ok: false, code: "too_long" };
      const texts = await inTurn(pieces(pcm, here ? LOCAL_PIECE_SECONDS : PIECE_SECONDS), (piece) => transcribe({ pcm16: piece, direction, language: from }));
      heard = texts.map((text) => text.trim()).filter(Boolean);
      if (!heard.length) return { ok: false, code: "no_words" };
    } else {
      heard = [note.text!.trim()];
    }

    // In parts no longer than a long line on a call, so each is translated within the same time limit.
    const said = (await inTurn(spokenParts(heard.join(" ")), (text) => translate(text, from, to, direction))).join(" ");
    const result: NoteResult = { ok: true, heard: heard.join(" "), said };
    if (note.back) {
      // Only for checking. A failure leaves it out and the message can still be sent.
      const other = direction === "shopper" ? "stylist" : "shopper";
      result.back = await inTurn(spokenParts(said), (text) => translate(text, to, from, other)).then(
        (parts) => parts.join(" "),
        () => undefined,
      );
    }
    if (note.speak) {
      const listener = direction === "shopper" ? "stylist" : "shopper";
      const gender = genderOf(direction);
      const chunks: Buffer[] = [];
      let sampleRate = 24_000;
      for (const text of spokenParts(said)) {
        for await (const chunk of tts.synthesize({
          text,
          languageCode: SARVAM_CODE[to],
          voice: here ? gender : getVoiceForLang(store, to, gender),
          pace: getPaceForListener(store, listener),
          signal: AbortSignal.timeout(VOICE_MS),
        })) {
          sampleRate = chunk.sampleRate;
          chunks.push(chunk.pcm16);
        }
      }
      result.audio = { pcmBase64: Buffer.concat(chunks).toString("base64"), sampleRate };
    }
    return result;
  } catch {
    // Never the vendor's answer or the words, which an error could carry.
    return { ok: false, code: "failed" };
  }
}
