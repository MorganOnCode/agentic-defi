import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { queueRow } from "agentic-defi-off-chain";
import { fundOnDevnet, resolveNetwork, type ChainProvider } from "agentic-defi-off-chain/node";

import { lovelaceToAda, previewLossLimit } from "./shared/loss.js";
import { PRICE_USD_PER_AGENT } from "./shared/price.js";
import { loadConfig, PRODUCT, tokenHash, type AppConfig } from "./config.js";
import {
  accountByAddress,
  accountById,
  accountIdForSession,
  agentById,
  agentByTokenHash,
  approvalById,
  deleteSession,
  insertAccount,
  insertActivity,
  insertAgent,
  insertApproval,
  listActivity,
  listAgents,
  listApprovals,
  openDb,
  putNonce,
  putSession,
  readChain,
  readProtocol,
  setAgentToken,
  setApprovalStatus,
  setEmail,
  takeNonce,
  writeChain,
  writeProtocol,
  type Account,
  type ChainRecord,
} from "./db.js";
import { paymentAddress, paymentKeyHash, verifySignData } from "./verify.js";

const here = dirname(fileURLToPath(import.meta.url));
const clientDir = join(here, "client");
const SESSION_MS = 12 * 60 * 60 * 1000;
const NONCE_MS = 10 * 60 * 1000;
const HEX64 = /^[0-9a-f]{64}$/;
const KEY_HASH = /^[0-9a-f]{56}$/;
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Ctx = { config: AppConfig; db: ReturnType<typeof openDb> };

export function start(opts: { port: number; dbPath: string; config?: AppConfig; serveClient?: boolean }): Promise<{ url: string; close: () => Promise<void> }> {
  const ctx: Ctx = { config: opts.config ?? loadConfig(), db: openDb(opts.dbPath) };
  const server = createServer((req, res) => {
    handle(ctx, req, res, opts.serveClient !== false).catch((err) => {
      const message = err instanceof Error ? err.message : "Request failed";
      send(res, 500, { error: message });
    });
  });
  return new Promise((resolve) => {
    server.listen(opts.port, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : opts.port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
  });
}

async function handle(ctx: Ctx, req: IncomingMessage, res: ServerResponse, serveClient: boolean): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  const path = url.pathname;
  if (path.startsWith("/api/")) {
    await api(ctx, req, res, path, url);
    return;
  }
  if (!serveClient) {
    send(res, 404, { error: "Not found" });
    return;
  }
  const file = path === "/" ? "index.html" : path.slice(1);
  const full = join(clientDir, file);
  if (existsSync(full) && full.startsWith(clientDir)) {
    const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
    res.writeHead(200, { "content-type": types[extname(full)] ?? "application/octet-stream" });
    res.end(readFileSync(full));
    return;
  }
  if (existsSync(join(clientDir, "index.html"))) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(readFileSync(join(clientDir, "index.html")));
    return;
  }
  send(res, 404, { error: "The client is not built yet" });
}

async function api(ctx: Ctx, req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<void> {
  if (req.method === "GET" && path === "/api/health") return send(res, 200, { ok: true, product: PRODUCT });
  if (req.method === "GET" && path === "/api/config") return send(res, 200, publicConfig(ctx, url));
  if (req.method === "GET" && path === "/api/loss-limit") return loss(res, url);
  if (req.method === "POST" && path === "/api/session/nonce") return nonce(ctx, req, res);
  if (req.method === "POST" && path === "/api/session") return session(ctx, req, res);
  if (req.method === "GET" && path === "/api/session") return send(res, 200, { account: currentAccount(ctx, req) });
  if (req.method === "DELETE" && path === "/api/session") return signOut(ctx, req, res);
  if (req.method === "POST" && path === "/api/approvals") return postApproval(ctx, req, res);
  if (req.method === "GET" && path === "/api/agent/deployment") return agentDeployment(ctx, req, res);

  const account = currentAccount(ctx, req);
  if (!account) return send(res, 401, { error: "Sign in with your wallet" });
  if (req.method === "GET" && path === "/api/me") return send(res, 200, publicAccount(account));
  if (req.method === "PATCH" && path === "/api/me") return patchMe(ctx, req, res, account);
  if (req.method === "GET" && path === "/api/overview") return overview(ctx, res, account);
  if (req.method === "GET" && path === "/api/agents") return send(res, 200, { agents: listAgents(ctx.db, account.id).map(publicAgent) });
  if (req.method === "POST" && path === "/api/agents") return addAgent(ctx, req, res, account, url);
  if (req.method === "GET" && path === "/api/approvals") return send(res, 200, { approvals: listApprovals(ctx.db, account.id).map(publicApproval) });
  if (req.method === "GET" && path === "/api/activity") return send(res, 200, { activity: listActivity(ctx.db, account.id) });

  const agentConnect = /^\/api\/agents\/([^/]+)\/connect$/.exec(path);
  if (req.method === "POST" && agentConnect) return rotateToken(ctx, req, res, account, agentConnect[1]!, url);
  const decline = /^\/api\/approvals\/([^/]+)\/decline$/.exec(path);
  if (req.method === "POST" && decline) return declineApproval(ctx, res, account, decline[1]!);
  const submitted = /^\/api\/approvals\/([^/]+)\/submitted$/.exec(path);
  if (req.method === "POST" && submitted) return markSubmitted(ctx, req, res, account, submitted[1]!);
  if (req.method === "POST" && path === "/api/chain/protocol") return recordProtocol(ctx, req, res, account);
  if (req.method === "POST" && path === "/api/chain/fleet") return recordFleet(ctx, req, res, account);
  if (req.method === "POST" && path === "/api/chain/vault") return recordVault(ctx, req, res, account);
  if (req.method === "POST" && path === "/api/chain/closed") return recordClosed(ctx, req, res, account);
  if (req.method === "POST" && path === "/api/chain/note") return recordNote(ctx, req, res, account);
  if (req.method === "POST" && path === "/api/devnet/fund") return fundSession(ctx, res, account);
  send(res, 404, { error: "Not found" });
}

function publicConfig(ctx: Ctx, url: URL) {
  return {
    product: PRODUCT,
    network: ctx.config.chainWrites ? "devnet" : ctx.config.env.network,
    networkId: ctx.config.env.networkId,
    chainWrites: ctx.config.chainWrites,
    reason: ctx.config.reason,
    indexerUrl: ctx.config.indexerUrl,
    priceUsdPerAgent: PRICE_USD_PER_AGENT,
    origin: originOf(url),
  };
}

function loss(res: ServerResponse, url: URL): void {
  try {
    const now = Number(url.searchParams.get("now"));
    const lovelace = previewLossLimit({
      maxSpendAda: Number(url.searchParams.get("maxSpendAda")),
      periodHours: Number(url.searchParams.get("periodHours")),
      expiryDays: Number(url.searchParams.get("expiryDays")),
      floatAda: Number(url.searchParams.get("floatAda")),
      now,
    });
    send(res, 200, { lovelace: lovelace.toString(), ada: lovelaceToAda(lovelace) });
  } catch (err) {
    send(res, 400, { error: err instanceof Error ? err.message : "Bad loss-limit query" });
  }
}

async function nonce(ctx: Ctx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  if (hasSecretField(body)) return send(res, 400, { error: "The server does not take a key" });
  const raw = stringField(body, "address");
  if (!raw) return send(res, 400, { error: "address is required" });
  let address: string;
  try {
    address = paymentAddress(raw);
    paymentKeyHash(address);
  } catch {
    return send(res, 400, { error: "That is not a payment address" });
  }
  const id = randomBytes(16).toString("hex");
  putNonce(ctx.db, id, address, Date.now() + NONCE_MS);
  send(res, 200, { nonce: id, message: signMessage(id) });
}

async function session(ctx: Ctx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  if (hasSecretField(body)) return send(res, 400, { error: "The server does not take a key" });
  const raw = stringField(body, "address");
  const nonce = stringField(body, "nonce");
  const signature = stringField(body, "signature");
  const key = stringField(body, "key");
  if (!raw || !nonce || !signature || !key) return send(res, 400, { error: "address, nonce, signature and key are required" });
  let address: string;
  try {
    address = paymentAddress(raw);
  } catch {
    return send(res, 400, { error: "That is not a payment address" });
  }
  const stored = takeNonce(ctx.db, nonce);
  if (!stored || stored.address !== address || stored.expiresAt <= Date.now()) return send(res, 401, { error: "That sign-in challenge has expired" });
  const payload = Buffer.from(signMessage(nonce), "utf8").toString("hex");
  if (!(await verifySignData(address, payload, { signature, key }))) return send(res, 401, { error: "The wallet signature does not match this address" });
  let account = accountByAddress(ctx.db, address);
  if (!account) {
    account = { id: randomBytes(16).toString("hex"), address, paymentKeyHash: paymentKeyHash(address), email: null };
    insertAccount(ctx.db, account);
  }
  const token = randomBytes(32).toString("hex");
  putSession(ctx.db, token, account.id, Date.now() + SESSION_MS);
  res.setHeader("set-cookie", `session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}`);
  send(res, 200, publicAccount(account));
}

function signOut(ctx: Ctx, req: IncomingMessage, res: ServerResponse): void {
  const token = cookie(req, "session");
  if (token) deleteSession(ctx.db, token);
  res.setHeader("set-cookie", "session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
  send(res, 200, { ok: true });
}

async function patchMe(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account): Promise<void> {
  const body = await readBody(req);
  if (hasSecretField(body)) return send(res, 400, { error: "The server does not take a key" });
  if (!("email" in body)) return send(res, 400, { error: "email is required" });
  const email = body.email;
  if (email === null || email === "") {
    setEmail(ctx.db, account.id, null);
    return send(res, 200, publicAccount({ ...account, email: null }));
  }
  if (typeof email !== "string" || !EMAIL.test(email) || email.length > 200) return send(res, 400, { error: "That email is not usable" });
  setEmail(ctx.db, account.id, email);
  send(res, 200, publicAccount({ ...account, email }));
}

async function overview(ctx: Ctx, res: ServerResponse, account: Account): Promise<void> {
  const record = readChain(ctx.db, account.id);
  const protocol = readProtocol(ctx.db, networkKey(ctx));
  const open = listApprovals(ctx.db, account.id, "open");
  send(res, 200, {
    account: publicAccount(account),
    chainWrites: ctx.config.chainWrites,
    reason: ctx.config.reason,
    protocol,
    fleet: record.fleet,
    vaults: record.vaults,
    txs: record.txs,
    openApprovals: open.length,
    agents: listAgents(ctx.db, account.id).map(publicAgent),
    networkClock: ctx.config.provider ? await networkClock(ctx) : null,
    ownerLovelace: ctx.config.chainWrites ? await ownerLovelace(ctx, account.address) : null,
  });
}

// The setup checklist asks whether the owner can pay for the launch. A read
// that fails leaves the figure unknown (null), never zero.
async function ownerLovelace(ctx: Ctx, address: string): Promise<string | null> {
  try {
    const utxos = await ctx.config.provider!.fetchAddressUTxOs(address);
    let total = 0n;
    for (const u of utxos) for (const a of u.output.amount) if (a.unit === "lovelace") total += BigInt(a.quantity);
    return total.toString();
  } catch {
    return null;
  }
}

async function addAgent(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account, url: URL): Promise<void> {
  const body = await readBody(req);
  if (hasSecretField(body)) return send(res, 400, { error: "Register the key hash only. The mnemonic stays on the agent's machine." });
  const name = stringField(body, "name");
  const keyHash = stringField(body, "keyHash");
  const floatAddress = stringField(body, "floatAddress");
  if (!name || !AGENT_NAME.test(name)) return send(res, 400, { error: "Name the agent with letters, numbers and hyphens" });
  if (!keyHash || !KEY_HASH.test(keyHash)) return send(res, 400, { error: "keyHash must be the 56-character payment key hash keygen prints" });
  if (!floatAddress || !floatAddress.startsWith("addr")) return send(res, 400, { error: "floatAddress must be the address keygen prints" });
  const token = randomBytes(32).toString("hex");
  const agent = {
    id: randomBytes(16).toString("hex"),
    accountId: account.id,
    name,
    keyHash,
    floatAddress,
    tokenHash: tokenHash(token),
    createdAt: new Date().toISOString(),
  };
  try {
    insertAgent(ctx.db, agent);
  } catch {
    return send(res, 409, { error: `An agent named ${name} is already registered` });
  }
  send(res, 201, { agent: publicAgent(agent), token, mcp: mcpConfig(url, name, token) });
}

function rotateToken(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account, id: string, url: URL): void {
  const agent = agentById(ctx.db, id);
  if (!agent || agent.accountId !== account.id) return send(res, 404, { error: "No such agent" });
  if (req.method !== "POST") return send(res, 405, { error: "POST only" });
  const token = randomBytes(32).toString("hex");
  setAgentToken(ctx.db, agent.id, tokenHash(token));
  send(res, 200, { token, mcp: mcpConfig(url, agent.name, token) });
}

async function postApproval(ctx: Ctx, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return send(res, 401, { error: "The agent token is missing" });
  const body = await readBody(req);
  if (hasSecretField(body)) return send(res, 400, { error: "The server does not take a key" });
  const id = stringField(body, "id");
  if (!id || !HEX64.test(id)) return send(res, 400, { error: "A co-sign id is the transaction hash" });
  const checked = queueRow(id, JSON.stringify(body));
  if (!checked.request) return send(res, 400, { error: checked.problem ?? "The co-sign request is not usable" });
  const agent = agentByTokenHash(ctx.db, tokenHash(token));
  if (!agent || agent.name !== checked.request.vault) return send(res, 401, { error: "That token does not match this vault" });
  if (approvalById(ctx.db, id)) return send(res, 200, { id, status: "open" });
  insertApproval(ctx.db, {
    id,
    accountId: agent.accountId,
    agentId: agent.id,
    payload: JSON.stringify(checked.request),
    status: "open",
    txHash: null,
    createdAt: new Date().toISOString(),
  });
  send(res, 201, { id, status: "open" });
}

function declineApproval(ctx: Ctx, res: ServerResponse, account: Account, id: string): void {
  const row = approvalById(ctx.db, id);
  if (!row || row.accountId !== account.id) return send(res, 404, { error: "No such approval" });
  if (row.status !== "open") return send(res, 409, { error: `That request is already ${row.status}` });
  setApprovalStatus(ctx.db, id, "declined", null);
  insertActivity(ctx.db, {
    id: randomBytes(16).toString("hex"),
    accountId: account.id,
    label: `Declined co-sign ${id}`,
    txHash: id,
    at: new Date().toISOString(),
  });
  send(res, 200, { id, status: "declined" });
}

async function markSubmitted(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account, id: string): Promise<void> {
  const row = approvalById(ctx.db, id);
  if (!row || row.accountId !== account.id) return send(res, 404, { error: "No such approval" });
  if (row.status !== "open") return send(res, 409, { error: `That request is already ${row.status}` });
  const body = await readBody(req);
  const txHash = stringField(body, "txHash");
  if (!txHash || !HEX64.test(txHash)) return send(res, 400, { error: "txHash must be the submitted transaction" });
  if (!(await txExists(ctx, txHash))) return send(res, 409, { error: "That transaction is not on the local devnet" });
  setApprovalStatus(ctx.db, id, "submitted", txHash);
  note(ctx, account.id, `Co-signed refill ${id}`, txHash);
  send(res, 200, { id, status: "submitted", txHash });
}

async function recordProtocol(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account): Promise<void> {
  const body = await readBody(req);
  const txHash = await requireTx(ctx, res, body);
  if (!txHash) return;
  const deployment = body.deployment;
  const treasury = stringField(body, "treasury");
  if (!deployment || typeof deployment !== "object" || !treasury) return send(res, 400, { error: "deployment and treasury are required" });
  if (readProtocol(ctx.db, networkKey(ctx))) return send(res, 409, { error: "Fee settings are already launched" });
  writeProtocol(ctx.db, networkKey(ctx), { ...(deployment as object), treasury });
  note(ctx, account.id, "Fee settings launched", txHash);
  send(res, 200, { txHash });
}

async function recordFleet(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account): Promise<void> {
  const body = await readBody(req);
  const txHash = await requireTx(ctx, res, body);
  if (!txHash) return;
  if (!body.deployment || typeof body.deployment !== "object") return send(res, 400, { error: "deployment is required" });
  const record = readChain(ctx.db, account.id);
  record.fleet = body.deployment;
  writeChain(ctx.db, account.id, record);
  note(ctx, account.id, "Fleet launched", txHash);
  send(res, 200, { txHash });
}

async function recordVault(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account): Promise<void> {
  const body = await readBody(req);
  const txHash = await requireTx(ctx, res, body);
  if (!txHash) return;
  const deployment = body.deployment as { name?: string } | undefined;
  if (!deployment || typeof deployment.name !== "string") return send(res, 400, { error: "deployment.name is required" });
  const label = stringField(body, "label") ?? `Vault ${deployment.name} updated`;
  const record = readChain(ctx.db, account.id);
  const rest = record.vaults.filter((v) => (v as { name?: string }).name !== deployment.name);
  record.vaults = [...rest, deployment];
  writeChain(ctx.db, account.id, record);
  note(ctx, account.id, label, txHash);
  send(res, 200, { txHash });
}

async function recordClosed(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account): Promise<void> {
  const body = await readBody(req);
  const txHash = await requireTx(ctx, res, body);
  if (!txHash) return;
  const name = stringField(body, "name");
  if (!name) return send(res, 400, { error: "name is required" });
  const record = readChain(ctx.db, account.id);
  record.vaults = record.vaults.filter((v) => (v as { name?: string }).name !== name);
  writeChain(ctx.db, account.id, record);
  note(ctx, account.id, `Vault ${name} closed`, txHash);
  send(res, 200, { txHash });
}

async function fundSession(ctx: Ctx, res: ServerResponse, account: Account): Promise<void> {
  if (!ctx.config.chainWrites || !ctx.config.provider) return send(res, 403, { error: ctx.config.reason });
  // Three outputs so the later vault seed can be a UTxO that holds only ADA.
  const txHash = await fundOnDevnet(ctx.config.provider as ChainProvider & Parameters<typeof fundOnDevnet>[0], account.address, ["80", "40", "20"]);
  note(ctx, account.id, "Devnet funds for the owner address", txHash);
  send(res, 200, { txHash });
}

async function recordNote(ctx: Ctx, req: IncomingMessage, res: ServerResponse, account: Account): Promise<void> {
  const body = await readBody(req);
  const txHash = await requireTx(ctx, res, body);
  if (!txHash) return;
  const label = stringField(body, "label");
  if (!label) return send(res, 400, { error: "label is required" });
  note(ctx, account.id, label, txHash);
  send(res, 200, { txHash });
}

async function requireTx(ctx: Ctx, res: ServerResponse, body: Record<string, unknown>): Promise<string | null> {
  if (!ctx.config.chainWrites) {
    send(res, 403, { error: ctx.config.reason });
    return null;
  }
  const txHash = stringField(body, "txHash");
  if (!txHash || !HEX64.test(txHash)) {
    send(res, 400, { error: "txHash must be a transaction hash" });
    return null;
  }
  if (!(await txExists(ctx, txHash))) {
    send(res, 409, { error: "That transaction is not on the local devnet" });
    return null;
  }
  return txHash;
}

async function txExists(ctx: Ctx, txHash: string): Promise<boolean> {
  const provider = ctx.config.provider as { fetchTxInfo?: (h: string) => Promise<unknown>; get?: (p: string) => Promise<unknown> } | null;
  if (!provider) return false;
  try {
    if (provider.fetchTxInfo) {
      const info = await provider.fetchTxInfo(txHash);
      return info != null;
    }
  } catch {
    // Fall through to the indexer path. A missing transaction throws on some providers.
  }
  try {
    const tx = await provider.get?.(`txs/${txHash}`);
    return tx != null;
  } catch {
    return false;
  }
}

function note(ctx: Ctx, accountId: string, label: string, txHash: string): void {
  const record = readChain(ctx.db, accountId);
  record.txs.push({ label, txHash, at: new Date().toISOString() });
  writeChain(ctx.db, accountId, record);
  insertActivity(ctx.db, { id: randomBytes(16).toString("hex"), accountId, label, txHash, at: new Date().toISOString() });
}

async function networkClock(ctx: Ctx): Promise<unknown> {
  if (!ctx.config.provider) return null;
  return resolveNetwork(ctx.config.env, ctx.config.provider);
}

function networkKey(ctx: Ctx): string {
  return ctx.config.chainWrites ? "devnet" : ctx.config.env.network;
}

function agentDeployment(ctx: Ctx, req: IncomingMessage, res: ServerResponse): void {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  const agent = token ? agentByTokenHash(ctx.db, tokenHash(token)) : null;
  if (!agent) return send(res, 401, { error: "That token does not match an agent" });
  const record = readChain(ctx.db, agent.accountId);
  const protocol = readProtocol(ctx.db, networkKey(ctx));
  const vault = record.vaults.find((v) => (v as { name?: string }).name === agent.name);
  if (!protocol || !record.fleet || !vault) return send(res, 404, { error: "Fund the vault before connecting the agent" });
  send(res, 200, {
    record: { network: networkKey(ctx), protocol, fleet: record.fleet, vaults: [vault], txs: [] },
  });
}

function mcpConfig(url: URL, name: string, token: string) {
  return {
    mcpServers: {
      lg1: {
        command: "just",
        args: ["-f", "mcp/Justfile", "serve-own", name],
        env: {
          AGENT_MNEMONIC: "<the mnemonic keygen printed; keep it on this machine>",
          APP_APPROVALS_URL: `${originOf(url)}/api/approvals`,
          APP_AGENT_TOKEN: token,
        },
      },
    },
  };
}

function publicAccount(account: Account) {
  return { id: account.id, address: account.address, paymentKeyHash: account.paymentKeyHash, email: account.email };
}

function publicAgent(agent: { id: string; name: string; keyHash: string; floatAddress: string; createdAt: string }) {
  return { id: agent.id, name: agent.name, keyHash: agent.keyHash, floatAddress: agent.floatAddress, createdAt: agent.createdAt, kind: "connected" as const };
}

function publicApproval(row: { id: string; agentId: string; payload: string; status: string; txHash: string | null; createdAt: string }) {
  const request = JSON.parse(row.payload) as Record<string, unknown>;
  return {
    id: row.id,
    agentId: row.agentId,
    status: row.status,
    submittedTx: row.txHash,
    createdAt: row.createdAt,
    request,
  };
}

function currentAccount(ctx: Ctx, req: IncomingMessage): Account | null {
  const token = cookie(req, "session");
  if (!token) return null;
  const id = accountIdForSession(ctx.db, token, Date.now());
  return id ? accountById(ctx.db, id) : null;
}

function cookie(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

function signMessage(nonce: string): string {
  return `${PRODUCT} sign-in\n${nonce}`;
}

function originOf(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

const SECRET_FIELDS = new Set(["mnemonic", "words", "ownerKey", "agentMnemonic", "AGENT_MNEMONIC", "OWNER_MNEMONIC"]);

function hasSecretField(body: Record<string, unknown>): boolean {
  return Object.keys(body).some((k) => SECRET_FIELDS.has(k));
}

function stringField(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 64_000) throw new Error("The request is too large");
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON object required");
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(json) });
  res.end(json);
}

const port = Number(process.env.APP_PORT ?? 4174);
const dbPath = process.env.APP_DB ?? join(here, "..", "data", "app.sqlite");
const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  const started = await start({ port, dbPath });
  process.stdout.write(`${PRODUCT} app listening on ${started.url}\n`);
}
