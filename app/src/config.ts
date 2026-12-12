import { createHash } from "node:crypto";

import { createProvider, loadEnv, type ChainProvider, type NodeEnv } from "agentic-defi-off-chain/node";

// Chain writes in this component run only against a local devnet. The
// operator's preprod deployment file is never read or written here, and a
// provider that needs a key is not handed to the browser.

const DEADLINE = Date.parse("2026-12-13T18:00:00.000Z");

export type AppConfig = {
  env: NodeEnv;
  provider: ChainProvider | null;
  chainWrites: boolean;
  reason: string;
  indexerUrl: string | null;
};

export function loadConfig(): AppConfig {
  const env = loadEnv(["../.env", "../.env.local"]);
  const yaci = env.provider.kind === "yaci" ? env.provider : null;
  const loopback = yaci ? isLoopback(yaci.url) : false;
  let provider: ChainProvider | null = null;
  let chainWrites = false;
  let reason = "Chain writes need a local devnet (INDEXER_URL on this machine).";
  if (yaci && loopback && Date.now() < DEADLINE) {
    provider = createProvider(env.provider);
    chainWrites = true;
    reason = "Local devnet. Preprod stays closed until 13 Dec 18:00 UTC.";
  } else if (yaci && loopback) {
    provider = createProvider(env.provider);
    chainWrites = true;
    reason = "Local devnet.";
  } else if (!yaci && Date.now() < DEADLINE) {
    reason = "Preprod stays closed until 13 Dec 18:00 UTC. Chain writes need a local devnet.";
  } else if (yaci && !loopback) {
    reason = "INDEXER_URL is not on this machine. Chain writes stay off.";
  }
  return { env, provider, chainWrites, reason, indexerUrl: yaci && loopback ? yaci.url : null };
}

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export const PRODUCT = "devex-hackathon";
