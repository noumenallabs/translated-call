// Manage who may use the hosted translator. Run `npm run access` for the list of commands.

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { hasEnded, newKey, readAccess, usageFile, writeAccess, type AccessFile, type Client, type Usage } from "../src/hosted/access.ts";

const HELP = `npm run access -- <command>

  add <client> "<name>" [--sarvam-env NAME] [--ends YYYY-MM-DD] [--gemini]
  key <client> "<computer>"     make a key for one computer (shown once)
  revoke <client> <key id>      stop one computer
  end <client>                  stop all of a client's computers
  resume <client>
  remove <client>               delete the client and their usage records (stop the server first)
  list
  usage [YYYY-MM]               translated minutes per client

The file is ACCESS_FILE (default config/access.json), usage is in METRICS_DIR (default ./metrics).`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "sarvam-env": { type: "string" }, ends: { type: "string" }, gemini: { type: "boolean" } },
});
const [command, id, detail] = positionals;
const file = process.env.ACCESS_FILE || "config/access.json";
const metricsDir = process.env.METRICS_DIR || "./metrics";
const data: AccessFile = existsSync(file) ? readAccess(file) : { clients: [] };

function client(): Client {
  const found = data.clients.find((c) => c.id === id);
  if (!found) throw new Error(`No client "${id}". See: npm run access -- list`);
  return found;
}

function usageFiles(): string[] {
  return [join(metricsDir, "usage.old.jsonl"), usageFile(metricsDir)].filter((p) => existsSync(p));
}

function readUsageFile(path: string): Usage[] {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Usage);
}

function usage(): Usage[] {
  return usageFiles().flatMap(readUsageFile);
}

function run(): void {
  if (command === "add" && id && detail) {
    if (data.clients.some((c) => c.id === id)) throw new Error(`"${id}" is already there.`);
    data.clients.push({ id, name: detail, sarvamKeyEnv: values["sarvam-env"], endsOn: values.ends, gemini: values.gemini, keys: [] });
    writeAccess(file, data);
    console.log(`Added ${id}. Now: npm run access -- key ${id} "<computer>"`);
  } else if (command === "key" && id && detail) {
    const made = newKey(client(), detail);
    writeAccess(file, data);
    console.log(`Key ${made.id} for ${detail}. It is shown only now:\n\n${made.key}\n`);
  } else if (command === "revoke" && id && detail) {
    const key = client().keys.find((k) => k.id === detail);
    if (!key) throw new Error(`No key "${detail}" for ${id}.`);
    key.revoked = true;
    writeAccess(file, data);
    console.log(`Revoked ${detail}.`);
  } else if ((command === "end" || command === "resume") && id) {
    client().disabled = command === "end" || undefined;
    writeAccess(file, data);
    if (command === "end") console.log(`Stopped ${id}.`);
    else if (hasEnded(client())) console.log(`${id} is no longer stopped, but their last day (${client().endsOn}) has passed. Change endsOn in ${file}.`);
    else console.log(`${id} can use it again.`);
  } else if (command === "remove" && id) {
    client();
    writeAccess(file, { clients: data.clients.filter((c) => c.id !== id) });
    for (const path of usageFiles()) {
      const rest = readUsageFile(path).filter((u) => u.client !== id).map((u) => `${JSON.stringify(u)}\n`).join("");
      writeFileSync(`${path}.tmp`, rest);
      renameSync(`${path}.tmp`, path);
    }
    rmSync(join(metricsDir, "clients", id), { recursive: true, force: true });
    console.log(`Removed ${id} and their usage records here. The host's logs keep their own copy until they expire.`);
  } else if (command === "list") {
    for (const c of data.clients) {
      console.log(`${c.id}  ${c.name}${c.disabled ? "  (stopped)" : ""}${c.endsOn ? `  until ${c.endsOn}` : ""}  Sarvam: ${c.sarvamKeyEnv ?? "our key"}`);
      for (const k of c.keys) console.log(`    ${k.id}  ${k.label}${k.revoked ? "  (revoked)" : ""}`);
    }
  } else if (command === "usage") {
    const month = id ?? new Date().toISOString().slice(0, 7);
    const seconds = new Map<string, number>();
    for (const u of usage()) if (u.start.startsWith(month)) seconds.set(u.client, (seconds.get(u.client) ?? 0) + u.seconds);
    console.log(`Translated minutes in ${month} (UTC):`);
    for (const [name, total] of seconds) console.log(`  ${name}  ${Math.ceil(total / 60)}`);
  } else {
    console.log(HELP);
    if (command) process.exitCode = 1;
  }
}

try {
  run();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
