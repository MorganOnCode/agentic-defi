// Where the chain provider's settings come from, for the CLI, the demo
// processes, the MCP server and the console's dev server alike. Node-only.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { parse as parseDotenv } from "dotenv";

/**
 * Provider keys kept outside every working copy (mode 600), read after the
 * project's own files. DEVEX_PROVIDER_ENV moves it.
 */
export function providerEnvFile(): string {
  return process.env.DEVEX_PROVIDER_ENV || join(homedir(), ".config", "devex-hackathon", "provider.env");
}

/** The settings in an env file, or none when it does not exist. */
export function readEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? parseDotenv(readFileSync(path)) : {};
}

// A Blockfrost key belongs to the endpoint saved beside it, so these three
// always come from the same source.
const BLOCKFROST_ENDPOINT = ["BLOCKFROST_URL", "BLOCKFROST_PROJECT_ID", "BLOCKFROST_NETWORK"];

/**
 * Settings from several sources, the first winning. A key takes the first
 * value that is not empty, so an empty line copied from an example file hides
 * nothing. The Blockfrost URL, key and network come together from the first
 * source that sets any of them: a project that sets only its own URL never
 * sends a key saved for another endpoint there.
 */
export function mergeEnvSources(sources: Record<string, string | undefined>[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of sources) {
    for (const [k, v] of Object.entries(source)) {
      if (v === undefined || BLOCKFROST_ENDPOINT.includes(k)) continue;
      if ((merged[k] ?? "") === "") merged[k] = v;
    }
  }
  const endpoint = sources.find((s) => BLOCKFROST_ENDPOINT.some((k) => (s[k] ?? "").trim() !== ""));
  for (const k of BLOCKFROST_ENDPOINT) merged[k] = endpoint?.[k] ?? "";
  return merged;
}
