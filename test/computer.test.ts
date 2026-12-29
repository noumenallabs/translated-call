import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { computerReport, requirements } from "../src/computer.ts";

test("a computer short of any one requirement is told which", () => {
  assert.ok(requirements({ memoryGb: 8, cores: 4, freeDiskGb: 3 }).every((r) => r.ok));
  const short = requirements({ memoryGb: 4, cores: 4, freeDiskGb: 2 }).filter((r) => !r.ok).map((r) => r.name);
  assert.deepEqual(short, ["Memory", "Free disk"]);
});

test("the report adds up the downloads and the workers, and calls a long line slow", () => {
  const root = mkdtempSync(join(tmpdir(), "tc-computer-"));
  try {
    mkdirSync(join(root, "models"));
    writeFileSync(join(root, "models", "a"), Buffer.alloc(1000));
    let cpuSeconds = 0;
    let lineMs = 0;
    let time = 0;
    const report = computerReport(root, [{ usage: () => ({ memory: 5e9, cpuSeconds }), lastMs: () => lineMs }], () => time);
    const first = report();
    assert.equal(first.disk.used, 1000);
    assert.deepEqual(first.downloads.map((d) => d.bytes), [1000, 0, 0]);
    assert.ok(first.memory.used > 5e9);
    assert.equal(first.lineMs, null);
    assert.equal(first.slow, false);
    time = 2000;
    cpuSeconds = 1000; // more than every core for two seconds
    lineMs = 2500;
    const busy = report();
    assert.equal(busy.cpu, 100);
    assert.equal(busy.slow, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
