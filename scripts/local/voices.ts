// Downloads the free voices for voice messages: `npm run setup:voices -- en te hi`. Needs `npm run setup:local` first.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const python = process.platform === "win32" ? "cache/hybrid/venv/Scripts/python.exe" : "cache/hybrid/venv/bin/python";
if (!existsSync(python)) {
  console.log("Run `npm run setup:local` first.");
  process.exit(1);
}
execFileSync(python, ["scripts/local/voices.py", ...process.argv.slice(2)], { stdio: "inherit" });
