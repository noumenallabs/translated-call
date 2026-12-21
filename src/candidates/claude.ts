// Claude (default Haiku 5.5) through the Anthropic SDK with structured output.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { systemPrompt, userPrompt } from "../prompt.ts";
import type { Candidate } from "./types.ts";

const Reply = z.object({ text: z.string(), placeholders: z.array(z.string()) });

let client: Anthropic | null = null;

export const claude: Candidate = {
  name: "claude-haiku",
  kind: "llm",
  // The SDK also accepts an `ant auth login` profile, so only fail at call time if neither exists.
  unavailable: () => null,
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
