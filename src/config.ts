import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { Gender, Lang } from "./prompt.ts";

const LangSchema = z.enum(["te", "hi"]);
const GenderSchema = z.enum(["female", "male"]);

export const ProductSchema = z.object({
  id: z.string().min(1),
  nameTe: z.string().min(1),
  nameHi: z.string().min(1),
  price: z.number().nonnegative(),
  colorTe: z.string().min(1),
  lengthTe: z.string().min(1),
  photoUrl: z.string().url().optional(),
});

export const StoreConfigSchema = z.object({
  storeId: z.string().min(1),
  name: z.string().min(1),
  pair: z.object({
    shopper: z.object({
      language: LangSchema,
      gender: GenderSchema,
    }),
    stylist: z.object({
      language: LangSchema,
      gender: GenderSchema,
    }),
  }),
  voices: z.object({
    te: z.object({
      female: z.string().min(1),
      male: z.string().min(1),
    }),
    hi: z.object({
      female: z.string().min(1),
      male: z.string().min(1),
    }),
  }),
  paces: z.object({
    te: z.number().positive().max(2.0).default(0.9),
    hi: z.number().positive().max(2.0).default(1.0),
    greeting: z.number().positive().max(2.0).default(0.85),
  }),
  greetingTemplate: z.string().min(1),
  thankYouTemplate: z
    .string()
    .min(1)
    .default(
      "నమస్కారం {name} గారు! {store} తో మాట్లాడినందుకు చాలా ధన్యవాదాలు.",
    ),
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
  translatorTimeoutMs: number;
  version: string;
};

export type PublicStoreInfo = {
  storeId: string;
  name: string;
  pair: {
    shopper: { language: Lang; gender: Gender };
    stylist: { language: Lang; gender: Gender };
  };
  voices: StoreConfig["voices"];
  paces: StoreConfig["paces"];
  greetingTemplate: string;
  thankYouTemplate: string;
  storeWords: string[];
  products: Product[];
  mockMode: boolean;
};

const DEV_MOCK_TOKEN = "demo-padma-silks";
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
    translatorTimeoutMs: parsedEnv.TRANSLATOR_TIMEOUT_MS,
    version: readPackageVersion(),
  };
}

/** Return ONLY non-secret store fields safe to expose to the stylist console. */
export function toPublicStoreInfo(config: AppConfig): PublicStoreInfo {
  const { store } = config;
  return {
    storeId: store.storeId,
    name: store.name,
    pair: {
      shopper: { ...store.pair.shopper },
      stylist: { ...store.pair.stylist },
    },
    voices: {
      te: { ...store.voices.te },
      hi: { ...store.voices.hi },
    },
    paces: { ...store.paces },
    greetingTemplate: store.greetingTemplate,
    thankYouTemplate: store.thankYouTemplate,
    storeWords: [...store.storeWords],
    products: store.products.map((p) => ({ ...p })),
    mockMode: config.mockMode,
  };
}

export function renderTemplate(
  template: string,
  vars: { name?: string; store: string },
): string {
  const cleanName = vars.name?.trim() || "గారు";
  // Avoid double "గారు గారు" when no name was provided
  const filled = template.replace(/\{name\}/g, cleanName).replace(/\{store\}/g, vars.store);
  return filled.replace(/గారు\s+గారు/g, "గారు");
}

export function getVoiceForLang(
  store: StoreConfig,
  lang: Lang,
  gender: Gender,
): string {
  return store.voices[lang][gender];
}

export function getPaceForLang(store: StoreConfig, lang: Lang): number {
  return store.paces[lang];
}
