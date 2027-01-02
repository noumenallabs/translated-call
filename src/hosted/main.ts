// Starts the translator for several clients, behind a host that ends TLS (see docs/HOSTING.md).
// The program on the owner's own computer is src/server.ts.

import { z } from "zod";
import { loadConfig } from "../config.ts";
import { buildDefaultVendors, createGatewayServer, EXTENSION_ORIGIN } from "../server.ts";
import { createGate } from "./gate.ts";

const Env = z.object({
  ACCESS_FILE: z.string().min(1),
  HOST: z.string().min(1).default("0.0.0.0"),
  /** Comma separated. The Chrome Web Store may give the extension another id than the one loaded by hand. */
  EXTENSION_ORIGINS: z.string().default(EXTENSION_ORIGIN),
  MIN_EXTENSION_VERSION: z.string().optional(),
});

async function main(): Promise<void> {
  const env = Env.parse(process.env);
  const config = loadConfig();
  if (config.allowMockFallback) throw new Error("Remove ALLOW_MOCK_FALLBACK: a hosted server must never mock by accident.");
  const gate = createGate({
    config,
    accessFile: env.ACCESS_FILE,
    minVersion: env.MIN_EXTENSION_VERSION || undefined,
    vendorsFor: buildDefaultVendors,
  });
  const gateway = createGatewayServer({
    config,
    hosted: { admit: gate.admit, host: env.HOST, origins: env.EXTENSION_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean) },
  });
  const { port } = await gateway.start();
  console.log(JSON.stringify({ event: "server_started", hosted: true, port, mockMode: config.mockMode, version: config.version }));

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    gate.close();
    // The extension connects again by itself, to the server that replaces this one.
    await gateway.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err) => {
  console.error(JSON.stringify({ event: "server_fatal", severity: "ERROR", error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
