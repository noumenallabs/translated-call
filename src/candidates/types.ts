import type { OnCost } from "../prices.ts";
import type { TranslateInput } from "../prompt.ts";

export type Candidate = {
  name: string;
  /** Why it can't run (missing key), or null when ready. */
  unavailable: () => string | null;
  /** Whether it reads instructions (LLM) or is a plain translation API that only sees the text. */
  kind: "llm" | "mt";
  translate: (x: TranslateInput, signal: AbortSignal, onCost?: OnCost) => Promise<string>;
};

export async function httpJson(url: string, init: RequestInit, signal: AbortSignal): Promise<any> {
  const res = await fetch(url, { ...init, signal });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}
