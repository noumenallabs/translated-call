// Run from the repo root with Python's indic_tiny_tts package and local ONNX weights.
import { mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { clipId, fixedLines, type TinyLanguage } from "../src/vendors/local-phrases.ts";
import { wav } from "./audio.ts";

const [lang, root] = process.argv.slice(2);
const models = { od: "odia", ta: "tamil", bn: "bengali", ml: "malayalam" };
if (!Object.hasOwn(models, lang) || !root) throw Error("Expected od|ta|bn|ml and the model parent directory");
const lines = fixedLines(lang as TinyLanguage);
const model = resolve(root, "indic-tiny-tts-" + models[lang as TinyLanguage]);
const dir = "cache/local-phrases";
const temp = mkdtempSync(join(tmpdir(), "phrases-"));
try {
  execFileSync("python3", ["scripts/render_phrases.py", model, temp], {
    input: JSON.stringify(lines),
    env: { PATH: process.env.PATH, PYTHONPATH: process.env.PYTHONPATH, HF_HUB_OFFLINE: "1" },
  });
  mkdirSync(dir, { recursive: true });
  for (const [index, line] of lines.entries()) {
    const audio = wav(readFileSync(join(temp, String(index))), 24000);
    const id = clipId(line, audio);
    writeFileSync(join(dir, id + ".wav"), audio);
    console.log(id, line.gender, line.pace, line.text);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
