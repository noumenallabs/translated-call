// Offline comparisons only. No credentials, network, recording or live route changes.
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { SARVAM } from "../src/prices.ts";
import { CUSTOMER_LANGS, OWNER_LANGS, type CustomerLang, type OwnerLang } from "../src/languages.ts";

export const GOOGLE_USD_PER_CHAR = 4 / 1_000_000;
type Scenario = {
  owner: OwnerLang;
  customer: CustomerLang;
  minutes: number;
  charsPerSide: number; // Per direction, per wall-clock minute.
  inrPerUsd: number;
  streams: number; // Total submitted audio minutes per call minute.
  turns: number; // Combined utterances per call minute.
};

// Only replace customer-facing speech. The owner still hears Bulbul Flash.
const tinyLanguages: readonly CustomerLang[] = ["od", "ta", "bn", "ml"];

export function compare(s: Scenario) {
  if (!OWNER_LANGS.includes(s.owner) || !CUSTOMER_LANGS.includes(s.customer)) throw Error("Unsupported language pair");
  for (const n of [s.minutes, s.charsPerSide, s.inrPerUsd, s.streams, s.turns]) {
    if (!Number.isFinite(n) || n <= 0) throw Error("Expected positive, finite inputs");
  }
  if (s.streams > 2) throw Error("Expected at most two full audio streams");
  const audio = s.minutes * s.streams;
  const chars = s.charsPerSide * s.minutes;
  const sarvamStt = audio * SARVAM.payg.heard;
  const flash = chars * SARVAM.payg.spoken["bulbul:v4-flash"] / 1000;
  const google = chars * GOOGLE_USD_PER_CHAR * s.inrPerUsd;
  const odia = s.customer === "od";
  const hybridVoice = google + (odia ? flash : google);
  // Soniox publishes an indicative hourly equivalent. Open sessions include idle time.
  const soniox = 2 * s.minutes * 0.12 / 60 * s.inrPerUsd;
  // Illustrative example assumes equal length clips. Real short clips round up individually.
  const groq = Math.max(audio * 60, s.minutes * s.turns * 10) / 3600 * 0.04 * s.inrPerUsd;
  return {
    sarvam: sarvamStt + 2 * flash,
    sarvamGoogle: sarvamStt + hybridVoice,
    sonioxGoogle: odia ? null : soniox + hybridVoice,
    groqGoogle: odia ? null : groq + hybridVoice,
    cloudflareGoogle: odia ? null : audio * 0.000513 * s.inrPerUsd + hybridVoice,
    sarvamWithTinyCustomer: tinyLanguages.includes(s.customer) ? sarvamStt + flash : null,
    googleVoiceSaving: 2 * flash - hybridVoice,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    owner: { type: "string", default: "en" }, customer: { type: "string", default: "hi" },
    minutes: { type: "string", default: "10" }, chars: { type: "string", default: "200" },
    fx: { type: "string", default: "90" }, streams: { type: "string", default: "2" },
    turns: { type: "string", default: "10" },
  }});
  const scenario = {
    owner: values.owner as OwnerLang, customer: values.customer as CustomerLang,
    minutes: Number(values.minutes), charsPerSide: Number(values.chars),
    inrPerUsd: Number(values.fx), streams: Number(values.streams), turns: Number(values.turns),
  };
  const prices = compare(scenario);
  console.log("Illustrative speech costs in INR. Excludes text translation, retries, tax, free tiers and hosting.");
  console.log(scenario);
  if (scenario.customer === "od") console.log("Google scenarios retain Sarvam for Odia. Other recognition routes are unverified.");
  if (prices.sarvamWithTinyCustomer !== null) {
    const budget = prices.sarvam - prices.sarvamWithTinyCustomer;
    console.log(`Indic Tiny TTS replaces the customer voice only. Local costs must stay below ₹${budget.toFixed(2)} per call to beat all-Sarvam.`);
  }
  console.table(Object.entries(prices).map(([option, price]) => ({
    option, rupees: price?.toFixed(2) ?? "unqualified",
  })));
}
