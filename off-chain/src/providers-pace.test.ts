import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { blockfrostAt, requestRate } from "./providers.js";

// The captain's Demeter key allows 5 requests a second, shared by the console,
// the owner signer, the agent, the seller and other work on the same key: each
// process stays under its share, and a 429 waits and is sent again instead of
// failing the read.

const KEY = "dmtrKeyForTests";
// /blocks/latest as a Blockfrost preprod endpoint answers it (fields trimmed).
const latest = { time: 1796970000, height: 3980000, hash: "5f2a", slot: 109928400, epoch: 254, epoch_slot: 104400 };

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  return new Promise((done) => {
    const server = createServer(handler).listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    servers.push(server);
  });
}

// blockfrostAt accepts only https; the local stand-in serves plain HTTP, so
// the provider is pointed at it after the address check.
function providerAt(endpoint: string, origin: string, perSecond: number) {
  const provider = blockfrostAt(endpoint, KEY, perSecond);
  (provider as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = origin;
  return provider;
}

describe("requests to a shared Blockfrost key", () => {
  it("keeps one process's requests to its rate across every provider it makes for that endpoint", async () => {
    const arrivals: number[] = [];
    const origin = await serve((_req, res) => {
      arrivals.push(Date.now());
      res.end(JSON.stringify(latest));
    });
    const endpoint = "https://pace-test.example-port.dmtr.host";
    const a = providerAt(endpoint, origin, 4);
    const b = providerAt(endpoint, origin, 4);
    // Eight reads at once, half through each provider, as parallel panels do.
    const reads = await Promise.all([...Array(8)].map((_, i) => (i % 2 ? a : b).get("blocks/latest")));
    expect(reads).toEqual(Array(8).fill(latest));
    expect(arrivals).toHaveLength(8);
    // No one-second window holds more than four of them.
    for (const t of arrivals) expect(arrivals.filter((u) => u >= t && u < t + 1000).length).toBeLessThanOrEqual(4);
  });

  it("waits until a dated Retry-After before sending anything again, then sends the read again", async () => {
    const arrivals: number[] = [];
    let releaseAt = 0;
    const origin = await serve((_req, res) => {
      arrivals.push(Date.now());
      if (arrivals.length === 1) {
        // An HTTP-date two seconds ahead (whole seconds, as the header carries).
        releaseAt = (Math.floor(Date.now() / 1000) + 3) * 1000;
        return res
          .writeHead(429, { "retry-after": new Date(releaseAt).toUTCString(), "content-type": "application/json" })
          .end('{"status_code":429,"error":"Project Over Limit"}');
      }
      res.end(JSON.stringify(latest));
    });
    const provider = providerAt("https://retry-test.example-port.dmtr.host", origin, 5);
    // A second read queued behind the refused one waits for the same deadline.
    const [first, second] = await Promise.all([provider.get("blocks/latest"), provider.get("blocks/latest")]);
    expect([first, second]).toEqual([latest, latest]);
    expect(arrivals).toHaveLength(3);
    for (const t of arrivals.slice(1)) expect(t).toBeGreaterThanOrEqual(releaseAt);
  }, 15_000);

  it("does not send a refused transaction submit again", async () => {
    let posts = 0;
    const origin = await serve((req, res) => {
      if (req.method === "POST") posts += 1;
      res.writeHead(429, { "retry-after": "1", "content-type": "application/json" }).end('{"status_code":429,"error":"Project Over Limit"}');
    });
    const provider = providerAt("https://submit-test.example-port.dmtr.host", origin, 5);
    await expect(provider.submitTx("84a400818258200000000000000000000000000000000000000000000000000000000000000000000181a2")).rejects.toBeDefined();
    expect(posts).toBe(1);
  });

  it("refuses a rate that is not above 0 and at most the key's 5", () => {
    for (const bad of ["-1", "0", "Infinity", "6", "fast"]) expect(() => requestRate(bad, 1)).toThrow("BLOCKFROST_MAX_RPS");
    expect(requestRate("", 1)).toBe(1);
    expect(requestRate("2.5", 1)).toBe(2.5);
  });
});
