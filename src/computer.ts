// What the local translation modes need from the owner's computer, and what they are using of it.
import { readdirSync, lstatSync, statfsSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";

const GB = 1024 ** 3;
/** Estimates, not yet tried on a modest computer. */
export const NEEDS = { memoryGb: 8, cores: 4, freeDiskGb: 3, downloadGb: 1.1 };
/** A line that takes longer than this on this computer is one the owner notices. */
export const SLOW_LINE_MS = 2000;

export type Machine = { memoryGb: number; cores: number; freeDiskGb: number };

/** Free space on the drive holding `path`, in bytes. */
function freeDisk(path: string): number {
  const fs = statfsSync(path);
  return fs.bavail * fs.bsize;
}

export function thisMachine(path: string): Machine {
  // A computer sold with 8 GB reports a little less, so it is rounded.
  return { memoryGb: Math.round(totalmem() / GB), cores: availableParallelism(), freeDiskGb: Math.floor(freeDisk(path) / GB) };
}

/** Each requirement beside what the computer has. */
export function requirements(has: Machine) {
  return [
    { name: "Memory", needs: `${NEEDS.memoryGb} GB`, has: `${has.memoryGb} GB`, ok: has.memoryGb >= NEEDS.memoryGb },
    { name: "Processor", needs: `${NEEDS.cores} cores`, has: `${has.cores} cores`, ok: has.cores >= NEEDS.cores },
    { name: "Free disk", needs: `${NEEDS.freeDiskGb} GB`, has: `${has.freeDiskGb} GB`, ok: has.freeDiskGb >= NEEDS.freeDiskGb },
  ];
}

function size(path: string): number {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return stat.size;
    return readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0);
  } catch {
    return 0; // not there
  }
}

const DOWNLOADS = [
  ["Hearing speech", ["models", "src", "libtinyasr.so"]],
  ["Translating", ["en-indic", "indic-en"]],
  ["Tools they run on", ["venv"]],
] as const;

export type Usage = { memory: number; cpuSeconds: number };
export type Worker = { usage: () => Usage; lastMs: () => number };

export type ComputerReport = {
  memory: { used: number; total: number };
  /** This program's share of the whole processor since the last report, 0 to 100. */
  cpu: number;
  disk: { used: number; free: number };
  downloads: { name: string; bytes: number }[];
  /** Hearing and translating the last line, or null before the first one. */
  lineMs: number | null;
  slow: boolean;
};

export function computerReport(root: string, workers: Worker[], now = () => performance.now()): () => ComputerReport {
  // The files don't change while the program runs, so they are measured once.
  const downloads = DOWNLOADS.map(([name, paths]) => ({ name, bytes: paths.reduce((sum, p) => sum + size(join(root, p)), 0) }));
  const used = downloads.reduce((sum, d) => sum + d.bytes, 0);
  const cpuSeconds = () => {
    const own = process.cpuUsage();
    return (own.user + own.system) / 1e6 + workers.reduce((sum, w) => sum + w.usage().cpuSeconds, 0);
  };
  let last = { at: now(), cpu: cpuSeconds() };
  let cpu = 0;
  return () => {
    const at = now();
    if (at - last.at >= 1000) {
      const total = cpuSeconds();
      cpu = Math.min(100, Math.max(0, Math.round((total - last.cpu) / ((at - last.at) / 1000) / availableParallelism() * 100)));
      last = { at, cpu: total };
    }
    const lineMs = Math.round(workers.reduce((sum, w) => sum + w.lastMs(), 0)) || null;
    return {
      memory: { used: process.memoryUsage().rss + workers.reduce((sum, w) => sum + w.usage().memory, 0), total: totalmem() },
      cpu,
      disk: { used, free: freeDisk(root) },
      downloads,
      lineMs,
      slow: (lineMs ?? 0) > SLOW_LINE_MS,
    };
  };
}
