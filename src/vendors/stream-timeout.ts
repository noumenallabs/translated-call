import type { TtsChunk } from "./types.ts";

/** Longest wait for the first sound of a line (connecting included), and between two pieces of it. */
export const TTS_FIRST_CHUNK_MS = 5000;
export const TTS_GAP_MS = 3000;

/**
 * Passes a voice on, but throws when it stalls or `abort` fires, even if the voice service
 * ignores its signal. Aborts the request when it stalls.
 */
export async function* withTimeouts(
  start: () => AsyncIterable<TtsChunk>,
  abort: AbortController,
  firstMs = TTS_FIRST_CHUNK_MS,
  gapMs = TTS_GAP_MS,
): AsyncIterable<TtsChunk> {
  const chunks = start()[Symbol.asyncIterator]();
  let waitMs = firstMs;
  let finished = false;
  try {
    while (true) {
      let onAbort = () => {};
      const stopped = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error("tts_stopped"));
      });
      if (abort.signal.aborted) onAbort();
      abort.signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => abort.abort(), waitMs);
      let next: IteratorResult<TtsChunk>;
      try {
        next = await Promise.race([chunks.next(), stopped]);
      } finally {
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", onAbort);
      }
      if (next.done) {
        finished = true;
        return;
      }
      yield next.value;
      waitMs = gapMs;
    }
  } finally {
    if (!finished) {
      abort.abort();
      // Not awaited: a hung service would never answer.
      void Promise.resolve(chunks.return?.()).catch(() => {});
    }
  }
}
