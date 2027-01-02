import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { CUSTOMER_LANGS, DEFAULT_VOICES, LANGS, OWNER_LANGS, type Lang } from "./languages.ts";
import { SARVAM_PLANS, type SarvamPlan } from "./prices.ts";
import { PREMIUM_MODEL } from "./engine-policy.ts";
import type { Gender, Role } from "./prompt.ts";

const GenderSchema = z.enum(["female", "male"]);

const VoicePairSchema = z.object({
  female: z.string().min(1),
  male: z.string().min(1),
});

const PaceSchema = z.number().positive().max(2.0);

export const StoreConfigSchema = z.object({
  storeId: z.string().min(1),
  /** Languages and voices when the call doesn't say otherwise. "stylist" is the owner, "shopper" is the customer. */
  pair: z.object({
    shopper: z.object({
      language: z.enum(CUSTOMER_LANGS),
      gender: GenderSchema,
    }),
    stylist: z.object({
      language: z.enum(OWNER_LANGS),
      gender: GenderSchema,
    }),
  }),
  /** Optional voice overrides per language; DEFAULT_VOICES covers the rest. */
  voices: z.partialRecord(z.enum(LANGS), VoicePairSchema).default({}),
  paces: z
    .object({
      shopper: PaceSchema.default(0.9),
      stylist: PaceSchema.default(1.0),
      greeting: PaceSchema.default(0.85),
    })
    .default({ shopper: 0.9, stylist: 1.0, greeting: 0.85 }),
  storeWords: z.array(z.string().min(1)).default([]),
});

export type StoreConfig = z.infer<typeof StoreConfigSchema>;

export const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  STORE_CONFIG: z.string().min(1).default("config/store.example.json"),
  MOCK_MODE: z.string().optional(),
  ALLOW_MOCK_FALLBACK: z.string().optional(),
  METRICS_DIR: z.string().default("./metrics"),
  SARVAM_API_KEY: z.string().optional(),
  /** Unset or empty: every engine with a key can be chosen. "sarvam" keeps Gemini off; "gemini-live" requires its key. */
  TRANSLATION_ENGINE: z.enum(["sarvam", "gemini-live", ""]).optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_LIVE_MODEL: z.string().optional(),
  GEMINI_TTS_MODEL: z.string().optional(),
  SARVAM_CHAT_MODEL: z.string().optional(),
  /** Only for the cost shown in the popup. */
  SARVAM_PLAN: z.enum([...SARVAM_PLANS, ""]).optional(),
  LOCAL_PHRASE_IDS: z.string().optional(),
  LOCAL_MODELS: z.string().optional(),
  LOCAL_PYTHON: z.string().optional(),
  TRANSLATOR_TIMEOUT_MS: z.coerce.number().int().min(200).max(15000).default(4000),
  /** Set only after checking that no service in use keeps what is said (see .env.example). */
  NOTHING_KEPT_CONFIRMED: z.string().optional(),
});

export type AppConfig = {
  callLimits?: { inr?: number; usd?: number };
  port: number;
  storeConfigPath: string;
  store: StoreConfig;
  mockMode: boolean;
  allowMockFallback: boolean;
  metricsDir: string;
  sarvamApiKey?: string;
  sarvamChatModel?: string;
  sarvamPlan?: SarvamPlan;
  localPhraseIds?: string;
  localModelsDir?: string;
  localPython?: string;
  /** Set when Gemini can be chosen. */
  geminiLive?: { apiKey: string; model?: string; ttsModel?: string };
  /** A Gemini API key is in use, and on its free tier Google may keep what is said. */
  sharesWithGoogle: boolean;
  translatorTimeoutMs: number;
  /** Whether the greeting may tell the customer that their words are not saved. */
  promiseNothingKept: boolean;
  version: string;
};

function parseBoolEnv(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function readPackageVersion(): string {
  try {
    const pkgPath = resolve(process.cwd(), "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

export function loadStoreConfig(configPath: string): StoreConfig {
  const fullPath = resolve(configPath);
  const raw = readFileSync(fullPath, "utf8");
  const json = JSON.parse(raw) as unknown;
  return StoreConfigSchema.parse(json);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsedEnv = EnvSchema.parse(env);
  const explicitMock = parseBoolEnv(parsedEnv.MOCK_MODE);
  const allowMockFallback = parseBoolEnv(parsedEnv.ALLOW_MOCK_FALLBACK);
  const sarvamApiKey = parsedEnv.SARVAM_API_KEY?.trim() || undefined;
  const geminiKey = parsedEnv.GEMINI_API_KEY?.trim() || undefined;
  const engine = parsedEnv.TRANSLATION_ENGINE || (!sarvamApiKey && geminiKey ? "gemini-live" : "sarvam");
  const mockMode =
    explicitMock || (!sarvamApiKey && !(engine === "gemini-live" && geminiKey) && allowMockFallback);

  let geminiLive: AppConfig["geminiLive"];
  if (engine === "gemini-live" && !mockMode && !geminiKey) {
    throw new Error("GEMINI_API_KEY is required when TRANSLATION_ENGINE=gemini-live.");
  }
  if (geminiKey && !mockMode && parsedEnv.TRANSLATION_ENGINE !== "sarvam") {
    geminiLive = {
      apiKey: geminiKey,
      model: parsedEnv.GEMINI_LIVE_MODEL?.trim() || undefined,
      ttsModel: parsedEnv.GEMINI_TTS_MODEL?.trim() || undefined,
    };
  }

  const storeConfigPath = resolve(parsedEnv.STORE_CONFIG);
  const store = loadStoreConfig(storeConfigPath);
  const metricsDir = parsedEnv.METRICS_DIR.trim();

  return {
    port: parsedEnv.PORT,
    storeConfigPath,
    store,
    mockMode,
    allowMockFallback,
    metricsDir,
    sarvamApiKey,
    sarvamChatModel: parsedEnv.SARVAM_CHAT_MODEL?.trim() || undefined,
    sarvamPlan: (parsedEnv.SARVAM_PLAN || undefined) as SarvamPlan | undefined,
    localPhraseIds: parsedEnv.LOCAL_PHRASE_IDS?.trim() || undefined,
    localModelsDir: parsedEnv.LOCAL_MODELS?.trim() || undefined,
    localPython: parsedEnv.LOCAL_PYTHON?.trim() || undefined,
    geminiLive,
    sharesWithGoogle: Boolean(geminiLive),
    translatorTimeoutMs: parsedEnv.TRANSLATOR_TIMEOUT_MS,
    // Mock mode sends nothing anywhere. A Gemini API key can be on the free tier, where Google may keep what is said.
    promiseNothingKept:
      mockMode || (parseBoolEnv(parsedEnv.NOTHING_KEPT_CONFIRMED) && !geminiKey),
    version: readPackageVersion(),
  };
}

/** Production entry point. Never silently use mock voices or another provider. */
export function loadSarvamConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const config = loadConfig({ ...env, TRANSLATION_ENGINE: "sarvam" });
  if (config.mockMode || config.allowMockFallback) {
    throw new Error("Disable MOCK_MODE and ALLOW_MOCK_FALLBACK for Sarvam calls.");
  }
  if (!config.sarvamApiKey) throw new Error("SARVAM_API_KEY is required for Sarvam calls.");
  if (config.port !== 8080) throw new Error("The Chrome extension requires PORT=8080.");
  return config;
}

/** The dual-engine desktop has explicit provider boundaries and a fixed Premium model. */
export function loadEnginesConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const config = loadSarvamConfig(env);
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw Error("GEMINI_API_KEY is required for Premium.");
  if (env.GEMINI_LIVE_MODEL?.trim() && env.GEMINI_LIVE_MODEL.trim() !== PREMIUM_MODEL) {
    throw Error(`Premium requires GEMINI_LIVE_MODEL=${PREMIUM_MODEL}.`);
  }
  const limit = (key: string) => {
    if (env[key] === undefined) return undefined;
    const value = Number(env[key]);
    if (!Number.isFinite(value) || value <= 0) throw Error(key + " must be a positive amount.");
    return value;
  };
  const callLimits = { inr: limit("CALL_LIMIT_INR"), usd: limit("CALL_LIMIT_USD") };
  return { ...config, callLimits, geminiLive: { apiKey, model: PREMIUM_MODEL }, sharesWithGoogle: true, promiseNothingKept: false };
}

/** Fill in the customer's name, or drop the gap cleanly when no name was given. */
export function renderTemplate(template: string, vars: { name?: string }): string {
  const name = vars.name?.trim();
  return name ? template.replaceAll("{name}", name) : template.replace(/\s*\{name\}/g, "");
}

export function getVoiceForLang(
  store: StoreConfig,
  lang: Lang,
  gender: Gender,
): string {
  return (store.voices[lang] ?? DEFAULT_VOICES[lang])[gender];
}

/** Speaking pace by who is listening. */
export function getPaceForListener(store: StoreConfig, listener: Role): number {
  return store.paces[listener];
}
