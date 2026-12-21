// "Say again" matcher (SPEC 7.3): detects short replay requests on the shopper direction
// before translation so the last Telugu audio can be replayed directly.

export const SAY_AGAIN_PHRASES: readonly string[] = [
  "మళ్ళీ చెప్పండి",
  "మళ్ళీ చెప్పు",
  "ఏమన్నారు",
  "అర్థం కాలేదు",
  "వినిపించలేదు",
  "once more",
  "repeat",
  "again",
];

export const SAY_AGAIN_THRESHOLD = 0.85;
export const SAY_AGAIN_MAX_WORDS = 4;

export type SayAgainResult = {
  matched: boolean;
  phrase?: string;
  score: number;
};

/** Normalize text for fuzzy phrase matching: NFC, lowercase, strip punctuation, collapse spaces. */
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

function similarity(a: string, b: string): number {
  const ca = [...a];
  const cb = [...b];
  const maxLen = Math.max(ca.length, cb.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(ca, cb) / maxLen;
}

const NORMALIZED_PHRASES = SAY_AGAIN_PHRASES.map((phrase) => ({
  phrase,
  norm: normalize(phrase),
}));

/**
 * Returns whether a transcript is a short (<= 4 words) "say again" request
 * matching one of the SPEC 7.3 phrases with fuzzy similarity >= 0.85.
 * Longer sentences containing a phrase return { matched: false, score: 0 }.
 */
export function isSayAgain(text: string): SayAgainResult {
  const norm = normalize(text);
  if (!norm) return { matched: false, score: 0 };
  const words = norm.split(" ");
  if (words.length > SAY_AGAIN_MAX_WORDS) return { matched: false, score: 0 };

  let bestScore = 0;
  let bestPhrase = "";
  for (const entry of NORMALIZED_PHRASES) {
    const score = similarity(norm, entry.norm);
    if (score > bestScore) {
      bestScore = score;
      bestPhrase = entry.phrase;
    }
  }

  if (bestScore >= SAY_AGAIN_THRESHOLD) {
    return { matched: true, phrase: bestPhrase, score: bestScore };
  }
  return { matched: false, score: bestScore };
}
