import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export type LocalRequest = (data: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

export type LocalWorkerOptions = {
  /** Maximum automatic restarts after unexpected mid-run crash/timeout (0 disables restarts). */
  maxRestarts?: number;
  /** Delay before spawning a replacement worker after an unexpected crash. */
  restartDelayMs?: number;
  /** Startup timeout in ms. */
  startupTimeoutMs?: number;
  /** Per-job deadline in ms. */
  jobTimeoutMs?: number;
  /** Optional structured lifecycle logger (never receives user text or audio). */
  onDiagnostic?: (event: { kind: string; event: string; code?: number | null; signal?: string | null; error?: string }) => void;
  /** Test hook: override the spawned executable and arguments. */
  command?: { exe: string; args: string[] };
};

// One outstanding job per worker. Cancelled queued work never reaches the model.
// Unexpected post-startup crashes/timeouts restart cleanly up to `maxRestarts` times.
export function localWorker(
  kind: "recognition" | "translation" | "voice",
  root: string,
  python: string,
  opts: LocalWorkerOptions = {},
) {
  const script = fileURLToPath(new URL("../../scripts/local/worker.py", import.meta.url));
  const maxRestarts = opts.maxRestarts ?? 3;
  const restartDelayMs = opts.restartDelayMs ?? 1000;
  const startupTimeoutMs = opts.startupTimeoutMs ?? 120_000;
  const jobTimeoutMs = opts.jobTimeoutMs ?? 15_000;
  const onDiagnostic =
    opts.onDiagnostic ??
    ((ev) => {
      console.warn(JSON.stringify({ source: "local-worker", ...ev }));
    });

  type Job = {
    id: number;
    data: Record<string, unknown>;
    signal?: AbortSignal;
    onAbort?: () => void;
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
  };

  const queue: Job[] = [];
  let current: Job | undefined;
  let child: ChildProcess | null = null;
  let serial = 0;
  let closed = false;
  let everStarted = false;
  let ready = false;
  let restarts = 0;
  let usage = { memory: 0, cpuSeconds: 0 };
  let sentAt = 0;
  let lastMs = 0;
  let timer: NodeJS.Timeout | undefined;
  let restartTimer: NodeJS.Timeout | undefined;

  let resolveStarted!: () => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });

  const failure = new Error("Local " + kind + " unavailable");

  function clearJobTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function detachAbort(job: Job): void {
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener("abort", job.onAbort);
      job.onAbort = undefined;
    }
  }

  function rejectPending(): void {
    current?.reject(failure);
    current = undefined;
    for (const job of queue.splice(0)) {
      detachAbort(job);
      job.reject(failure);
    }
  }

  function killChild(proc: ChildProcess | null): void {
    if (!proc) return;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    ready = false;
    clearJobTimer();
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    const proc = child;
    child = null;
    killChild(proc);
    rejectStarted(failure);
    rejectPending();
  }

  function handleCrash(proc: ChildProcess, reason: string, code?: number | null, signal?: string | null): void {
    if (child !== proc) return;
    child = null;
    ready = false;
    clearJobTimer();
    killChild(proc);
    rejectPending();

    if (closed) return;
    if (!everStarted) {
      // Initial startup failed: fail immediately so startup doesn't hang or mask a broken install.
      closed = true;
      rejectStarted(failure);
      return;
    }

    onDiagnostic({ kind, event: reason, code, signal });
    if (restarts >= maxRestarts) {
      closed = true;
      onDiagnostic({ kind, event: "restart_limit_reached" });
      return;
    }
    restarts += 1;
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      if (!closed) spawnWorker();
    }, restartDelayMs * restarts);
    restartTimer.unref?.();
  }

  function pump(): void {
    if (!ready || closed || current || !child?.stdin) return;
    while ((current = queue.shift())) {
      detachAbort(current);
      if (current.signal?.aborted) {
        current.reject(failure);
        continue;
      }
      const proc = child;
      timer = setTimeout(() => handleCrash(proc, "job_timeout"), jobTimeoutMs);
      timer.unref?.();
      sentAt = performance.now();
      child.stdin.write(JSON.stringify({ ...current.data, id: current.id }) + "\n");
      return;
    }
  }

  function spawnWorker(): void {
    const exe = opts.command?.exe ?? python;
    const args = opts.command?.args ?? ["-B", script, root, kind];
    const proc = spawn(exe, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HF_HUB_OFFLINE: "1",
        PYTHONUTF8: "1",
        OPENBLAS_NUM_THREADS: "1",
        OMP_NUM_THREADS: "2",
        TOKENIZERS_PARALLELISM: "false",
        ...(process.env.TINYASR_THREADS && { TINYASR_THREADS: process.env.TINYASR_THREADS }),
        ...(process.env.ONNX_THREADS && { ONNX_THREADS: process.env.ONNX_THREADS }),
      },
    });
    child = proc;
    ready = false;

    // Drain stderr so the child never blocks on a full pipe; never log raw text in case anything echoes input.
    proc.stderr?.resume();

    timer = setTimeout(() => handleCrash(proc, "startup_timeout"), startupTimeoutMs);
    timer.unref?.();

    proc.on("error", () => handleCrash(proc, "spawn_error"));
    proc.on("exit", (code, signal) => handleCrash(proc, "worker_exit", code, signal));
    proc.stdin?.on("error", () => handleCrash(proc, "stdin_error"));

    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on("line", (line) => {
        if (child !== proc || closed) return;
        try {
          const msg = JSON.parse(line);
          clearJobTimer();
          if (msg.usage) usage = msg.usage;
          if (!ready && msg.ready === true) {
            ready = true;
            if (!everStarted) {
              everStarted = true;
              resolveStarted();
            } else {
              onDiagnostic({ kind, event: "worker_restarted" });
            }
          } else {
            if (!current || msg.id !== current.id) return handleCrash(proc, "protocol_mismatch");
            if (msg.failed || current.signal?.aborted) {
              if (msg.failed && typeof msg.error === "string") {
                onDiagnostic({ kind, event: "job_failed", error: msg.error.slice(0, 64) });
              }
              current.reject(failure);
            } else {
              // How long a line took: the reply that carries one, not the replies to single audio frames.
              if (
                typeof msg.result === "string" ||
                (Array.isArray(msg.result) && msg.result.some((e: { type?: string }) => e?.type === "final"))
              ) {
                lastMs = performance.now() - sentAt;
              }
              current.resolve(msg.result);
            }
            current = undefined;
          }
          pump();
        } catch {
          handleCrash(proc, "invalid_json");
        }
      });
    }
  }

  spawnWorker();

  const maxQueue = kind === "recognition" ? 384 : 8;

  const request: LocalRequest = (data, signal) =>
    new Promise((resolve, reject) => {
      // Prune aborted queued jobs before checking the queue cap so stale work during restart never blocks fresh turns.
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i]!.signal?.aborted) {
          const stale = queue.splice(i, 1)[0]!;
          detachAbort(stale);
          stale.reject(failure);
        }
      }
      if (closed || signal?.aborted || queue.length >= maxQueue) return reject(failure);
      const job: Job = { id: ++serial, data, signal, resolve, reject };
      if (signal) {
        const onAbort = () => {
          job.onAbort = undefined;
          const idx = queue.indexOf(job);
          if (idx >= 0) {
            queue.splice(idx, 1);
            job.reject(failure);
          }
        };
        job.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });

  return {
    started,
    request,
    close,
    stopped: () => closed,
    usage: () => usage,
    lastMs: () => lastMs,
  };
}
