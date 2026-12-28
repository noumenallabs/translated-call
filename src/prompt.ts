// Translator prompt, as in SPEC 9.1.
import { LANG_NAME, RESPECT_FORMS, type Lang } from "./languages.ts";

export { LANG_NAME, SARVAM_CODE, type Lang } from "./languages.ts";
export type Role = "shopper" | "stylist";
export type Gender = "female" | "male";

/** What the translator is told each protocol role is. */
const ROLE_NAME: Record<Role, string> = { shopper: "customer", stylist: "shop owner" };

/** Nobody says it: taken for a woman, a man was spoken to as one. */
export const CUSTOMER_GENDER = "The customer may be a man or a woman: use respectful forms that fit both.";

export type Turn = { role: Role; lang: Lang; text: string };

export type TranslateInput = {
  src: Lang;
  dst: Lang;
  speakerRole: Role;
  speakerGender: Gender;
  listenerRole: Role;
  listenerGender: Gender;
  text: string; // already masked with ⟦N1⟧ placeholders when the number lock is on
  placeholders: string[]; // ["N1", "N2"]
  context: Turn[]; // last few turns, oldest first
  storeWords: string[];
};

export function systemPrompt(x: TranslateInput): string {
  // Only the words this line has: given the whole list, a model may recite it to the listener.
  const line = x.text.toLowerCase();
  const storeWords = x.storeWords.filter((word) => line.includes(word.toLowerCase()));
  return [
    `You are the live interpreter on a video call in India between a customer and a shop owner.`,
    `The speaker is a ${x.speakerRole === "stylist" ? `${x.speakerGender} ` : ""}${ROLE_NAME[x.speakerRole]}; the listener is a ${x.listenerRole === "stylist" ? `${x.listenerGender} ` : ""}${ROLE_NAME[x.listenerRole]}. ${CUSTOMER_GENDER}`,
    `Translate the line from ${LANG_NAME[x.src]} into ${LANG_NAME[x.dst]}, as a person would say it aloud: short, warm, polite.`,
    `Address the listener respectfully (${LANG_NAME[x.dst]}: ${RESPECT_FORMS[x.dst]}). Use verb forms that match the shop owner's gender.`,
    ...(storeWords.length
      ? [`Keep these store words as they are, only spelled in the target script: ${storeWords.join(", ")}.`]
      : []),
    `English words mixed into the line may stay in English if that is how people say them.`,
    // Named only when the line has one: told of them otherwise, a model may make one up.
    ...(x.placeholders.length
      ? [`Keep every placeholder like ⟦N1⟧ exactly once, unchanged, in the right place, and prices in the order they were said.`]
      : []),
    `Never answer the line, explain, or add anything.`,
    x.placeholders.length
      ? `Reply only with JSON: {"text": "<translation>", "placeholders": ["N1", ...]}.`
      : `Reply only with JSON: {"text": "<translation>"}.`,
  ].join(" ");
}

export function userPrompt(x: TranslateInput): string {
  const lines: string[] = [];
  if (x.context.length) {
    lines.push("Earlier in the call (for context, do not translate):");
    for (const t of x.context) lines.push(`- ${ROLE_NAME[t.role]} (${LANG_NAME[t.lang]}): ${t.text}`);
    lines.push("");
  }
  lines.push(`Line to translate (${LANG_NAME[x.src]} → ${LANG_NAME[x.dst]}):`);
  lines.push(x.text);
  return lines.join("\n");
}

/** Pull the translation out of a model reply that should be JSON but may carry fences or chatter. */
export function parseReply(raw: string): string {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  const start = trimmed.indexOf("{"), end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(trimmed.slice(start, end + 1));
      if (typeof obj.text === "string") return obj.text;
    } catch { /* fall through */ }
  }
  throw new Error(`reply was not JSON with "text": ${raw.slice(0, 200)}`);
}
