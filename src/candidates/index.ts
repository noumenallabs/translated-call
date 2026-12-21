import { sarvamTranslate, sarvamMayura, sarvamChat } from "./sarvam.ts";
import { gemini } from "./gemini.ts";
import { claude } from "./claude.ts";
import type { Candidate } from "./types.ts";

export const CANDIDATES: Candidate[] = [sarvamTranslate, sarvamMayura, sarvamChat, gemini, claude];
export type { Candidate };
