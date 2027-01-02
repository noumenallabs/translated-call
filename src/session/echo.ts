// Unified acoustic & cross-phone echo suppression for both pipeline and live engines.
// Consolidates loopGuard (exact normalized repeat), ownerJustSaid (cross-phone echo in either script),
// and liveHeard (word-overlap echo while a voice still plays) with turnId-indexed duration updates.
import { createLoopGuard, ECHO_LAG_MS } from "../loop-guard.ts";
import { lockNumbers } from "../numbers.ts";
import type { Direction } from "../vendors/types.ts";

// How long after the owner spoke their words may still come back through the customer's phone.
const OWNER_ECHO_MS = 10_000;
/**
 * An echo must be a long repeat: losing a real line, such as a counter-offer made in the owner's own words, is worse
 * than letting an occasional echo through.
 */
const ECHO_CHECK_WORDS = 5;
/**
 * An echo is heard while the voice still plays or just after, too soon for anyone to have answered in this many words.
 * Only then may a few words differ, as speech recognition writes an echo a little differently.
 */
const ECHO_SOON_MS = 2_000;
const ECHO_SHARE = 0.8;
/** Later than that, up to this long, only the same words are an echo: a new word is a person talking. */
const ECHO_WINDOW_MS = 6_000;

/** Words of a transcript, for comparing lines across the two sides. A number, in digits or words, is one word. */
export function wordsOf(text: string): string[] {
  const { masked, numbers } = lockNumbers(text);
  const values = new Map(numbers.map((n) => [n.id, `#${n.value}`]));
  return masked
    .replace(/⟦(N\d+)⟧/g, (_, id: string) => ` ${values.get(id) ?? "#"} `)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}#\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** True when most words of the translation are words of the line itself. */
export function repeats(line: string, translation: string): boolean {
  const said = new Set(wordsOf(line));
  const words = wordsOf(translation);
  return words.length > 0 && words.filter((w) => said.has(w)).length >= words.length * 0.7;
}

type HeardEntry = {
  id?: string;
  who: Direction;
  kind: "said" | "played";
  words: string[];
  asks: boolean;
  until: number;
};

type OwnerLine = { words: string[]; at: number; voicedAt?: number };

export class EchoTracker {
  private readonly loopGuard = createLoopGuard();
  private readonly now: () => number;
  private ownerLines: OwnerLine[] = [];
  private customerHeardAt = 0;
  private liveHeard: HeardEntry[] = [];

  constructor(now: () => number) {
    this.now = now;
  }

  public reset(): void {
    this.loopGuard.reset();
    this.ownerLines = [];
    this.customerHeardAt = 0;
    this.liveHeard = [];
  }

  public resetLoopGuard(): void {
    this.loopGuard.reset();
  }

  public noteOwnerLine(text: string): void {
    const now = this.now();
    this.ownerLines = [
      ...this.ownerLines.filter((l) => now - l.at <= OWNER_ECHO_MS),
      { words: wordsOf(text), at: now },
    ];
  }

  public noteOwnerVoiced(): void {
    const at = this.now();
    for (const line of this.ownerLines) line.voicedAt ??= at;
  }

  public noteCustomerHeard(): void {
    this.customerHeardAt = this.now();
  }

  public recordPlayed(direction: Direction, text: string, nowMs = this.now(), durationMs = 0): void {
    this.loopGuard.recordPlayed(direction, text, nowMs, durationMs);
  }

  /** Remembers a line that can come back through a microphone, until its voice has played. */
  public rememberLine(
    who: Direction,
    kind: "said" | "played",
    text: string,
    durationMs = 0,
    startedAt = this.now(),
    id?: string,
  ): void {
    const now = this.now();
    // Lines to one listener are played one after the other.
    const busyUntil = Math.max(
      startedAt,
      ...this.liveHeard.filter((e) => e.kind === "played" && e.who === who).map((e) => e.until),
    );
    this.liveHeard.push({
      id,
      who,
      kind,
      words: wordsOf(text),
      asks: text.includes("?"),
      until: kind === "played" ? busyUntil + durationMs : now,
    });
  }

  /** Replaces an estimated played-line duration once the real audio duration is known. */
  public updatePlayedDuration(who: Direction, turnId: string, firstAt: number, actualDurationMs: number): void {
    const played = this.liveHeard.filter((e) => e.kind === "played" && e.who === who);
    const at = played.findLastIndex((e) => e.id === turnId);
    if (at >= 0) {
      played[at]!.until = Math.max(firstAt, played[at - 1]?.until ?? 0) + actualDurationMs;
    }
  }

  public isPipelineEcho(
    direction: Direction,
    text: string,
    heardAt: number,
    startedAt?: number,
    customersLanguage = false,
  ): boolean {
    return (
      this.loopGuard.isEcho(direction, text, heardAt, startedAt) ||
      this.isLiveEcho(direction, text, heardAt, startedAt, customersLanguage)
    );
  }

  /**
   * True when the customer's line, put into the owner's language, is what the owner said a moment ago, and it was
   * heard before the customer could have heard it from us. Then it is the owner's own voice, come back through the
   * other phone in whatever letters it was written down. One word is never enough.
   */
  public ownerJustSaid(translation: string, inEnglish: boolean, startedAt?: number): boolean {
    const words = wordsOf(translation);
    if (words.length < 2) return false;
    // "Okay, thank you" is what both of them say.
    const english = inEnglish && words.length > 3;
    return this.ownerLines.some((line) => {
      if (this.now() - line.at > OWNER_ECHO_MS) return false;
      // Begun once the owner had finished: an answer, however many of the owner's words are in it.
      if (startedAt !== undefined && startedAt > line.at) return false;
      if (!english && line.voicedAt !== undefined && this.customerHeardAt > line.voicedAt) return false;
      const said = new Set(line.words);
      const fresh = words.filter((w) => !said.has(w));
      return fresh.length <= words.length * (english ? 0.5 : 0.3) && !fresh.some((w) => w.startsWith("#"));
    });
  }

  /**
   * `heardAt` is when the speaker had finished, or the first of its translation came. `startedAt` is when they began, if
   * that is known: an echo begins while the voice still plays, and an answer after it, though it may use the same words
   * ("Is this pure silk?" "This is pure silk").
   */
  public isLiveEcho(
    direction: Direction,
    text: string,
    heardAt: number,
    startedAt?: number,
    customersLanguage = false,
  ): boolean {
    const words = wordsOf(text);
    this.liveHeard = this.liveHeard.filter((e) => this.now() - e.until <= 4 * ECHO_WINDOW_MS);
    const during = (e: { until: number }) => startedAt === undefined || startedAt <= e.until + ECHO_LAG_MS[direction];
    // The customer's own voice from the laptop's speaker, heard in the customer's language, however short.
    if (
      customersLanguage &&
      startedAt !== undefined &&
      this.liveHeard.some(
        (e) => e.kind === "said" && e.who !== direction && during(e) && words.every((w) => e.words.includes(w)),
      )
    ) {
      return true;
    }
    if (words.length < ECHO_CHECK_WORDS) return false;
    return this.liveHeard.some((e) => {
      if (!during(e)) return false;
      // Anything played, to this speaker or as their own translation to the listener, and what the
      // other side said. Only the speaker's own earlier words may be repeated.
      if (e.kind === "said" && e.who === direction) return false;
      const late = heardAt - e.until;
      if (late > ECHO_WINDOW_MS) return false;
      const known = new Set(e.words);
      const fresh = words.filter((w) => !known.has(w));
      // Another price is never an echo, however much of the line is the same.
      if (fresh.some((w) => w.startsWith("#"))) return false;
      if (words.length - fresh.length < ECHO_CHECK_WORDS) return false;
      if (late <= ECHO_SOON_MS) return (words.length - fresh.length) / words.length >= ECHO_SHARE;
      // The same words asked back ("this one is 18,500?") want an answer.
      return fresh.length === 0 && (e.asks || !text.includes("?"));
    });
  }
}
