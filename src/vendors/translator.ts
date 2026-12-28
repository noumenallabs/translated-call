// One line in, one checked translation out: numbers are locked, a slow or doubtful answer gets a second translator,
// and nothing comes back after the time limit.
// Privacy: never logs or leaks source/translated text content in errors.
import {
  hasUnlockedNumberWord,
  formatNumber,
  keepsNumbers,
  lockNumbers,
  pricesInOrder,
  restoreNumbers,
  sameNumbersIn,
  type LockedNumber,
} from "../numbers.ts";
import { addsWords } from "../added.ts";
import { sameAnswer } from "../meaning.ts";
import type { OnCost } from "../prices.ts";
import type { Lang, TranslateInput } from "../prompt.ts";
import type { Candidate } from "../candidates/types.ts";
import type { TranslationFlag, TranslationResult, TranslatorService } from "./types.ts";

export type CreateTranslatorOptions = {
  primary: Candidate;
  fallback?: Candidate;
  /** For the whole line, however many translators are asked. */
  timeoutMs?: number;
  /** The second translator is asked when the first has not answered by now. */
  hedgeMs?: number;
  storeWords?: string[];
};

/**
 * What this file could find wrong with an answer. `numbers`: one seems changed. `agrees`: no lost or added "not".
 * `ordered`: prices in the order they were said. `adds`: it says much more than the line.
 */
type Answer = { output: string; numbers: boolean; agrees: boolean; ordered: boolean; adds: boolean };
type Attempt = Answer | { error: string };

const isGood = (a: Attempt | null): a is Answer => !!a && "output" in a && a.numbers && a.agrees && a.ordered && !a.adds;
const faultIn = (a: Attempt) => ("error" in a ? a.error : !a.numbers ? "numbers_changed" : "meaning_changed");

/** The answer, or null when it takes longer than `ms`. */
async function within(answer: Promise<Attempt>, ms: number): Promise<Attempt | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits until one answer is good or all are in. An answer not in yet is null. */
function firstGood(asked: Promise<Attempt>[]): Promise<Array<Attempt | null>> {
  return new Promise((resolve) => {
    const answers: Array<Attempt | null> = asked.map(() => null);
    asked.forEach((one, i) => void one.then((answer) => {
      answers[i] = answer;
      if (isGood(answer) || answers.every(Boolean)) resolve([...answers]);
    }));
  });
}

function sanitizeErrorCode(err: unknown, timedOut: boolean): string {
  if (timedOut) return "timeout";
  if (err && typeof err === "object") {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") return "aborted";
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string") {
      if (msg.includes("insufficient_quota")) return "http_402"; // an empty balance may come as 429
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
  onCost?: OnCost,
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
    // Not every candidate stops when told to, so don't wait for it either.
    const raw = await Promise.race([
      candidate.translate(input, controller.signal, onCost),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
    ]);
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

/** Puts the placeholder of each number back where its digits are. One that is missing fails the check after. */
function maskAgain(text: string, numbers: LockedNumber[]): string {
  const left = [...numbers];
  return text.replace(/(?:₹\s?)?\d+(?::\d\d|(?:,\d+)*(?:\.\d+)?)/g, (found) => {
    const at = left.findIndex((n) => n.plain === found || Number(found.replace(/[₹,\s]/g, "")) === Number(formatNumber({ ...n, currency: false }).replace(/,/g, "")));
    return at < 0 ? found : `⟦${left.splice(at, 1)[0].id}⟧`;
  });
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

const ORDINAL: Partial<Record<Lang, string>> = { en: "th", hi: "वीं", te: "వ" };

/**
 * Telugu says "at (a price)" with an ending on the number, "వందలకి", which leaves the line with the number when it is
 * locked. The translator has to see it: without it "I'll give it for 2,500" reads as "I will give 2,500".
 * So it is with a date, "the twenty fifth".
 */
function withEndings(masked: string, numbers: LockedNumber[], lang: Lang): string {
  return numbers.reduce((line, n) => {
    const ending = /(కి|కు)$/.exec(n.suffix ?? "")?.[1] ?? (n.ordinal && n.value > 10 ? ORDINAL[lang] : undefined);
    return ending ? line.replace(`⟦${n.id}⟧`, `⟦${n.id}⟧${ending}`) : line;
  }, masked);
}

/**
 * What to say when neither answer is clean. The checks know only so many words, and a good line that is never spoken is
 * the worse mistake, so two translators that don't know of each other and say the same thing are believed over them. The
 * owner is told to check it. When they differ, nobody knows what is right and nothing is spoken.
 */
function pick(a: Attempt, b: Attempt, numbers: LockedNumber[], dst: Lang): { answer: Answer; check?: "check_number" | "check_line" } | null {
  const both = [a, b].filter((x): x is Answer => "output" in x);
  // Only added words or another order of prices, as in "2,000 instead of 2,500": the shorter answer adds least.
  const sound = both.filter((x) => x.numbers && x.agrees);
  if (sound.length) {
    const [best] = sound.sort((x, y) => Number(y.ordered) - Number(x.ordered) || x.output.length - y.output.length);
    return { answer: best!, ...(!best!.ordered && both.length < 2 && { check: "check_number" }) };
  }
  const [x, y] = both;
  if (!x || !y) return null;
  if (!x.agrees && !y.agrees && (x.numbers || y.numbers)) return { answer: x.numbers ? x : y, check: "check_line" };
  if (sameNumbersIn(x.output, y.output, numbers, dst)) return { answer: x, check: "check_number" };
  return null;
}

export function createTranslator(opts: CreateTranslatorOptions): TranslatorService {
  const { primary, fallback, timeoutMs = 4000, hedgeMs = 1200, storeWords = [] } = opts;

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

      const { masked, numbers, unsure, rangeOnly } = lockNumbers(sourceText, req.src);
      const speakerRole = req.direction;
      const listenerRole = req.direction === "shopper" ? "stylist" : "shopper";

      const input: TranslateInput = {
        src: req.src,
        dst: req.dst,
        speakerRole,
        speakerGender: req.speakerGender,
        listenerRole,
        listenerGender: req.listenerGender,
        text: withEndings(masked, numbers, req.src),
        placeholders: numbers.map((n) => n.id),
        context: req.context.slice(-3),
        storeWords,
      };

      // Spoken in the language it is wanted in: said as it was heard.
      if (req.src === req.dst) {
        return { sourceText, translatedText: sourceText, displayText: sourceText, numbers: [], flags: [], durationMs: 0, fallbackUsed: false };
      }

      const attempt = async (candidate: Candidate, signal: AbortSignal): Promise<Attempt> => {
        try {
          // A plain translation model rewrites the placeholders, so it gets the digits and they are masked again.
          const plain = candidate.kind === "mt";
          const left = timeoutMs - (Date.now() - startMs);
          const reply = await callWithTimeout(candidate, plain ? { ...input, text: restoreNumbers(input.text, numbers) } : input, left, signal, req.onCost);
          const output = plain ? maskAgain(reply, numbers) : reply;
          const check = [output, numbers, masked, req.src, req.dst] as const;
          return {
            output,
            numbers: keepsNumbers(...check),
            ordered: pricesInOrder(...check),
            agrees: sameAnswer(masked, output, req.src, req.dst),
            adds: addsWords(masked, output, req.src, req.dst),
          };
        } catch (err) {
          return { error: err instanceof Error ? err.message : "translation_error" };
        }
      };

      const flags: TranslationFlag[] = [];
      const firstController = new AbortController();
      const secondController = new AbortController();
      const signalFor = (controller: AbortController) => req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal;
      const first = attempt(primary, signalFor(firstController));
      let result = fallback ? await within(first, hedgeMs) : await first;
      let fallbackUsed = false, believed = false;
      let errorParts = result && "error" in result ? [`primary:${result.error}`] : [];
      const sameSarvamAccount = primary.name.startsWith("sarvam-") && fallback?.name.startsWith("sarvam-");
      const exhausted = result && "error" in result && result.error === "http_402";
      if (fallback && !isGood(result) && !req.signal?.aborted && !(sameSarvamAccount && exhausted)) {
        // Slow, failed, or something in it looks wrong: ask the other one too, and take the first good answer.
        const second = attempt(fallback, signalFor(secondController));
        const answers = await firstGood([first, second]);
        result = answers.find(isGood) ?? null;
        fallbackUsed = answers[1] !== null && result === answers[1];
        if (result) {
          if (fallbackUsed) firstController.abort();
          else secondController.abort();
        }
        if (!result) {
          const [a, b] = answers as Attempt[];
          const picked = pick(a, b, numbers, req.dst);
          result = picked?.answer ?? null;
          fallbackUsed = result !== a;
          believed = !!picked;
          if (picked?.check) flags.push(picked.check);
          errorParts = [`primary:${faultIn(a)}`, `fallback:${faultIn(b)}`];
        }
        if (fallbackUsed) flags.push("fallback");
      }
      // With one answer and nobody to ask, a changed number or a lost "not" is not spoken.
      if (result && "output" in result && !believed && !(result.numbers && result.agrees)) result = { error: faultIn(result) };
      result ??= { error: "timeout" };

      const durationMs = Math.max(0, Date.now() - startMs);

      if ("error" in result) {
        if (!errorParts.length) errorParts = [`primary:${result.error}`];
        return {
          sourceText,
          translatedText: "",
          displayText: "",
          numbers,
          flags: ["failed"],
          durationMs,
          fallbackUsed,
          error: errorParts.join(";"),
          // It answered, only not with the right numbers or meaning.
          ...(errorParts.some((e) => e.endsWith("numbers_changed")) ? { reason: "number" as const }
            : errorParts.some((e) => e.endsWith("meaning_changed")) ? { reason: "meaning" as const }
            : errorParts.some((e) => e.endsWith("timeout")) ? { reason: "slow" as const } : {}),
        };
      }

      // Prices said in words can only be locked in some languages; ask the owner to confirm the rest.
      if (flags.includes("check_number")) {
        // said already
      } else if ((unsure && !rangeOnly) || hasUnlockedNumberWord(masked, req.src)) {
        flags.push("check_number");
      }

      const restored = restoreNumbers(result.output, numbers);
      const displayText = normalizeDisplayText(restored, numbers);
      const translatedText = restored.replace(/\s{2,}/g, " ").trim();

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
