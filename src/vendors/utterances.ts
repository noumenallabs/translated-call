// Cuts a microphone stream into utterances, so that the caller can mark where each begins and ends
// and hand them to a model one at a time.

/** 16 kHz mono PCM16. */
const BYTES_PER_MS = 32;
/** Loudness (RMS) under which nothing counts as speech, and how far above the room's noise it must be. */
const MIN_SPEECH_RMS = 250;
const OVER_NOISE = 3;
/** Lower once speaking, so that hiss doesn't chop a sentence into words. */
const STILL_OVER_NOISE = 1.6;
const MAX_NOISE_RMS = 2000;
/** Speech needed before an utterance starts, so that a click doesn't make one. */
const ONSET_MS = 90;
const PRE_ROLL_MS = 300;
/** The pause that ends an utterance; a long one is cut at a shorter pause, and at last anywhere. */
const PAUSE_MS = 600;
const LONG_MS = 6000;
const LONG_PAUSE_MS = 400; // at 200, "eighteen thousand | five hundred" came apart
const MAX_MS = 12_000;
/** Audio waiting to be taken. Beyond this the oldest utterance not yet begun is given up. */
const MAX_WAITING_MS = 60_000;

export type Utterance = { chunks: Buffer[]; ended: boolean; retried?: boolean };

function rms(pcm: Buffer): number {
  let sum = 0;
  const n = pcm.length >> 1;
  for (let i = 0; i < n; i++) sum += pcm.readInt16LE(i * 2) ** 2;
  return n ? Math.sqrt(sum / n) : 0;
}

export function createUtteranceQueue(onReady: () => void) {
  const waiting: Utterance[] = [];
  let current: Utterance | null = null;
  let preRoll: Buffer[] = [];
  let preRollMs = 0;
  let voiced = 0;
  let quiet = 0;
  let length = 0;
  let noise = MIN_SPEECH_RMS / OVER_NOISE;
  let idle: NodeJS.Timeout | null = null;

  function end(): void {
    if (idle) clearTimeout(idle);
    idle = null;
    if (!current) return;
    current.ended = true;
    current = null;
    onReady();
  }

  function push(pcm: Buffer): void {
    const ms = pcm.length / BYTES_PER_MS;
    const level = rms(pcm);
    // Follows the quietest recent sound: down at once, up slowly.
    noise = Math.min(level, noise * (1 + ms / 4000), MAX_NOISE_RMS);
    noise = Math.max(noise, 1);
    const speech = level > Math.max(MIN_SPEECH_RMS, noise * (current ? STILL_OVER_NOISE : OVER_NOISE));
    if (!current) {
      preRoll.push(pcm);
      preRollMs += ms;
      voiced = speech ? voiced + ms : 0;
      while (preRollMs - preRoll[0]!.length / BYTES_PER_MS >= PRE_ROLL_MS) {
        preRollMs -= preRoll.shift()!.length / BYTES_PER_MS;
      }
      if (voiced < ONSET_MS) return;
      current = { chunks: preRoll, ended: false };
      waiting.push(current);
      length = preRollMs;
      preRoll = [];
      preRollMs = 0;
      voiced = 0;
      quiet = 0;
      let total = waiting.reduce((sum, u) => sum + u.chunks.reduce((n, c) => n + c.length, 0), 0);
      // The first may already be on its way, so the second is the oldest that can go.
      while (total > MAX_WAITING_MS * BYTES_PER_MS && waiting.length > 2) {
        total -= waiting.splice(1, 1)[0]!.chunks.reduce((n, c) => n + c.length, 0);
      }
    } else {
      current.chunks.push(pcm);
      length += ms;
      quiet = speech ? 0 : quiet + ms;
    }
    // A sender that stops sending in silence must not leave the utterance open.
    if (idle) clearTimeout(idle);
    idle = setTimeout(end, PAUSE_MS);
    idle.unref?.();
    if (quiet >= (length >= LONG_MS ? LONG_PAUSE_MS : PAUSE_MS) || length >= MAX_MS) end();
    else onReady();
  }

  return {
    push,
    /** The oldest utterance, which may still be growing. */
    first: (): Utterance | undefined => waiting[0],
    /** All that has not been taken. */
    rest: (): Utterance[] => [...waiting],
    shift: (): void => void waiting.shift(),
    /** Puts a finished utterance back at the front. */
    unshift: (u: Utterance): void => void waiting.unshift(u),
    clear(): void {
      if (idle) clearTimeout(idle);
      idle = null;
      waiting.length = 0;
      current = null;
      preRoll = [];
      preRollMs = 0;
    },
  };
}
