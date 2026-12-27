// Sarvam: Translate (sarvam-translate:v1, formal only), Mayura (mayura:v1, colloquial) and the chat model.
// Docs: https://docs.sarvam.ai/api-reference/text/translate-text  and  /v2/chat/completions
import { SARVAM_CODE, systemPrompt, userPrompt, parseReply, type Lang } from "../prompt.ts";
import { httpJson, type Candidate } from "./types.ts";

const key = () => process.env.SARVAM_API_KEY ?? "";
const needKey = () => (key() ? null : "SARVAM_API_KEY not set");
const headers = () => ({ "content-type": "application/json", "api-subscription-key": key() });

function translateApi(name: string, model: string, mode: string): Candidate {
  return {
    name,
    kind: "mt",
    unavailable: needKey,
    async translate(x, signal) {
      const r = await httpJson("https://api.sarvam.ai/translate", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({
          input: x.text,
          source_language_code: SARVAM_CODE[x.src],
          target_language_code: SARVAM_CODE[x.dst],
          model,
          mode,
          speaker_gender: x.speakerGender === "female" ? "Female" : "Male",
          numerals_format: "international",
        }),
      }, signal);
      return String(r.translated_text ?? "");
    },
  };
}

export const sarvamTranslate = translateApi("sarvam-translate", "sarvam-translate:v1", "formal");
export const sarvamMayura = translateApi("sarvam-mayura", "mayura:v1", "modern-colloquial");

/** Letters of each language's script. */
const SCRIPT: Partial<Record<Lang, RegExp>> = {
  te: /[\u0C00-\u0C7F]/, hi: /[\u0900-\u097F]/, mr: /[\u0900-\u097F]/, bn: /[\u0980-\u09FF]/, pa: /[\u0A00-\u0A7F]/,
  gu: /[\u0A80-\u0AFF]/, od: /[\u0B00-\u0B7F]/, ta: /[\u0B80-\u0BFF]/, kn: /[\u0C80-\u0CFF]/, ml: /[\u0D00-\u0D7F]/,
};

/** The model often sends the translation by itself, without the JSON it was asked for. */
export function chatReply(raw: string, line: string, dst: Lang): string {
  let reply = raw.trim();
  // Much longer than the line, or over several lines, is talk about it rather than a translation.
  if (!reply || /[{}\n]|```/.test(reply) || reply.length > line.length * 3 + 40) reply = parseReply(reply);
  // A mixed Hindi and English line can come back as it went in: then the stand-in translates it.
  const words = reply.split(/\s+/);
  if (dst === "en" && words.filter((w) => /[\u0900-\u0D7F]/.test(w)).length > words.length / 4) {
    throw new Error("not translated");
  }
  // The line itself, or an answer to it, in English. A line that is only a number has nothing to translate.
  const script = SCRIPT[dst];
  if (script && !script.test(reply) && /\p{L}/u.test(reply.replace(/⟦\s*N\d+\s*⟧/g, ""))) {
    throw new Error("not translated");
  }
  return reply;
}

export const sarvamChat: Candidate = {
  name: "sarvam-chat",
  kind: "llm",
  unavailable: needKey,
  async translate(x, signal) {
    const r = await httpJson("https://api.sarvam.ai/v2/chat/completions", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        model: process.env.SARVAM_CHAT_MODEL || "sarvam-105b-conversations",
        messages: [
          { role: "system", content: systemPrompt(x) },
          { role: "user", content: userPrompt(x) },
        ],
        max_tokens: 1024,
        temperature: 0.2,
        reasoning_effort: null,
      }),
    }, signal);
    return chatReply(String(r.choices?.[0]?.message?.content ?? ""), x.text, x.dst);
  },
};
