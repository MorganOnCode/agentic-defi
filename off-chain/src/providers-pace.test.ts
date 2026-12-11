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
    const a = providerAt(endpoint, origin, 1);
    const b = providerAt(endpoint, origin, 1);
    // Four reads at once, half through each provider, as parallel panels do.
    const reads = await Promise.all([...Array(4)].map((_, i) => (i % 2 ? a : b).get("blocks/latest")));
    expect(reads).toEqual(Array(4).fill(latest));
    expect(arrivals).toHaveLength(4);
    // No one-second window holds two of them.
    for (const t of arrivals) expect(arrivals.filter((u) => u >= t && u < t + 1000).length).toBe(1);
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
    const provider = providerAt("https://retry-test.example-port.dmtr.host", origin, 1);
    // A second read queued behind the refused one waits for the same deadline.
    const [first, second] = await Promise.all([provider.get("blocks/latest"), provider.get("blocks/latest")]);
    expect([first, second]).toEqual([latest, latest]);
    expect(arrivals).toHaveLength(3);
    for (const t of arrivals.slice(1)) expect(t).toBeGreaterThanOrEqual(releaseAt);
  }, 15_000);

  // A minimal transaction (one input, no outputs, no witnesses); its hash as
  // Mesh's resolveTxHash gives it.
  const TX = "84a30081825820d933bf197e446b8d0cf5415ff6a1866132d5b0a552778dbbad253337ed2d3f8d0001800200a0f5f6";
  const TX_HASH = "07586d6d5c0081fcb266d93dbea82ca7f4bc9012e349988b39288ee3f8052333";

  it("does not send a submit answered 429 again, and counts it done once its hash is on chain", async () => {
    const seen: string[] = [];
    const origin = await serve((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === "POST") return res.writeHead(429, { "retry-after": "1" }).end('{"status_code":429,"error":"Project Over Limit"}');
      res.end(JSON.stringify({ hash: TX_HASH, block_height: 3980001 }));
    });
    const provider = providerAt("https://submit-found.example-port.dmtr.host", origin, 1);
    await expect(provider.submitTx(TX)).resolves.toBe(TX_HASH);
    expect(seen).toEqual(["POST /tx/submit", `GET /txs/${TX_HASH}`]);
  }, 15_000);

  it("reports a submit answered 429 as unknown, naming its hash, when the chain does not show it", async () => {
    let posts = 0;
    const origin = await serve((req, res) => {
      if (req.method === "POST") {
        posts += 1;
        return res.writeHead(429, { "retry-after": "1" }).end('{"status_code":429,"error":"Project Over Limit"}');
      }
      res.writeHead(404).end('{"status_code":404,"error":"Not Found"}');
    });
    const provider = providerAt("https://submit-unknown.example-port.dmtr.host", origin, 1);
    const failure = await provider.submitTx(TX).then(
      () => "resolved",
      (e: unknown) => String(e),
    );
    expect(failure).toContain('"outcome":"unknown"');
    expect(failure).toContain(TX_HASH);
    expect(posts).toBe(1);
  }, 15_000);

  it("refuses a rate that is not above 0 and at most 1 a second", () => {
    for (const bad of ["-1", "0", "Infinity", "1.5", "fast"]) expect(() => requestRate(bad, 1)).toThrow("BLOCKFROST_MAX_RPS");
    expect(requestRate("", 1)).toBe(1);
    expect(requestRate("0.5", 1)).toBe(0.5);
  });
});

// The stand-in runs on its own thread, so a stalled test loop does not delay
// when it records arrivals.
const ARRIVALS_SERVER = `
const { createServer } = require("node:http");
const { parentPort } = require("node:worker_threads");
const arrivals = [];
let limited = false;
const server = createServer((req, res) => {
  if (req.url === "/arrivals") return res.end(JSON.stringify(arrivals));
  arrivals.push({ at: Date.now(), client: new URL(req.url, "http://x").searchParams.get("c") });
  if (!limited && arrivals.length === 3) {
    limited = true;
    return res.writeHead(429, { "retry-after": "1" }).end('{"status_code":429,"error":"Project Over Limit"}');
  }
  res.end(JSON.stringify({ time: 1796970000, height: 3980000, slot: 109928400 }));
}).listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
`;

describe("the hosted demo's clients sharing one key", () => {
  it("never puts more than one request per client, or four in all, into any second", async () => {
    const { Worker } = await import("node:worker_threads");
    const { vi } = await import("vitest");
    const worker = new Worker(ARRIVALS_SERVER, { eval: true });
    try {
      const port: number = await new Promise((r) => worker.once("message", r));
      const origin = `http://127.0.0.1:${port}`;
      // Four processes: each its own copy of the module, so its own schedule,
      // at the rates the demo runs them: page 0.5, agent 1, seller 0.5, owner step 1.
      const rates = [0.5, 1, 0.5, 1];
      const clients = [];
      for (const rate of rates) {
        vi.resetModules();
        const { blockfrostAt: fresh } = await import("./providers.js");
        const p = fresh("https://demo-key.example-port.dmtr.host", KEY, rate);
        (p as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = origin;
        clients.push(p);
      }
      // All start at once with three reads each, as a page and services do at startup.
      const reads = clients.flatMap((p, c) => [0, 1, 2].map(() => p.get(`blocks/latest?c=${c}`)));
      // Then the loop stalls for 1.5 s, as a suspended tab or a busy process would.
      await new Promise((r) => setTimeout(r, 300));
      const stallUntil = Date.now() + 1500;
      while (Date.now() < stallUntil);
      await Promise.all(reads);
      const arrivals: { at: number; client: string }[] = await (await fetch(`${origin}/arrivals`)).json();
      expect(arrivals.length).toBe(13); // twelve reads and the one refused by the 429
      for (const { at } of arrivals) {
        const inSecond = arrivals.filter((a) => a.at >= at && a.at < at + 1000);
        expect(inSecond.length).toBeLessThanOrEqual(4);
        for (const c of ["0", "1", "2", "3"]) expect(inSecond.filter((a) => a.client === c).length).toBeLessThanOrEqual(1);
      }
    } finally {
      await worker.terminate();
    }
  }, 30_000);
});
