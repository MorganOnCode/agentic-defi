import "./globals";
import "./style.css";

import { BlockfrostProvider, KoiosProvider, type IFetcher } from "@meshsdk/core";
import {
  budgetLeft,
  chainTime,
  contextOf,
  type DeploymentRecord,
  Fleet,
  lossLimit,
  parseDeployment,
  type PendingCosign,
  periodEnd,
  ProtocolFee,
  Vault,
  type VaultDeployment,
} from "agentic-defi-off-chain";

import { connectWallet, type ConnectedWallet, installedWallets, signAndSubmitPartial } from "./wallet";

// The operator console: what each agent may still spend and what it could lose,
// the fleet freeze switch, refills waiting for the owner's co-sign, and the
// protocol fees the treasury has earned. Reads the chain through the provider
// key given in the root .env.local (Blockfrost) or Koios's public API.

const env = import.meta.env as Record<string, string | undefined>;
const network = (env.CARDANO_NETWORK ?? "preprod").trim() as "preprod" | "preview" | "mainnet";
const blockfrostKey = (env.BLOCKFROST_PROJECT_ID ?? "").trim();
const koiosKey = (env.KOIOS_API_KEY ?? "").trim();
const koiosBase = network === "mainnet" ? "https://api.koios.rest/api/v1" : `https://${network}.koios.rest/api/v1`;

const provider = blockfrostKey
  ? new BlockfrostProvider(blockfrostKey)
  : koiosKey
    ? new KoiosProvider(network === "mainnet" ? "api" : network, koiosKey)
    : new KoiosProvider(koiosBase);
const providerName = blockfrostKey ? "Blockfrost (your key)" : koiosKey ? "Koios (your key)" : "Koios public API";
const input = { provider: provider as unknown as IFetcher & BlockfrostProvider, network };

const explorer = (hash: string) =>
  `https://${network === "mainnet" ? "" : `${network}.`}cardanoscan.io/transaction/${hash}`;
const ada = (l: bigint) => `${(Number(l) / 1e6).toLocaleString("en", { maximumFractionDigits: 2 })} ADA`;
const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-6)}`;
const when = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

function h(tag: string, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) el.append(c);
  return el;
}

/** Transactions at an address, newest first. */
async function recentTxs(address: string, count = 6): Promise<{ txHash: string; time: number }[]> {
  if (blockfrostKey) {
    const rows = (await provider.get(`addresses/${address}/transactions?order=desc&count=${count}`)) as {
      tx_hash: string;
      block_time: number;
    }[];
    return rows.map((r) => ({ txHash: r.tx_hash, time: r.block_time * 1000 }));
  }
  const res = await fetch(`${koiosBase}/address_txs`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(koiosKey ? { authorization: `Bearer ${koiosKey}` } : {}) },
    body: JSON.stringify({ _addresses: [address] }),
  });
  const rows = (await res.json()) as { tx_hash: string; block_time: number }[];
  return rows
    .sort((a, b) => b.block_time - a.block_time)
    .slice(0, count)
    .map((r) => ({ txHash: r.tx_hash, time: r.block_time * 1000 }));
}

let wallet: ConnectedWallet | null = null;
const status = h("p", { class: "status", role: "status" });
const say = (text: string) => (status.textContent = text);

async function agentCard(d: DeploymentRecord, v: VaultDeployment, now: number): Promise<HTMLElement> {
  const vault = new Vault(input, v, contextOf(d));
  const state = await vault.read();
  const card = h("section", { class: "card agent" }, h("h3", {}, v.name));
  if (!state) {
    card.append(h("p", { class: "muted" }, "Closed by the owner."));
    return card;
  }
  const floatUtxos = await provider.fetchAddressUTxOs(v.float);
  const float = floatUtxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === "lovelace")
    .reduce((s, a) => s + BigInt(a.quantity), 0n);
  const left = budgetLeft(v, state.state, now);
  const used = Number(v.maxSpend - left) / Number(v.maxSpend);
  const expired = now >= v.expiresAt;
  card.append(
    h(
      "div",
      { class: "meter", "aria-label": `Budget used ${Math.round(used * 100)}%` },
      h("div", { class: "fill", style: `width:${Math.min(100, used * 100).toFixed(1)}%` }),
    ),
    h(
      "dl",
      {},
      h("dt", {}, "Budget left"),
      h("dd", {}, `${ada(left)} of ${ada(v.maxSpend)} until ${when(periodEnd(now, v.interval))}`),
      h("dt", {}, "Float"),
      h("dd", {}, ada(float)),
      h("dt", {}, "Loss limit"),
      h("dd", { class: "strong" }, ada(lossLimit(v, state.state, now, float))),
      h("dt", {}, "Key expires"),
      h("dd", { class: expired ? "bad" : "" }, expired ? `expired ${when(v.expiresAt)}` : when(v.expiresAt)),
      h("dt", {}, "In the vault"),
      h("dd", {}, ada(state.balance)),
      h("dt", {}, "Owner co-signs above"),
      h("dd", {}, ada(v.cosignAbove)),
    ),
  );
  const list = h("ul", { class: "txs" });
  for (const t of await recentTxs(vault.address)) {
    list.append(h("li", {}, h("a", { href: explorer(t.txHash), target: "_blank", rel: "noreferrer" }, short(t.txHash)), ` ${when(t.time)}`));
  }
  card.append(h("h4", {}, "Recent vault transactions"), list);
  return card;
}

async function feesPanel(d: DeploymentRecord): Promise<HTMLElement> {
  const protocol = new ProtocolFee(input, d.protocol);
  const fee = await protocol.read();
  const vaults = d.vaults.map((v) => ({ v, hash: new Vault(input, v, contextOf(d)).walletHash }));
  const utxos = await provider.fetchAddressUTxOs(d.protocol.treasury);
  let total = 0n;
  const byVault = new Map<string, { count: number; lovelace: bigint }>();
  for (const u of utxos) {
    const match = vaults.find((x) => u.output.plutusData?.includes(x.hash));
    if (!match) continue;
    const l = u.output.amount.filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);
    total += l;
    const row = byVault.get(match.v.name) ?? { count: 0, lovelace: 0n };
    byVault.set(match.v.name, { count: row.count + 1, lovelace: row.lovelace + l });
  }
  const rows = h("ul", { class: "plain" });
  for (const [name, r] of byVault) rows.append(h("li", {}, `${name}: ${r.count} refills, ${ada(r.lovelace)}`));
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Protocol fees earned"),
    h("p", { class: "big" }, ada(total)),
    h("p", { class: "muted" }, `Tagged fee outputs held at the treasury, from ${byVault.size} vault(s).`),
    rows,
    h(
      "p",
      {},
      `Fee: ${fee.current.rateBps / 100}% with a ${ada(fee.current.floor)} floor (ceilings in code: 1% and 1 ADA).`,
      fee.pending ? ` Pending change to ${fee.pending.value.rateBps / 100}% from ${when(fee.pending.applyAfter)}.` : "",
    ),
  );
}

async function fleetPanel(d: DeploymentRecord): Promise<HTMLElement> {
  const fleet = new Fleet({ ...input, wallet: wallet?.api }, d.fleet);
  const f = await fleet.read();
  const button = h("button", { type: "button", class: f.frozen ? "" : "danger" }, f.frozen ? "Unfreeze the fleet" : "Freeze every agent");
  button.addEventListener("click", async () => {
    if (!wallet) return say("Connect the owner's wallet first.");
    button.setAttribute("disabled", "");
    try {
      const p = f.frozen ? await fleet.proposeUnfreeze() : await fleet.proposeFreeze();
      say("Sign the proposal in your wallet…");
      await p.built.sign();
      await p.built.submit();
      say(`Proposed (${short(p.built.txHash)}). It applies after ${when(p.applyAfter)}; keep this page open.`);
      while ((await chainTime(provider)) < p.applyAfter) await new Promise((r) => setTimeout(r, 5000));
      const apply = await fleet.applyPending();
      say("Sign the change in your wallet…");
      await apply.sign();
      await apply.submit();
      say(`${f.frozen ? "Unfrozen" : "Frozen"}: ${short(apply.txHash)}. Refresh once it is in a block.`);
    } catch (err) {
      say(`Failed: ${(err as Error).message}`);
    } finally {
      button.removeAttribute("disabled");
    }
  });
  return h(
    "section",
    { class: `card fleet ${f.frozen ? "frozen" : ""}` },
    h("h2", {}, "Fleet"),
    h("p", { class: "big" }, f.frozen ? "Frozen: no agent can spend" : `Running: ${f.members.length} agent key(s)`),
    f.pending ? h("p", {}, `Change pending from ${when(f.pending.applyAfter)}.`) : "",
    button,
  );
}

async function pendingPanel(): Promise<HTMLElement> {
  const items = (await (await fetch("/api/pending")).json()) as PendingCosign[];
  const card = h("section", { class: "card" }, h("h2", {}, "Waiting for your co-sign"));
  if (items.length === 0) {
    card.append(h("p", { class: "muted" }, "No refill is waiting."));
    return card;
  }
  for (const p of items) {
    const button = h("button", { type: "button" }, "Co-sign and submit");
    button.addEventListener("click", async () => {
      if (!wallet) return say("Connect the owner's wallet first.");
      try {
        const hash = await signAndSubmitPartial(wallet, p.partialTx);
        await fetch(`/api/pending/${p.id}`, { method: "DELETE" });
        say(`Submitted ${short(hash)}.`);
      } catch (err) {
        say(`Failed: ${(err as Error).message}`);
      }
    });
    card.append(
      h(
        "div",
        { class: "row" },
        h("span", {}, `${p.vault}: refill ${ada(BigInt(p.amount))}, valid until ${when(p.validUntil)}`),
        button,
      ),
    );
  }
  return card;
}

function walletBar(): HTMLElement {
  const bar = h("div", { class: "wallet" });
  if (wallet) {
    bar.append(`Owner wallet: ${wallet.name}`);
    return bar;
  }
  const names = installedWallets();
  if (names.length === 0) {
    bar.append("No browser wallet found: owner actions (freeze, co-sign) need a CIP-30 wallet; the CLI does the same.");
    return bar;
  }
  for (const name of names) {
    const b = h("button", { type: "button" }, `Connect ${name}`);
    b.addEventListener("click", async () => {
      wallet = await connectWallet(name);
      await render();
    });
    bar.append(b);
  }
  return bar;
}

async function render(): Promise<void> {
  const app = document.getElementById("app")!;
  const res = await fetch("/api/deployment");
  if (!res.ok) {
    app.replaceChildren(h("p", {}, `No deployment for ${network}: run the deploy steps in the README.`));
    return;
  }
  const d = parseDeployment(await res.text());
  const now = await chainTime(provider);
  const [fleet, fees, pending, ...agents] = await Promise.all([
    fleetPanel(d),
    feesPanel(d),
    pendingPanel(),
    ...d.vaults.map((v) => agentCard(d, v, now)),
  ]);
  app.replaceChildren(
    h(
      "header",
      {},
      h("h1", {}, "devex-hackathon"),
      h("p", { class: "tag" }, "Give your agent a budget, not your wallet."),
      h("p", { class: "muted" }, `${network} via ${providerName}; chain time ${when(now)}`),
      walletBar(),
      status,
    ),
    h("div", { class: "grid top" }, fleet, fees, pending),
    h("h2", {}, "Agents"),
    h("div", { class: "grid" }, ...agents),
  );
}

render().catch((err) => {
  document.getElementById("app")!.textContent = `Could not load: ${(err as Error).message}`;
});
