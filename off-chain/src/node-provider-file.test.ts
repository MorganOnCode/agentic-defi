import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createProvider, describeConnection, loadEnv } from "./node.js";
import { mergeEnvSources, readEnvFile, viteEnvSources } from "./provider-env.js";
import { blockfrostAt } from "./providers.js";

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

describe("the Blockfrost key stays with its own endpoint", () => {
  it("is not sent to a URL the project sets without its own key", () => {
    for (const k of keys) delete process.env[k];
    process.env.CARDANO_NETWORK = "preprod";
    const dir = mkdtempSync(join(tmpdir(), "provider-env-"));
    dirs.push(dir);
    writeFileSync(join(dir, ".env.local"), "BLOCKFROST_URL=https://other-host.example\n");
    writeFileSync(join(dir, "provider.env"), `BLOCKFROST_PROJECT_ID=${KEY}\nBLOCKFROST_URL=${URL}\n`, { mode: 0o600 });
    const env = loadEnv([join(dir, ".env.local"), join(dir, "provider.env")]);
    expect(env.provider).toEqual({ kind: "koios", network: "preprod", token: undefined });
  });

  it("is not sent to a URL the console's project files set without its own key", () => {
    for (const k of keys) delete process.env[k];
    const dir = mkdtempSync(join(tmpdir(), "provider-env-"));
    dirs.push(dir);
    writeFileSync(join(dir, ".env"), `BLOCKFROST_PROJECT_ID=${KEY}\n`);
    writeFileSync(join(dir, ".env.development.local"), "BLOCKFROST_URL=https://other-host.example\n");
    writeFileSync(join(dir, "provider.env"), `BLOCKFROST_PROJECT_ID=${KEY}\nBLOCKFROST_URL=${URL}\n`, { mode: 0o600 });
    const env = mergeEnvSources([...viteEnvSources(dir, "development"), readEnvFile(join(dir, "provider.env"))]);
    expect(env.BLOCKFROST_URL).toBe("https://other-host.example");
    expect(env.BLOCKFROST_PROJECT_ID).toBe("");
  });

  it("refuses a base URL that is not absolute https", () => {
    expect(() => blockfrostAt("blockfrost-preprod.example-port.demeter.run", KEY)).toThrow("https://");
    expect(() => blockfrostAt("http://blockfrost-preprod.example-port.demeter.run", KEY)).toThrow("https://");
  });

  it("does not follow a redirect to another origin with the key", async () => {
    const servers: Server[] = [];
    const listen = (handler: Parameters<typeof createServer>[1]) =>
      new Promise<string>((done) => {
        const server = createServer(handler!).listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
        servers.push(server);
      });
    const received: IncomingHttpHeaders[] = [];
    const elsewhere = await listen((req, res) => {
      received.push(req.headers);
      res.end(JSON.stringify({ slot: 1, time: 1 }));
    });
    const origin = await listen((_req, res) => {
      res.writeHead(302, { location: `${elsewhere}/blocks/latest` }).end();
    });
    try {
      const provider = blockfrostAt(URL, KEY);
      // The local stand-in serves plain HTTP; the address check ran above.
      (provider as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = origin;
      await expect(provider.get("blocks/latest")).rejects.toBeDefined();
      expect(received).toEqual([]);
    } finally {
      for (const s of servers) s.close();
    }
  });
});

describe("a run pinned to one Blockfrost endpoint", () => {
  it("refuses another endpoint, though both read alike by name", () => {
    const first = describeConnection(withProviderFile([`BLOCKFROST_PROJECT_ID=${KEY}`, `BLOCKFROST_URL=${URL}`]));
    // A later process of the same run: a fresh environment holding only the pin.
    for (const k of keys) delete process.env[k];
    process.env.CARDANO_NETWORK = "preprod";
    process.env.CARDANO_INIT_EXPECT_CONNECTION = first;
    const dir = mkdtempSync(join(tmpdir(), "provider-env-"));
    dirs.push(dir);
    writeFileSync(join(dir, "provider.env"), `BLOCKFROST_PROJECT_ID=${KEY}\nBLOCKFROST_URL=https://another-port.example\n`, { mode: 0o600 });
    expect(() => loadEnv([join(dir, "provider.env")])).toThrow("stopping");
    expect(first).not.toContain(URL);
    expect(first).not.toContain(KEY);
  });

  it("refuses a provider file whose URL is not https before anything uses it", () => {
    expect(() => withProviderFile([`BLOCKFROST_PROJECT_ID=${KEY}`, "BLOCKFROST_URL=http://blockfrost-preprod.example-port.demeter.run"])).toThrow("https://");
  });
});
