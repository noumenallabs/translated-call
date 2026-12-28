// One line in, one translation out, as the translator gave it: a slow or failed one gets a second translator, and
// nothing comes back after the time limit.
// Privacy: never logs or leaks source/translated text content in errors.
import { outcomeOf } from "../accounting.ts";
import type { OnCost } from "../prices.ts";
import type { TranslateInput } from "../prompt.ts";
import type { Candidate } from "../candidates/types.ts";
import { createAccountHealth, type AccountHealth } from "./health.ts";
import type { TranslationFlag, TranslationResult, TranslatorService } from "./types.ts";

export type CreateTranslatorOptions = {
  health?: AccountHealth;
  primary: Candidate;
  fallback?: Candidate;
  /** For the whole line, however many translators are asked. */
  timeoutMs?: number;
  /** The second translator is asked when the first has not answered by now. */
  hedgeMs?: number;
  storeWords?: string[];
};

type Attempt = { output: string } | { error: string; retryAfterMs?: number };

const isGood = (a: Attempt | null): a is { output: string } => !!a && "output" in a;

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

/** Waits until one answers or all have failed. One not in yet is null. */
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
  // What fetch throws when the service can't be reached.
  if (err instanceof TypeError) return "network";
  return "translation_error";
}

async function callWithTimeout(
  candidate: Candidate,
  input: TranslateInput,
  timeoutMs: number,
  outerSignal?: AbortSignal,
  onCost?: OnCost,
  onRequest?: Parameters<TranslatorService["translate"]>[0]["onRequest"],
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
    const started = Date.now();
    const spent = { inr: 0, usd: 0 };
    const asked = candidate.translate(input, controller.signal, (cost) => {
      spent.inr += cost.inr ?? 0;
      spent.usd += cost.usd ?? 0;
      onCost?.(cost);
    });
    const record = (outcome: string) =>
      onRequest?.({ service: candidate.name, outcome, ms: Date.now() - started, letters: [...input.text].length, ...spent });
    // Recorded when the request itself ends, which is when what it cost is known.
    asked.then(() => record("ok"), (err) => record(timedOut ? "timeout" : controller.signal.aborted ? "cancelled" : outcomeOf(err)));

    // Not every candidate stops when told to, so don't wait for it either.
    const raw = await Promise.race([
      asked,
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
    ]);
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error("empty_translation");
    }
    return trimmed;
  } catch (err) {
    const { retryAfterMs } = (err ?? {}) as { retryAfterMs?: number };
    throw Object.assign(new Error(sanitizeErrorCode(err, timedOut)), { retryAfterMs });
  } finally {
    clearTimeout(timer);
    if (outerSignal) {
      outerSignal.removeEventListener("abort", onOuterAbort);
    }
  }
}

export function createTranslator(opts: CreateTranslatorOptions): TranslatorService {
  const { primary, fallback, timeoutMs = 4000, hedgeMs = 1200, storeWords = [] } = opts;
  const account = opts.health ?? createAccountHealth();

  return {
    async translate(req): Promise<TranslationResult> {
      const startMs = Date.now();
      const sourceText = req.text;

      if (!sourceText.trim()) {
        return {
          sourceText,
          translatedText: "",
          displayText: "",
          flags: [],
          durationMs: 0,
          fallbackUsed: false,
        };
      }

      const speakerRole = req.direction;
      const listenerRole = req.direction === "shopper" ? "stylist" : "shopper";

      const input: TranslateInput = {
        src: req.src,
        dst: req.dst,
        speakerRole,
        speakerGender: req.speakerGender,
        listenerRole,
        listenerGender: req.listenerGender,
        text: sourceText,
        placeholders: [],
        context: req.context.slice(-3),
        storeWords,
      };

      // Spoken in the language it is wanted in: said as it was heard.
      if (req.src === req.dst) {
        return { sourceText, translatedText: sourceText, displayText: sourceText, flags: [], durationMs: 0, fallbackUsed: false };
      }

      const attempt = async (candidate: Candidate, signal: AbortSignal): Promise<Attempt> => {
        const sarvam = candidate.name.startsWith("sarvam-");
        const refusal = sarvam && account.refused();
        if (refusal) return { error: refusal };
        const health = account.route(candidate.name);
        if (!health.ready()) return { error: "cooldown" };
        const epoch = health.generation();
        try {
          const left = timeoutMs - (Date.now() - startMs);
          const output = await callWithTimeout(candidate, input, left, signal, req.onCost, req.onRequest);
          if (epoch === health.generation()) health.ok();
          return { output };
        } catch (err) {
          const error = err instanceof Error ? err.message : "translation_error";
          const { retryAfterMs } = (err ?? {}) as { retryAfterMs?: number };
          // A late response cannot clear a newer cooldown or release another probe.
          if (sarvam && !signal.aborted) account.refuse(error);
          if (epoch === health.generation() || error === "http_429") {
            if (signal.aborted) health.release();
            else health.fail(error, retryAfterMs);
          }
          return { error };
        }
      };

      const flags: TranslationFlag[] = [];
      const firstController = new AbortController();
      const secondController = new AbortController();
      const signalFor = (controller: AbortController) => req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal;
      const first = attempt(primary, signalFor(firstController));
      let result = fallback ? await within(first, hedgeMs) : await first;
      let fallbackUsed = false;
      let errorParts = result && "error" in result ? [`primary:${result.error}`] : [];
      const sameSarvamAccount = primary.name.startsWith("sarvam-") && fallback?.name.startsWith("sarvam-");
      const exhausted = result && "error" in result && result.error === "http_402";
      if (fallback && !isGood(result) && !req.signal?.aborted && !(sameSarvamAccount && exhausted)) {
        // Slow or failed: ask the other one too, and take the first answer.
        const second = attempt(fallback, signalFor(secondController));
        const answers = await firstGood([first, second]);
        result = answers.find(isGood) ?? null;
        const secondWon = answers[1] !== null && result === answers[1];
        if (result) {
          fallbackUsed = secondWon;
          if (secondWon) firstController.abort();
          else secondController.abort();
        } else {
          const [a, b] = answers as Array<{ error: string }>;
          result = a!;
          fallbackUsed = true;
          errorParts = [`primary:${a!.error}`, `fallback:${b!.error}`];
        }
      }
      if (fallbackUsed) flags.push("fallback");
      result ??= { error: "timeout" };

      const durationMs = Math.max(0, Date.now() - startMs);

      if ("error" in result) {
        if (!errorParts.length) errorParts = [`primary:${result.error}`];
        return {
          sourceText,
          translatedText: "",
          displayText: "",
          flags: ["failed"],
          durationMs,
          fallbackUsed,
          error: errorParts.join(";"),
          ...(errorParts.some((e) => e.endsWith("timeout")) && { reason: "slow" as const }),
        };
      }

      const translatedText = result.output.replace(/\s{2,}/g, " ").trim();

      return {
        sourceText,
        translatedText,
        displayText: translatedText,
        flags,
        durationMs,
        fallbackUsed,
      };
    },
  };
}
