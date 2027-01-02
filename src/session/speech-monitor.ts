// Tracks incoming sound levels, unworded speech detection, and utterance timestamps per direction.
import { measurePcm16 } from "../audio-frame.ts";
import type { Direction } from "../vendors/types.ts";

/** A frame counts as sound, for the timings, at this level and this share of the line's loudest. */
const SOUND_MIN_RMS = 100;
const SOUND_OF_PEAK = 0.3;

/** Speech this loud (16-bit RMS), this much of it, should come back as words. */
const LOUD_RMS = 650;
const SPOKE_MS = 1_200;
/** Words are expected by this long after the voice stops, or after it starts when it doesn't stop. */
const WORDS_AFTER_QUIET_MS = 5_000;
const WORDS_AFTER_START_MS = 16_000;

export class SpeechMonitor {
  private readonly now: () => number;
  private utterances: Record<Direction, Array<{ start: number; end?: number }>> = {
    shopper: [],
    stylist: [],
  };
  /** The last time each side made a sound, for the timings. Cleared when its words come. */
  private sound: Partial<Record<Direction, { peak: number; at: number }>> = {};
  /** The owner's speech that no words have come back for yet. */
  private unworded = { loudMs: 0, since: 0, last: 0 };

  constructor(now: () => number) {
    this.now = now;
  }

  public reset(): void {
    this.utterances = { shopper: [], stylist: [] };
    this.sound = {};
    this.wordsCame();
  }

  public clearSound(): void {
    this.sound = {};
  }

  public takeSoundAt(direction: Direction): number | undefined {
    const at = this.sound[direction]?.at;
    delete this.sound[direction];
    return at;
  }

  public wordsCame(): void {
    this.unworded = { loudMs: 0, since: 0, last: 0 };
  }

  public speechStart(direction: Direction): void {
    const spoken = this.utterances[direction];
    if (!spoken.length || spoken.at(-1)!.end !== undefined) {
      spoken.push({ start: this.now() });
    }
  }

  public speechEnd(direction: Direction): void {
    const spoken = this.utterances[direction].at(-1);
    if (spoken) spoken.end = this.now();
  }

  /** When the speech began whose words have just come: the last that ended. Sounds before it had no words. */
  public beganAt(direction: Direction): number | undefined {
    const spoken = this.utterances[direction];
    const at = spoken.findLastIndex((u) => u.end !== undefined);
    return spoken.splice(0, at < 0 ? 1 : at + 1).at(-1)?.start;
  }

  /**
   * Judged against the loudest sound of the line, as microphones differ widely.
   * Accepts a precomputed `rmsInt16` to avoid re-scanning PCM samples.
   */
  public noteSound(direction: Direction, pcm: Buffer, rmsInt16?: number): void {
    const rms = rmsInt16 ?? measurePcm16(pcm).rmsInt16;
    const heard = this.sound[direction];
    const peak = Math.max(rms, heard?.peak ?? 0);
    if (rms >= Math.max(SOUND_MIN_RMS, peak * SOUND_OF_PEAK)) {
      this.sound[direction] = { peak, at: this.now() };
    }
  }

  /**
   * Returns true once when the owner spoke loudly enough that words should have returned,
   * and none arrived within the expected window.
   */
  public checkUnworded(pcm: Buffer, sampleRate: number, rmsInt16?: number): boolean {
    const now = this.now();
    const samples = Math.floor(pcm.length / 2);
    const heard = this.unworded;
    // A cough or a knock is not speech, and doesn't add up to it over a long while.
    if (heard.loudMs < SPOKE_MS && now - heard.last > WORDS_AFTER_QUIET_MS) this.wordsCame();
    const rms = rmsInt16 ?? measurePcm16(pcm).rmsInt16;
    if (rms >= LOUD_RMS) {
      this.unworded.loudMs += (samples / sampleRate) * 1000;
      this.unworded.since ||= now;
      this.unworded.last = now;
    }
    const { loudMs, since, last } = this.unworded;
    if (loudMs < SPOKE_MS || (now - last < WORDS_AFTER_QUIET_MS && now - since < WORDS_AFTER_START_MS)) {
      return false;
    }
    this.wordsCame();
    return true;
  }
}
