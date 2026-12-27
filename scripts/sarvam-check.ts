// Checks the Sarvam option against the real service: made-up lines, spoken by Sarvam's own voices, go through the
// translator both ways for each language pair. Reports what was heard and said, whether the price survived, and the
// delay, and saves every translated voice for a person to listen to. Uses paid APIs: run it with the owner's approval.
//
//   npm run check:sarvam                         every pair
//   npm run check:sarvam -- --owner en --only hi,ta
//   npm run check:sarvam -- --dictate            also asks Dictate to translate the same audio in one step

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import WebSocket from "ws";
import { getVoiceForLang, loadConfig } from "../src/config.ts";
import {
  CUSTOMER_LANGS,
  DEMO_LINES,
  LANG_NAME,
  OWNER_LANGS,
  sttCode,
  SARVAM_CODE,
  type CustomerLang,
  type Lang,
  type OwnerLang,
} from "../src/languages.ts";
import { lockNumbers } from "../src/numbers.ts";
import { createGatewayServer, EXTENSION_ORIGIN } from "../src/server.ts";
import type { ServerEvent } from "../src/session.ts";
import { createSarvamTtsProvider } from "../src/vendors/sarvam-tts.ts";

type Direction = "stylist" | "shopper";

export type CheckLine = {
  owner: OwnerLang;
  customer: CustomerLang;
  speaker: "owner" | "customer";
  line: string;
  heard: string;
  said: string;
  /** "ok", or what went wrong. */
  result: string;
  flags: string[];
  /** From the end of the speech to the first translated audio. */
  delayMs: number | null;
  dictate?: { heard: string; said: string; ms: number; degraded: string | null };
};

export type CheckOptions = {
  apiKey: string;
  owners?: readonly OwnerLang[];
  customers?: readonly CustomerLang[];
  dictate?: boolean;
  outDir: string;
  /** Silence sent after each line. Shortened by the tests. */
  trailingSilenceMs?: number;
  /** Audio is sent this many times faster than it plays. The real service needs 1. */
  speed?: number;
  timeoutMs?: number;
  /** A line is over once nothing new has come for this long. */
  settleMs?: number;
  log?: (text: string) => void;
};

const RATE = 16000;
const FRAME_BYTES = (RATE / 25) * 2; // 40 ms
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The price each side names. They differ, so the reply is not taken for an echo of the line just played. */
const AMOUNT = { owner: "18,500", customer: "2,300" };

export function linesFor(lang: Lang, speaker: "owner" | "customer"): string[] {
  return [DEMO_LINES[lang].price.replace("18,500", AMOUNT[speaker]), DEMO_LINES[lang].askPrice];
}

function resample(pcm: Buffer, from: number, to: number): Buffer {
  const count = Math.floor((pcm.length / 2) * (to / from));
  const out = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const at = (i * from) / to;
    const a = Math.floor(at);
    const b = Math.min(a + 1, pcm.length / 2 - 1);
    out.writeInt16LE(Math.round(pcm.readInt16LE(a * 2) * (1 - (at - a)) + pcm.readInt16LE(b * 2) * (at - a)), i * 2);
  }
  return out;
}

function wav(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function dictate(apiKey: string, audio: Buffer, src: Lang, dst: Lang): Promise<NonNullable<CheckLine["dictate"]>> {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(wav(audio, RATE))], { type: "audio/wav" }), "line.wav");
  form.set("language_code", sttCode(src));
  form.set("style", JSON.stringify({ rules: `Translate the text into ${LANG_NAME[dst]}, in its own script. Keep every number.` }));
  const started = Date.now();
  const res = await fetch("https://api.sarvam.ai/v2/dictate", {
    method: "POST",
    headers: { "api-subscription-key": apiKey },
    body: form,
    signal: AbortSignal.timeout(20_000),
  });
  const ms = Date.now() - started;
  if (!res.ok) return { heard: "", said: "", ms, degraded: `HTTP ${res.status}` };
  const body = (await res.json()) as { transcript?: string; text?: string; degraded?: string | null };
  return { heard: body.transcript ?? "", said: body.text ?? "", ms, degraded: body.degraded ?? null };
}

/** Whether the translation carries the amount of the line, when the line has one. */
function judge(line: string, said: string): string {
  if (!said) return "nothing was spoken";
  const wanted = lockNumbers(line).numbers.map((n) => n.value);
  const got = lockNumbers(said).numbers.map((n) => n.value);
  return wanted.length === got.length && wanted.every((v, i) => v === got[i]) ? "ok" : "the price changed or is missing";
}

class AccountError extends Error {}

export async function runCheck(opts: CheckOptions): Promise<{ lines: CheckLine[]; report: string }> {
  const { apiKey, outDir, speed = 1, timeoutMs = 20_000, trailingSilenceMs = 2000, settleMs = 1500, log = () => {} } = opts;
  const owners = opts.owners ?? OWNER_LANGS;
  const customers = opts.customers ?? CUSTOMER_LANGS;
  if (!owners.length || !customers.length) throw new Error("Choose at least one language pair.");
  mkdirSync(outDir, { recursive: true });

  const config = loadConfig({ PORT: "0", METRICS_DIR: "", SARVAM_API_KEY: apiKey, TRANSLATION_ENGINE: "sarvam" });
  const server = createGatewayServer({ config });
  const { port } = await server.start();
  const tts = createSarvamTtsProvider({ apiKey });

  /** The line as Sarvam's own voice says it, at the rate the extension sends. */
  const speech = async (text: string, lang: Lang): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let rate = RATE;
    const voice = getVoiceForLang(config.store, lang, "male");
    for await (const chunk of tts.synthesize({ text, languageCode: SARVAM_CODE[lang], voice, pace: 1 })) {
      chunks.push(chunk.pcm16);
      rate = chunk.sampleRate;
    }
    const pcm = Buffer.concat(chunks);
    if (!pcm.length || !pcm.some((byte) => byte !== 0)) throw new Error("source speech was empty or silent");
    return resample(pcm, rate, RATE);
  };

  const lines: CheckLine[] = [];
  try {
    for (const owner of owners) {
      for (const customer of customers) {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: EXTENSION_ORIGIN } });
        const events: Array<ServerEvent & { at: number }> = [];
        ws.on("message", (data) => events.push({ ...(JSON.parse(data.toString()) as ServerEvent), at: Date.now() }));
        await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
        ws.send(JSON.stringify({ type: "call.start", pair: { shopper: customer, stylist: owner }, model: "sarvam" }));
        ws.send(JSON.stringify({ type: "call.greeting_done" }));
        let seq = 0;
        const send = async (direction: Direction, pcm: Buffer) => {
          for (let at = 0; at < pcm.length; at += FRAME_BYTES) {
            const pcmBase64 = pcm.subarray(at, at + FRAME_BYTES).toString("base64");
            ws.send(JSON.stringify({ type: "audio.chunk", direction, seq: ++seq, sampleRate: RATE, pcmBase64 }));
            await sleep(40 / speed);
          }
        };

        for (const speaker of ["owner", "customer"] as const) {
          const direction: Direction = speaker === "owner" ? "stylist" : "shopper";
          const listener: Direction = speaker === "owner" ? "shopper" : "stylist";
          const [src, dst] = speaker === "owner" ? [owner, customer] : [customer, owner];
          for (const [index, line] of linesFor(src, speaker).entries()) {
            const result: CheckLine = { owner, customer, speaker, line, heard: "", said: "", result: "", flags: [], delayMs: null };
            lines.push(result);
            try {
              const audio = await speech(line, src);
              const from = events.length;
              const since = () => events.slice(from);
              await send(direction, audio);
              const spoken = Date.now();
              // Silence, as a real microphone keeps sending, so that the end of the line is heard.
              await send(direction, Buffer.alloc((RATE / 1000) * trailingSilenceMs * 2));
              const voice = () =>
                since().flatMap((e) => (e.type === "tts.audio" && e.direction === listener ? [e] : []));
              const failed = () => since().some((e) => e.type === "turn.final" && e.flags.includes("failed"));
              const problem = () => since().find((e) => e.type === "notice" && e.level === "error");
              // Done once the line has ended and nothing new came for a while: a pause can split it in two.
              const done = () =>
                (voice().some((e) => e.isFinal) || failed() || !!problem()) && Date.now() - events.at(-1)!.at >= settleMs;
              while (Date.now() - spoken < timeoutMs && !done()) await sleep(20);

              // The service may split one line at a pause: join the pieces.
              for (const turn of since()) {
                if (turn.type !== "turn.final" || turn.direction !== direction) continue;
                result.heard = `${result.heard} ${turn.sourceText}`.trim();
                result.said = `${result.said} ${turn.translatedText}`.trim();
                result.flags.push(...turn.flags);
              }
              const audioEvents = voice();
              const first = audioEvents[0];
              const voicedPcm = Buffer.concat(audioEvents.map((e) => Buffer.from(e.pcmBase64, "base64")));
              const hasAudio = voicedPcm.length > 0 && voicedPcm.some((byte) => byte !== 0);
              const completed = new Set(audioEvents.filter((e) => e.isFinal).map((e) => e.turnId));
              const complete = done() && audioEvents.every((e) => completed.has(e.turnId)) &&
                since().every((e) => e.type !== "turn.final" || e.direction !== direction || completed.has(e.turnId));
              if (first && hasAudio) {
                result.delayMs = Math.max(0, first.at - spoken);
                writeFileSync(join(outDir, `${owner}-${customer}-${speaker}-${index + 1}.wav`), wav(voicedPcm, first.sampleRate));
              }
              const account = since().find((e) => e.type === "notice" && (e.code === "no_credit" || e.code === "bad_key"));
              if (account?.type === "notice") throw new AccountError(account.message);
              const notice = problem();
              result.result =
                notice?.type !== "notice" ? !result.heard.trim() ? "nothing was heard"
                : result.flags.length ? `turn flagged: ${result.flags.join(" ")}`
                : !complete || !hasAudio ? "translated audio was incomplete or silent"
                : judge(line, result.said)
                : notice.code === "translation_failed" && notice.reason === "number" ? "held back: the price did not come through"
                : `${notice.code}: ${result.flags.join(" ") || notice.message}`;
              // Its own failure says nothing about the translator's line.
              if (opts.dictate) {
                result.dictate = await dictate(apiKey, audio, src, dst)
                  .catch((error: Error) => ({ heard: "", said: "", ms: 0, degraded: error.message.replaceAll(apiKey, "[redacted]") }));
              }
            } catch (error) {
              result.result = (error instanceof Error ? error.message : String(error)).replaceAll(apiKey, "[redacted]");
              // No credit or a refused key: every line would fail.
              if (error instanceof AccountError || /HTTP 40[23]\b/.test(result.result)) throw error;
            }
            if (result.result !== "ok") result.result = result.result.replaceAll(apiKey, "[redacted]");
            log(`${owner}/${customer} ${speaker} ${index + 1}: ${result.result}${result.delayMs === null ? "" : `, ${result.delayMs} ms`}`);
          }
        }
        ws.send(JSON.stringify({ type: "call.end" }));
        ws.close();
      }
    }
  } finally {
    await server.close();
  }

  const report = render(lines);
  writeFileSync(join(outDir, "results.md"), report);
  writeFileSync(join(outDir, "results.json"), JSON.stringify(lines, null, 2));
  return { lines, report };
}

function render(lines: CheckLine[]): string {
  const delays = lines.flatMap((l) => (l.delayMs === null ? [] : [l.delayMs])).sort((a, b) => a - b);
  const at = (share: number) => delays[Math.ceil(delays.length * share) - 1] ?? "-";
  const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
  const rows = lines.map((l) => {
    const cells = [`${l.owner}/${l.customer}`, l.speaker, l.line, l.heard, l.said, l.result, l.flags.join(" "), String(l.delayMs ?? "-")];
    if (l.dictate) cells.push(l.dictate.said, l.dictate.degraded ?? "", String(l.dictate.ms));
    return `| ${cells.map(cell).join(" | ")} |`;
  });
  const dictated = lines.some((l) => l.dictate);
  const head = ["pair", "speaker", "line", "heard", "said", "result", "flags", "delay ms", ...(dictated ? ["Dictate said", "Dictate problem", "Dictate ms"] : [])];
  return [
    "# Sarvam check",
    "",
    `${lines.filter((l) => l.result === "ok").length} of ${lines.length} lines ok. Of ${lines.length} attempts, ${delays.length} received audio. Median delay to first audio was ${at(0.5)} ms and p95 was ${at(0.95)} ms.`,
    "A person who speaks the language still has to judge the wording and the voices (the .wav files).",
    "",
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows,
    "",
  ].join("\n");
}

function pick<T extends string>(value: string | undefined, all: readonly T[], name: string): readonly T[] {
  if (!value) return all;
  return value.split(",").map((v) => {
    const found = all.find((a) => a === v.trim());
    if (!found) throw new Error(`--${name} takes ${all.join(", ")}`);
    return found;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({
    options: {
      owner: { type: "string" },
      only: { type: "string" },
      dictate: { type: "boolean", default: false },
      out: { type: "string", default: "results/sarvam-check" },
    },
  });
  const apiKey = process.env.SARVAM_API_KEY?.trim();
  if (!apiKey) {
    console.error("Put SARVAM_API_KEY in the .env file, or in the environment, and run this again.");
    process.exit(1);
  }
  const owners = pick(values.owner, OWNER_LANGS, "owner");
  const customers = pick(values.only, CUSTOMER_LANGS, "only");
  const count = owners.length * customers.length * 4;
  console.log(`${count} lines. Rough cost at the 25 December 2026 prices: under ₹${Math.ceil(count * (values.dictate ? 0.45 : 0.35))}.`);
  const { lines, report } = await runCheck({ apiKey, owners, customers, dictate: values.dictate, outDir: values.out, log: console.log })
    .catch((error: Error) => {
      console.error(`Stopped: ${error.message.replaceAll(apiKey, "[redacted]")}. 402 means no Sarvam credit, 403 a refused key.`);
      process.exit(1);
    });
  console.log(`\n${report.split("\n")[2]}\nSee ${join(values.out, "results.md")}`);
  process.exitCode = lines.length === count && lines.every((l) => l.result === "ok") ? 0 : 1;
}
