// Translation wrapper with number lock, 2.0s primary timeout, and one fallback retry (SPEC 7.4).
// Privacy: never logs or leaks source/translated text content in errors.
import {
  checkPlaceholders,
  hasUnlockedNumberWord,
  formatNumber,
  lockNumbers,
  restoreNumbers,
  type LockedNumber,
} from "../numbers.ts";
import type { TranslateInput } from "../prompt.ts";
import type { Candidate } from "../candidates/types.ts";
import type { TranslationFlag, TranslationResult, TranslatorService } from "./types.ts";

export type CreateTranslatorOptions = {
  primary: Candidate;
  fallback?: Candidate;
  timeoutMs?: number;
  storeWords?: string[];
};

const STRAY_PLACEHOLDER = /⟦\s*N\d+\s*⟧/g;

function sanitizeErrorCode(err: unknown, timedOut: boolean): string {
  if (timedOut) return "timeout";
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return "aborted";
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string") {
      const httpMatch = /\bHTTP\s+(\d{3})\b/.exec(msg);
      if (httpMatch) return `http_${httpMatch[1]}`;
    }
  }
  return "translation_error";
}

async function callWithTimeout(
  candidate: Candidate,
  input: TranslateInput,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    const raw = await candidate.translate(input, controller.signal);
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error("empty_translation");
    }
    return trimmed;
  } catch (err) {
    throw new Error(sanitizeErrorCode(err, timedOut));
  } finally {
    clearTimeout(timer);
    if (outerSignal) {
      outerSignal.removeEventListener("abort", onOuterAbort);
    }
  }
}

function normalizeDisplayText(restored: string, numbers: LockedNumber[]): string {
  let out = restored;
  // Ensure every locked currency number displays with ₹ if the model dropped the prefix
  // (restoreNumbers already adds ₹ via formatNumber when x.currency is true).
  for (const n of numbers) {
    if (!n.currency) continue;
    const formatted = formatNumber({ ...n, currency: false });
    if (out.includes(`₹${formatted}`)) continue;
    const escaped = formatted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<!₹|\\d)${escaped}(?!\\d)`), `₹${formatted}`);
  }
  return out;
}

export function createTranslator(opts: CreateTranslatorOptions): TranslatorService {
  const { primary, fallback, timeoutMs = 2000, storeWords = [] } = opts;

  return {
    async translate(req): Promise<TranslationResult> {
      const startMs = Date.now();
      const sourceText = req.text;

      if (!sourceText.trim()) {
        return {
          sourceText,
          translatedText: "",
          displayText: "",
          numbers: [],
          flags: [],
          durationMs: 0,
          fallbackUsed: false,
        };
      }

      const { masked, numbers } = lockNumbers(sourceText, req.src);
      const speakerRole = req.direction;
      const listenerRole = req.direction === "shopper" ? "stylist" : "shopper";

      const input: TranslateInput = {
        src: req.src,
        dst: req.dst,
        speakerRole,
        speakerGender: req.speakerGender,
        listenerRole,
        listenerGender: req.listenerGender,
        text: masked,
        placeholders: numbers.map((n) => n.id),
        context: req.context.slice(-3),
        storeWords,
      };

      const flags: TranslationFlag[] = [];
      let rawOutput: string | null = null;
      let fallbackUsed = false;
      let primaryError: string | undefined;
      let fallbackError: string | undefined;

      try {
        rawOutput = await callWithTimeout(primary, input, timeoutMs, req.signal);
      } catch (err) {
        primaryError = err instanceof Error ? err.message : "translation_error";
      }

      if (rawOutput === null && fallback && !req.signal?.aborted) {
        fallbackUsed = true;
        flags.push("fallback");
        try {
          rawOutput = await callWithTimeout(fallback, input, timeoutMs, req.signal);
        } catch (err) {
          fallbackError = err instanceof Error ? err.message : "translation_error";
        }
      }

      const durationMs = Math.max(0, Date.now() - startMs);

      if (rawOutput === null) {
        const errorParts = [`primary:${primaryError ?? "failed"}`];
        if (fallback) errorParts.push(`fallback:${fallbackError ?? "failed"}`);
        return {
          sourceText,
          translatedText: "",
          displayText: "",
          numbers,
          flags: ["failed"],
          durationMs,
          fallbackUsed,
          error: errorParts.join(";"),
        };
      }

      const check = checkPlaceholders(rawOutput, numbers);
      // Prices said in words can only be locked in some languages; ask the owner to confirm the rest.
      if (!check.ok || hasUnlockedNumberWord(masked, req.src)) {
        flags.push("check_number");
      }

      const restored = restoreNumbers(rawOutput, numbers);
      const displayText = normalizeDisplayText(restored, numbers);
      const translatedText = restored
        .replace(STRAY_PLACEHOLDER, "")
        .replace(/\s{2,}/g, " ")
        .trim();

      return {
        sourceText,
        translatedText,
        displayText,
        numbers,
        flags,
        durationMs,
        fallbackUsed,
      };
    },
  };
}
