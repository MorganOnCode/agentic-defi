import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

import { MeshWallet } from "@meshsdk/core";

import { start } from "../dist/server.js";

// Intent: the approved app-core journey (captain's sign-in answer and the plan).
// The spec's loss-limit example is the fixture: a 7-day key, 10 ADA float and
// a 50 ADA daily budget is at most 360 ADA (spec/agent-vault.md, threat model).

const SPEC_NOW = 1_796_860_800_000;
const SPEC_LOSS_LOVELACE = "360000000";

let url = "";
let close = async () => {};
let dbPath = "";

before(async () => {
  dbPath = join(mkdtempSync(join(tmpdir(), "app-core-")), "app.sqlite");
  const started = await start({
    port: 0,
    dbPath,
    serveClient: false,
    config: {
      env: { network: "preprod", networkId: 0, provider: { kind: "koios", network: "preprod" } },
      provider: null,
      chainWrites: false,
      reason: "Preprod stays closed until 13 Dec 18:00 UTC. Chain writes need a local devnet.",
      indexerUrl: null,
    },
  });
  url = started.url;
  close = started.close;
});

after(async () => {
  await close();
});

async function signedSession() {
  const words = MeshWallet.brew();
  const list = Array.isArray(words) ? words : words.split(" ");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: list } });
  const address = await wallet.getChangeAddress();
  const nonceRes = await fetch(`${url}/api/session/nonce`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address }),
  });
  const nonce = await nonceRes.json();
  const payload = Buffer.from(nonce.message, "utf8").toString("hex");
  const signed = await wallet.signData(payload, address);
  const session = await fetch(`${url}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address, nonce: nonce.nonce, signature: signed.signature, key: signed.key }),
  });
  assert.equal(session.status, 200);
  const cookie = (session.headers.get("set-cookie") ?? "").split(";")[0];
  return { cookie, address, words: list };
}

describe("sign-in", () => {
  it("opens a session from a CIP-30 signature", async () => {
    const { cookie, address } = await signedSession();
    const me = await fetch(`${url}/api/me`, { headers: { cookie } });
    const body = await me.json();
    assert.equal(body.address, address);
    assert.equal(body.email, null);
  });

  it("refuses a signature from another key and opens no session", async () => {
    const owner = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() } });
    const other = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew() } });
    const address = await owner.getChangeAddress();
    const nonceRes = await fetch(`${url}/api/session/nonce`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address }),
    });
    const nonce = await nonceRes.json();
    const payload = Buffer.from(nonce.message, "utf8").toString("hex");
    const signed = await other.signData(payload, await other.getChangeAddress());
    const session = await fetch(`${url}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address, nonce: nonce.nonce, signature: signed.signature, key: signed.key }),
    });
    assert.equal(session.status, 401);
    assert.equal(session.headers.get("set-cookie"), null);
  });

  it("accepts the hex address a CIP-30 wallet returns", async () => {
    const list = MeshWallet.brew();
    const words = Array.isArray(list) ? list : list.split(" ");
    const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
    const hex = await wallet.getChangeAddressHex();
    const bech = await wallet.getChangeAddress();
    const nonceRes = await fetch(`${url}/api/session/nonce`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: hex }),
    });
    assert.equal(nonceRes.status, 200);
    const nonce = await nonceRes.json();
    const payload = Buffer.from(nonce.message, "utf8").toString("hex");
    const signed = await wallet.signData(payload, bech);
    const session = await fetch(`${url}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: hex, nonce: nonce.nonce, signature: signed.signature, key: signed.key }),
    });
    assert.equal(session.status, 200);
    const body = await session.json();
    assert.equal(body.address, bech);
  });

  it("refuses a body that carries a mnemonic", async () => {
    const words = MeshWallet.brew();
    const list = Array.isArray(words) ? words : words.split(" ");
    const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: list } });
    const address = await wallet.getChangeAddress();
    const res = await fetch(`${url}/api/session/nonce`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address, mnemonic: list.join(" ") }),
    });
    assert.equal(res.status, 400);
    assert.equal(readFileSync(dbPath).includes(list.join(" ")), false);
  });
});

describe("loss limit", () => {
  it("returns the spec's 360 ADA for a 10 ADA float, 50 ADA a day and a 7-day key", async () => {
    const q = new URLSearchParams({
      maxSpendAda: "50",
      periodHours: "24",
      expiryDays: "7",
      floatAda: "10",
      now: String(SPEC_NOW),
    });
    const res = await fetch(`${url}/api/loss-limit?${q}`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.lovelace, SPEC_LOSS_LOVELACE);
    assert.equal(body.ada, "360");
  });
});

describe("own agent and approvals", () => {
  it("registers a key hash, refuses a mnemonic, and ends a declined co-sign", async () => {
    const { cookie, words } = await signedSession();
    const refused = await fetch(`${url}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "buyer", keyHash: "ab".repeat(28), floatAddress: "addr_test1qqqq", mnemonic: words.join(" ") }),
    });
    assert.equal(refused.status, 400);
    const created = await fetch(`${url}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        name: "buyer",
        keyHash: "ab".repeat(28),
        floatAddress: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      }),
    });
    assert.equal(created.status, 201);
    const added = await created.json();
    assert.equal(added.mcp.mcpServers.lg1.args.includes("serve-own"), true);
    assert.equal(added.mcp.mcpServers.lg1.env.APP_AGENT_TOKEN, added.token);
    assert.equal(added.mcp.mcpServers.lg1.env.APP_APPROVALS_URL, `${url}/api/approvals`);
    assert.equal(JSON.stringify(added).includes(words.join(" ")), false);

    const pending = {
      id: "cd".repeat(32),
      vault: "buyer",
      amount: "9000000",
      fee: "1000000",
      unit: "lovelace",
      to: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
      txHash: "cd".repeat(32),
      partialTx: "84",
      validUntil: Date.now() + 60_000,
      createdAt: Date.now(),
    };
    const posted = await fetch(`${url}/api/approvals`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${added.token}` },
      body: JSON.stringify(pending),
    });
    assert.equal(posted.status, 201);
    const open = await (await fetch(`${url}/api/approvals`, { headers: { cookie } })).json();
    assert.equal(open.approvals.filter((r) => r.status === "open").length, 1);
    const declined = await fetch(`${url}/api/approvals/${pending.id}/decline`, { method: "POST", headers: { cookie } });
    assert.equal(declined.status, 200);
    const after = await (await fetch(`${url}/api/approvals`, { headers: { cookie } })).json();
    assert.equal(after.approvals.find((r) => r.id === pending.id)?.status, "declined");
    const again = await fetch(`${url}/api/approvals/${pending.id}/submitted`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ txHash: pending.id }),
    });
    assert.equal(again.status, 409);
  });
});

describe("chain writes and email", () => {
  it("refuses to record a transaction while preprod is closed", async () => {
    const { cookie } = await signedSession();
    const res = await fetch(`${url}/api/chain/note`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ txHash: "ab".repeat(32), label: "Fleet frozen" }),
    });
    assert.equal(res.status, 403);
  });

  it("stores an optional email and refuses a malformed one", async () => {
    const { cookie } = await signedSession();
    const bad = await fetch(`${url}/api/me`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ email: "not-an-email" }),
    });
    assert.equal(bad.status, 400);
    const ok = await fetch(`${url}/api/me`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ email: "ada@example.com" }),
    });
    const body = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(body.email, "ada@example.com");
  });
});

describe("activity", () => {
  // Intent: the Activity page promises newest first (careful review finding activity-order).
  it("lists an account's transactions newest first", async () => {
    const { openDb, insertAccount, insertActivity, listActivity } = await import("../dist/db.js");
    const db = openDb(join(mkdtempSync(join(tmpdir(), "lg1-activity-")), "app.sqlite"));
    insertAccount(db, { id: "acct", address: "addr_test1example", paymentKeyHash: "00".repeat(28), email: null });
    insertActivity(db, { id: "a", accountId: "acct", label: "Fleet launched", txHash: "aa", at: "2026-12-12T08:47:00.000Z" });
    insertActivity(db, { id: "b", accountId: "acct", label: "Fleet frozen", txHash: "bb", at: "2026-12-12T08:50:00.000Z" });
    insertActivity(db, { id: "c", accountId: "acct", label: "Fleet unfrozen", txHash: "cc", at: "2026-12-12T08:50:00.000Z" });
    assert.deepEqual(listActivity(db, "acct").map((r) => r.label), ["Fleet unfrozen", "Fleet frozen", "Fleet launched"]);
  });
});
