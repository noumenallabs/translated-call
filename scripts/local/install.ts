// Sets up local translation: shows what it needs beside what this computer has, and downloads only after a yes.
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { NEEDS, requirements, thisMachine } from "../../src/computer.ts";

const windows = process.platform === "win32";
const python = process.env.PYTHON || (windows ? "python" : "python3.12");
const venv = join("cache", "hybrid", "venv");
const venvPython = join(venv, windows ? "Scripts/python.exe" : "bin/python");

/** The first line a tool prints about its version, or "" when it isn't installed. */
function version(command: string): string {
  try {
    return execFileSync(command, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")[0]!.trim();
  } catch {
    return "";
  }
}

const py = version(python);
const rust = version("rustc");
const rows = [
  ...requirements(thisMachine(".")),
  { name: "Python", needs: "3.12", has: py || "not installed", ok: /Python 3\.12\./.test(py) },
  { name: "Rust compiler", needs: "installed", has: rust || "not installed", ok: Boolean(rust) },
];
console.log("Translation on this computer\n");
for (const r of rows) console.log(`${r.ok ? "✓" : "✗"} ${r.name.padEnd(14)} needs ${r.needs.padEnd(10)} this computer: ${r.has}`);
console.log(`\nDownload: about ${NEEDS.downloadGb} GB. The spoken voice still needs the internet and is still charged.`);
if (windows) console.log("This has only been tried on Linux and may not work on Windows yet.");

if (rows.some((r) => !r.ok)) {
  console.log("\nNothing was downloaded. Online translation keeps working as before.");
  process.exit(1);
}
if (!process.argv.includes("--yes")) {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await ask.question("\nDownload now? (y/N) ");
  ask.close();
  if (!/^y(es)?$/i.test(answer.trim())) {
    console.log("Nothing was downloaded.");
    process.exit(0);
  }
}
const run = (command: string, args: string[]) => execFileSync(command, args, { stdio: "inherit" });
run(python, ["-m", "venv", venv]);
run(venvPython, ["-m", "pip", "install", "-q", "-r", "scripts/local/requirements.txt"]);
run(venvPython, ["scripts/local/setup.py"]);
console.log("\nReady. Start it with: npm run start:hybrid");
