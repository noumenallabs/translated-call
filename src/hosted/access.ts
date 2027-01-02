// Who may use a hosted translator. One JSON file holds the clients and, for each computer of theirs, the hash of its
// access key. Keys and provider keys are never in it: a client's Sarvam key is named by the environment variable
// that holds it.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SARVAM_PLANS } from "../prices.ts";

/** A full usage file becomes `usage.old.jsonl`, in place of the one before it. */
export const USAGE_FILE_BYTES = 20_000_000;

const ClientSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  name: z.string().min(1).max(80),
  disabled: z.boolean().optional(),
  /** Last day of use, in India. */
  endsOn: z.iso.date().optional(),
  /** Environment variable holding the client's own Sarvam key. Without it, ours is used. */
  sarvamKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  /** Optional Sarvam plan for this client's account (for cost display). */
  sarvamPlan: z.enum(SARVAM_PLANS).optional(),
  /** Gemini runs on our key, so a client gets it only when this says so. */
  gemini: z.boolean().optional(),
  storeWords: z.array(z.string().min(1)).max(200).optional(),
  keys: z.array(
    z.object({ id: z.string(), hash: z.string().regex(/^[0-9a-f]{64}$/), label: z.string().max(80), revoked: z.boolean().optional() }),
  ),
});
const FileSchema = z
  .object({ clients: z.array(ClientSchema) })
  .refine((f) => new Set(f.clients.map((c) => c.id)).size === f.clients.length, "Two clients have the same id.");

export type Client = z.infer<typeof ClientSchema>;
export type AccessFile = z.infer<typeof FileSchema>;
export type Refusal = "bad_key" | "access_ended" | "not_set_up" | "update" | "in_use";
export type Found = { ok: true; client: Client; keyId: string } | { ok: false; reason: "bad_key" | "access_ended" };

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");
/** YYYY-MM-DD in India, where the clients are. */
const indiaDate = (at: number) => new Date(at + 5.5 * 3_600_000).toISOString().slice(0, 10);

function equalHash(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function readAccess(file: string): AccessFile {
  return FileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

export function writeAccess(file: string, data: AccessFile): void {
  FileSchema.parse(data);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** Whether a client's time is over. */
export function hasEnded(client: Client, now = Date.now()): boolean {
  return Boolean(client.disabled || (client.endsOn && indiaDate(now) > client.endsOn));
}

export function findKey(data: AccessFile, key: string, now = Date.now()): Found {
  const hash = hashKey(key);
  for (const client of data.clients) {
    const match = client.keys.find((k) => !k.revoked && equalHash(k.hash, hash));
    if (!match) continue;
    if (hasEnded(client, now)) return { ok: false, reason: "access_ended" };
    return { ok: true, client, keyId: match.id };
  }
  return { ok: false, reason: "bad_key" };
}

/** A new key for one computer. The key itself is returned once and only its hash is kept. */
export function newKey(client: Client, label: string): { key: string; id: string } {
  const key = `tc_${randomBytes(24).toString("base64url")}`;
  const id = randomBytes(4).toString("hex");
  client.keys.push({ id, hash: hashKey(key), label });
  return { key, id };
}

/** Time one connection was open with translation on. No words, names or numbers. */
export type Usage = { client: string; key: string; start: string; seconds: number };

export const usageFile = (dir: string) => join(dir, "usage.jsonl");

export function appendUsage(dir: string, usage: Usage, maxBytes = USAGE_FILE_BYTES): void {
  mkdirSync(dir, { recursive: true });
  const file = usageFile(dir);
  if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > maxBytes) {
    renameSync(file, join(dir, "usage.old.jsonl"));
  }
  appendFileSync(file, `${JSON.stringify(usage)}\n`);
}
