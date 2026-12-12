import { useEffect, useMemo, useState } from "react";
import { NavLink, Route, Routes, useNavigate } from "react-router-dom";

import { BrowserWallet } from "@meshsdk/core";

import { api, type Account, type Agent, type Approval, type Config } from "./api";
import { lovelaceToAda, previewLossLimit } from "../src/shared/loss";
import {
  changeLimits,
  closeVault,
  cosign,
  freezeFleet,
  fundVault,
  launchFleet,
  ownerOf,
  readLoss,
  type Step,
} from "./chain";

type Overview = {
  account: Account;
  chainWrites: boolean;
  reason: string;
  protocol: { treasury: string } | null;
  fleet: { applyDelay: number } | null;
  vaults: { name: string; maxSpend: string; interval: number; cosignAbove: string; expiresAt: number; float: string }[];
  openApprovals: number;
  agents: Agent[];
  networkClock: { name: string; magic?: number; systemStart: number; slotLengthMs: number; epochLength: number } | null;
};

export function App() {
  const [account, setAccount] = useState<Account | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [walletName, setWalletName] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    api<Config>("/api/config").then(setConfig).catch((e: Error) => setError(e.message));
    api<{ account: Account | null }>("/api/session").then((r) => setAccount(r.account)).catch(() => setAccount(null));
  }, []);

  if (!account) return <SignIn config={config} error={error} onIn={setAccount} />;

  return (
    <>
      <header className="top">
        <b>devex-hackathon</b>
        <span className="pill">{config?.chainWrites ? "Local devnet" : "Preprod closed"}</span>
        <span className="sp" />
        <ThemeSwitch />
        <span className="mu mono">{short(account.address)}</span>
      </header>
      <div className="shell">
        <nav className="side">
          <Item to="/">Overview</Item>
          <Item to="/agents">Agents</Item>
          <Item to="/budget">Budget</Item>
          <Item to="/approvals">Approvals</Item>
          <Item to="/activity">Activity</Item>
          <Item to="/plan">Plan and billing</Item>
          <Item to="/settings">Settings</Item>
        </nav>
        <Routes>
          <Route path="/" element={<OverviewPage account={account} config={config} walletName={walletName} setWalletName={setWalletName} />} />
          <Route path="/agents" element={<AgentsPage />} />
          <Route path="/budget" element={<BudgetPage config={config} walletName={walletName} setWalletName={setWalletName} />} />
          <Route path="/approvals" element={<ApprovalsPage config={config} walletName={walletName} setWalletName={setWalletName} />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/plan" element={<PlanPage config={config} />} />
          <Route path="/settings" element={<SettingsPage account={account} onAccount={setAccount} onOut={() => setAccount(null)} />} />
        </Routes>
      </div>
    </>
  );
}

function Item({ to, children }: { to: string; children: string }) {
  return <NavLink to={to} end={to === "/"} className={({ isActive }) => (isActive ? "on" : "")}>{children}</NavLink>;
}

function ThemeSwitch() {
  const [dark, setDark] = useState(document.documentElement.dataset.theme === "dark");
  return (
    <label className="theme">
      <input type="checkbox" checked={dark} onChange={(e) => {
        const next = e.target.checked;
        setDark(next);
        document.documentElement.dataset.theme = next ? "dark" : "light";
        localStorage.setItem("theme", next ? "dark" : "light");
      }} />
      <i />
      <span>{dark ? "Dark" : "Light"}</span>
    </label>
  );
}

function SignIn({ config, error, onIn }: { config: Config | null; error: string; onIn: (a: Account) => void }) {
  const [busy, setBusy] = useState("");
  const [fail, setFail] = useState(error);
  const wallets = installedWallets();
  async function sign(name: string) {
    setBusy(name);
    setFail("");
    try {
      const wallet = await BrowserWallet.enable(name);
      const address = await wallet.getChangeAddress();
      const challenge = await api<{ nonce: string; message: string }>("/api/session/nonce", { method: "POST", body: JSON.stringify({ address }) });
      const signed = await wallet.signData(challenge.message, address);
      const me = await api<Account>("/api/session", { method: "POST", body: JSON.stringify({ address, nonce: challenge.nonce, signature: signed.signature, key: signed.key }) });
      onIn(me);
    } catch (e) {
      setFail(e instanceof Error ? e.message : "Sign-in failed");
    } finally {
      setBusy("");
    }
  }
  return (
    <div className="signin">
      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><div className="lab">devex-hackathon</div><ThemeSwitch /></div>
        <h1 style={{ margin: 0, fontSize: 28, letterSpacing: "-.03em" }}>Give the agent a budget, not the treasury.</h1>
        <p className="mu">Sign in with a CIP-30 wallet. The key stays in the wallet. Chain actions run on the local devnet.</p>
        {config && <p className="notice">{config.reason}</p>}
        {wallets.length === 0 && <p className="notice">No CIP-30 wallet is installed in this browser. Install Lace or Eternl, then reload.</p>}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {wallets.map((name) => (
            <button key={name} className="btn p" disabled={busy !== ""} onClick={() => sign(name)}>{busy === name ? "Waiting for the wallet" : `Sign in with ${name}`}</button>
          ))}
        </div>
        {fail && <p className="err">{fail}</p>}
      </div>
    </div>
  );
}

function OverviewPage({ account, config, walletName, setWalletName }: { account: Account; config: Config | null; walletName: string; setWalletName: (n: string) => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [agentId, setAgentId] = useState("");
  const [live, setLive] = useState("");
  const [fail, setFail] = useState("");
  const [funding, setFunding] = useState(false);
  const [fundHash, setFundHash] = useState("");
  const [steps, setSteps] = useState<Step[]>([]);
  const nav = useNavigate();
  useEffect(() => { api<Overview>("/api/overview").then((o) => { setData(o); setAgentId(o.agents[0]?.id ?? ""); }).catch((e: Error) => setFail(e.message)); }, []);
  const preview = useMemo(() => {
    const v = vaultFor(data, agentId);
    if (!v) return null;
    try {
      return lovelaceToAda(previewLossLimit({
        maxSpendAda: Number(v.maxSpend) / 1_000_000,
        periodHours: v.interval / 3_600_000,
        expiryDays: Math.max(1, Math.round((v.expiresAt - Date.now()) / 86_400_000)),
        floatAda: 0,
        now: Date.now(),
      }));
    } catch {
      return null;
    }
  }, [data, agentId]);
  async function refresh() {
    const vault = vaultFor(data, agentId);
    if (!config?.indexerUrl || !data?.networkClock || !data.protocol || !data.fleet || !vault || !walletName) return;
    setFail("");
    try {
      const owner = await ownerOf(walletName, account.address, config.indexerUrl, data.networkClock);
      const lovelace = await readLoss(owner, data.protocol as never, data.fleet as never, vault as never);
      setLive(lovelaceToAda(lovelace));
    } catch (e) {
      setFail(e instanceof Error ? e.message : "The devnet read failed");
    }
  }
  async function launch() {
    if (!config?.indexerUrl || !data?.networkClock || !walletName) return setFail("Connect a wallet and a local devnet first.");
    setFail("");
    try {
      const owner = await ownerOf(walletName, account.address, config.indexerUrl, data.networkClock);
      await launchFleet(owner, Boolean(data.protocol), (s) => setSteps((prev) => [...prev.filter((p) => p.id !== s.id), s]));
      setData(await api<Overview>("/api/overview"));
    } catch (e) {
      setFail(e instanceof Error ? e.message : "Launch failed");
    }
  }
  return (
    <main className="page">
      <h1 style={{ margin: 0, fontSize: 22 }}>Overview</h1>
      {data && data.openApprovals > 0 && (
        <div className="warn"><b>Waiting for you:</b><span>{data.openApprovals} refill{data.openApprovals === 1 ? "" : "s"} need a co-sign.</span><span className="sp" /><button className="btn p" onClick={() => nav("/approvals")}>Review</button></div>
      )}
      {config && !config.chainWrites && <p className="notice">{config.reason}</p>}
      <div className="row">
        <div className="card">
          <div className="lab">Loss limit</div>
          <div className="big">{live || preview || "—"} <small>test ADA</small></div>
          <p className="mu">{live ? "Read from the devnet just now." : "From the limits on record, before the float is counted. Refresh on the devnet for the chain figure."}</p>
        </div>
        <div className="card">
          <div className="lab">Fleet</div>
          <div className="big">{data?.fleet ? "Launched" : "Not launched"}</div>
          <p className="mu">{data?.agents.length ?? 0} connected agent{(data?.agents.length ?? 0) === 1 ? "" : "s"}</p>
        </div>
      </div>
      <div className="card">
        <div className="lab">Agents</div>
        {(data?.agents ?? []).map((a) => <div className="ag" key={a.id}><span><b>{a.name}</b> <span className="mu">· connected over MCP</span></span><span className="pill ac">Registered</span></div>)}
        {(data?.agents.length ?? 0) === 0 && <p className="mu">No agent yet. Add your own, then set its budget.</p>}
        <div className="ag">
          <WalletPick value={walletName} onChange={setWalletName} />
          <span className="sp" />
          {config?.chainWrites && <button className="btn" disabled={funding} onClick={async () => { setFail(""); setFunding(true); try { const funded = await api<{ txHash: string }>("/api/devnet/fund", { method: "POST" }); setFundHash(funded.txHash); setData(await api<Overview>("/api/overview")); } catch (e) { setFail(e instanceof Error ? e.message : "The devnet did not fund this address"); } finally { setFunding(false); } }}>{funding ? "Adding test ADA" : "Add devnet test ADA"}</button>}
          <button className="btn" disabled={!config?.chainWrites || Boolean(data?.fleet)} onClick={launch}>{data?.fleet ? "Fleet launched" : "Launch fleet"}</button>
          <button className="btn" disabled={!config?.chainWrites || !vaultFor(data, agentId)} onClick={refresh}>Refresh loss limit</button>
          <button className="btn p" onClick={() => nav("/agents")}>Add an agent</button>
        </div>
        {fundHash && <p className="notice">Funded this address. Transaction <span className="mono">{fundHash}</span></p>}
      </div>
      <Steps steps={steps} />
      {fail && <p className="err">{fail}</p>}
    </main>
  );
}

function AgentsPage() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [name, setName] = useState("");
  const [keyHash, setKeyHash] = useState("");
  const [floatAddress, setFloatAddress] = useState("");
  const [mcp, setMcp] = useState("");
  const [token, setToken] = useState("");
  const [fail, setFail] = useState("");
  useEffect(() => { api<{ agents: Agent[] }>("/api/agents").then((r) => setAgents(r.agents)).catch((e: Error) => setFail(e.message)); }, []);
  async function add() {
    setFail("");
    try {
      const res = await api<{ agent: Agent; token: string; mcp: unknown }>("/api/agents", { method: "POST", body: JSON.stringify({ name, keyHash, floatAddress }) });
      setAgents((prev) => [...prev, res.agent]);
      setToken(res.token);
      setMcp(JSON.stringify(res.mcp, null, 2));
    } catch (e) {
      setFail(e instanceof Error ? e.message : "Could not add the agent");
    }
  }
  return (
    <main className="page">
      <h1 style={{ margin: 0, fontSize: 22 }}>Add your own agent</h1>
      <ol className="mu">
        <li>On the agent's machine, run <span className="mono">just -f app/Justfile keygen</span>.</li>
        <li>Save the mnemonic it prints. Do not paste it here.</li>
        <li>Paste the key hash and the float address below.</li>
      </ol>
      <div className="card grid2">
        <label className="f">Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="research-buyer" /></label>
        <label className="f">Key hash<input className="mono" value={keyHash} onChange={(e) => setKeyHash(e.target.value.trim())} placeholder="56 hex characters" /></label>
        <label className="f">Float address<input className="mono" value={floatAddress} onChange={(e) => setFloatAddress(e.target.value.trim())} placeholder="addr_test1…" /></label>
        <div style={{ alignSelf: "end" }}><button className="btn p" onClick={add}>Register key hash</button></div>
      </div>
      {token && <p className="notice">Agent token, shown once: <span className="mono">{token}</span></p>}
      {mcp && <pre className="box">{mcp}</pre>}
      <div className="card">
        <div className="lab">Connected</div>
        {agents.map((a) => <div className="ag" key={a.id}><span><b>{a.name}</b> <span className="mu mono">{a.keyHash.slice(0, 10)}…</span></span><span className="pill">Own agent</span></div>)}
        {agents.length === 0 && <p className="mu">None yet.</p>}
      </div>
      {fail && <p className="err">{fail}</p>}
    </main>
  );
}

function BudgetPage({ config, walletName, setWalletName }: { config: Config | null; walletName: string; setWalletName: (n: string) => void }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [agentId, setAgentId] = useState("");
  const [maxSpendAda, setMax] = useState(30);
  const [periodHours, setPeriod] = useState(1);
  const [cosignAda, setCosign] = useState(8);
  const [expiryDays, setExpiry] = useState(7);
  const [depositAda, setDeposit] = useState(20);
  const [floatAda, setFloat] = useState(10);
  const [shown, setShown] = useState("");
  const [steps, setSteps] = useState<Step[]>([]);
  const [fail, setFail] = useState("");
  useEffect(() => { api<Overview>("/api/overview").then((o) => { setOverview(o); setAgentId(o.agents[0]?.id ?? ""); }).catch((e: Error) => setFail(e.message)); }, []);
  useEffect(() => {
    const t = window.setTimeout(() => {
      const q = new URLSearchParams({ maxSpendAda: String(maxSpendAda), periodHours: String(periodHours), expiryDays: String(expiryDays), floatAda: String(floatAda), now: String(Date.now()) });
      api<{ ada: string }>(`/api/loss-limit?${q}`).then((r) => setShown(r.ada)).catch(() => setShown(""));
    }, 200);
    return () => window.clearTimeout(t);
  }, [maxSpendAda, periodHours, expiryDays, floatAda]);
  async function fund() {
    if (!config?.indexerUrl || !overview?.networkClock || !overview.protocol || !overview.fleet || !walletName) return setFail("Launch the fleet on the local devnet, and pick a wallet, before funding.");
    const agent = overview.agents.find((a) => a.id === agentId);
    if (!agent) return setFail("Register an agent first.");
    setFail("");
    try {
      const owner = await ownerOf(walletName, overview.account.address, config.indexerUrl, overview.networkClock);
      await fundVault(owner, agent, { maxSpendAda, periodHours, cosignAda, expiryDays, depositAda, floatAda }, overview.protocol as never, overview.fleet as never, (s) => setSteps((prev) => [...prev.filter((p) => p.id !== s.id), s]));
      setOverview(await api<Overview>("/api/overview"));
    } catch (e) {
      setFail(e instanceof Error ? e.message : "Funding failed");
    }
  }
  async function steer(kind: "freeze" | "limits" | "close") {
    if (!config?.indexerUrl || !overview?.networkClock || !overview.fleet || !overview.protocol || !walletName) return setFail("These actions need the local devnet and a wallet.");
    const vault = vaultFor(overview, agentId);
    if (kind !== "freeze" && !vault) return setFail("No vault on record for the selected agent.");
    setFail("");
    try {
      const owner = await ownerOf(walletName, overview.account.address, config.indexerUrl, overview.networkClock);
      if (kind === "freeze") await freezeFleet(owner, overview.fleet as never, (s) => setSteps((prev) => [...prev.filter((p) => p.id !== s.id), s]));
      if (kind === "limits") await changeLimits(owner, overview.protocol as never, overview.fleet as never, vault as never, { maxSpendAda, cosignAda, expiryDays });
      if (kind === "close") await closeVault(owner, overview.protocol as never, overview.fleet as never, vault as never);
      setOverview(await api<Overview>("/api/overview"));
    } catch (e) {
      setFail(e instanceof Error ? e.message : "The wallet step failed");
    }
  }
  return (
    <main className="page">
      <h1 style={{ margin: 0, fontSize: 22 }}>Budget</h1>
      <div className="card">
        <div className="lab">Loss limit, live</div>
        <div className="big">{shown || "—"} <small>test ADA</small></div>
        <p className="mu">The most a stolen agent key could take before it expires, from these limits and the float you will fund. Same function the vault uses.</p>
      </div>
      <div className="card grid2">
        <label className="f">Agent
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            {overview?.agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label className="f">Budget ADA per period<input type="number" min={1} value={maxSpendAda} onChange={(e) => setMax(Number(e.target.value))} /></label>
        <label className="f">Period hours<input type="number" min={1} value={periodHours} onChange={(e) => setPeriod(Number(e.target.value))} /></label>
        <label className="f">Co-sign above ADA<input type="number" min={0} value={cosignAda} onChange={(e) => setCosign(Number(e.target.value))} /></label>
        <label className="f">Key expiry days<input type="number" min={1} value={expiryDays} onChange={(e) => setExpiry(Number(e.target.value))} /></label>
        <label className="f">Deposit into the vault, ADA<input type="number" min={1} value={depositAda} onChange={(e) => setDeposit(Number(e.target.value))} /></label>
        <label className="f">Float, ADA<input type="number" min={0} value={floatAda} onChange={(e) => setFloat(Number(e.target.value))} /></label>
        <WalletPick value={walletName} onChange={setWalletName} />
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button className="btn p" disabled={!config?.chainWrites} onClick={fund}>Fund and go live</button>
        <button className="btn" disabled={!config?.chainWrites} onClick={() => steer("freeze")}>Freeze all agents</button>
        <button className="btn" disabled={!config?.chainWrites} onClick={() => steer("limits")}>Change limits</button>
        <button className="btn danger" disabled={!config?.chainWrites} onClick={() => steer("close")}>Close vault</button>
      </div>
      <p className="mu">Funding signs once to add the agent, once to apply that change, once to create and fund, and once to publish reference scripts. A new devnet also signs the fee settings and the fleet first. A vault locks about 75.48 test ADA in reference scripts and stake deposits, and that comes back when you close, on top of the deposit and float you set.</p>
      <Steps steps={steps} />
      {fail && <p className="err">{fail}</p>}
    </main>
  );
}

function ApprovalsPage({ config, walletName, setWalletName }: { config: Config | null; walletName: string; setWalletName: (n: string) => void }) {
  const [rows, setRows] = useState<Approval[]>([]);
  const [fail, setFail] = useState("");
  const [overview, setOverview] = useState<Overview | null>(null);
  async function load() {
    const [a, o] = await Promise.all([api<{ approvals: Approval[] }>("/api/approvals"), api<Overview>("/api/overview")]);
    setRows(a.approvals);
    setOverview(o);
  }
  useEffect(() => { load().catch((e: Error) => setFail(e.message)); }, []);
  async function decline(id: string) {
    setFail("");
    try { await api(`/api/approvals/${id}/decline`, { method: "POST" }); await load(); } catch (e) { setFail(e instanceof Error ? e.message : "Decline failed"); }
  }
  async function approve(row: Approval) {
    const vault = overview?.vaults.find((v) => v.name === row.request.vault);
    if (!config?.indexerUrl || !overview?.networkClock || !overview.protocol || !overview.fleet || !vault || !walletName) {
      return setFail("Pick a wallet. Approve checks the refill, then signs it. It is not sent without that signature.");
    }
    setFail("");
    try {
      const owner = await ownerOf(walletName, overview.account.address, config.indexerUrl, overview.networkClock);
      await cosign(owner, row.request, overview.protocol as never, overview.fleet as never, vault as never);
      await load();
    } catch (e) {
      setFail(e instanceof Error ? e.message : "The wallet did not sign");
    }
  }
  const open = rows.filter((r) => r.status === "open");
  return (
    <main className="page">
      <h1 style={{ margin: 0, fontSize: 22 }}>Approvals</h1>
      <p className="mu">Co-sign requests live on this server. You still sign each one in your wallet. Declining ends it and sends nothing.</p>
      <WalletPick value={walletName} onChange={setWalletName} />
      {open.length === 0 && <p className="notice">Nothing is waiting for you.</p>}
      {open.map((r) => (
        <div className="warn" key={r.id}>
          <div><b>{r.request.vault}</b> asks for {ada(r.request.amount)} plus a fee of {ada(r.request.fee)}, above the co-sign amount.</div>
          <span className="sp" />
          <button className="btn p" onClick={() => approve(r)}>Approve and sign</button>
          <button className="btn" onClick={() => decline(r.id)}>Decline</button>
        </div>
      ))}
      {rows.filter((r) => r.status !== "open").map((r) => <div className="ag" key={r.id}><span className="mono">{r.id.slice(0, 12)}…</span><span className="pill">{r.status}</span></div>)}
      {fail && <p className="err">{fail}</p>}
    </main>
  );
}

function ActivityPage() {
  const [rows, setRows] = useState<{ id: string; label: string; txHash: string; at: string }[]>([]);
  const [fail, setFail] = useState("");
  useEffect(() => { api<{ activity: typeof rows }>("/api/activity").then((r) => setRows(r.activity)).catch((e: Error) => setFail(e.message)); }, []);
  return (
    <main className="page">
      <h1 style={{ margin: 0, fontSize: 22 }}>Activity</h1>
      <p className="mu">Each row is a transaction signed from this app, or a co-sign you declined. On the local devnet there is no public explorer; the hash is the link to the chain record.</p>
      <div className="card">
        {rows.map((r) => <div className="ag" key={r.id}><span>{r.label}<br /><span className="mono mu">{r.txHash}</span></span><span className="mu">{r.at.slice(0, 16).replace("T", " ")} UTC</span></div>)}
        {rows.length === 0 && <p className="mu">No transactions yet.</p>}
      </div>
      {fail && <p className="err">{fail}</p>}
    </main>
  );
}

function PlanPage({ config }: { config: Config | null }) {
  const price = config?.priceUsdPerAgent ?? 12;
  return (
    <main className="page">
      <h1 style={{ margin: 0, fontSize: 22 }}>Plan and billing</h1>
      <div className="card">
        <div className="lab">Price</div>
        <div className="big">${price} <small>per agent a month</small></div>
        <p className="mu">No free tier. Five agents cost ${price * 5} a month. Payment is in test ADA, and the charge itself is not open in this build.</p>
      </div>
    </main>
  );
}

function SettingsPage({ account, onAccount, onOut }: { account: Account; onAccount: (a: Account) => void; onOut: () => void }) {
  const [email, setEmail] = useState(account.email ?? "");
  const [note, setNote] = useState("");
  const [fail, setFail] = useState("");
  async function save() {
    setFail("");
    try {
      const me = await api<Account>("/api/me", { method: "PATCH", body: JSON.stringify({ email }) });
      onAccount(me);
      setNote(me.email ? "Saved. Mail is not sent from this app yet." : "Cleared.");
    } catch (e) {
      setFail(e instanceof Error ? e.message : "Could not save");
    }
  }
  return (
    <main className="page">
      <h1 style={{ margin: 0, fontSize: 22 }}>Settings</h1>
      <div className="card">
        <div className="lab">Wallet</div>
        <p className="mono">{account.address}</p>
        <p className="mu">Sign-in is the wallet. There is no password.</p>
      </div>
      <div className="card">
        <label className="f">Email for alerts, optional<input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
        <p className="mu">Stored on this server for alerts. Nothing is emailed yet.</p>
        <button className="btn p" onClick={save}>Save email</button>
        {note && <p className="notice">{note}</p>}
      </div>
      <button className="btn" onClick={async () => { await api("/api/session", { method: "DELETE" }); onOut(); }}>Sign out</button>
      {fail && <p className="err">{fail}</p>}
    </main>
  );
}

function vaultFor(data: Overview | null, agentId: string) {
  const agent = data?.agents.find((a) => a.id === agentId);
  return data?.vaults.find((v) => v.name === agent?.name);
}

function installedWallets(): string[] {
  const cardano = (window as unknown as { cardano?: Record<string, { enable?: unknown }> }).cardano ?? {};
  return Object.entries(cardano).filter(([, w]) => typeof w?.enable === "function").map(([name]) => name);
}

function WalletPick({ value, onChange }: { value: string; onChange: (n: string) => void }) {
  const wallets = installedWallets();
  return (
    <label className="f">Wallet for signatures
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose</option>
        {wallets.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </label>
  );
}

function Steps({ steps }: { steps: Step[] }) {
  if (steps.length === 0) return null;
  return <div className="steps">{steps.map((s) => <div className={`step ${s.state}`} key={s.id}><span>{s.label}</span><span className="mu">{s.state}{s.detail ? ` · ${s.detail.slice(0, 18)}` : ""}</span></div>)}</div>;
}

function short(address: string): string {
  return address.length > 16 ? `${address.slice(0, 12)}…${address.slice(-6)}` : address;
}

function ada(units?: string): string {
  if (!units) return "—";
  const n = BigInt(units);
  return `${lovelaceToAda(n)} ADA`;
}
