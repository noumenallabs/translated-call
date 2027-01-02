import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export type LocalRequest = (data: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

// One outstanding job per worker. Cancelled queued work never reaches the model.
export function localWorker(kind: "recognition" | "translation" | "voice", root: string, python: string) {
  const script = fileURLToPath(new URL("../../scripts/local/worker.py", import.meta.url));
  const child = spawn(python, ["-B", script, root, kind], {
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH, HF_HUB_OFFLINE: "1", PYTHONUTF8: "1",
      OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "2", TOKENIZERS_PARALLELISM: "false",
    },
  });
  type Job = {
    id: number; data: Record<string, unknown>; signal?: AbortSignal;
    resolve: (result: unknown) => void; reject: (error: Error) => void;
  };
  const queue: Job[] = [];
  let current: Job | undefined;
  let serial = 0;
  let stopped = false;
  let ready = false;
  let usage = { memory: 0, cpuSeconds: 0 };
  let sentAt = 0;
  let lastMs = 0;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const failure = new Error("Local " + kind + " unavailable");
  let timer = setTimeout(close, 120_000);
  function close() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    child.kill("SIGKILL");
    rejectReady(failure);
    current?.reject(failure);
    for (const job of queue.splice(0)) job.reject(failure);
  }
  function pump() {
    if (!ready || stopped || current) return;
    while ((current = queue.shift())) {
      if (current.signal?.aborted) {
        current.reject(failure);
        continue;
      }
      timer = setTimeout(close, 15_000);
      sentAt = performance.now();
      child.stdin.write(JSON.stringify({ ...current.data, id: current.id }) + "\n");
      return;
    }
  }
  child.on("error", close);
  child.on("exit", close);
  child.stdin.on("error", close);
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const msg = JSON.parse(line);
      clearTimeout(timer);
      if (msg.usage) usage = msg.usage;
      if (!ready && msg.ready === true) {
        ready = true;
        resolveReady();
      } else {
        if (!current || msg.id !== current.id) return close();
        if (msg.failed || current.signal?.aborted) current.reject(failure);
        else {
          // How long a line took: the reply that carries one, not the replies to single audio frames.
          if (typeof msg.result === "string" || (Array.isArray(msg.result) && msg.result.some((e: { type?: string }) => e?.type === "final"))) {
            lastMs = performance.now() - sentAt;
          }
          current.resolve(msg.result);
        }
        current = undefined;
      }
      pump();
    } catch { close(); }
  });
  const request: LocalRequest = (data, signal) => new Promise((resolve, reject) => {
    if (stopped || signal?.aborted || queue.length >= (kind === "recognition" ? 384 : 8)) return reject(failure);
    queue.push({ id: ++serial, data, signal, resolve, reject });
    pump();
  });
  return { started, request, close, stopped: () => stopped, usage: () => usage, lastMs: () => lastMs };
}
