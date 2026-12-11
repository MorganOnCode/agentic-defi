import "./globals";
import "./style.css";

import { BlockfrostProvider, KoiosProvider, type IFetcher, type UTxO } from "@meshsdk/core";
import {
  budgetLeft,
  chainTime,
  contextOf,
  Drip,
  dripSummary,
  DustLink,
  dustAddressText,
  dustKeyBytes,
  formatNight,
  type MappingSnapshot,
  readMappingSnapshot,
  refOf,
  demeterUrl,
  type DeploymentRecord,
  feeCarrierLovelace,
  feesByAsset,
  Fleet,
  fleetOf,
  floatHoldings,
  lossLimit,
  parseDeployment,
  type PendingCosign,
  periodEnd,
  ProtocolFee,
  queueRow,
  vestingUtxos,
  trailCsv,
  trailFileName,
  trailRows,
  unitOf,
  Vault,
  type VaultDeployment,
  type VaultSpend,
  type VaultHistory,
  vaultHistory,
  verifyPending,
} from "agentic-defi-off-chain";

import { formatDust, installedMidnightWallets, type MidnightReading, readMidnightRegistration, readMidnightWallet } from "./midnight";
import { connectWallet, type ConnectedWallet, installedWallets, signAndSubmitPartial } from "./wallet";

// The treasury console: what each agent may still spend and what it could lose,
// the fleet freeze switch, refills waiting for the owner's co-sign, and the
// protocol fees the treasury has earned. Reads the chain through the provider
// key given in the root .env.local (Demeter or Blockfrost) or Koios's public API.

const env = import.meta.env as Record<string, string | undefined>;
const network = (env.CARDANO_NETWORK ?? "preprod").trim() as "preprod" | "preview" | "mainnet";
// Set by vite.config.ts for the local dev server only; empty in a built bundle.
declare const __PROVIDER_KEYS__: Partial<Record<"DEMETER_API_KEY" | "BLOCKFROST_PROJECT_ID" | "KOIOS_API_KEY", string>>;
const demeterKey = __PROVIDER_KEYS__.DEMETER_API_KEY ?? "";
const blockfrostKey = __PROVIDER_KEYS__.BLOCKFROST_PROJECT_ID ?? "";
const koiosKey = __PROVIDER_KEYS__.KOIOS_API_KEY ?? "";

/**
 * Koios answers without an Access-Control-Allow-Origin header, so a browser
 * page cannot read it at its own address. Under the dev server (`just
 * frontend`) the provider's requests go to the same origin, which relays them
 * (vite.config.ts). Mesh takes either a network name or a URL; the network
 * name is kept, as a URL makes it treat the chain as mainnet.
 */
function koiosThroughDevServer(koios: KoiosProvider): KoiosProvider {
  if (import.meta.env.DEV) {
    (koios as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = `${location.origin}/koios/api/v1`;
  }
  return koios;
}

// The same order as the CLI: Demeter, then Blockfrost, then Koios.
const provider = demeterKey
  ? new BlockfrostProvider(demeterUrl(network, demeterKey))
  : blockfrostKey
  ? new BlockfrostProvider(blockfrostKey)
  : // A network name, not a URL (Mesh treats any URL as mainnet); without a
    // key it sends no Authorization header, which the public API accepts.
    koiosThroughDevServer(new KoiosProvider(network === "mainnet" ? "api" : network, (koiosKey || undefined) as string));
const providerName = demeterKey ? "Demeter (your key)" : blockfrostKey ? "Blockfrost (your key)" : koiosKey ? "Koios (your key)" : "Koios public API";
const input = { provider: provider as unknown as IFetcher & BlockfrostProvider, network };

const explorer = (hash: string) =>
  `https://${network === "mainnet" ? "" : `${network}.`}cardanoscan.io/transaction/${hash}`;
const ada = (l: bigint) => `${(Number(l) / 1e6).toLocaleString("en", { maximumFractionDigits: 2 })} ADA`;
/** Lovelace as ADA to the last lovelace, for an amount about to be signed. */
const exactAda = (l: bigint) => {
  const sign = l < 0n ? "-" : "";
  const abs = l < 0n ? -l : l;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${abs / 1_000_000n}${frac ? `.${frac}` : ""} ADA`;
};

/** A quantity of `unit` for people: ADA for lovelace, else token units with the asset name. */
function amountOf(unit: string, quantity: bigint): string {
  if (unit === "lovelace") return ada(quantity);
  const name = unit.slice(56);
  const label = /^([0-9a-f]{2})+$/.test(name) ? new TextDecoder().decode(Uint8Array.from(name.match(/../g)!.map((b) => parseInt(b, 16)))) : "";
  return `${quantity.toLocaleString("en")} ${label || `${unit.slice(0, 8)}…`}`;
}
const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-6)}`;
const when = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

function h(tag: string, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) el.append(c);
  return el;
}

let wallet: ConnectedWallet | null = null;
/** The opt-in Midnight wallet's DUST reading, taken when the operator connects it. */
let midnight: MidnightReading | null = null;
/** Why the last attempt to read it failed (declined, locked, wrong network), shown beside each link. */
let midnightError: string | null = null;
const status = h("p", { class: "status", role: "status" });
const say = (text: string) => (status.textContent = text);

/**
 * The disbursement trail download, as the CLI's `just trail` writes it: every
 * confirmed disbursement from the vault (a refill names the float), with a
 * note when the reading could not be checked as complete.
 */
function trailDownload(name: string, history: VaultHistory): HTMLElement {
  const download = h("button", { type: "button" }, "Download disbursement trail (CSV)");
  if (history.spends.length === 0) download.setAttribute("disabled", "");
  download.addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([trailCsv(trailRows(name, history))], { type: "text/csv" }));
    const a = h("a", { href: url, download: `${trailFileName(name)}.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  return h(
    "div",
    {},
    download,
    history.complete ? "" : h("p", { class: "muted" }, `Not checked as complete: ${history.gaps.join("; ")}.`),
  );
}

async function agentCard(
  d: DeploymentRecord,
  v: VaultDeployment,
  now: number,
  history: VaultHistory,
  vesting: Promise<UTxO[]>,
  mapping: Promise<MappingSnapshot>,
): Promise<HTMLElement> {
  const spends = history.spends;
  const vault = new Vault(input, v, contextOf(d));
  const state = await vault.read();
  const card = h("section", { class: "card agent" }, h("h3", {}, v.name));
  if (!state) {
    // A closed vault keeps its trail: the treasury's record outlives it.
    // Its NIGHT and any link outlive it too, and stay the owner's to recover.
    card.append(h("p", { class: "muted" }, "Closed by the owner."), trailDownload(v.name, history), dustSection(vault, mapping));
    return card;
  }
  const unit = unitOf(v.budget);
  const show = (q: bigint) => amountOf(unit, q);
  const float = await floatHoldings(vault);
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
      h("dd", {}, `${show(left)} of ${show(v.maxSpend)} until ${when(periodEnd(now, v.interval))}`),
      h("dt", {}, "Float"),
      h("dd", {}, unit === "lovelace" ? ada(float.lovelace) : `${show(float.budget)} and ${ada(float.lovelace)} for fees`),
      h("dt", {}, "Loss limit"),
      h("dd", { class: "strong" }, show(lossLimit(v, state.state, now, float.budget))),
      h("dt", {}, "Key expires"),
      h("dd", { class: expired ? "bad" : "" }, expired ? `expired ${when(v.expiresAt)}` : when(v.expiresAt)),
      h("dt", {}, "In the vault"),
      h("dd", {}, show(state.balance)),
      h("dt", {}, "Owner co-signs above"),
      h("dd", {}, show(v.cosignAbove)),
    ),
  );
  const list = h("ul", { class: "txs" });
  for (const sp of [...spends].reverse().slice(0, 6)) {
    const to =
      sp.recipients.length === 0
        ? "a recipient not determined"
        : sp.recipients.map((a) => (a === v.float ? "float" : v.sellers.includes(a) ? `seller ${short(a)}` : short(a))).join(", ");
    list.append(
      h(
        "li",
        {},
        h("a", { href: explorer(sp.txHash), target: "_blank", rel: "noreferrer" }, short(sp.txHash)),
        ` ${sp.payout === undefined ? "an amount not read" : show(sp.payout)} to ${to}, fee ${show(sp.fee)}${sp.time ? `, ${when(sp.time)}` : ""}`,
      ),
    );
  }
  if (spends.length === 0) list.append(h("li", { class: "muted" }, "No spends yet."));
  card.append(h("h4", {}, "Recent spends"), list, trailDownload(v.name, history));
  if (unit === "lovelace") card.append(dripSection(vault, now, vesting));
  card.append(dustSection(vault, mapping));
  return card;
}

/**
 * The vault's Midnight DUST link as three separate facts, none standing in
 * for another: the Cardano entry (the DUST address a mapping entry names, or
 * a conflict of several, and the NIGHT its address holds); Midnight's own
 * registration of the link's reward address, from Midnight's indexer, or
 * "unavailable"; and, with a Midnight wallet connected whose DUST address is
 * the linked one, its DUST balance and cap as the wallet reports them.
 * Filled in on its own, so it never holds up the rest of the card.
 */
function dustSection(vault: Vault, mapping: Promise<MappingSnapshot>): HTMLElement {
  const title = "Midnight DUST link";
  const box = h("div", { class: "dust" }, h("h4", {}, title), h("p", { class: "muted" }, "Reading the link…"));
  void (async () => {
    try {
      const link = new DustLink(input, vault);
      const s = await link.status(await mapping);
      const rows: HTMLElement[] = [h("dt", {}, "Cardano entry")];
      if (s.linked.length === 0) {
        rows.push(h("dd", { class: "muted" }, "no DUST address (just dust-link in off-chain/)"));
      } else if (s.linked.length === 1) {
        rows.push(h("dd", { class: "mono" }, dustAddressText(s.linked[0]!.dustAddress)));
      } else {
        rows.push(
          h(
            "dd",
            { class: "bad" },
            `${s.linked.length} entries, which Midnight ignores as ambiguous: remove all but one (just dust-remove ${vault.deployment.name} <txHash#index>): ` +
              s.linked.map((e) => `${refOf(e)} → ${dustAddressText(e.dustAddress)}`).join("; "),
          ),
        );
      }
      rows.push(
        h("dt", {}, "NIGHT held"),
        h("dd", {}, s.stars === 0n ? "none" : `${formatNight(s.stars)} in ${s.night.length} output${s.night.length === 1 ? "" : "s"}`),
      );
      if (s.hashOnly.outputs > 0) {
        rows.push(
          h("dt", {}, "Unspendable NIGHT"),
          h("dd", { class: "bad" }, `${formatNight(s.hashOnly.stars)} in ${s.hashOnly.outputs} output(s) locked with only a datum hash: it keeps its earlier recipient and cannot be taken back here`),
        );
      }
      if (s.night.length > 0) {
        rows.push(h("dt", {}, "Generation"));
        if (s.linked.length === 1) {
          rows.push(
            s.pending === 0
              ? h("dd", {}, "every NIGHT output was created under this link")
              : h("dd", { class: "bad" }, `${s.pending} output${s.pending === 1 ? "" : "s"} made before this link still generate for an earlier address (or none): just dust-rotate ${vault.deployment.name}`),
          );
        } else {
          rows.push(h("dd", { class: "muted" }, "NIGHT made under an earlier link generates for it until taken back (just dust-take)"));
        }
      }
      rows.push(h("dt", {}, "NIGHT address"), h("dd", { class: "mono" }, s.nightAddress));
      rows.push(h("dt", {}, "Midnight registration"), midnightRow(link.rewardAddress, s.linked.length === 1 ? s.linked[0]!.dustAddress : null));
      if (s.linked.length === 1) {
        const mine = midnight && dustKeyBytesOrNull(midnight.dustAddress) === s.linked[0]!.dustAddress;
        rows.push(
          h("dt", {}, "Agent's DUST (wallet)"),
          midnight
            ? mine
              ? h("dd", { class: "strong" }, `${formatDust(midnight.balance)} spendable, of a ${formatDust(midnight.cap)} cap (${midnight.name}, read in this browser)`)
              : h("dd", { class: "muted" }, `not read: the connected Midnight wallet's DUST address is not this link's`)
            : h("dd", { class: "muted" }, midnightError ? `not read: ${midnightError}` : "not read: no Midnight wallet connected"),
        );
      }
      box.replaceChildren(
        h("h4", {}, title),
        h("dl", {}, ...rows),
        h(
          "p",
          { class: "muted" },
          "The Cardano entry is what this vault's owner set; Midnight's registration is what Midnight's indexer reports for the link; the wallet's DUST is what the agent's own wallet reports. DUST pays Midnight fees only; Cardano fees stay in ADA. Only the owner links, moves or removes the link.",
        ),
      );
    } catch (err) {
      box.replaceChildren(h("h4", {}, title), h("p", { class: "bad" }, `The link could not be read: ${(err as Error).message}`));
    }
  })();
  return box;
}

/** Midnight's registration of a link's reward address, filled in when the indexer answers. */
function midnightRow(rewardAddress: string, linkedKey: string | null): HTMLElement {
  const dd = h("dd", { class: "muted" }, "reading Midnight's indexer…");
  void readMidnightRegistration(rewardAddress).then((r) => {
    if (r.state === "unavailable") {
      dd.textContent = `unavailable: ${r.reason}`;
    } else if (r.state === "not-registered") {
      dd.textContent = "not registered on Midnight";
    } else {
      const sameKey = r.dustAddress !== null && linkedKey !== null && dustKeyBytesOrNull(r.dustAddress) === linkedKey;
      dd.className = sameKey ? "strong" : "bad";
      dd.textContent =
        `registered${r.dustAddress ? ` to ${r.dustAddress}` : ""}${sameKey ? "" : " (not the Cardano entry's address)"}; ` +
        `${formatNight(r.nightBalance)} counted, generating ${formatDust(r.generationRate)} per second, capacity ${formatDust(r.currentCapacity)}`;
    }
  });
  return dd;
}

function dustKeyBytesOrNull(address: string): string | null {
  try {
    return dustKeyBytes(address);
  } catch {
    return null;
  }
}

/**
 * The vault's vesting drip, from its active locks: what they hold, what is
 * ready now and what the next crank moves (a crank claims one lock), and what
 * is not releasable yet. The move's amount is an estimate from this reading;
 * the crank re-reads the chain, and the operator confirms the amount it built
 * before the wallet is asked to sign. Filled in once the shared read of the
 * vesting address returns, so it never holds up the rest of the page; any
 * connected wallet may crank, paying only the network fee.
 */
function dripSection(vault: Vault, now: number, vesting: Promise<UTxO[]>): HTMLElement {
  const box = h("div", { class: "drip" }, h("h4", {}, "Vesting drip"), h("p", { class: "muted" }, "Reading the drip…"));
  void (async () => {
    try {
      const drip = new Drip(input, vault);
      const locks = await drip.locks(await vesting);
      if (locks.length === 0) {
        box.replaceChildren(
          h("h4", {}, "Vesting drip"),
          h("p", { class: "muted" }, "No active drip lock feeds this vault (just drip-lock in off-chain/). Forwarded so far: unknown from current locks."),
        );
        return;
      }
      const s = dripSummary(locks, now);
      const button = h("button", { type: "button" }, `Move about ${ada(s.nextCrank)} into the vault`);
      if (s.nextCrank === 0n) button.setAttribute("disabled", "");
      button.addEventListener("click", async () => {
        if (!wallet) return say("Connect a wallet first: any wallet may move a drip; it pays the network fee.");
        button.setAttribute("disabled", "");
        try {
          const { built, amount } = await drip.crank(wallet.api);
          if (!confirm(`This move transfers ${exactAda(amount)} from a drip lock into ${vault.deployment.name}. You pay only the network fee. Sign it?`)) {
            say("Drip move cancelled before signing.");
            button.removeAttribute("disabled");
            return;
          }
          say(`Sign the move of ${exactAda(amount)} in your wallet…`);
          await built.sign();
          await built.submit();
          say(`Submitted a move of ${exactAda(amount)} into ${vault.deployment.name}: transaction ${built.txHash}. The vault holds it once the transaction is in a block; refresh then.`);
        } catch (err) {
          say(`Failed: ${(err as Error).message}`);
          button.removeAttribute("disabled");
        }
      });
      box.replaceChildren(
        h("h4", {}, `Vesting drip: ${s.locks} active lock${s.locks === 1 ? "" : "s"}`),
        h(
          "dl",
          {},
          h("dt", {}, "Forwarded so far"),
          h("dd", { class: "muted" }, "unknown from current locks"),
          h("dt", {}, "Held in them"),
          h("dd", {}, ada(s.locked)),
          h("dt", {}, "Ready to move"),
          h("dd", { class: s.ready > 0n ? "strong" : "" }, s.locks > 1 ? `${ada(s.ready)} (${ada(s.nextCrank)} in the next move)` : ada(s.ready)),
          h("dt", {}, "Not yet releasable"),
          h("dd", {}, `${ada(s.waiting)}, vesting until ${when(s.lastEnd)}`),
        ),
        button,
      );
    } catch (err) {
      // One unreadable drip must not hide the vault's other figures.
      box.replaceChildren(h("h4", {}, "Vesting drip"), h("p", { class: "bad" }, `The drip could not be read: ${(err as Error).message}`));
    }
  })();
  return box;
}

async function feesPanel(d: DeploymentRecord, historyByVault: Map<string, VaultHistory>): Promise<HTMLElement> {
  const protocol = new ProtocolFee(input, d.protocol);
  const fee = await protocol.read();
  const spendsByVault = new Map([...historyByVault].map(([name, x]) => [name, x.spends]));
  const incomplete = [...historyByVault].filter(([, x]) => !x.complete).map(([name]) => name);
  const all = [...spendsByVault.values()].flat();
  const total = feesByAsset(all);
  const rows = h("ul", { class: "plain" });
  for (const [name, spends] of spendsByVault) {
    if (spends.length === 0) continue;
    const parts = [...feesByAsset(spends)].map(([unit, q]) => amountOf(unit, q)).join(" + ");
    rows.append(h("li", {}, `${name}: ${spends.length} spend(s), ${parts}`));
  }
  const carrier = feeCarrierLovelace(all);
  const headline = total.size === 0 ? ada(0n) : [...total].map(([unit, q]) => amountOf(unit, q)).join(" + ");
  return h(
    "section",
    { class: "card" },
    h("h2", {}, "Protocol fees earned"),
    h("p", { class: "big" }, incomplete.length > 0 ? `${headline} (at least: history incomplete)` : headline),
    incomplete.length > 0
      ? h("p", { class: "bad" }, `The history of ${incomplete.join(", ")} could not be checked as complete, so this total may miss fees.`)
      : "",
    h(
      "p",
      { class: "muted" },
      `Every confirmed agent spend's tagged fee output read, ${all.length} in all, counted in each vault's budget asset, whether or not the treasury has moved it since.`,
      carrier > 0n ? ` Token-vault fee outputs also carried ${ada(carrier)} of minimum ADA from the agents' floats.` : "",
    ),
    rows,
    h(
      "p",
      {},
      `Fee: ${fee.current.rateBps / 100}% of each refill, at least ${ada(fee.current.floor)} for ADA vaults`,
      fee.current.tokenFloors.length > 0
        ? ` and ${fee.current.tokenFloors.map((t) => amountOf(t.unit, t.floor)).join(", ")} for those token vaults`
        : "",
      `, paid in the vault's own asset (ceilings in code: 1% and 1 ADA; each token vault caps its own floor).`,
      fee.pending ? ` Pending change to ${fee.pending.value.rateBps / 100}% from ${when(fee.pending.applyAfter)}.` : "",
    ),
  );
}

async function fleetPanel(d: DeploymentRecord): Promise<HTMLElement> {
  const fleet = new Fleet({ ...input, wallet: wallet?.api }, fleetOf(d));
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
      const apply = await fleet.applyPending(undefined, p.value);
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

async function pendingPanel(d: DeploymentRecord, now: number): Promise<HTMLElement> {
  const card = h("section", { class: "card" }, h("h2", {}, "Waiting for your co-sign"));
  let items: { file: string; request?: PendingCosign; error?: string }[];
  try {
    items = await (await fetch("/api/pending")).json();
  } catch (err) {
    card.append(h("p", { class: "bad" }, `The co-sign queue could not be read: ${(err as Error).message}`));
    return card;
  }
  if (items.length === 0) {
    card.append(h("p", { class: "muted" }, "No refill is waiting."));
    return card;
  }
  for (const item of items) {
    try {
      // The same per-row check the CLI and the agent's MCP server apply.
      const row = item.request === undefined ? undefined : queueRow(item.file, JSON.stringify(item.request));
      if (!row?.request) throw new Error(row?.problem ?? item.error ?? "unreadable");
      card.append(pendingRow(d, item.file, row.request, now));
    } catch (err) {
      card.append(
        h("div", { class: "row" }, h("span", { class: "bad" }, `Request ${short(item.file)} is malformed and cannot be signed: ${(err as Error).message}`)),
      );
    }
  }
  return card;
}

function pendingRow(d: DeploymentRecord, file: string, p: PendingCosign, now: number): HTMLElement {
  const v = d.vaults.find((x) => x.name === p.vault);
  const amount = amountOf(p.unit, BigInt(p.amount));
  const fee = amountOf(p.unit, BigInt(p.fee));
  const expired = now >= p.validUntil;
  const button = h("button", { type: "button" }, expired ? "Expired" : "Check, co-sign and submit");
  if (expired || !v) button.setAttribute("disabled", "");
  button.addEventListener("click", async () => {
    if (!wallet) return say("Connect the owner's wallet first.");
    if (!v) return;
    try {
      // Sign only what the request says: the transaction itself is checked.
      const problems = await verifyPending(new Vault(input, v, contextOf(d)), p, await chainTime(provider));
      // The request picked is the queue file; it must name the transaction signed.
      if (file !== p.id || p.id !== p.txHash) problems.push("the request's file does not name its transaction");
      if (problems.length > 0) return say(`Not signed: ${problems.join("; ")}`);
      const hash = await signAndSubmitPartial(wallet, p.partialTx, (tx) => provider.submitTx(tx));
      await fetch(`/api/pending/${file}`, { method: "DELETE" });
      say(`Submitted ${short(hash)}.`);
    } catch (err) {
      say(`Failed: ${(err as Error).message}`);
    }
  });
  return h(
    "div",
    { class: "row" },
    h(
      "span",
      {},
      `${p.vault}: refill ${amount} to ${v && p.to === v.float ? "its float" : short(p.to)}, fee ${fee}, ` +
        (expired ? `expired ${when(p.validUntil)}; the agent must ask again` : `valid until ${when(p.validUntil)}`),
    ),
    button,
  );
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

/** The opt-in Midnight wallet: read only its DUST address and balance, to show beside its vault's link. */
function midnightBar(): HTMLElement {
  const bar = h("div", { class: "wallet" });
  if (midnight) {
    bar.append(`Midnight wallet: ${midnight.name}, DUST ${formatDust(midnight.balance)} of a ${formatDust(midnight.cap)} cap, read in this browser`);
    return bar;
  }
  const names = installedMidnightWallets();
  if (names.length === 0) {
    bar.append(h("span", { class: "muted" }, "Optional: a Midnight wallet (DApp connector) shows the agent's DUST beside its link."));
    return bar;
  }
  for (const name of names) {
    const b = h("button", { type: "button" }, `Read DUST from Midnight wallet ${name}`);
    b.addEventListener("click", async () => {
      try {
        midnight = await readMidnightWallet(name);
        midnightError = null;
      } catch (err) {
        midnightError = `${name} did not answer (${(err as Error).message})`;
        say(`Could not read the Midnight wallet: ${(err as Error).message}`);
      }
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
  const historyByVault = new Map(
    await Promise.all(
      d.vaults.map(async (v) => [v.name, await vaultHistory(new Vault(input, v, contextOf(d)), d.protocol.treasury)] as const),
    ),
  );
  // One read of the public vesting address per refresh, shared by every
  // card's drip panel and awaited by none of the panels above.
  const vesting = vestingUtxos(input, network === "mainnet" ? 1 : 0);
  vesting.catch(() => {});
  // Likewise one read of Midnight's mapping address, decoded once, for every
  // card's DUST link. The link runs on preprod only: elsewhere nothing is read.
  const mapping: Promise<MappingSnapshot> =
    network === "preprod" ? readMappingSnapshot(input) : Promise.reject(new Error(`the DUST link runs on preprod only, not ${network}`));
  mapping.catch(() => {});
  const [fleet, fees, pending, ...agents] = await Promise.all([
    fleetPanel(d),
    feesPanel(d, historyByVault),
    pendingPanel(d, now),
    ...d.vaults.map((v) => agentCard(d, v, now, historyByVault.get(v.name)!, vesting, mapping)),
  ]);
  app.replaceChildren(
    h(
      "header",
      {},
      h("h1", {}, "devex-hackathon"),
      h("p", { class: "tag" }, "Give the agent a budget, not the treasury."),
      h("p", { class: "muted" }, `${network} via ${providerName}; chain time ${when(now)}`),
      walletBar(),
      midnightBar(),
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
