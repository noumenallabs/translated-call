// Claude (default Haiku 5.5) through the Anthropic SDK with structured output.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { systemPrompt, userPrompt } from "../prompt.ts";
import type { Candidate } from "./types.ts";

const Reply = z.object({ text: z.string(), placeholders: z.array(z.string()) });

let client: Anthropic | null = null;

function anthropicConfigDir(): string {
  if (process.env.ANTHROPIC_CONFIG_DIR) return process.env.ANTHROPIC_CONFIG_DIR;
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
    return join(appData, "Anthropic");
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, "anthropic");
}

function hasAntProfile(): boolean {
  try {
    const dir = anthropicConfigDir();
    let profile = process.env.ANTHROPIC_PROFILE?.trim() || "";
    if (!profile) {
      const activeFile = join(dir, "active_config");
      if (existsSync(activeFile)) profile = readFileSync(activeFile, "utf8").trim();
    }
    if (!profile) profile = "default";
    if (existsSync(join(dir, "configs", `${profile}.json`)) || existsSync(join(dir, "credentials", `${profile}.json`))) {
      return true;
    }
    const antDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ant");
    if (existsSync(antDir) && readdirSync(antDir).length > 0) return true;
  } catch {
    return false;
  }
  return false;
}

function hasClaudeAuth(): boolean {
  if (process.env.ANTHROPIC_API_KEY?.trim()) return true;
  if (process.env.ANTHROPIC_AUTH_TOKEN?.trim()) return true;
  if (process.env.ANTHROPIC_FEDERATION_RULE_ID?.trim() && process.env.ANTHROPIC_ORGANIZATION_ID?.trim()) return true;
  return hasAntProfile();
}

export const claude: Candidate = {
  name: "claude-haiku",
  kind: "llm",
  unavailable: () => (hasClaudeAuth() ? null : "ANTHROPIC_API_KEY not set and no ant CLI login profile found"),
  async translate(x, signal) {
    client ??= new Anthropic({ maxRetries: 0 });
    const response = await client.messages.parse(
      {
        model: process.env.CLAUDE_MODEL || "claude-haiku-5-5",
        max_tokens: 4000,
        system: systemPrompt(x),
        messages: [{ role: "user", content: userPrompt(x) }],
        output_config: { effort: "low", format: zodOutputFormat(Reply) },
      },
      { signal },
    );
    if (response.stop_reason === "refusal") throw new Error(`refused: ${response.stop_details?.category ?? "unknown"}`);
    if (!response.parsed_output) throw new Error(`no parsed output (stop_reason ${response.stop_reason})`);
    return response.parsed_output.text;
  },
};
