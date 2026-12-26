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
