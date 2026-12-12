import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { DatabaseSync } from "node:sqlite";

// One file per app process. It holds accounts, agent key hashes and the
// co-sign queue. It does not hold owner keys, agent mnemonics, or the
// operator deployment files.

export type Account = {
  id: string;
  address: string;
  paymentKeyHash: string;
  email: string | null;
};

export type AgentRow = {
  id: string;
  accountId: string;
  name: string;
  keyHash: string;
  floatAddress: string;
  tokenHash: string;
  createdAt: string;
};

export type ApprovalRow = {
  id: string;
  accountId: string;
  agentId: string;
  payload: string;
  status: "open" | "declined" | "submitted";
  txHash: string | null;
  createdAt: string;
};

export type ActivityRow = {
  id: string;
  accountId: string;
  label: string;
  txHash: string;
  at: string;
};

export type ChainRecord = {
  fleet: unknown | null;
  vaults: unknown[];
  txs: { label: string; txHash: string; at: string }[];
};

export function openDb(path: string): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL UNIQUE,
      payment_key_hash TEXT NOT NULL,
      email TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS nonces (
      id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chain_records (
      account_id TEXT PRIMARY KEY REFERENCES accounts(id),
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS protocols (
      network TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      float_address TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(account_id, name)
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      agent_id TEXT NOT NULL REFERENCES agents(id),
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      tx_hash TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      label TEXT NOT NULL,
      tx_hash TEXT NOT NULL,
      at TEXT NOT NULL
    );
  `);
  return db;
}

export function accountById(db: DatabaseSync, id: string): Account | null {
  const row = db.prepare("SELECT id, address, payment_key_hash, email FROM accounts WHERE id = ?").get(id) as
    | { id: string; address: string; payment_key_hash: string; email: string | null }
    | undefined;
  return row ? { id: row.id, address: row.address, paymentKeyHash: row.payment_key_hash, email: row.email } : null;
}

export function accountByAddress(db: DatabaseSync, address: string): Account | null {
  const row = db.prepare("SELECT id, address, payment_key_hash, email FROM accounts WHERE address = ?").get(address) as
    | { id: string; address: string; payment_key_hash: string; email: string | null }
    | undefined;
  return row ? { id: row.id, address: row.address, paymentKeyHash: row.payment_key_hash, email: row.email } : null;
}

export function insertAccount(db: DatabaseSync, account: Account): void {
  db.prepare("INSERT INTO accounts (id, address, payment_key_hash, email) VALUES (?, ?, ?, ?)").run(
    account.id,
    account.address,
    account.paymentKeyHash,
    account.email,
  );
}

export function setEmail(db: DatabaseSync, id: string, email: string | null): void {
  db.prepare("UPDATE accounts SET email = ? WHERE id = ?").run(email, id);
}

export function putNonce(db: DatabaseSync, id: string, address: string, expiresAt: number): void {
  db.prepare("INSERT INTO nonces (id, address, expires_at) VALUES (?, ?, ?)").run(id, address, expiresAt);
}

export function takeNonce(db: DatabaseSync, id: string): { address: string; expiresAt: number } | null {
  const row = db.prepare("SELECT address, expires_at FROM nonces WHERE id = ?").get(id) as
    | { address: string; expires_at: number }
    | undefined;
  if (!row) return null;
  db.prepare("DELETE FROM nonces WHERE id = ?").run(id);
  return { address: row.address, expiresAt: row.expires_at };
}

export function putSession(db: DatabaseSync, token: string, accountId: string, expiresAt: number): void {
  db.prepare("INSERT INTO sessions (token, account_id, expires_at) VALUES (?, ?, ?)").run(token, accountId, expiresAt);
}

export function accountIdForSession(db: DatabaseSync, token: string, now: number): string | null {
  const row = db.prepare("SELECT account_id, expires_at FROM sessions WHERE token = ?").get(token) as
    | { account_id: string; expires_at: number }
    | undefined;
  if (!row || row.expires_at <= now) return null;
  return row.account_id;
}

export function deleteSession(db: DatabaseSync, token: string): void {
  db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
}

export function readChain(db: DatabaseSync, accountId: string): ChainRecord {
  const row = db.prepare("SELECT body FROM chain_records WHERE account_id = ?").get(accountId) as { body: string } | undefined;
  if (!row) return { fleet: null, vaults: [], txs: [] };
  return JSON.parse(row.body) as ChainRecord;
}

export function writeChain(db: DatabaseSync, accountId: string, record: ChainRecord): void {
  db.prepare(
    "INSERT INTO chain_records (account_id, body) VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET body = excluded.body",
  ).run(accountId, JSON.stringify(record));
}

export function readProtocol(db: DatabaseSync, network: string): unknown | null {
  const row = db.prepare("SELECT body FROM protocols WHERE network = ?").get(network) as { body: string } | undefined;
  return row ? JSON.parse(row.body) : null;
}

export function writeProtocol(db: DatabaseSync, network: string, body: unknown): void {
  db.prepare("INSERT INTO protocols (network, body) VALUES (?, ?) ON CONFLICT(network) DO UPDATE SET body = excluded.body").run(
    network,
    JSON.stringify(body),
  );
}

export function listAgents(db: DatabaseSync, accountId: string): AgentRow[] {
  const rows = db.prepare(
    "SELECT id, account_id, name, key_hash, float_address, token_hash, created_at FROM agents WHERE account_id = ? ORDER BY created_at",
  ).all(accountId) as {
    id: string;
    account_id: string;
    name: string;
    key_hash: string;
    float_address: string;
    token_hash: string;
    created_at: string;
  }[];
  return rows.map(agentFrom);
}

export function agentById(db: DatabaseSync, id: string): AgentRow | null {
  const row = db.prepare(
    "SELECT id, account_id, name, key_hash, float_address, token_hash, created_at FROM agents WHERE id = ?",
  ).get(id) as
    | {
        id: string;
        account_id: string;
        name: string;
        key_hash: string;
        float_address: string;
        token_hash: string;
        created_at: string;
      }
    | undefined;
  return row ? agentFrom(row) : null;
}

export function agentByTokenHash(db: DatabaseSync, tokenHash: string): AgentRow | null {
  const row = db.prepare(
    "SELECT id, account_id, name, key_hash, float_address, token_hash, created_at FROM agents WHERE token_hash = ?",
  ).get(tokenHash) as
    | {
        id: string;
        account_id: string;
        name: string;
        key_hash: string;
        float_address: string;
        token_hash: string;
        created_at: string;
      }
    | undefined;
  return row ? agentFrom(row) : null;
}

export function insertAgent(db: DatabaseSync, agent: AgentRow): void {
  db.prepare(
    "INSERT INTO agents (id, account_id, name, key_hash, float_address, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(agent.id, agent.accountId, agent.name, agent.keyHash, agent.floatAddress, agent.tokenHash, agent.createdAt);
}

export function setAgentToken(db: DatabaseSync, id: string, tokenHash: string): void {
  db.prepare("UPDATE agents SET token_hash = ? WHERE id = ?").run(tokenHash, id);
}

function agentFrom(row: {
  id: string;
  account_id: string;
  name: string;
  key_hash: string;
  float_address: string;
  token_hash: string;
  created_at: string;
}): AgentRow {
  return {
    id: row.id,
    accountId: row.account_id,
    name: row.name,
    keyHash: row.key_hash,
    floatAddress: row.float_address,
    tokenHash: row.token_hash,
    createdAt: row.created_at,
  };
}

export function insertApproval(db: DatabaseSync, row: ApprovalRow): void {
  db.prepare(
    "INSERT INTO approvals (id, account_id, agent_id, payload, status, tx_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(row.id, row.accountId, row.agentId, row.payload, row.status, row.txHash, row.createdAt);
}

export function approvalById(db: DatabaseSync, id: string): ApprovalRow | null {
  const row = db.prepare("SELECT id, account_id, agent_id, payload, status, tx_hash, created_at FROM approvals WHERE id = ?").get(id) as
    | { id: string; account_id: string; agent_id: string; payload: string; status: ApprovalRow["status"]; tx_hash: string | null; created_at: string }
    | undefined;
  return row ? approvalFrom(row) : null;
}

export function listApprovals(db: DatabaseSync, accountId: string, status?: ApprovalRow["status"]): ApprovalRow[] {
  const rows = (status
    ? db.prepare("SELECT id, account_id, agent_id, payload, status, tx_hash, created_at FROM approvals WHERE account_id = ? AND status = ? ORDER BY created_at").all(accountId, status)
    : db.prepare("SELECT id, account_id, agent_id, payload, status, tx_hash, created_at FROM approvals WHERE account_id = ? ORDER BY created_at").all(accountId)) as {
    id: string;
    account_id: string;
    agent_id: string;
    payload: string;
    status: ApprovalRow["status"];
    tx_hash: string | null;
    created_at: string;
  }[];
  return rows.map(approvalFrom);
}

export function setApprovalStatus(db: DatabaseSync, id: string, status: ApprovalRow["status"], txHash: string | null): void {
  db.prepare("UPDATE approvals SET status = ?, tx_hash = ? WHERE id = ?").run(status, txHash, id);
}

function approvalFrom(row: {
  id: string;
  account_id: string;
  agent_id: string;
  payload: string;
  status: ApprovalRow["status"];
  tx_hash: string | null;
  created_at: string;
}): ApprovalRow {
  return {
    id: row.id,
    accountId: row.account_id,
    agentId: row.agent_id,
    payload: row.payload,
    status: row.status,
    txHash: row.tx_hash,
    createdAt: row.created_at,
  };
}

export function insertActivity(db: DatabaseSync, row: ActivityRow): void {
  db.prepare("INSERT INTO activity (id, account_id, label, tx_hash, at) VALUES (?, ?, ?, ?, ?)").run(
    row.id,
    row.accountId,
    row.label,
    row.txHash,
    row.at,
  );
}

export function listActivity(db: DatabaseSync, accountId: string): ActivityRow[] {
  const rows = db.prepare("SELECT id, account_id, label, tx_hash, at FROM activity WHERE account_id = ? ORDER BY at DESC, rowid DESC").all(accountId) as {
    id: string;
    account_id: string;
    label: string;
    tx_hash: string;
    at: string;
  }[];
  return rows.map((row) => ({ id: row.id, accountId: row.account_id, label: row.label, txHash: row.tx_hash, at: row.at }));
}
