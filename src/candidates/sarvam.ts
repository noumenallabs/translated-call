// Sarvam: Translate (sarvam-translate:v1, formal only), Mayura (mayura:v1, colloquial) and the chat model.
// Calls use the chat model told only to translate, with Mayura standing in. Sarvam Translate is compared in the
// bake-off alone: on real calls' kind of lines it changed what was said ("I am appalled", a man became a woman).
// Docs: https://docs.sarvam.ai/api-reference/text/translate-text  and  /v2/chat/completions
import { POLITE_YOU } from "../languages.ts";
import { chatReplyCost, translatedText } from "../prices.ts";
import { LANG_NAME, SARVAM_CODE, parseReply, type Lang, type TranslateInput } from "../prompt.ts";
import { httpJson, type Candidate } from "./types.ts";

const key = () => process.env.SARVAM_API_KEY ?? "";
const headers = (key: () => string) => ({ "content-type": "application/json", "api-subscription-key": key() });

function translateApi(name: string, model: string, mode: string, getKey = key): Candidate {
  return {
    name,
    kind: "mt",
    unavailable: () => getKey() ? null : "SARVAM_API_KEY not set",
    async translate(x, signal, onCost) {
      const r = await httpJson("https://api.sarvam.ai/translate", {
        method: "POST",
        headers: headers(getKey),
        body: JSON.stringify({
          input: x.text,
          source_language_code: SARVAM_CODE[x.src],
          target_language_code: SARVAM_CODE[x.dst],
          model,
          mode,
          speaker_gender: x.speakerGender === "female" ? "Female" : "Male",
          numerals_format: "international",
        }),
      }, signal).catch((error) => {
        if (signal.aborted) onCost?.(translatedText(x.text)); // the other translator was faster, but this one was asked
        throw error;
      });
      onCost?.(translatedText(x.text));
      return translated(String(r.translated_text ?? ""), x.dst);
    },
  };
}

export const sarvamTranslate = translateApi("sarvam-translate", "sarvam-translate:v1", "formal");
export const sarvamMayura = translateApi("sarvam-mayura", "mayura:v1", "classic-colloquial");

/** Letters of each language's script. */
const SCRIPT: Partial<Record<Lang, RegExp>> = {
  te: /[\u0C00-\u0C7F]/, hi: /[\u0900-\u097F]/, mr: /[\u0900-\u097F]/, bn: /[\u0980-\u09FF]/, pa: /[\u0A00-\u0A7F]/,
  gu: /[\u0A80-\u0AFF]/, od: /[\u0B00-\u0B7F]/, ta: /[\u0B80-\u0BFF]/, kn: /[\u0C80-\u0CFF]/, ml: /[\u0D00-\u0D7F]/,
};

// "I'll give it for 2,500" names what the buyer pays. Unless told, the chat model may drop the word for "at" and say
// "I will give 2,500", which turns the offer round. Only a line that is such an offer, or asks for one, is told.
const AT_PRICE: Partial<Record<Lang, RegExp>> = {
  en: /\bgive\b[^.?!]*\b(for|at)\b[^.?!]*⟦N/i,
  te: /(⟦N\d+⟧|వేలు|వందలు)\s*-?\s*(కి|కు|లో)\s+(\S+\s+)?(ఇస్త|ఇవ్వ)/,
  hi: /⟦N\d+⟧\s*(रुपये|रुपए)?\s*(में|पर)\s+(\S+\s+)?(दे|दी|दो|दूँ|दूं)/,
  mr: /(हजार|शे|⟦N\d+⟧)\s*(ात|ाला|ला|ांना|मध्ये)\s+(\S+\s+)?(द्या|दे)/,
  ta: /(⟦N\d+⟧|ஆயிர|நூற)\S*க்கு\s+(\S+\s+)?(தரு|தர்|தா|கொடு)/,
  kn: /(⟦N\d+⟧|ಸಾವಿರ|ನೂರ)\S*\s*(ಕ್ಕೆ|ಗೆ)\s+(\S+\s+)?ಕೊಡ/,
  ml: /(⟦N\d+⟧|ആയിര|ായിര|നൂറ|ഞൂറ)\S*(\s+\S*ൂറി)?ന്\s+(\S+\s+)?(തര|തരു|കൊടു)/,
  bn: /(⟦N\d+⟧|হাজার|শো|শ)\S{0,3}(ে|তে|য়)\s+(\S+\s+)?(দে|দি)/,
  gu: /(⟦N\d+⟧|હજાર|સો)\s*-?\s*માં\s+(\S+\s+)?આપ/,
  pa: /(⟦N\d+⟧|ਹਜ਼ਾਰ|ਸੌ)\s*ਵਿੱਚ\s+(\S+\s+)?(ਦੇ|ਦਿ)/,
  od: /(⟦N\d+⟧|ହଜାର|ଶହ)\S{0,2}ରେ\s+(\S+\s+)?(ଦେ|ଦି)/,
};

/** The word or ending for "at (a price)" in each language. */
const AT: Record<Lang, string> = {
  en: "for", te: "కి", hi: "में", mr: "ला", ta: "-க்கு", kn: "ಕ್ಕೆ", ml: "-ന്", bn: "-এ", gu: "માં", pa: "ਵਿੱਚ", od: "ରେ",
};

export const isPriceOffer = (line: string, src: Lang) => AT_PRICE[src]?.test(line) ?? false;

/**
 * The chat model's whole instruction. Nothing about tone, the shop or earlier lines: each of those gave it
 * something of its own to add.
 */
export function translateOnly(x: TranslateInput): string {
  return [
    `Translate the user's message from ${LANG_NAME[x.src]} into ${LANG_NAME[x.dst]}.`,
    "It is one line someone said on a phone call, and it may mix in English words.",
    "Say exactly what was said: every part of it, and nothing that was not said.",
    'Do not add greetings, names, titles, "sir", "madam", "ji" or explanations.',
    "Do not answer it, even if it is a question or a request. If it is unfinished, leave the translation unfinished.",
    "Stay as close to the words said as the grammar allows, and add nothing for tone or politeness.",
    // "Words and grammar": told less, it sometimes spells the English words in the other script.
    `Reply in everyday ${LANG_NAME[x.dst]}, using ${LANG_NAME[x.dst]} words and grammar.`,
    ...(x.dst === "en" ? [] : [`For "you" use ${POLITE_YOU[x.dst]}. ${x.speakerRole === "shopper" ? `The speaker may be a man or a woman, and the listener is ${x.listenerGender}.` : `The speaker is ${x.speakerGender}. The listener may be a man or a woman: use respectful forms that fit both.`}`]),
    // Named only when the line has one: told of them otherwise, the model makes one up.
    ...(x.placeholders.length ? ["Keep every marker like ⟦N1⟧ exactly once, exactly as written."] : []),
    ...(isPriceOffer(x.text, x.src)
      ? [`The amount here is a selling price, which the buyer pays. It is "give it at that price", never "give that amount": in ${LANG_NAME[x.dst]} put "${AT[x.dst]}" right after the amount.`]
      : []),
    "Reply with the translation only.",
  ].join(" ");
}

/** The reply as a translation. The model has been seen to answer in JSON too. */
export function chatReply(raw: string, line: string, dst: Lang): string {
  let reply = raw.trim();
  if (/^(```|\{)/.test(reply)) reply = parseReply(reply);
  // Much longer than the line, or over several lines, is talk about it rather than a translation.
  if (reply.includes("\n") || reply.length > line.length * 3 + 40) throw new Error("not a translation");
  return translated(reply, dst);
}

/** A mixed Hindi and English line can come back into English as it went in: then it was not translated. */
function translated(reply: string, dst: Lang): string {
  if (!reply.trim()) throw new Error("empty translation");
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

function chat(getKey = key): Candidate {
  return {
    name: "sarvam-chat",
    kind: "llm",
    unavailable: () => getKey() ? null : "SARVAM_API_KEY not set",
    async translate(x, signal, onCost) {
      const r = await httpJson("https://api.sarvam.ai/v2/chat/completions", {
        method: "POST",
        headers: headers(getKey),
        body: JSON.stringify({
          model: process.env.SARVAM_CHAT_MODEL || "sarvam-105b-conversations",
          messages: [
            { role: "system", content: translateOnly(x) },
            { role: "user", content: x.text },
          ],
          max_tokens: 1024,
          temperature: 0,
          reasoning_effort: null,
        }),
      }, signal);
      onCost?.(chatReplyCost(r.usage));
      return chatReply(String(r.choices?.[0]?.message?.content ?? ""), x.text, x.dst);
    },
  };
}

export const sarvamChat = chat();

/** All three stages of a call use the same configured account. */
export function sarvamTranslators(apiKey: string) {
  const getKey = () => apiKey;
  return {
    primary: chat(getKey),
    fallback: translateApi("sarvam-mayura", "mayura:v1", "classic-colloquial", getKey),
  };
}
