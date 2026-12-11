import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { defineConfig, loadEnv, type Plugin } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The console is static except for two local files the operator's own machine
// serves it: the deployment record (public chain data, committed) and the
// refills waiting for a co-sign (written by the agent's CLI). Nothing here
// holds a key or sits between the agents and the chain.

const root = resolve(__dirname, "..");

// The one network the page shows, the deployment record it reads and the
// Koios relay it talks to; each Koios address is fixed per network.
const KOIOS = { preprod: "https://preprod.koios.rest", preview: "https://preview.koios.rest", mainnet: "https://api.koios.rest" };
type Network = keyof typeof KOIOS;

function networkOf(value: string | undefined): Network {
  const name = (value ?? "preprod").trim();
  if (!(name in KOIOS)) throw new Error(`CARDANO_NETWORK must be one of ${Object.keys(KOIOS).join(", ")}, not "${name}"`);
  return name as Network;
}

// Request headers the relay passes to Koios: no cookie, origin, referer or
// Authorization of the local page leaves the machine. Koios gets an
// Authorization header only from the configured KOIOS_API_KEY.
const KOIOS_REQUEST_HEADERS = new Set(["accept", "accept-encoding", "content-length", "content-type", "host"]);

function localFiles(network: Network): Plugin {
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
const PROVIDER_KEYS = ["DEMETER_API_KEY", "BLOCKFROST_PROJECT_ID", "BLOCKFROST_URL", "BLOCKFROST_NETWORK", "KOIOS_API_KEY"] as const;

// Provider keys kept outside every working copy, the file the CLI also reads
// (off-chain/src/node.ts).
function providerFile(): Record<string, string> {
  const path = process.env.DEVEX_PROVIDER_ENV || join(homedir(), ".config", "devex-hackathon", "provider.env");
  if (!existsSync(path)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) values[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

export default defineConfig(({ command, mode }) => {
  // loadEnv reads .env, .env.local and the mode files under the process
  // environment, which wins: the same order for the page and the relay.
  // The project's files win for a key they give a value; an empty one does not
  // hide the provider file's.
  const project = Object.fromEntries(Object.entries(loadEnv(mode, root, "")).filter(([, v]) => v !== ""));
  const env: Record<string, string> = { ...providerFile(), ...project };
  const network = networkOf(env.CARDANO_NETWORK);
  const koiosKey = (env.KOIOS_API_KEY ?? "").trim();
  const keys = command === "serve" ? Object.fromEntries(PROVIDER_KEYS.map((k) => [k, (env[k] ?? "").trim()])) : {};
  return {
    envDir: root,
    // No variable reaches the page by prefix; the network and keys go through define.
    envPrefix: ["AGENT_CONSOLE_UNUSED_"],
    define: { __PROVIDER_KEYS__: JSON.stringify(keys), __NETWORK__: JSON.stringify(network) },
    plugins: [nodePolyfills({
        include: ["buffer", "crypto", "stream", "util", "events", "process"],
        // With globals on, the plugin rewrites imports in the linked ../off-chain
        // package's files to its shims, which then resolve from
        // off-chain/node_modules where the plugin is not installed and the build
        // fails. src/globals.ts sets the globals instead.
        globals: { Buffer: false, global: false, process: false },
      }), localFiles(network)],
    server: {
      port: Number(process.env.FRONTEND_PORT ?? 5173),
      host: "127.0.0.1",
      // Koios answers without an Access-Control-Allow-Origin header, so a page
      // cannot read it directly; the dev server relays it under /koios.
      proxy: {
        "/koios": {
          target: KOIOS[network],
          changeOrigin: true,
          rewrite: (path: string) => path.replace(/^\/koios/, ""),
          configure: (proxy) => {
            proxy.on("proxyReq", (req) => {
              for (const name of req.getHeaderNames()) if (!KOIOS_REQUEST_HEADERS.has(name)) req.removeHeader(name);
              if (koiosKey) req.setHeader("authorization", `Bearer ${koiosKey}`);
            });
            proxy.on("proxyRes", (res) => {
              delete res.headers["set-cookie"];
            });
          },
        },
      },
    },
    build: { target: "es2022" },
    optimizeDeps: { esbuildOptions: { target: "es2022" } },
  };
});
