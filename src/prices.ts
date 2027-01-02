// What a call costs, counted while it runs. Sarvam charges in rupees and Google in dollars, and neither is turned into
// the other: the rate on the bill isn't known here. Before tax, at the prices of 28 December 2026:
//   https://docs.sarvam.ai/api/getting-started/pricing   https://aistudio.google.com/docs/pricing
// When a price or a model changes, change it here. Sarvam's chat price is an introductory one, "through the end of 2026".

/** An amount to add to the call. */
export type Cost = { inr?: number; usd?: number };
export type OnCost = (cost: Cost) => void;

/** Sarvam's plans. `heard` is a minute of realtime speech to text, the others 1,000 characters. */
export const SARVAM_PLANS = ["payg", "pro", "growth", "business"] as const;
export type SarvamPlan = (typeof SARVAM_PLANS)[number];
type PlanPrices = { heard: number; translated: number; spoken: Readonly<Record<string, number>> };
export const SARVAM: Readonly<Record<SarvamPlan, PlanPrices>> = {
  payg: { heard: 0.49, translated: 2, spoken: { "bulbul:v4-flash": 2, "bulbul:v3": 3 } },
  pro: { heard: 0.45, translated: 1.7, spoken: { "bulbul:v4-flash": 1.85, "bulbul:v3": 2.85 } },
  growth: { heard: 0.41, translated: 1.5, spoken: { "bulbul:v4-flash": 1.7, "bulbul:v3": 2.7 } },
  business: { heard: 0.38, translated: 1.35, spoken: { "bulbul:v4-flash": 1.6, "bulbul:v3": 2.6 } },
};
/** Per million tokens of sarvam-105b-conversations, the same on every plan. */
const SARVAM_CHAT = { input: 10, cached: 0.25, output: 25 };

/** The plan the key is on, from explicit config or SARVAM_PLAN. */
const plan = (override?: SarvamPlan) => SARVAM[(override || process.env.SARVAM_PLAN || "payg") as SarvamPlan] ?? SARVAM.payg;

const letters = (text: string) => [...text].length;

/**
 * Seconds of sound the speech service got, silence included. Finding the language itself costs nothing more: the price
 * page has one price for realtime, though an older FAQ adds 10%.
 */
export const heardSeconds = (seconds: number, planOverride?: SarvamPlan): Cost => ({ inr: (seconds * plan(planOverride).heard) / 60 });
export const translatedText = (text: string, planOverride?: SarvamPlan): Cost => ({ inr: (letters(text) / 1000) * plan(planOverride).translated });
/** Undefined for a voice model whose price isn't known here. */
export function spokenText(text: string, model: string, planOverride?: SarvamPlan): Cost | undefined {
  const price = plan(planOverride).spoken[model];
  return price === undefined ? undefined : { inr: (letters(text) / 1000) * price };
}

/** `usage` is what the chat model's reply says it used. */
export function chatReplyCost(usage: any): Cost {
  const all = Number(usage?.prompt_tokens) || 0;
  const cached = Math.min(all, Number(usage?.prompt_tokens_details?.cached_tokens) || 0);
  const { input, cached: again, output } = SARVAM_CHAT;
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

/** A guess: Google says about 4 for English, and Indian scripts take more tokens. */
const LETTERS_PER_TOKEN = 3;

const at = (rates: Rates, details: any): number =>
  (Array.isArray(details) ? details : []).reduce(
    (sum: number, d: any) => sum + (Number(d?.tokenCount) || 0) * (d?.modality === "AUDIO" ? rates.audio : rates.text), 0);

/**
 * One answer of a Gemini Live model, from the `usageMetadata` that Google sends with it. The prompt is everything said in
 * the session so far, charged again for every answer. Thoughts are charged as text. The few prompt tokens that Google
 * lists under no kind are not charged: https://discuss.ai.google.dev/t/202430
 *
 * The transcripts of what was heard and said are charged as text output too
 * (https://aistudio.google.com/docs/live-api/best-practices). Unless Google lists text tokens for them, they are worked
 * out from `transcribed`, their letters.
 */
export function liveAnswerCost(model: string, usage: any, transcribed = 0): Cost | undefined {
  const price = GEMINI[model];
  if (!price) return undefined;
  const again = price.cached ?? price.input;
  const listed = (Array.isArray(usage?.responseTokensDetails) ? usage.responseTokensDetails : []).some((d: any) => d?.modality === "TEXT");
  const usd = at(price.input, usage?.promptTokensDetails)
    - at(price.input, usage?.cacheTokensDetails) + at(again, usage?.cacheTokensDetails)
    + at(price.output, usage?.responseTokensDetails)
    + ((Number(usage?.thoughtsTokenCount) || 0) + (listed ? 0 : transcribed / LETTERS_PER_TOKEN)) * price.output.text;
  return { usd: usd / 1e6 };
}
