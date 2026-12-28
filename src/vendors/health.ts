// Whether a service that has been failing should be asked first. It only changes the order: a paused translator is
// still asked when the other one is slow or fails, so pausing never loses a line. One of these per server, as each
// server has its own keys.

export type Health = {
  /** False while paused. After the pause one request tries the service again, and the others wait for its result. */
  ready(): boolean;
  ok(): void;
  /** `code` as the translator words it: "http_503", "timeout", "network", ... */
  fail(code: string, retryAfterMs?: number): void;
  /** The request was given up without an answer either way. */
  release(): void;
};

export const FAILURES = 3;
export const FAILURE_WINDOW_MS = 30_000;
export const PAUSE_MS = 30_000;
export const RATE_LIMIT_MS = 5_000;
const MAX_RATE_LIMIT_MS = 60_000;

export function createHealth(now: () => number = Date.now): Health {
  let failures: number[] = [];
  let pausedUntil = 0;
  let trying = false;
  const pause = (ms: number) => {
    pausedUntil = now() + ms;
    failures = [];
  };
  return {
    ready() {
      if (!pausedUntil) return true;
      if (now() < pausedUntil || trying) return false;
      trying = true;
      return true;
    },
    ok() {
      failures = [];
      pausedUntil = 0;
      trying = false;
    },
    fail(code, retryAfterMs) {
      const wasTrying = trying;
      trying = false;
      if (code === "http_429") return pause(Math.min(MAX_RATE_LIMIT_MS, retryAfterMs ?? RATE_LIMIT_MS));
      // Only what says the service is in trouble. A refused key or an odd line says nothing about that.
      if (!/^(timeout|network|http_5\d\d)$/.test(code)) {
        if (wasTrying) pausedUntil = 0; // it answered
        return;
      }
      failures = [...failures.filter((at) => now() - at < FAILURE_WINDOW_MS), now()];
      if (wasTrying || failures.length >= FAILURES) pause(PAUSE_MS);
    },
    release() {
      trying = false;
    },
  };
}

/** The wait a `Retry-After` header asks for, in seconds or as a date. */
export function retryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}
