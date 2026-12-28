// One circuit per account and endpoint. A paused endpoint cannot be used as a hedge.
export type Health = {
  generation(): number;
  /** False while paused. After the pause one request tries the service again, and the others skip this route. */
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

export function createHealth(now: () => number = Date.now): Health {
  let failures: number[] = [];
  let pausedUntil = 0;
  let trying = false;
  let epoch = 0;
  const pause = (ms: number) => {
    epoch++;
    pausedUntil = Math.max(pausedUntil, now() + ms);
    failures = [];
  };
  return {
    generation: () => epoch,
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
      if (code === "http_401" || code === "http_403") return pause(PAUSE_MS);
      if (code === "http_429") return pause(retryAfterMs ?? RATE_LIMIT_MS);
      // Only what says the service is in trouble. An odd line says nothing about that.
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

// Share health only, never the vendor bundle, store context or call data.
export function createAccountHealth(now: () => number = Date.now) {
  const routes = new Map<string, Health>();
  let refusedUntil = 0;
  let refusal = "";
  let voiceUntil = 0;
  return {
    route(name: string) {
      const route = routes.get(name) ?? createHealth(now);
      routes.set(name, route);
      return route;
    },
    refused: () => now() < refusedUntil ? refusal : "",
    refuse(code: string) {
      if (code !== "http_402") return;
      refusal = code;
      refusedUntil = now() + PAUSE_MS;
    },
    voiceWait: () => Math.max(0, voiceUntil - now()),
    busyVoice(ms: number) {
      voiceUntil = Math.max(voiceUntil, now() + ms);
    },
  };
}

export type AccountHealth = ReturnType<typeof createAccountHealth>;
