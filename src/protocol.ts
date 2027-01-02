// Single source of truth for the WebSocket client <-> server protocol.
import { z } from "zod";
import type { ComputerReport } from "./computer.ts";
import { CUSTOMER_LANGS, LANGS, OWNER_LANGS, type CustomerLang, type Lang } from "./languages.ts";
import type { CallMetrics } from "./metrics.ts";
import { GEMINI_LIVE_MODELS } from "./vendors/gemini-live.ts";
import type { Direction, TranslationResult } from "./vendors/types.ts";
import type { StoreConfig } from "./config.ts";

/** The popup's name for the speech to text, translation and speech pipeline, as a choice beside the live models. */
export const SARVAM_MODEL = "sarvam";

export type SessionStatus =
  | "idle"
  | "greeting"
  | "listening"
  | "shopper_speaking"
  | "translating"
  | "speaking_to_shopper"
  | "speaking_to_stylist"
  | "your_turn"
  | "paused"
  | "ended";

export type TurnFlag = "fallback" | "failed" | "loop_dropped" | "voice_failed";

export const ClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), ts: z.number().optional() }),
  z.object({
    type: z.literal("call.start"),
    captions: z.boolean().optional(),
    audioStreamId: z.uuid().optional(),
    parentCallId: z.string().min(1).max(64).optional(),
    shopperName: z.string().max(80).optional(),
    shopperGender: z.enum(["female", "male"]).optional(),
    stylistGender: z.enum(["female", "male"]).optional(),
    model: z.enum([...GEMINI_LIVE_MODELS, SARVAM_MODEL]).optional(),
    pair: z
      .object({
        shopper: z.enum(CUSTOMER_LANGS).optional(),
        stylist: z.enum(OWNER_LANGS).optional(),
      })
      .optional(),
    context: z
      .array(
        z.object({
          role: z.enum(["shopper", "stylist"]),
          lang: z.enum(LANGS),
          text: z.string().max(1000),
        }),
      )
      .max(3)
      .optional(),
  }),
  z.object({
    type: z.literal("call.greet"),
    shopperName: z.string().max(80).optional(),
  }),
  z.object({ type: z.literal("call.greeting_done") }),
  z.object({ type: z.literal("call.captions"), on: z.boolean() }),
  z.object({ type: z.literal("call.repeat") }),
  // Asked for by the popup where translation runs on this computer.
  z.object({ type: z.literal("computer.status") }),
  z.object({ type: z.literal("call.pause"), paused: z.boolean().optional() }),
  z.object({ type: z.literal("call.stop_voice") }),
  z.object({ type: z.literal("call.end") }),
  // Diagnostics from the extension: counts and levels only, never audio or words. Written to debug.jsonl.
  z.object({ type: z.literal("client.debug"), stats: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("call.duck_original"), enabled: z.boolean() }),
  z.object({
    type: z.literal("audio.chunk"),
    direction: z.enum(["shopper", "stylist"]),
    seq: z.number().int().nonnegative(),
    sampleRate: z.number().int().positive().max(48000),
    pcmBase64: z.string().max(200_000),
    codec: z.string().max(32).optional(),
  }),
  z.object({
    type: z.literal("demo.inject"),
    direction: z.enum(["shopper", "stylist"]),
    text: z.string().min(1).max(1000),
    final: z.boolean().optional(),
  }),
]);

export type GatewayClientMessage = z.infer<typeof ClientMessageSchema>;

/** Messages handled by CallSession (excludes gateway-only messages like client.debug and computer.status, though CallSession safely ignores them). */
export type ClientMessage =
  | Exclude<GatewayClientMessage, { type: "call.start" }>
  | (Omit<Extract<GatewayClientMessage, { type: "call.start" }>, "model"> & { model?: string });

export type ServerEvent =
  | { type: "pong"; ts?: number; serverTs: number }
  | {
      type: "session.ready";
      mockMode: boolean;
      storeId: string;
      version: string;
      pair: StoreConfig["pair"];
      /** Customer languages that can't be used with the keys given. */
      unavailable?: CustomerLang[];
      /** Models that can't be chosen with the keys given. */
      noKey?: string[];
      tiers?: boolean;
      /** Translation runs on the owner's computer, which can be asked how it is doing. */
      local?: boolean;
    }
  | ({ type: "computer.status" } & ComputerReport)
  | {
      type: "state";
      callId?: string;
      callActive: boolean;
      paused: boolean;
      shopperOpen: boolean;
      greetingDone: boolean;
      status: SessionStatus;
      duckOriginal: boolean;
      elapsedMs: number;
      lastTurnMs: number | null;
      reconnecting?: boolean;
    }
  /** What the call has cost so far, before tax: Sarvam's part in rupees, Google's in dollars. */
  | { type: "cost"; inr: number; usd: number }
  | {
      type: "chime";
      reason: "stylist_turn_end" | "repeat";
      turnId?: string;
    }
  | {
      type: "transcript.partial";
      direction: Direction;
      text: string;
    }
  | {
      type: "turn.final";
      turnId: string;
      seq: number;
      direction: Direction;
      srcLang: Lang;
      dstLang: Lang;
      sourceText: string;
      translatedText: string;
      displayText: string;
      flags: TurnFlag[];
      durationMs: number;
      fallbackUsed: boolean;
      ts: number;
    }
  | {
      type: "tts.audio";
      turnId: string;
      direction: Direction;
      languageCode: string;
      sampleRate: number;
      pcmBase64: string;
      isFinal: boolean;
      isGreeting?: boolean;
      isRepeat?: boolean;
      text?: string;
    }
  | {
      /** For subtitles: what was spoken to the customer, translated back into the owner's language. */
      type: "turn.back";
      turnId: string;
      text: string;
    }
  | {
      type: "tick";
      kind: "your_turn" | "alert";
    }
  | {
      type: "notice";
      level: "info" | "warn" | "error";
      code: string;
      message: string;
      direction?: Direction;
      /** With voice_failed: the lines that were not heard. */
      turnIds?: string[];
      /** With translation_failed: the translator was too slow; the service itself works. */
      reason?: TranslationResult["reason"];
    }
  | {
      type: "call.summary";
      thankYouText: string;
      metrics: CallMetrics;
      metricsSaved?: boolean;
    };
