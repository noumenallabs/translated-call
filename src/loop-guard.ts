// Drops a transcript that is our own voice coming back through a microphone (SPEC 6.4).
//
// The only echo that can be recognised by its words is a line played towards that same microphone: the
// customer's phone hears our customer-language voice, the owner's laptop our owner-language voice. The
// laptop also plays the customer's own voice, but that comes back in another language and script than we
// played, so it can't be told from speech here (the browser's echo cancellation has to deal with it).
//
// Dropping a real answer is worse than translating an echo, so only text heard during or right after
// playback is dropped, and never a short reply with a price or a question in it.
import { isNativeNumber } from "./number-words.ts";
import { numberValues } from "./numbers.ts";

export type LoopDirection = "shopper" | "stylist";

export type LoopGuardCheck = {
  drop: boolean;
  similarity: number;
  threshold: number;
  reason?: string;
};

export type LoopGuard = {
  recordPlayed(direction: LoopDirection, text: string, nowMs?: number, durationMs?: number): void;
  checkTranscript(direction: LoopDirection, text: string, nowMs?: number): LoopGuardCheck;
  reset(): void;
};

// The page plays the line a little later than we send it, and the transcript follows the pause after it.
const ECHO_TAIL_MS = 4_000;
const PLAYING_TAIL_MS = 1_000;
const NORMAL_THRESHOLD = 0.8;
const PLAYING_THRESHOLD = 0.6;
// Short 1-2 word acknowledgements (e.g. "ठीक है", "సరే") frequently mirror what was just played.
const MIN_DROP_TOKENS = 3;
const SHORT_REPLY_TOKENS = 6;
const QUESTION_WORDS = new Set(
  ("how what which when where why " +
    "ఎంత ఏమిటి ఏంటి ఏది ఎప్పుడు ఎక్కడ ఎందుకు ఎన్ని क्या कितना कितनी कितने कब कहाँ क्यों कौन कौनसा " +
    "என்ன எவ்வளவு எப்போ எங்க எங்கே ஏன் எத்தனை ಎಷ್ಟು ಏನು ಯಾವ ಯಾವಾಗ ಎಲ್ಲಿ ಯಾಕೆ എത്ര എന്ത് എന്താ ഏത് എപ്പോൾ എവിടെ " +
    "काय किती कधी कुठे कोणता कोणती का কত কী কি কোন কবে কোথায় કેટલા કેટલી કેટલું શું ક્યારે ક્યાં કયો કઈ " +
    "ਕੀ ਕਿੰਨਾ ਕਿੰਨੇ ਕਿੰਨੀ ਕਦੋਂ ਕਿੱਥੇ ਕਿਹੜਾ କେତେ କଣ କେବେ କେଉଁ କେଉଁଠି").normalize("NFC").split(" "),
);

type PlayedEntry = {
  norm: string;
  numbers: string;
  tokens: Set<string>;
  playedAtMs: number;
  endsAtMs: number;
};

function normalize(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\u200C\u200D\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a: string[], b: string[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function charSimilarity(a: string, b: string): number {
  const ca = [...a];
  const cb = [...b];
  const maxLen = Math.max(ca.length, cb.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(ca, cb) / maxLen;
}

function tokenJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) if (b.has(tok)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

const numbersIn = (text: string) => numberValues(text).join(" ");

export function createLoopGuard(): LoopGuard {
  const history: Record<LoopDirection, PlayedEntry[]> = {
    shopper: [],
    stylist: [],
  };

  function prune(direction: LoopDirection, nowMs: number): void {
    history[direction] = history[direction].filter(
      (entry) => nowMs <= entry.endsAtMs + ECHO_TAIL_MS,
    );
  }

  return {
    recordPlayed(direction: LoopDirection, text: string, nowMs = Date.now(), durationMs = 0): void {
      prune(direction, nowMs);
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
      history[direction].push({
        norm,
        numbers: numbersIn(text),
        tokens: new Set(norm.split(" ")),
        playedAtMs: startsAtMs,
        endsAtMs: startsAtMs + Math.max(0, durationMs),
      });
    },

    checkTranscript(direction: LoopDirection, text: string, nowMs = Date.now()): LoopGuardCheck {
      prune(direction, nowMs);
      const entries = history[direction];
      const anyPlaying = entries.some(
        (entry) => nowMs >= entry.playedAtMs && nowMs <= entry.endsAtMs + PLAYING_TAIL_MS,
      );
      const threshold = anyPlaying ? PLAYING_THRESHOLD : NORMAL_THRESHOLD;

      const norm = normalize(text);
      if (!norm || entries.length === 0) {
        return { drop: false, similarity: 0, threshold };
      }
      const words = norm.split(" ");
      const tokens = new Set(words);
      const numbers = numbersIn(text);
      const isShortAnswer = words.length <= SHORT_REPLY_TOKENS &&
        (/[?？\p{Nd}]/u.test(text) || numbers !== "" || words.some((w) => QUESTION_WORDS.has(w) || isNativeNumber(w)));

      let maxSim = 0;
      let matchedDrop = false;
      let matchedSim = -1;
      let hitPlaying = false;
      let matchedThreshold = threshold;

      for (const entry of entries) {
        const entryIsPlaying =
          nowMs >= entry.playedAtMs && nowMs <= entry.endsAtMs + PLAYING_TAIL_MS;
        const entryThreshold = entryIsPlaying ? PLAYING_THRESHOLD : NORMAL_THRESHOLD;
        const sim = Math.max(charSimilarity(norm, entry.norm), tokenJaccard(tokens, entry.tokens));
        if (sim > maxSim) maxSim = sim;

        // Require at least MIN_DROP_TOKENS to avoid dropping brief acknowledgements ("ठीक है", "సరే").
        // Use strict > for PLAYING_THRESHOLD so an exact 3/5 (0.6) price echo is not dropped.
        const exceedsThreshold = entryIsPlaying ? sim > entryThreshold : sim >= entryThreshold;
        // The same sentence with another price is a counter-offer.
        const canBeEcho = nowMs >= entry.playedAtMs && !isShortAnswer && (numbers === "" || numbers === entry.numbers);
        if (canBeEcho && tokens.size >= MIN_DROP_TOKENS && exceedsThreshold) {
          if (!matchedDrop || sim > matchedSim || (sim === matchedSim && entryIsPlaying && !hitPlaying)) {
            matchedDrop = true;
            matchedSim = sim;
            hitPlaying = entryIsPlaying;
            matchedThreshold = entryThreshold;
          }
        }
      }

      if (matchedDrop) {
        return {
          drop: true,
          similarity: maxSim,
          threshold: matchedThreshold,
          reason: hitPlaying ? "loop_detected_while_playing" : "loop_detected",
        };
      }
      return { drop: false, similarity: maxSim, threshold };
    },

    reset(): void {
      history.shopper = [];
      history.stylist = [];
    },
  };
}
