// Gemini Flash through the Gemini API (key) or Vertex AI (project + region, e.g. asia-south1 Mumbai).
import { execFileSync } from "node:child_process";
import { systemPrompt, userPrompt, parseReply } from "../prompt.ts";
import { httpJson, type Candidate } from "./types.ts";

const VERTEX_TOKEN_TTL_MS = 50 * 60 * 1000; // Refresh before GCP's 60-minute expiry.

let cachedToken = "";
let cachedTokenAt = 0;

function vertexToken(nowMs = Date.now()): string {
  if (process.env.GOOGLE_ACCESS_TOKEN) return process.env.GOOGLE_ACCESS_TOKEN;
  if (!cachedToken || nowMs - cachedTokenAt >= VERTEX_TOKEN_TTL_MS) {
    cachedToken = execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8" }).trim();
    cachedTokenAt = nowMs;
  }
  return cachedToken;
}

export function geminiEndpoint(model: string): { url: string; headers: Record<string, string> } {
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
    headers: { authorization: `Bearer ${vertexToken()}` },
  };
}

export const gemini: Candidate = {
  name: "gemini-flash",
  kind: "llm",
  unavailable: () => (process.env.GEMINI_API_KEY || process.env.GOOGLE_CLOUD_PROJECT ? null : "GEMINI_API_KEY or GOOGLE_CLOUD_PROJECT not set"),
  async translate(x, signal) {
    const model = process.env.GEMINI_MODEL || "gemini-3.6-flash";
    const { url, headers } = geminiEndpoint(model);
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
