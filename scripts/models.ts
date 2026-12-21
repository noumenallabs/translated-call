// Lists the model ids your keys can use, so .env names one that exists.
import Anthropic from "@anthropic-ai/sdk";

async function show(name: string, f: () => Promise<string[]>) {
  try { console.log(`\n${name}:\n  ` + (await f()).join("\n  ")); }
  catch (e) { console.log(`\n${name}: ${(e as Error).message}`); }
}

if (process.env.SARVAM_API_KEY) {
  await show("Sarvam chat models (/v2/models)", async () => {
    const r = await fetch("https://api.sarvam.ai/v2/models", { headers: { "api-subscription-key": process.env.SARVAM_API_KEY! } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j: any = await r.json();
    return (j.data ?? j.models ?? []).map((m: any) => m.id ?? m.name ?? JSON.stringify(m));
  });
}
if (process.env.GEMINI_API_KEY) {
  await show("Gemini models with generateContent", async () => {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": process.env.GEMINI_API_KEY! } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j: any = await r.json();
    return (j.models ?? []).filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent") && /flash/i.test(m.name)).map((m: any) => m.name.replace("models/", ""));
  });
}
await show("Claude models", async () => {
  const ids: string[] = [];
  for await (const m of new Anthropic().models.list()) ids.push(m.id);
  return ids;
});
