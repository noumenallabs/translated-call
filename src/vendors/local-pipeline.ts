import { randomUUID } from "node:crypto";
import { z } from "zod";
import { localPrice } from "./local-prices.ts";
import { langOfCode, type Lang } from "../languages.ts";
import { lockNumbers, spokenNumbers } from "../numbers.ts";
import type { Candidate } from "../candidates/types.ts";
import type { LocalRequest } from "./local-worker.ts";
import type { SttProvider } from "./types.ts";

const responses = z.array(z.discriminatedUnion("type", [
  z.object({ type: z.literal("speech_start") }),
  z.object({ type: z.literal("speech_end") }),
  z.object({ type: z.literal("error") }),
  z.object({ type: z.literal("final"), text: z.string().trim().min(1).max(2000), language: z.string() }),
]));

export function localRecognition(request: LocalRequest): SttProvider {
  return {
    name: "tinyasr-local",
    openStream({ direction, languageCode, onEvent }) {
      const stream = randomUUID();
      const lang = languageCode === "auto" ? "auto" : langOfCode(languageCode);
      let controller = new AbortController();
      let closed = false;
      let speaking = false;
      let pending = 0;
      function close() {
        if (closed) return;
        closed = true;
        controller.abort();
        void request({ stream, op: "close" }).catch(() => {});
      }
      function fail() {
        if (closed) return;
        close();
        if (speaking) onEvent({ direction, type: "speech_end" });
        onEvent({ direction, type: "error", error: "Local recognition stopped. Restart the call." });
      }
      function send(op: string, pcm?: string) {
        if (closed) return;
        if (++pending > 128) return fail();
        const { signal } = controller;
        void request({ stream, op, pcm, lang }, signal).then(value => {
          if (signal.aborted) return;
          for (const event of responses.parse(value)) {
            if (signal.aborted) break;
            if (event.type === "speech_start") speaking = true;
            if (event.type === "speech_end") speaking = false;
            if (event.type === "final") {
              const heard = langOfCode(event.language);
              if (!heard || (lang === "auto" ? !["en", "te"].includes(heard) : heard !== lang)) return fail();
            }
            onEvent({ ...event, direction });
          }
        }).catch(() => { if (!signal.aborted) fail(); }).finally(() => { pending--; });
      }
      send("open");
      return {
        sendAudio(samples) {
          if (samples.byteLength % 2 || samples.byteLength > 32000) return fail();
          send("audio", Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64"));
        },
        flush() { send("flush"); },
        reset() {
          if (closed) return;
          controller.abort();
          controller = new AbortController();
          speaking = false;
          send("open");
        },
        close,
      };
    },
  };
}

function signature(text: string, lang: Lang) {
  const locked = lockNumbers(text, lang);
  if (locked.unsure || /\p{Nd}/u.test(locked.masked.replace(/⟦N\d+⟧/gu, "")) ||
      /\p{Nd},\s+\p{Nd}{3}|⟦|⟧/u.test(text)) throw Error("Ambiguous number");
  // The lock alone sees "5 হাজার" as 5. Read native scale words as well.
  const numbers = spokenNumbers(text, lang);
  if (numbers.length < locked.numbers.length) throw Error("Unresolved number");
  return JSON.stringify(numbers.map(n => {
    if (!Number.isFinite(n.value) || n.value > Number.MAX_SAFE_INTEGER) throw Error("Invalid number");
    const digits = text.slice(n.start, n.end).match(/\p{Nd}/gu);
    // Keep the length of a code with leading zeros even when parsed as an integer.
    return [n.value, digits && /^[0০०౦೦൦௦୦૦੦]$/u.test(digits[0]) ? digits.length : 0];
  }));
}

export function localTranslation(request: LocalRequest): Candidate {
  return {
    name: "indictrans2-local", kind: "mt", unavailable: () => null,
    async translate({ text, src, dst }, signal) {
      const parts = text.trim().split(/(?<!Rs\.)(?<!రూ\.)(?<=[.!?।])\s+/iu);
      if (!text.trim() || parts.length > 6) throw Error("Invalid sentence count");
      const result: string[] = [];
      for (const part of parts) {
        let value = part;
        let from = src;
        const expected = signature(part, src);
        signal.throwIfAborted();
        const price = localPrice(part, src, dst);
        if (price) {
          if (signature(price, dst) !== expected) throw Error("Unsafe price");
          result.push(price);
          continue;
        }
        // The direct Indic-to-Indic export dropped all 18 price amounts in the evaluation.
        for (const to of (src !== "en" && dst !== "en" ? ["en", dst] as const : [dst])) {
          signal.throwIfAborted();
          const output = await request({ src: from, dst: to, text: value }, signal);
          signal.throwIfAborted();
          if (typeof output !== "string" || !output.trim() || output.length > 2000 ||
              signature(output, to) !== expected) throw Error("Unsafe translation");
          value = output.trim();
          from = to;
        }
        result.push(value);
      }
      return result.join(" ");
    },
  };
}
