// Drops a transcript that is our own voice coming back through a microphone (SPEC 6.4).
//
// The only echo that can be recognised by its words is a line played towards that same microphone: the
// customer's phone hears our customer-language voice, the owner's laptop our owner-language voice. The
// laptop also plays the customer's own voice, but that comes back in another language and script than we
// played, so it can't be told from speech here (the browser's echo cancellation has to deal with it).
//
// Dropping a real answer is worse than translating an echo. One letter can turn "to you" into "to me"
// (உங்களுக்கு, எங்களுக்கு) or a statement into a question (బాగుంది, బాగుందా), so only the same words
// are dropped, and never a short line: people repeat those to confirm them.
import { lockNumbers, normKey, restoreNumbers } from "./numbers.ts";

export type LoopDirection = "shopper" | "stylist";

export type LoopGuard = {
  recordPlayed(direction: LoopDirection, text: string, nowMs?: number, durationMs?: number): void;
  /**
   * True when the transcript is an echo and must be dropped. `startedMs` is when its speaker began: after the voice had
   * ended it is a person, who may well say the same words to agree.
   */
  isEcho(direction: LoopDirection, text: string, nowMs?: number, startedMs?: number): boolean;
  reset(): void;
};

// The page plays the line a little later than we send it, and the transcript follows the pause after it.
const ECHO_TAIL_MS = 4_000;
const MIN_WORDS = 7;
/** How much later than we think a voice may still be heard there: the customer's comes over the phone network. */
export const ECHO_LAG_MS: Record<LoopDirection, number> = { shopper: 800, stylist: 200 };

type PlayedEntry = { norm: string; playedAtMs: number; endsAtMs: number };

/** The words without what a speech recogniser may write differently: punctuation, spacing, ज़/ज, numbers as words. */
function normalize(text: string): string {
  const { masked, numbers } = lockNumbers(text);
  const digits = restoreNumbers(masked, numbers.map((x) => ({ ...x, currency: false })));
  return normKey(digits).replace(/[^\p{L}\p{M}\p{N}?]/gu, "");
}

export function createLoopGuard(): LoopGuard {
  const history: Record<LoopDirection, PlayedEntry[]> = { shopper: [], stylist: [] };

  return {
    recordPlayed(direction, text, nowMs = Date.now(), durationMs = 0): void {
      history[direction] = history[direction].filter((entry) => nowMs <= entry.endsAtMs + ECHO_TAIL_MS);
      const norm = normalize(text);
      if (!norm) return;
      const last = history[direction].at(-1);
      // Recorded when its voice starts to arrive, and again once its length is known.
      if (last?.norm === norm && nowMs <= last.endsAtMs) {
        last.endsAtMs = Math.max(last.playedAtMs, nowMs) + Math.max(0, durationMs);
        return;
      }
      // Lines are played one after the other.
      const startsAtMs = Math.max(nowMs, last?.endsAtMs ?? 0);
      history[direction].push({ norm, playedAtMs: startsAtMs, endsAtMs: startsAtMs + Math.max(0, durationMs) });
    },

    isEcho(direction, text, nowMs = Date.now(), startedMs?: number): boolean {
      if (text.trim().split(/\s+/).length < MIN_WORDS) return false;
      const norm = normalize(text);
      return history[direction].some(
        (entry) => entry.norm === norm && nowMs >= entry.playedAtMs && nowMs <= entry.endsAtMs + ECHO_TAIL_MS &&
          (startedMs === undefined || startedMs <= entry.endsAtMs + ECHO_LAG_MS[direction]),
      );
    },

    reset(): void {
      history.shopper = [];
      history.stylist = [];
    },
  };
}
