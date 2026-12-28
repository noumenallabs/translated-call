// What a call costs, counted while it runs. Sarvam charges in rupees and Google in dollars, and neither is turned into
// the other: the rate on the bill isn't known here. Before tax, at the pay-as-you-go prices of 28 December 2026:
//   https://docs.sarvam.ai/api/getting-started/pricing   https://ai.google.dev/gemini-api/docs/pricing
// When a price changes, change it here.

/** An amount to add to the call. */
export type Cost = { inr?: number; usd?: number };
export type OnCost = (cost: Cost) => void;

const SARVAM = {
  hearingPerMinute: 0.49,
  /** Sarvam's FAQ adds 10% for finding the language. Its price page doesn't mention it. */
  findingLanguage: 1.1,
  perThousandTranslated: 2,
  perThousandSpoken: 3,
  /** Per million tokens of sarvam-105b-conversations. */
  chat: { input: 10, cached: 0.25, output: 25 },
};

const letters = (text: string) => [...text].length;

/** One second of sound sent to the speech service, silence included. It charges by the started second. */
export const heardSecond = (findsLanguage: boolean): Cost => ({
  inr: (SARVAM.hearingPerMinute / 60) * (findsLanguage ? SARVAM.findingLanguage : 1),
});
export const translatedText = (text: string): Cost => ({ inr: (letters(text) / 1000) * SARVAM.perThousandTranslated });
export const spokenText = (text: string): Cost => ({ inr: (letters(text) / 1000) * SARVAM.perThousandSpoken });

/** `usage` is what the chat model's reply says it used. */
export function chatReplyCost(usage: any): Cost {
  const all = Number(usage?.prompt_tokens) || 0;
  const cached = Math.min(all, Number(usage?.prompt_tokens_details?.cached_tokens) || 0);
  const { input, cached: again, output } = SARVAM.chat;
  return { inr: ((all - cached) * input + cached * again + (Number(usage?.completion_tokens) || 0) * output) / 1e6 };
}

/** Dollars per million tokens. */
type Rates = { audio: number; text: number };
type LivePrice = { input: Rates; output: Rates; cached?: Rates };
const LIVE: LivePrice = { input: { audio: 3, text: 0.75 }, output: { audio: 12, text: 4.5 } };
const GEMINI: Readonly<Record<string, LivePrice>> = {
  "gemini-live-1": { ...LIVE, cached: { audio: 0.15, text: 0.0375 } },
  "gemini-3.8-live": LIVE,
  "gemini-4-live": LIVE,
};
/** The translate model is priced by its sound alone, at 25 tokens a second. */
const GEMINI_TRANSLATE = { heard: (25 * 3.5) / 1e6, spoken: (25 * 21) / 1e6 };

export const liveTranslateCost = (heardSeconds: number, spokenSeconds: number): Cost => ({
  usd: heardSeconds * GEMINI_TRANSLATE.heard + spokenSeconds * GEMINI_TRANSLATE.spoken,
});

const at = (rates: Rates, details: any): number =>
  (Array.isArray(details) ? details : []).reduce(
    (sum: number, d: any) => sum + (Number(d?.tokenCount) || 0) * (d?.modality === "AUDIO" ? rates.audio : rates.text), 0);

/**
 * One answer of a Gemini Live model, from the `usageMetadata` that Google sends with it. The prompt is everything said in
 * the session so far, charged again for every answer. Thoughts are charged as text. The few prompt tokens that Google
 * lists under no kind are not charged: https://discuss.ai.google.dev/t/202430
 */
export function liveAnswerCost(model: string, usage: any): Cost | undefined {
  const price = GEMINI[model];
  if (!price) return undefined;
  const again = price.cached ?? price.input;
  const usd = at(price.input, usage?.promptTokensDetails)
    - at(price.input, usage?.cacheTokensDetails) + at(again, usage?.cacheTokensDetails)
    + at(price.output, usage?.responseTokensDetails)
    + (Number(usage?.thoughtsTokenCount) || 0) * price.output.text;
  return { usd: usd / 1e6 };
}
