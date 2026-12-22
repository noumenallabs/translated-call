import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  CUSTOMER_LANGS,
  CUSTOMER_LINES,
  DEFAULT_VOICES,
  DEMO_LINES,
  LANGS,
  LANG_NAME,
  NATIVE_NAME,
  OWNER_LANGS,
  type CustomerLang,
  type CustomerLines,
  type Lang,
  type OwnerLang,
} from "./languages.ts";
import type { Gender, Role } from "./prompt.ts";

const GenderSchema = z.enum(["female", "male"]);

export const ProductSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  price: z.number().nonnegative(),
  color: z.string().min(1).optional(),
  length: z.string().min(1).optional(),
  photoUrl: z.string().url().optional(),
});

const VoicePairSchema = z.object({
  female: z.string().min(1),
  male: z.string().min(1),
});

const PaceSchema = z.number().positive().max(2.0);

export const StoreConfigSchema = z.object({
  storeId: z.string().min(1),
  /** Starting choices on the call screen. "stylist" is the owner, "shopper" is the customer. */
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
  products: z.array(ProductSchema).default([]),
});

export type Product = z.infer<typeof ProductSchema>;
export type StoreConfig = z.infer<typeof StoreConfigSchema>;

export const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  STORE_CONFIG: z.string().min(1).default("config/store.example.json"),
  STORE_LINK_TOKEN: z.string().optional(),
  STORE_PIN: z.string().optional(),
  MOCK_MODE: z.string().optional(),
  ALLOW_MOCK_FALLBACK: z.string().optional(),
  METRICS_DIR: z.string().default("./metrics"),
  GCS_BUCKET: z.string().optional(),
  SARVAM_API_KEY: z.string().optional(),
  TRANSLATION_ENGINE: z.enum(["sarvam", "gemini-live"]).default("sarvam"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_LIVE_MODEL: z.string().optional(),
  SARVAM_CHAT_MODEL: z.string().optional(),
  TRANSLATOR_TIMEOUT_MS: z.coerce.number().int().min(200).max(15000).default(2000),
});

export type AppConfig = {
  port: number;
  storeConfigPath: string;
  store: StoreConfig;
  storeLinkToken: string;
  storePin: string;
  mockMode: boolean;
  allowMockFallback: boolean;
  metricsDir: string;
  gcsBucket?: string;
  sarvamApiKey?: string;
  /** Set only when TRANSLATION_ENGINE=gemini-live. */
  geminiLive?: { apiKey: string; model?: string };
  translatorTimeoutMs: number;
  version: string;
};

type DemoLines = (typeof DEMO_LINES)[Lang];

export type PublicStoreInfo = {
  storeId: string;
  pair: StoreConfig["pair"];
  languages: {
    owner: Array<{ code: OwnerLang; name: string; nativeName: string; demo?: DemoLines }>;
    customer: Array<{ code: CustomerLang; name: string; nativeName: string; demo?: DemoLines } & CustomerLines>;
  };
  products: Product[];
  mockMode: boolean;
};

const DEV_MOCK_TOKEN = "demo";
const DEV_MOCK_PIN = "123456";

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
  const mockMode = explicitMock || (!sarvamApiKey && allowMockFallback);

  const rawToken = parsedEnv.STORE_LINK_TOKEN?.trim() || undefined;
  const rawPin = parsedEnv.STORE_PIN?.trim() || undefined;

  let storeLinkToken = rawToken;
  let storePin = rawPin;

  if (!storeLinkToken) {
    if (mockMode) {
      storeLinkToken = DEV_MOCK_TOKEN;
    } else {
      throw new Error(
        "STORE_LINK_TOKEN is required when MOCK_MODE is not enabled (set MOCK_MODE=1 for local offline dev).",
      );
    }
  } else if (!mockMode && storeLinkToken.length < 32) {
    throw new Error(
      "STORE_LINK_TOKEN must be at least 32 characters when MOCK_MODE is not enabled.",
    );
  }

  if (!storePin) {
    if (mockMode) {
      storePin = DEV_MOCK_PIN;
    } else {
      throw new Error(
        "STORE_PIN (6 digits) is required when MOCK_MODE is not enabled (set MOCK_MODE=1 for local offline dev).",
      );
    }
  }

  if (!/^\d{6}$/.test(storePin)) {
    throw new Error("STORE_PIN must be exactly 6 digits.");
  }

  let geminiLive: AppConfig["geminiLive"];
  if (parsedEnv.TRANSLATION_ENGINE === "gemini-live" && !mockMode) {
    const apiKey = parsedEnv.GEMINI_API_KEY?.trim();
    if (!apiKey) throw new Error("GEMINI_API_KEY is required when TRANSLATION_ENGINE=gemini-live.");
    geminiLive = { apiKey, model: parsedEnv.GEMINI_LIVE_MODEL?.trim() || undefined };
  }

  const storeConfigPath = resolve(parsedEnv.STORE_CONFIG);
  const store = loadStoreConfig(storeConfigPath);
  const metricsDir = parsedEnv.METRICS_DIR.trim();
  const gcsBucket = parsedEnv.GCS_BUCKET?.trim() || undefined;

  return {
    port: parsedEnv.PORT,
    storeConfigPath,
    store,
    storeLinkToken,
    storePin,
    mockMode,
    allowMockFallback,
    metricsDir,
    gcsBucket,
    sarvamApiKey,
    geminiLive,
    translatorTimeoutMs: parsedEnv.TRANSLATOR_TIMEOUT_MS,
    version: readPackageVersion(),
  };
}

/** Return ONLY non-secret store fields safe to expose to the call page. */
export function toPublicStoreInfo(config: AppConfig): PublicStoreInfo {
  const { store, mockMode } = config;
  const demo = (lang: Lang) => (mockMode ? { demo: DEMO_LINES[lang] } : {});
  return {
    storeId: store.storeId,
    pair: {
      shopper: { ...store.pair.shopper },
      stylist: { ...store.pair.stylist },
    },
    languages: {
      owner: OWNER_LANGS.map((code) => ({ code, name: LANG_NAME[code], nativeName: NATIVE_NAME[code], ...demo(code) })),
      customer: CUSTOMER_LANGS.map((code) => ({
        code,
        name: LANG_NAME[code],
        nativeName: NATIVE_NAME[code],
        ...CUSTOMER_LINES[code],
        ...demo(code),
      })),
    },
    products: store.products.map((p) => ({ ...p })),
    mockMode,
  };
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
