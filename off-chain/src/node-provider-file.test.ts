import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createProvider, describeConnection, loadEnv } from "./node.js";

// Provider keys can sit in a file outside the working copy. With
// BLOCKFROST_URL set, the CLI reads a Blockfrost-compatible API at that base
// URL (a Demeter port) and sends the key in the dmtr-api-key header; a URL
// configured for another network is skipped for keyless Koios. The file here
// is a stand-in with a made-up key; only the HTTP transport is replaced.

const keys = ["CARDANO_NETWORK", "INDEXER_URL", "DEMETER_API_KEY", "BLOCKFROST_PROJECT_ID", "BLOCKFROST_URL", "BLOCKFROST_NETWORK", "KOIOS_API_KEY", "CARDANO_INIT_EXPECT_CONNECTION"];
const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
const dirs: string[] = [];
afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const URL = "https://blockfrost-preprod.example-port.demeter.run";
const KEY = "stand-in-key-not-real";

function withProviderFile(lines: string[]) {
  for (const k of keys) delete process.env[k];
  process.env.CARDANO_NETWORK = "preprod";
  const dir = mkdtempSync(join(tmpdir(), "provider-env-"));
  dirs.push(dir);
  const file = join(dir, "provider.env");
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return loadEnv([file]);
}

describe("a provider file with a Blockfrost URL", () => {
  it("reads the chain at that URL and sends the key as dmtr-api-key", async () => {
    const env = withProviderFile([`BLOCKFROST_NETWORK=preprod`, `BLOCKFROST_PROJECT_ID=${KEY}`, `BLOCKFROST_URL=${URL}`]);
    expect(env.provider.kind).toBe("blockfrost-url");
    expect(describeConnection(env)).not.toContain(KEY);
    const provider = createProvider(env.provider);
    let sent: { url?: string; baseURL?: string; headers?: Record<string, unknown> } = {};
    const http = (provider as unknown as { _axiosInstance: { defaults: { adapter: unknown } } })._axiosInstance;
    http.defaults.adapter = async (config: typeof sent) => {
      sent = config;
      return { status: 200, statusText: "200", data: { slot: 1, time: 1 }, headers: {}, config };
    };
    await provider.get("blocks/latest");
    expect(sent.baseURL).toBe(URL);
    expect(JSON.parse(JSON.stringify(sent.headers))["dmtr-api-key"]).toBe(KEY);
    expect(JSON.parse(JSON.stringify(sent.headers))).not.toHaveProperty("project_id");
  });

  it("is not hidden by an empty key left in the project's .env.local from its example", () => {
    for (const k of keys) delete process.env[k];
    process.env.CARDANO_NETWORK = "preprod";
    const dir = mkdtempSync(join(tmpdir(), "provider-env-"));
    dirs.push(dir);
    writeFileSync(join(dir, ".env.local"), "DEMETER_API_KEY=\nBLOCKFROST_PROJECT_ID=\nKOIOS_API_KEY=\n");
    writeFileSync(join(dir, "provider.env"), `BLOCKFROST_PROJECT_ID=${KEY}\nBLOCKFROST_URL=${URL}\n`, { mode: 0o600 });
    const env = loadEnv([join(dir, ".env.local"), join(dir, "provider.env")]);
    expect(env.provider).toEqual({ kind: "blockfrost-url", url: URL, key: KEY });
  });

  it("uses keyless Koios when the URL is for another network", () => {
    const env = withProviderFile([`BLOCKFROST_NETWORK=preview`, `BLOCKFROST_PROJECT_ID=${KEY}`, `BLOCKFROST_URL=${URL}`]);
    expect(env.provider).toEqual({ kind: "koios", network: "preprod", token: undefined });
  });
});
