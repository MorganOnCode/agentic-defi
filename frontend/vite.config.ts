import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { defineConfig, loadEnv, type Plugin } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

import { registrationRequest } from "./src/midnight";

// The console is static except for two local files the operator's own machine
// serves it: the deployment record (public chain data, committed) and the
// refills waiting for a co-sign (written by the agent's CLI). Nothing here
// holds a key or sits between the agents and the chain.

const root = resolve(__dirname, "..");
const network = (process.env.CARDANO_NETWORK ?? readEnvNetwork() ?? "preprod").trim();

function readEnvNetwork(): string | undefined {
  const path = resolve(root, ".env");
  if (!existsSync(path)) return undefined;
  return /^CARDANO_NETWORK=(.*)$/m.exec(readFileSync(path, "utf-8"))?.[1];
}

function localFiles(): Plugin {
  // The CLI queues refills per deployment; ids are transaction hashes only.
  const pendingDir = resolve(root, "off-chain", "pending", network);
  const pendingId = /^[0-9a-f]{64}$/;
  return {
    name: "agent-console-local-files",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const json = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(body));
        };
        if (req.url === "/api/deployment") {
          const path = resolve(root, "deployments", `${network}.json`);
          if (!existsSync(path)) return json(404, { error: `no deployments/${network}.json` });
          res.setHeader("content-type", "application/json");
          return res.end(readFileSync(path));
        }
        if (req.url === "/api/pending" && req.method === "GET") {
          if (!existsSync(pendingDir)) return json(200, []);
          const items = readdirSync(pendingDir)
            .filter((f) => f.endsWith(".json") && pendingId.test(f.slice(0, -5)))
            .map((f) => {
              // Each request is read on its own: a malformed file is listed as
              // such, so one bad entry cannot hide the others or the console.
              const file = f.slice(0, -5);
              try {
                return { file, request: JSON.parse(readFileSync(resolve(pendingDir, f), "utf-8")) };
              } catch (err) {
                return { file, error: (err as Error).message };
              }
            });
          return json(200, items);
        }
        const done = /^\/api\/pending\/([0-9a-f]{64})$/.exec(req.url ?? "");
        if (done && req.method === "DELETE") {
          rmSync(resolve(pendingDir, `${done[1]}.json`), { force: true });
          return json(200, { removed: done[1] });
        }
        next();
      });
    },
  };
}

// Provider keys reach only the console the local dev server serves (`just
// frontend`): they are named one by one, never by prefix, and a production
// build embeds none of them. A built bundle has no relay for Koios (see
// server.proxy below), so it reaches the chain only where a relay serves it.
const PROVIDER_KEYS = ["DEMETER_API_KEY", "BLOCKFROST_PROJECT_ID", "KOIOS_API_KEY"] as const;

// Midnight's preprod indexer (the console's "Midnight registration" row).
// Its address and key stay in the dev server, which builds the one query
// itself from a preprod reward address and nothing else, answers only this
// machine, and bounds the wait and the reply. With no address set it answers
// 503, and the row says "unavailable", never "not registered".
const INDEXER_TIMEOUT_MS = 10_000;
const INDEXER_REPLY_BYTES = 64 * 1024;

function midnightIndexer(url: string, key: string): Plugin {
  return {
    name: "agent-console-midnight-indexer",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const at = new URL(req.url ?? "/", "http://127.0.0.1");
        if (at.pathname !== "/midnight-indexer") return next();
        const reply = (status: number, body: string) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(body);
        };
        const fail = (status: number, error: string) => reply(status, JSON.stringify({ error }));
        const remote = req.socket.remoteAddress ?? "";
        if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) return fail(403, "the indexer relay answers this machine only");
        if (req.method !== "GET") return fail(405, "GET only");
        let body: string;
        try {
          body = registrationRequest(at.searchParams.get("reward") ?? "");
        } catch {
          return fail(400, "the relay takes one preprod reward address");
        }
        if (!url) return fail(503, "no Midnight preprod indexer is set up (MIDNIGHT_INDEXER_URL in .env.local)");
        try {
          const upstream = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", ...(key ? { project_id: key } : {}) },
            body,
            signal: AbortSignal.timeout(INDEXER_TIMEOUT_MS),
          });
          const text = await upstream.text();
          if (text.length > INDEXER_REPLY_BYTES) return fail(502, "Midnight's indexer sent more than one status reply holds");
          reply(upstream.status, text);
        } catch (err) {
          fail(502, `Midnight's indexer could not be reached: ${(err as Error).message}`);
        }
      });
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, root, "");
  const keys = command === "serve" ? Object.fromEntries(PROVIDER_KEYS.map((k) => [k, (env[k] ?? "").trim()])) : {};
  return {
    envDir: root,
    envPrefix: ["CARDANO_NETWORK"],
    define: { __PROVIDER_KEYS__: JSON.stringify(keys) },
    plugins: [nodePolyfills({
        include: ["buffer", "crypto", "stream", "util", "events", "process"],
        // With globals on, the plugin rewrites imports in the linked ../off-chain
        // package's files to its shims, which then resolve from
        // off-chain/node_modules where the plugin is not installed and the build
        // fails. src/globals.ts sets the globals instead.
        globals: { Buffer: false, global: false, process: false },
      }), localFiles(), midnightIndexer((env.MIDNIGHT_INDEXER_URL ?? "").trim(), (env.MIDNIGHT_INDEXER_KEY ?? "").trim())],
    server: {
      port: Number(process.env.FRONTEND_PORT ?? 5173),
      host: "127.0.0.1",
      // Koios answers without an Access-Control-Allow-Origin header, so a page
      // cannot read it directly; the dev server relays it under /koios.
      proxy: {
        "/koios": {
          target: `https://${network === "mainnet" ? "api" : network}.koios.rest`,
          changeOrigin: true,
          rewrite: (path: string) => path.replace(/^\/koios/, ""),
        },
      },
    },
    build: { target: "es2022" },
    optimizeDeps: { esbuildOptions: { target: "es2022" } },
  };
});
