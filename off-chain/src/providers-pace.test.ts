import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { TxPlanError } from "@meshsdk/transaction";

import { createProvider } from "./node.js";
import { blockfrostAt, demeterUrl, failureText, pacedBlockfrost, requestRate, unknownSubmitHash } from "./providers.js";

// A Demeter key allows 5 requests a second, shared by the console, the agent,
// the seller, owner commands and other work on the same key: each process
// stays under its share, and a 429 waits and is sent again instead of failing
// the read, whether the key comes as a BLOCKFROST_URL or as DEMETER_API_KEY.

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
  return pointedAt(blockfrostAt(endpoint, KEY, perSecond), origin);
}

function pointedAt<T>(provider: T, origin: string): T {
  (provider as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = origin;
  return provider;
}

// Blockfrost's answer when a project is over its rate.
const overLimit = '{"status_code":429,"error":"Project Over Limit","message":"Usage is over limit."}';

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

  it("waits out a numeric Retry-After on Demeter by key, as through a URL", async () => {
    const arrivals: number[] = [];
    const origin = await serve((_req, res) => {
      arrivals.push(Date.now());
      if (arrivals.length === 1) return res.writeHead(429, { "retry-after": "2", "content-type": "application/json" }).end(overLimit);
      res.end(JSON.stringify(latest));
    });
    // At 5 a second the pacer's gap is 220 ms, so only the Retry-After can explain a 2 s wait.
    const demeter = pointedAt(pacedBlockfrost(demeterUrl("preprod", KEY), 5), origin);
    await expect(demeter.get("blocks/latest")).resolves.toEqual(latest);
    expect(arrivals).toHaveLength(2);
    expect(arrivals[1] - arrivals[0]).toBeGreaterThanOrEqual(2000);
  }, 15_000);

  it("without a Retry-After, waits longer before each try", async () => {
    const arrivals: number[] = [];
    const origin = await serve((_req, res) => {
      arrivals.push(Date.now());
      if (arrivals.length <= 2) return res.writeHead(429, { "content-type": "application/json" }).end(overLimit);
      res.end(JSON.stringify(latest));
    });
    // At 5 a second the pacer's 220 ms gap is shorter than either wait.
    const provider = providerAt("https://growing-wait.example-port.dmtr.host", origin, 5);
    await expect(provider.get("blocks/latest")).resolves.toEqual(latest);
    expect(arrivals).toHaveLength(3);
    // 1 s after the first 429, then 2 s after the second.
    expect(arrivals[1] - arrivals[0]).toBeGreaterThanOrEqual(1000);
    expect(arrivals[1] - arrivals[0]).toBeLessThan(2000);
    expect(arrivals[2] - arrivals[1]).toBeGreaterThanOrEqual(2000);
  }, 15_000);

  it("fails the read with the 429 once six more tries are refused", async () => {
    let seen = 0;
    const origin = await serve((_req, res) => {
      seen += 1;
      res.writeHead(429, { "retry-after": "1", "content-type": "application/json" }).end(overLimit);
    });
    const provider = providerAt("https://always-over.example-port.dmtr.host", origin, 1);
    await expect(provider.get("blocks/latest")).rejects.toThrow(/429/);
    expect(seen).toBe(7);
  }, 20_000);

  it("fails at once on a Retry-After over a minute, and holds no other read for it", async () => {
    let seen = 0;
    const origin = await serve((_req, res) => {
      seen += 1;
      if (seen === 1) return res.writeHead(429, { "retry-after": "3600", "content-type": "application/json" }).end(overLimit);
      res.end(JSON.stringify(latest));
    });
    const provider = providerAt("https://quota-spent.example-port.dmtr.host", origin, 1);
    const started = Date.now();
    await expect(provider.get("blocks/latest")).rejects.toThrow(/429/);
    await expect(provider.get("blocks/latest")).resolves.toEqual(latest);
    expect(seen).toBe(2);
    // The second read waits only the pacer's 1.1 s gap.
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("asks once for an answer other than 429", async () => {
    let seen = 0;
    const origin = await serve((_req, res) => {
      seen += 1;
      res.writeHead(404, { "content-type": "application/json" }).end('{"status_code":404,"error":"Not Found","message":"The requested component has not been found."}');
    });
    const provider = providerAt("https://not-found.example-port.dmtr.host", origin, 1);
    await expect(provider.get("txs/00/cbor")).rejects.toThrow(/404/);
    expect(seen).toBe(1);
  });

  it("keeps a submit unknown when the lookup answers with another transaction", async () => {
    const origin = await serve((req, res) => {
      if (req.method === "POST") return res.writeHead(429, { "retry-after": "1" }).end(overLimit);
      res.end(JSON.stringify({ hash: "f".repeat(64), block_height: 3980001 }));
    });
    const provider = providerAt("https://submit-other.example-port.dmtr.host", origin, 5);
    const failure = await provider.submitTx(TX).then(() => "resolved", (e: unknown) => e);
    expect(unknownSubmitHash(failure)).toBe(TX_HASH);
  }, 15_000);

  it("looks a refused submit up with one request, even when the lookup is refused too", async () => {
    const seen: string[] = [];
    const origin = await serve((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(429, { "retry-after": "1" }).end(overLimit);
    });
    const provider = providerAt("https://submit-lookup-refused.example-port.dmtr.host", origin, 5);
    const failure = await provider.submitTx(TX).then(() => "resolved", (e: unknown) => e);
    expect(unknownSubmitHash(failure)).toBe(TX_HASH);
    expect(seen).toEqual(["POST /tx/submit", `GET /txs/${TX_HASH}`]);
  }, 15_000);

  it("looks a refused submit up even when its Retry-After is over a minute", async () => {
    const seen: string[] = [];
    const origin = await serve((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === "POST") return res.writeHead(429, { "retry-after": "3600" }).end(overLimit);
      res.end(JSON.stringify({ hash: TX_HASH, block_height: 3980001 }));
    });
    const provider = providerAt("https://submit-long-wait.example-port.dmtr.host", origin, 5);
    const started = Date.now();
    await expect(provider.submitTx(TX)).resolves.toBe(TX_HASH);
    expect(seen).toEqual(["POST /tx/submit", `GET /txs/${TX_HASH}`]);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 15_000);

  it("names an unknown submit's hash in the text every caller shows, through Mesh's wrapper or as Mesh's plain text", async () => {
    const origin = await serve((req, res) => {
      if (req.method === "POST") return res.writeHead(429, { "retry-after": "1" }).end(overLimit);
      res.writeHead(404).end('{"status_code":404,"error":"Not Found"}');
    });
    const provider = providerAt("https://submit-wrapped.example-port.dmtr.host", origin, 5);
    // As provider.submitTx throws it to the console's co-sign: Mesh's plain text.
    const raw = await provider.submitTx(TX).then(() => "resolved", (e: unknown) => e);
    expect(typeof raw).toBe("string");
    // As BuiltTx.submit throws it to the CLI, the agent, the MCP server and the console, in the
    // pinned SDK's own words for a rate-limited submit, with the provider's error kept as cause.
    const wrapped = new TxPlanError(
      "SUBMIT_FAILED",
      "the submitter's error is a rate limit or an exhausted quota (HTTP 429); the outcome of the delivery is unknown: the transaction may be on its way; the same submit() sends the same bytes again. Do not build another transaction to retry it: a new build may select other inputs, and both may land.",
      { cause: raw },
    );
    expect(wrapped.message).not.toContain(TX_HASH);
    const receipt = `the provider answered 429 to the submit and could not confirm transaction ${TX_HASH}; its outcome is unknown`;
    expect(failureText(raw)).toBe(receipt);
    expect(failureText(wrapped)).toBe(receipt);

    // How the CLI and the demo agent end on it: a separate process that fails
    // with that wrapped refusal prints the receipt once, no cause, and exits 1.
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { TxPlanError } from "@meshsdk/transaction";
         import { failAndExit } from "./src/node.ts";
         failAndExit(new TxPlanError("SUBMIT_FAILED", process.env.WRAPPER_WORDS, { cause: process.env.PROVIDER_ERROR }));`,
      ],
      { encoding: "utf8", env: { ...process.env, WRAPPER_WORDS: wrapped.message, PROVIDER_ERROR: String(raw) } },
    );
    expect(child.status).toBe(1);
    expect(child.stderr).toBe(`${receipt}\n`);
  }, 30_000);

  it("keeps any other error's own message, BigInt details included", () => {
    // As Mesh reports a funding failure: details with lovelace as BigInt.
    const funding = new TxPlanError("SUBMIT_FAILED", "not enough lovelace in the float", { cause: { needed: 2_000_000n, available: 1_000_000n } });
    expect(failureText(funding)).toBe("not enough lovelace in the float");
    expect(unknownSubmitHash(funding)).toBeNull();
    expect(failureText(new Error("Refusing to co-sign: expired"))).toBe("Refusing to co-sign: expired");
  });

  it("holds other reads only for the usual wait when the one lookup is refused without a Retry-After", async () => {
    const seen: { at: number; what: string }[] = [];
    const origin = await serve((req, res) => {
      seen.push({ at: Date.now(), what: `${req.method} ${req.url}` });
      if (req.method === "POST") return res.writeHead(429, { "retry-after": "1" }).end(overLimit);
      if (req.url?.startsWith("/txs/")) return res.writeHead(429).end(overLimit);
      res.end(JSON.stringify(latest));
    });
    const provider = providerAt("https://lookup-no-header.example-port.dmtr.host", origin, 5);
    const failure = await provider.submitTx(TX).then(() => "resolved", (e: unknown) => e);
    expect(unknownSubmitHash(failure)).toBe(TX_HASH);
    await expect(provider.get("blocks/latest")).resolves.toEqual(latest);
    const [, lookup, next] = seen;
    expect(lookup.what).toBe(`GET /txs/${TX_HASH}`);
    // The first try's 1 s wait, not the 64 s of a sixth.
    expect(next.at - lookup.at).toBeGreaterThanOrEqual(1000);
    expect(next.at - lookup.at).toBeLessThan(3000);
  }, 15_000);

  it("refuses a rate that is not above 0 and at most a Demeter key's 5 a second", () => {
    for (const bad of ["-1", "0", "Infinity", "5.5", "fast"]) expect(() => requestRate(bad, 4)).toThrow("BLOCKFROST_MAX_RPS");
    expect(requestRate("", 4)).toBe(4);
    expect(requestRate("5", 4)).toBe(5);
    expect(requestRate("0.5", 4)).toBe(0.5);
  });

  // The project's ruling for main: with no BLOCKFROST_MAX_RPS a process sends
  // 4 requests a second, under a Demeter key's 5.
  it("sends 4 reads a second from a process that sets no BLOCKFROST_MAX_RPS, by URL or by Demeter key", async () => {
    const saved = process.env.BLOCKFROST_MAX_RPS;
    delete process.env.BLOCKFROST_MAX_RPS;
    try {
      for (const config of [
        { kind: "blockfrost-url" as const, url: "https://default-rate.example-port.dmtr.host", key: KEY },
        { kind: "blockfrost" as const, url: demeterUrl("preprod", "dmtrDefaultRateKey") },
      ]) {
        const arrivals: number[] = [];
        const origin = await serve((_req, res) => {
          arrivals.push(Date.now());
          res.end(JSON.stringify(latest));
        });
        const provider = pointedAt(createProvider(config), origin);
        await Promise.all([...Array(9)].map(() => provider.get("blocks/latest")));
        expect(arrivals).toHaveLength(9);
        for (const t of arrivals) expect(arrivals.filter((u) => u >= t && u < t + 1000).length).toBeLessThanOrEqual(4);
        // Nine reads 275 ms apart take 2.2 s; at one a second they would take 8.8 s.
        expect(arrivals[8] - arrivals[0]).toBeGreaterThanOrEqual(2000);
        expect(arrivals[8] - arrivals[0]).toBeLessThan(3000);
      }
    } finally {
      if (saved !== undefined) process.env.BLOCKFROST_MAX_RPS = saved;
    }
  }, 15_000);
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

describe("clients sharing one key at one request a second or less each", () => {
  it("never puts more than one request per client, or four in all, into any second", async () => {
    const { Worker } = await import("node:worker_threads");
    const { vi } = await import("vitest");
    const worker = new Worker(ARRIVALS_SERVER, { eval: true });
    try {
      const port: number = await new Promise((r) => worker.once("message", r));
      const origin = `http://127.0.0.1:${port}`;
      // Four processes: each its own copy of the module, so its own schedule,
      // at a hosted demo's rates: page 0.5, agent 1, seller 0.5, owner step 1.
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
