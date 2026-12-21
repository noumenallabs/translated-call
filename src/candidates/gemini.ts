// Gemini Flash through the Gemini API (key) or Vertex AI (project + region, e.g. asia-south1 Mumbai).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { systemPrompt, userPrompt, parseReply } from "../prompt.ts";
import { httpJson, type Candidate } from "./types.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_VERTEX_TOKEN_TTL_MS = 50 * 60 * 1000; // Refresh before GCP's 60-minute expiry.
const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

let cachedToken = "";
let cachedTokenExpiresAt = 0;

export async function vertexToken(nowMs = Date.now()): Promise<string> {
  if (process.env.GOOGLE_ACCESS_TOKEN) return process.env.GOOGLE_ACCESS_TOKEN;
  if (cachedToken && nowMs < cachedTokenExpiresAt) return cachedToken;

  // Prefer the Cloud Run / GCE metadata server (no gcloud binary in node:22-slim).
  try {
    const res = await fetch(METADATA_TOKEN_URL, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token?: string; expires_in?: number };
      if (data.access_token) {
        const ttlMs =
          typeof data.expires_in === "number" && data.expires_in > 300
            ? (data.expires_in - 300) * 1000
            : DEFAULT_VERTEX_TOKEN_TTL_MS;
        cachedToken = data.access_token;
        cachedTokenExpiresAt = nowMs + ttlMs;
        return cachedToken;
      }
    }
  } catch {
    // Not running on GCP metadata network; fall back to local gcloud CLI asynchronously.
  }

  const { stdout } = await execFileAsync("gcloud", ["auth", "print-access-token"], {
    encoding: "utf8",
  });
  cachedToken = stdout.trim();
  cachedTokenExpiresAt = nowMs + DEFAULT_VERTEX_TOKEN_TTL_MS;
  return cachedToken;
}

export async function geminiEndpoint(model: string): Promise<{ url: string; headers: Record<string, string> }> {
  if (process.env.GEMINI_API_KEY) {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      headers: { "x-goog-api-key": process.env.GEMINI_API_KEY },
    };
  }
  const project = process.env.GOOGLE_CLOUD_PROJECT!;
  const loc = process.env.VERTEX_LOCATION || "asia-south1";
  const host = loc === "global" ? "aiplatform.googleapis.com" : `${loc}-aiplatform.googleapis.com`;
  return {
    url: `https://${host}/v1/projects/${project}/locations/${loc}/publishers/google/models/${model}:generateContent`,
    headers: { authorization: `Bearer ${await vertexToken()}` },
  };
}

export const gemini: Candidate = {
  name: "gemini-flash",
  kind: "llm",
  unavailable: () => (process.env.GEMINI_API_KEY || process.env.GOOGLE_CLOUD_PROJECT ? null : "GEMINI_API_KEY or GOOGLE_CLOUD_PROJECT not set"),
  async translate(x, signal) {
    const model = process.env.GEMINI_MODEL || "gemini-3.6-flash";
    const { url, headers } = await geminiEndpoint(model);
    const generationConfig: Record<string, unknown> = {
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: { text: { type: "STRING" }, placeholders: { type: "ARRAY", items: { type: "STRING" } } },
        required: ["text"],
      },
    };
    const level = process.env.GEMINI_THINKING_LEVEL ?? "low";
    if (level) generationConfig.thinkingConfig = { thinkingLevel: level };
    const r = await httpJson(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt(x) }] },
        contents: [{ role: "user", parts: [{ text: userPrompt(x) }] }],
        generationConfig,
      }),
    }, signal);
    const text = (r.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
    return parseReply(text);
  },
};
