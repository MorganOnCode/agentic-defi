import { useEffect, useMemo, useState, type ReactNode } from "react";
import { NavLink, Route, Routes, useNavigate } from "react-router-dom";

import { BrowserWallet } from "@meshsdk/core";

import { api, type Account, type Agent, type Approval, type Config } from "./api";
import { Icon, Mark, Wordmark } from "./brand";
import { lovelaceToAda, previewLossLimit } from "../src/shared/loss";
import {
  changeLimits,
  closeVault,
  cosign,
  fleetFrozen,
  fundVault,
  launchFleet,
  ownerOf,
  readLoss,
  steerFleet,
  type Step,
} from "./chain";

type VaultRow = { name: string; maxSpend: string; interval: number; cosignAbove: string; expiresAt: number; float: string };

type Overview = {
  account: Account;
  chainWrites: boolean;
  reason: string;
  protocol: { treasury: string } | null;
  fleet: { applyDelay: number } | null;
  vaults: VaultRow[];
  openApprovals: number;
  agents: Agent[];
  networkClock: { name: string; magic?: number; systemStart: number; slotLengthMs: number; epochLength: number } | null;
  ownerLovelace: string | null;
};

// The launch needs the fee settings, the fleet and one vault's reference
// scripts, stake deposits, deposit and float: about 140 test ADA in all, the
// amount the devnet button adds. Below this the checklist asks for funds first.
const LAUNCH_LOVELACE = 120_000_000n;

export function App() {
  const [account, setAccount] = useState<Account | null>(null);
  const [checked, setChecked] = useState(false);
  const [config, setConfig] = useState<Config | null>(null);
  const [walletName, setWalletName] = useState(() => installedWallets()[0] ?? "");
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(0);

  useEffect(() => {
    api<Config>("/api/config").then(setConfig).catch((e: Error) => setError(e.message));
    api<{ account: Account | null }>("/api/session")
      .then((r) => setAccount(r.account))
      .catch(() => setAccount(null))
      .finally(() => setChecked(true));
  }, []);
  useEffect(() => {
    if (!account) return;
    const load = () => api<{ approvals: Approval[] }>("/api/approvals").then((r) => setWaiting(r.approvals.filter((a) => a.status === "open").length)).catch(() => {});
    load();
    const t = window.setInterval(load, 15000);
    return () => window.clearInterval(t);
  }, [account]);

  if (!checked) return <div className="boot"><Mark size={36} /></div>;
  if (!account) return <SignIn config={config} error={error} onIn={setAccount} />;

  const wallet = { walletName, setWalletName };
  return (
    <div className="app">
      <header className="top">
        <Wordmark />
        <span className={`pill ${config?.chainWrites ? "" : "wa"}`}>{config?.chainWrites ? "Local devnet" : "Preprod opens 13 Dec"}</span>
        <span className="sp" />
        <ThemeSwitch />
        <span className="who"><Icon name="wallet" size={16} /><span className="mono">{short(account.address)}</span></span>
      </header>
      <div className="shell">
        <nav className="side" aria-label="Main">
          <Item to="/" icon="home">Overview</Item>
          <Item to="/agents" icon="agents">Agents</Item>
          <Item to="/budget" icon="allowance">Budget</Item>
          <Item to="/approvals" icon="approvals" count={waiting}>Approvals</Item>
          <Item to="/activity" icon="activity">Activity</Item>
          <Item to="/plan" icon="plan">Plan and billing</Item>
          <Item to="/settings" icon="settings">Settings</Item>
          <div className="side-foot">
            <span className="mu">Love your agents.</span>
            <span className="mu">Gate their spending.</span>
            <a href="https://lovegate.one/" target="_blank" rel="noreferrer">lovegate.one</a>
          </div>
        </nav>
        <Routes>
          <Route path="/" element={<OverviewPage account={account} config={config} {...wallet} />} />
          <Route path="/agents" element={<AgentsPage config={config} />} />
          <Route path="/budget" element={<BudgetPage config={config} {...wallet} />} />
          <Route path="/approvals" element={<ApprovalsPage config={config} {...wallet} onCount={setWaiting} />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/plan" element={<PlanPage config={config} />} />
          <Route path="/settings" element={<SettingsPage account={account} onAccount={setAccount} onOut={() => setAccount(null)} {...wallet} />} />
        </Routes>
      </div>
    </div>
  );
}

function Item({ to, icon, count, children }: { to: string; icon: string; count?: number; children: string }) {
  return (
    <NavLink to={to} end={to === "/"} className={({ isActive }) => (isActive ? "on" : "")}>
      <Icon name={icon} />
      <span>{children}</span>
      {count ? <span className="count" aria-label={`${count} waiting`}>{count}</span> : null}
    </NavLink>
  );
}

function ThemeSwitch() {
  const [dark, setDark] = useState(document.documentElement.dataset.theme === "dark");
  return (
    <label className="theme">
      <input type="checkbox" checked={dark} onChange={(e) => {
        const next = e.target.checked;
        setDark(next);
        document.documentElement.dataset.theme = next ? "dark" : "light";
        try { localStorage.setItem("theme", next ? "dark" : "light"); } catch { /* private window */ }
      }} />
      <i />
      <span>{dark ? "Dark" : "Light"}</span>
    </label>
  );
}

function PageHead({ title, lead, children }: { title: string; lead: string; children?: ReactNode }) {
  return (
    <div className="head">
      <div>
        <h1>{title}</h1>
        <p className="mu">{lead}</p>
      </div>
      {children}
    </div>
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
      setFail(errorText(e, "Sign-in failed"));
    } finally {
      setBusy("");
    }
  }
  return (
    <div className="signin">
      <section className="hero">
        <div className="hero-top"><Wordmark /><ThemeSwitch /></div>
        <div className="hero-body">
          <p className="eyebrow">Spending controls for AI agents</p>
          <h1>Love your agents. <span>Gate their spending.</span></h1>
          <p className="lead">LG1 gives each agent its own allowance on Cardano. You set how much, how often and until when. Anything bigger waits for you.</p>
          <ul className="rules">
            <li><Icon name="allowance" /><div><b>An allowance per period</b><span>The vault refuses more than the agent's budget for the hour, day or week.</span></div></li>
            <li><Icon name="hand" /><div><b>Ask first above an amount</b><span>Bigger refills wait for your signature in your own wallet.</span></div></li>
            <li><Icon name="clock" /><div><b>A curfew on every key</b><span>An agent key stops working on the date you set.</span></div></li>
            <li><Icon name="pause" /><div><b>Ground them in one step</b><span>Freeze every agent at once, and close a vault to take the funds back.</span></div></li>
          </ul>
        </div>
        <p className="mu hero-foot">The rules run in the vault's on-chain scripts, so they hold even if this site is offline.</p>
      </section>
      <section className="door">
        <div className="card door-card">
          <h2>Sign in</h2>
          <p className="mu">Use a Cardano wallet. There is no password: your wallet signs a one-time message, and the key never leaves it.</p>
          {wallets.length === 0 && <p className="notice">No CIP-30 wallet is installed in this browser. Install Lace or Eternl, then reload this page.</p>}
          <div className="wallets">
            {wallets.map((name) => (
              <button key={name} className="btn p lg" disabled={busy !== ""} onClick={() => sign(name)}>
                <Icon name="wallet" />{busy === name ? "Waiting for the wallet" : `Sign in with ${name}`}
              </button>
            ))}
          </div>
          {fail && <p className="err">{fail}</p>}
          {config && <p className="fine">{config.reason}</p>}
          <p className="fine">$12 per agent a month. Test ADA only while LG1 is on testnet.</p>
        </div>
      </section>
    </div>
  );
}

function OverviewPage({ account, config, walletName, setWalletName }: { account: Account; config: Config | null; walletName: string; setWalletName: (n: string) => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [agentId, setAgentId] = useState("");
  const [live, setLive] = useState("");
  const [fail, setFail] = useState("");
  const [funding, setFunding] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [fundHash, setFundHash] = useState("");
  const [steps, setSteps] = useState<Step[]>([]);
  const nav = useNavigate();
  const reload = () => api<Overview>("/api/overview").then((o) => { setData(o); setAgentId((cur) => cur || (o.agents[0]?.id ?? "")); });
  useEffect(() => { reload().catch((e: Error) => setFail(e.message)); }, []);
  const frozen = useFrozen(config, data);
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
    if (!config?.indexerUrl || !data?.networkClock || !data.protocol || !data.fleet || !vault || !walletName) return setFail("Pick a wallet in Settings first.");
    setFail("");
    try {
      const owner = await ownerOf(walletName, account.address, config.indexerUrl, data.networkClock);
      const lovelace = await readLoss(owner, data.protocol as never, data.fleet as never, vault as never);
      setLive(lovelaceToAda(lovelace));
    } catch (e) {
      setFail(errorText(e, "The devnet read failed"));
    }
  }
  async function fund() {
    setFail("");
    setFunding(true);
    try {
      const funded = await api<{ txHash: string }>("/api/devnet/fund", { method: "POST" });
      setFundHash(funded.txHash);
      await reload();
    } catch (e) {
      setFail(errorText(e, "The devnet did not fund this address"));
    } finally {
      setFunding(false);
    }
  }
  async function launch() {
    if (!config?.indexerUrl || !data?.networkClock || !walletName) return setFail("Pick a wallet and connect a local devnet first.");
    setFail("");
    setLaunching(true);
    try {
      const owner = await ownerOf(walletName, account.address, config.indexerUrl, data.networkClock);
      await launchFleet(owner, Boolean(data.protocol), (s) => setSteps((prev) => [...prev.filter((p) => p.id !== s.id), s]));
      await reload();
    } catch (e) {
      setFail(errorText(e, "Launch failed"));
    } finally {
      setLaunching(false);
    }
  }
  const balance = data?.ownerLovelace ? BigInt(data.ownerLovelace) : null;
  const funded = balance !== null && balance >= LAUNCH_LOVELACE;
  const hasAgent = (data?.agents.length ?? 0) > 0;
  const hasVault = (data?.vaults.length ?? 0) > 0;
  const setup: { id: string; title: string; text: string; done: boolean; action?: ReactNode }[] = [
    {
      id: "funds",
      title: "Add test ADA to your wallet",
      text: balance === null ? "Your wallet pays the launch fees, the vault deposit and its float." : `Your wallet holds ${lovelaceToAda(balance)} test ADA. The launch and a first vault use about 130.`,
      done: funded || Boolean(data?.fleet),
      action: config?.chainWrites ? <button className="btn" disabled={funding} onClick={fund}>{funding ? "Adding test ADA" : "Add devnet test ADA"}</button> : null,
    },
    {
      id: "fleet",
      title: "Launch your fleet",
      text: "One on-chain record lists the agents you trust and lets you freeze them all at once.",
      done: Boolean(data?.fleet),
      action: <button className="btn" disabled={!config?.chainWrites || Boolean(data?.fleet) || launching || !walletName} onClick={launch}>{data?.fleet ? "Fleet launched" : launching ? "Launching" : "Launch fleet"}</button>,
    },
    {
      id: "agent",
      title: "Connect an agent",
      text: "Make the agent's key on its own machine, then register its key hash here.",
      done: hasAgent,
      action: <button className="btn" onClick={() => nav("/agents")}>Add an agent</button>,
    },
    {
      id: "vault",
      title: "Set its budget and fund it",
      text: "Choose the allowance, the ask-first amount and the curfew. The vault enforces them.",
      done: hasVault,
      action: <button className="btn" disabled={!hasAgent || !data?.fleet} onClick={() => nav("/budget")}>Set the budget</button>,
    },
  ];
  const doneCount = setup.filter((s) => s.done).length;
  return (
    <main className="page">
      <PageHead title="Overview" lead="Your agents, what they may spend, and what waits for you." />
      {data && data.openApprovals > 0 && (
        <div className="warn"><Icon name="hand" /><b>Waiting for you:</b><span>{data.openApprovals} refill{data.openApprovals === 1 ? "" : "s"} need{data.openApprovals === 1 ? "s" : ""} your co-sign.</span><span className="sp" /><button className="btn p" onClick={() => nav("/approvals")}>Review</button></div>
      )}
      {config && !config.chainWrites && <p className="notice">{config.reason}</p>}
      <div className="stats">
        <div className="card stat hero-stat">
          <div className="lab">Loss limit</div>
          <div className="big">{live || preview || "—"} <small>test ADA</small></div>
          <p className="mu">{live ? "Read from the chain just now." : hasVault ? "From the limits on record. Refresh to count the float on chain." : "The most a stolen agent key could take. Set a budget to see it."}</p>
          {hasVault && <button className="btn sm" disabled={!config?.chainWrites || !walletName} onClick={refresh}>Refresh loss limit</button>}
        </div>
        <div className="card stat">
          <div className="lab">Agents</div>
          <div className="big">{data?.agents.length ?? "—"}</div>
          <p className="mu">{data?.vaults.length ?? 0} with a funded vault</p>
        </div>
        <div className="card stat">
          <div className="lab">Waiting for you</div>
          <div className="big">{data?.openApprovals ?? "—"}</div>
          <p className="mu">Refills above the ask-first amount</p>
        </div>
        <div className="card stat">
          <div className="lab">Fleet</div>
          <div className="big sm">{!data?.fleet ? "Not launched" : frozen ? "Frozen" : "Running"}</div>
          <p className="mu">{!data?.fleet ? "Launch it to add agents" : frozen ? "No vault pays. Unfreeze it from Budget" : "Freeze it from Budget"}</p>
        </div>
      </div>
      {doneCount < setup.length && (
        <section className="card">
          <div className="card-head"><div><h2>Get set up</h2><p className="mu">{doneCount} of {setup.length} done. Each chain step is one signature in your wallet.</p></div><div className="meter" aria-hidden="true"><i style={{ width: `${(doneCount / setup.length) * 100}%` }} /></div></div>
          <ol className="setup">
            {setup.map((s, i) => (
              <li key={s.id} className={s.done ? "done" : ""}>
                <span className="dot">{s.done ? <Icon name="check" size={14} /> : i + 1}</span>
                <div><b>{s.title}</b><span className="mu">{s.text}</span></div>
                {!s.done && s.action}
              </li>
            ))}
          </ol>
          {config?.chainWrites && !walletName && <p className="notice">Pick the wallet that signs in Settings, or install a CIP-30 wallet.</p>}
          {fundHash && <p className="notice">Added test ADA to your wallet in transaction <span className="mono">{fundHash}</span>.</p>}
        </section>
      )}
      <section className="card">
        <div className="card-head"><h2>Agents</h2><button className="btn p" onClick={() => nav("/agents")}>Add an agent</button></div>
        <AgentTable data={data} />
      </section>
      <Steps steps={steps} />
      {fail && <p className="err">{fail}</p>}
      <span hidden><WalletPick value={walletName} onChange={setWalletName} /></span>
    </main>
  );
}

function AgentTable({ data }: { data: Overview | null }) {
  const agents = data?.agents ?? [];
  if (agents.length === 0) return <div className="empty"><Icon name="agents" size={28} /><b>No agents yet</b><span className="mu">Connect your own agent over MCP. It gets a key of its own, never yours.</span></div>;
  return (
    <table className="tbl">
      <thead><tr><th>Agent</th><th>Allowance</th><th>Ask first above</th><th>Curfew</th><th>Status</th></tr></thead>
      <tbody>
        {agents.map((a) => {
          const v = data?.vaults.find((x) => x.name === a.name);
          return (
            <tr key={a.id}>
              <td><b>{a.name}</b><br /><span className="mono mu">{a.keyHash.slice(0, 12)}…</span></td>
              <td data-label="Allowance">{v ? `${ada(v.maxSpend)} per ${hours(v.interval)}` : "—"}</td>
              <td data-label="Ask first above">{v ? ada(v.cosignAbove) : "—"}</td>
              <td data-label="Curfew">{v ? new Date(v.expiresAt).toISOString().slice(0, 10) : "—"}</td>
              <td>{v ? <span className="pill">Live</span> : <span className="pill wa">No budget yet</span>}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function AgentsPage({ config }: { config: Config | null }) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [name, setName] = useState("");
  const [keyHash, setKeyHash] = useState("");
  const [floatAddress, setFloatAddress] = useState("");
  const [mcp, setMcp] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState("");
  useEffect(() => { api<{ agents: Agent[] }>("/api/agents").then((r) => setAgents(r.agents)).catch((e: Error) => setFail(e.message)); }, []);
  async function add() {
    setFail("");
    setBusy(true);
    try {
      const res = await api<{ agent: Agent; token: string; mcp: unknown }>("/api/agents", { method: "POST", body: JSON.stringify({ name, keyHash, floatAddress }) });
      setAgents((prev) => [...prev, res.agent]);
      setToken(res.token);
      setMcp(JSON.stringify(res.mcp, null, 2));
      setName("");
      setKeyHash("");
      setFloatAddress("");
    } catch (e) {
      setFail(errorText(e, "Could not add the agent"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="page">
      <PageHead title="Agents" lead="Each agent gets a key of its own and a vault with your rules. It never holds your wallet key." />
      <section className="card">
        <div className="card-head"><div><h2>Connect your own agent</h2><p className="mu">Three steps. The agent's secret words stay on its machine.</p></div><span className="pill ac"><Icon name="plug" size={14} /> MCP</span></div>
        <ol className="how">
          <li><span className="dot">1</span><div><b>Make the agent's key on its machine</b><pre className="box">just -f app/Justfile keygen</pre><span className="mu">It prints a mnemonic, a key hash and a float address. Save the mnemonic where only the agent can read it.</span></div></li>
          <li><span className="dot">2</span><div><b>Register the key hash and float address</b><span className="mu">Never paste the mnemonic here; the server refuses it.</span></div></li>
          <li><span className="dot">3</span><div><b>Add the MCP settings to the agent</b><span className="mu">After you register, LG1 shows them with the agent's token. Then set its budget.</span></div></li>
        </ol>
        <div className="grid2">
          <label className="f">Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="research-buyer" /></label>
          <label className="f">Key hash<input className="mono" value={keyHash} onChange={(e) => setKeyHash(e.target.value.trim())} placeholder="56 hex characters" /></label>
          <label className="f wide">Float address<input className="mono" value={floatAddress} onChange={(e) => setFloatAddress(e.target.value.trim())} placeholder="addr_test1…" /></label>
        </div>
        <div className="actions"><button className="btn p" disabled={busy || !name || !keyHash || !floatAddress} onClick={add}>{busy ? "Registering" : "Register key hash"}</button></div>
        {fail && <p className="err">{fail}</p>}
      </section>
      {token && (
        <section className="card accent">
          <h2>Connect it over MCP</h2>
          <p className="notice">Agent token, shown once: <span className="mono">{token}</span> <Copy text={token} /></p>
          <p className="mu">Paste this into the agent's MCP client settings, with the mnemonic keygen printed in place of the placeholder. The agent can then check its budget, refill its float and pay sellers{config?.chainWrites ? " on the local devnet" : ""}.</p>
          <div className="code"><pre className="box">{mcp}</pre><Copy text={mcp} /></div>
        </section>
      )}
      <section className="card">
        <div className="card-head"><h2>Connected</h2><span className="mu">{agents.length} agent{agents.length === 1 ? "" : "s"} · ${(config?.priceUsdPerAgent ?? 12) * agents.length} a month</span></div>
        {agents.length === 0 ? (
          <div className="empty"><Icon name="agents" size={28} /><b>None yet</b><span className="mu">Register a key hash above.</span></div>
        ) : (
          <table className="tbl">
            <thead><tr><th>Agent</th><th>Key hash</th><th>Added</th><th>Kind</th></tr></thead>
            <tbody>{agents.map((a) => <tr key={a.id}><td><b>{a.name}</b></td><td className="mono" data-label="Key hash">{a.keyHash.slice(0, 16)}…</td><td data-label="Added">{a.createdAt.slice(0, 10)}</td><td><span className="pill ac">Own agent</span></td></tr>)}</tbody>
          </table>
        )}
      </section>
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
  const [busy, setBusy] = useState("");
  const [done, setDone] = useState("");
  const [fail, setFail] = useState("");
  const reload = () => api<Overview>("/api/overview").then((o) => { setOverview(o); setAgentId((cur) => cur || (o.agents[0]?.id ?? "")); });
  useEffect(() => { reload().catch((e: Error) => setFail(e.message)); }, []);
  useEffect(() => {
    const t = window.setTimeout(() => {
      const q = new URLSearchParams({ maxSpendAda: String(maxSpendAda), periodHours: String(periodHours), expiryDays: String(expiryDays), floatAda: String(floatAda), now: String(Date.now()) });
      api<{ ada: string }>(`/api/loss-limit?${q}`).then((r) => setShown(r.ada)).catch(() => setShown(""));
    }, 200);
    return () => window.clearTimeout(t);
  }, [maxSpendAda, periodHours, expiryDays, floatAda]);
  const vault = vaultFor(overview, agentId);
  const frozen = useFrozen(config, overview, busy);
  const ready = Boolean(overview && config?.chainWrites && walletName);
  const onStep = (s: Step) => setSteps((prev) => [...prev.filter((p) => p.id !== s.id), s]);
  async function run(kind: string, work: () => Promise<string | void>) {
    setFail("");
    setDone("");
    setBusy(kind);
    try {
      const result = await work();
      await reload();
      if (typeof result === "string") setDone(result);
    } catch (e) {
      setFail(errorText(e, "The wallet step failed"));
    } finally {
      setBusy("");
    }
  }
  function owner() {
    if (!config?.indexerUrl || !overview?.networkClock || !overview.protocol || !overview.fleet || !walletName) throw new Error("Launch the fleet on the local devnet, and pick a wallet, first.");
    return ownerOf(walletName, overview.account.address, config.indexerUrl, overview.networkClock);
  }
  const fund = () => run("fund", async () => {
    const agent = overview?.agents.find((a) => a.id === agentId);
    if (!agent) throw new Error("Register an agent first.");
    await fundVault(await owner(), agent, { maxSpendAda, periodHours, cosignAda, expiryDays, depositAda, floatAda }, overview!.protocol as never, overview!.fleet as never, onStep);
    return `${agent.name} is live with its budget.`;
  });
  const limits = () => run("limits", async () => {
    if (!vault) throw new Error("No vault on record for the selected agent.");
    onStep({ id: "limits", label: "Change limits", state: "signing" });
    const tx = await changeLimits(await owner(), overview!.protocol as never, overview!.fleet as never, vault as never, { maxSpendAda, cosignAda, expiryDays });
    onStep({ id: "limits", label: "Change limits", state: "done", detail: tx });
    return `New limits are on chain in transaction ${tx}.`;
  });
  const steer = (kind: "freeze" | "unfreeze") => run(kind, async () => {
    await steerFleet(await owner(), overview!.fleet as never, kind, onStep);
    return kind === "freeze" ? "Every agent in the fleet is frozen. No vault pays until you unfreeze." : "The fleet runs again. Each vault pays within its own limits.";
  });
  const close = () => run("close", async () => {
    if (!vault) throw new Error("No vault on record for the selected agent.");
    onStep({ id: "close", label: "Close the vault", state: "signing" });
    const tx = await closeVault(await owner(), overview!.protocol as never, overview!.fleet as never, vault as never);
    onStep({ id: "close", label: "Close the vault", state: "done", detail: tx });
    return `The vault is closed. Its balance and stake deposits are back in your wallet (transaction ${tx}).`;
  });
  return (
    <main className="page">
      <PageHead title="Budget" lead="The house rules for one agent. The vault's scripts enforce them on chain." />
      <div className="budget">
        <section className="card">
          <label className="f">Agent
            <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
              {overview?.agents.length === 0 && <option value="">Register an agent first</option>}
              {overview?.agents.map((a) => <option key={a.id} value={a.id}>{a.name}{overview.vaults.some((v) => v.name === a.name) ? " · live" : ""}</option>)}
            </select>
          </label>
          <fieldset><legend><Icon name="allowance" size={16} /> Allowance</legend>
            <label className="f">Budget per period, ADA<input type="number" min={1} value={maxSpendAda} onChange={(e) => setMax(Number(e.target.value))} /></label>
            <label className="f">Period, hours<input type="number" min={1} value={periodHours} onChange={(e) => setPeriod(Number(e.target.value))} /></label>
          </fieldset>
          <fieldset><legend><Icon name="hand" size={16} /> Ask first and curfew</legend>
            <label className="f">Co-sign above, ADA<input type="number" min={0} value={cosignAda} onChange={(e) => setCosign(Number(e.target.value))} /></label>
            <label className="f">Key expiry, days<input type="number" min={1} value={expiryDays} onChange={(e) => setExpiry(Number(e.target.value))} /></label>
          </fieldset>
          <fieldset><legend><Icon name="wallet" size={16} /> Funding</legend>
            <label className="f">Deposit into the vault, ADA<input type="number" min={1} value={depositAda} onChange={(e) => setDeposit(Number(e.target.value))} /></label>
            <label className="f">Float, ADA<input type="number" min={0} value={floatAda} onChange={(e) => setFloat(Number(e.target.value))} /></label>
          </fieldset>
        </section>
        <aside className="side-col">
          <section className="card hero-stat">
            <div className="lab">Loss limit, live</div>
            <div className="big">{shown || "—"} <small>test ADA</small></div>
            <p className="mu">The most a stolen agent key could take before its curfew, from these limits and the float. The same function the vault uses.</p>
          </section>
          <section className="card">
            {vault ? (
              <>
                <p className="mu">This agent is live. Change limits signs once with the numbers on the left.</p>
                <button className="btn p wide" disabled={!ready || busy !== ""} onClick={limits}>{busy === "limits" ? "Changing limits" : "Change limits"}</button>
              </>
            ) : (
              <>
                <p className="mu">Funding signs four times: add the agent to the fleet, apply that change, create and fund the vault, publish its reference scripts.</p>
                <button className="btn p wide" disabled={!ready || busy !== "" || !agentId} onClick={fund}>{busy === "fund" ? "Funding" : "Fund and go live"}</button>
              </>
            )}
            <p className="fine">A vault also sets aside about 75.48 test ADA. Closing returns 7.51 of it; 67.97 stays in reference-script outputs that only your key can spend.</p>
          </section>
        </aside>
      </div>
      <Steps steps={steps} />
      {done && <p className="ok">{done}</p>}
      {fail && <p className="err">{fail}</p>}
      <section className="card danger-zone">
        <h2>Ground and close</h2>
        <div className="zone-row">
          {frozen ? (
            <>
              <div><b>Unfreeze all agents</b><span className="mu">The fleet is frozen. Unfreezing lets every vault pay again within its limits. Takes two signatures.</span></div>
              <button className="btn" disabled={!ready || busy !== "" || !overview?.fleet} onClick={() => steer("unfreeze")}>{busy === "unfreeze" ? "Unfreezing" : "Unfreeze all agents"}</button>
            </>
          ) : (
            <>
              <div><b>Freeze all agents</b><span className="mu">Stops every vault in the fleet from paying. Takes two signatures.</span></div>
              <button className="btn" disabled={!ready || busy !== "" || !overview?.fleet || frozen === null} onClick={() => steer("freeze")}>{busy === "freeze" ? "Freezing" : "Freeze all agents"}</button>
            </>
          )}
        </div>
        <div className="zone-row">
          <div><b>Close this vault</b><span className="mu">Ends this agent's budget and returns the vault's balance and stake deposits to your wallet.</span></div>
          <button className="btn danger" disabled={!ready || busy !== "" || !vault} onClick={close}>{busy === "close" ? "Closing" : "Close vault"}</button>
        </div>
      </section>
      <span hidden><WalletPick value={walletName} onChange={setWalletName} /></span>
    </main>
  );
}

function ApprovalsPage({ config, walletName, onCount }: { config: Config | null; walletName: string; setWalletName: (n: string) => void; onCount: (n: number) => void }) {
  const [rows, setRows] = useState<Approval[]>([]);
  const [fail, setFail] = useState("");
  const [busy, setBusy] = useState("");
  const [overview, setOverview] = useState<Overview | null>(null);
  async function load() {
    const [a, o] = await Promise.all([api<{ approvals: Approval[] }>("/api/approvals"), api<Overview>("/api/overview")]);
    setRows(a.approvals);
    setOverview(o);
    onCount(a.approvals.filter((r) => r.status === "open").length);
  }
  useEffect(() => { load().catch((e: Error) => setFail(e.message)); }, []);
  async function decline(id: string) {
    setFail("");
    setBusy(id);
    try { await api(`/api/approvals/${id}/decline`, { method: "POST" }); await load(); } catch (e) { setFail(errorText(e, "Decline failed")); } finally { setBusy(""); }
  }
  async function approve(row: Approval) {
    const vault = overview?.vaults.find((v) => v.name === row.request.vault);
    if (!config?.indexerUrl || !overview?.networkClock || !overview.protocol || !overview.fleet || !vault || !walletName) {
      return setFail("Pick a wallet in Settings. Approve checks the refill, then your wallet signs it. Nothing is sent without that signature.");
    }
    setFail("");
    setBusy(row.id);
    try {
      const owner = await ownerOf(walletName, overview.account.address, config.indexerUrl, overview.networkClock);
      await cosign(owner, row.request, overview.protocol as never, overview.fleet as never, vault as never);
      await load();
    } catch (e) {
      setFail(errorText(e, "The wallet did not sign"));
    } finally {
      setBusy("");
    }
  }
  const now = useNow(15_000);
  const open = rows.filter((r) => r.status === "open");
  const past = rows.filter((r) => r.status !== "open");
  return (
    <main className="page">
      <PageHead title="Approvals" lead="Refills above an agent's ask-first amount wait here. Your wallet signs each one you approve." />
      {open.length === 0 && <div className="card empty"><Icon name="approvals" size={28} /><b>Nothing is waiting for you.</b><span className="mu">When an agent asks for more than its ask-first amount, the request appears here.</span></div>}
      {open.map((r) => (
        <div className="card ask" key={r.id}>
          <div className="ask-main">
            <span className="lab">{r.request.vault} asks for</span>
            <div className="big">{ada(r.request.amount)}</div>
            <span className="mu">plus a protocol fee of {ada(r.request.fee)} · asked {r.createdAt.slice(0, 16).replace("T", " ")} UTC</span>
            {r.request.validUntil <= now
              ? <span className="pill wa">Expired. The agent must ask again.</span>
              : <span className="mu">Valid for {timeLeft(r.request.validUntil - now)} more</span>}
          </div>
          <div className="ask-actions">
            <button className="btn p" disabled={busy !== "" || r.request.validUntil <= now} onClick={() => approve(r)}>{busy === r.id ? "Waiting for the wallet" : "Approve and sign"}</button>
            <button className="btn" disabled={busy !== ""} onClick={() => decline(r.id)}>Decline</button>
          </div>
        </div>
      ))}
      {fail && <p className="err">{fail}</p>}
      {past.length > 0 && (
        <section className="card">
          <h2>Decided</h2>
          <table className="tbl">
            <thead><tr><th>Agent</th><th>Amount</th><th>Decision</th><th>Transaction</th></tr></thead>
            <tbody>{past.map((r) => <tr key={r.id}><td>{r.request.vault}</td><td data-label="Amount">{ada(r.request.amount)}</td><td><span className={`pill ${r.status === "declined" ? "wa" : ""}`}>{r.status === "submitted" ? "Approved" : r.status === "declined" ? "Declined" : r.status}</span></td><td className="mono" data-label="Transaction">{r.submittedTx ? `${r.submittedTx.slice(0, 16)}…` : "—"}</td></tr>)}</tbody>
          </table>
        </section>
      )}
    </main>
  );
}

function ActivityPage() {
  const [rows, setRows] = useState<{ id: string; label: string; txHash: string; at: string }[]>([]);
  const [fail, setFail] = useState("");
  useEffect(() => { api<{ activity: typeof rows }>("/api/activity").then((r) => setRows(r.activity)).catch((e: Error) => setFail(e.message)); }, []);
  return (
    <main className="page">
      <PageHead title="Activity" lead="Every transaction signed from LG1, newest first. On the local devnet the hash is the chain record." />
      <section className="card">
        {rows.length === 0 ? (
          <div className="empty"><Icon name="activity" size={28} /><b>No transactions yet</b><span className="mu">Launching the fleet adds the first row.</span></div>
        ) : (
          <table className="tbl">
            <thead><tr><th>Event</th><th>Transaction</th><th>When (UTC)</th></tr></thead>
            <tbody>{rows.map((r) => <tr key={r.id}><td>{r.label}</td><td className="mono" data-label="Transaction">{r.txHash ? `${r.txHash.slice(0, 20)}…` : "—"}</td><td className="nowrap" data-label="When (UTC)">{r.at.slice(0, 16).replace("T", " ")}</td></tr>)}</tbody>
          </table>
        )}
      </section>
      {fail && <p className="err">{fail}</p>}
    </main>
  );
}

function PlanPage({ config }: { config: Config | null }) {
  const price = config?.priceUsdPerAgent ?? 12;
  const [agents, setAgents] = useState<number | null>(null);
  useEffect(() => { api<{ agents: Agent[] }>("/api/agents").then((r) => setAgents(r.agents.length)).catch(() => setAgents(null)); }, []);
  return (
    <main className="page">
      <PageHead title="Plan and billing" lead="One price per agent. No free tier, no seats." />
      <div className="stats two">
        <section className="card hero-stat">
          <div className="lab">LG1 plan</div>
          <div className="big">${price} <small>per agent a month</small></div>
          <ul className="ticks">
            <li><Icon name="check" size={14} /> A vault with budget, ask-first and curfew rules</li>
            <li><Icon name="check" size={14} /> Approvals signed from your own wallet</li>
            <li><Icon name="check" size={14} /> Freeze every agent at once</li>
            <li><Icon name="check" size={14} /> Activity for every transaction</li>
          </ul>
        </section>
        <section className="card">
          <div className="lab">This month</div>
          <div className="big">{agents === null ? "—" : `$${agents * price}`}</div>
          <p className="mu">{agents === null ? "" : `${agents} agent${agents === 1 ? "" : "s"} × $${price}. Five agents cost $${price * 5}.`}</p>
          <p className="notice">While LG1 runs on testnet, nothing is charged.</p>
        </section>
      </div>
    </main>
  );
}

function SettingsPage({ account, onAccount, onOut, walletName, setWalletName }: { account: Account; onAccount: (a: Account) => void; onOut: () => void; walletName: string; setWalletName: (n: string) => void }) {
  const [email, setEmail] = useState(account.email ?? "");
  const [note, setNote] = useState("");
  const [fail, setFail] = useState("");
  async function save() {
    setFail("");
    try {
      const me = await api<Account>("/api/me", { method: "PATCH", body: JSON.stringify({ email }) });
      onAccount(me);
      setNote(me.email ? "Saved. LG1 does not send mail yet; alerts start in a later release." : "Cleared.");
    } catch (e) {
      setFail(errorText(e, "Could not save"));
    }
  }
  return (
    <main className="page">
      <PageHead title="Settings" lead="Your sign-in, the wallet that signs, and where alerts go." />
      <section className="card">
        <h2>Wallet</h2>
        <p className="mono break">{account.address}</p>
        <p className="mu">Sign-in is this wallet. There is no password.</p>
        <WalletPick value={walletName} onChange={setWalletName} />
      </section>
      <section className="card">
        <h2>Alerts</h2>
        <label className="f">Email for alerts, optional<input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" /></label>
        <p className="mu">Stored on this server only for alerts.</p>
        <div className="actions"><button className="btn p" onClick={save}>Save email</button></div>
        {note && <p className="notice">{note}</p>}
        {fail && <p className="err">{fail}</p>}
      </section>
      <div className="actions"><button className="btn" onClick={async () => { await api("/api/session", { method: "DELETE" }); onOut(); }}>Sign out</button></div>
    </main>
  );
}

function Copy({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button className="btn sm" type="button" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setCopied(true); window.setTimeout(() => setCopied(false), 1500); } catch { setCopied(false); }
    }}><Icon name="copy" size={14} />{copied ? "Copied" : "Copy"}</button>
  );
}

// The fleet's frozen flag lives on chain, so it is read there; null while
// unknown (no fleet, no devnet, or the read failed). `again` rereads it after
// a steer action ends.
function useFrozen(config: Config | null, data: Overview | null, again?: unknown): boolean | null {
  const [frozen, setFrozen] = useState<boolean | null>(null);
  useEffect(() => {
    if (!config?.indexerUrl || !data?.networkClock || !data.fleet) return setFrozen(null);
    let live = true;
    fleetFrozen(config.indexerUrl, data.networkClock, data.fleet as never).then((f) => { if (live) setFrozen(f); }).catch(() => { if (live) setFrozen(null); });
    return () => { live = false; };
  }, [config, data, again]);
  return frozen;
}

function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(t);
  }, [everyMs]);
  return now;
}

function timeLeft(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min >= 60) return `${Math.floor(min / 60)} h ${min % 60} min`;
  return min >= 1 ? `${min} min` : "under a minute";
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
    <label className="f">Wallet that signs
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose</option>
        {wallets.map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </label>
  );
}

function Steps({ steps }: { steps: Step[] }) {
  if (steps.length === 0) return null;
  return (
    <ol className="steps">
      {steps.map((s) => (
        <li className={`step ${s.state}`} key={s.id}>
          <span className="dot">{s.state === "done" ? <Icon name="check" size={14} /> : ""}</span>
          <span>{s.label}</span>
          <span className="sp" />
          <span className="mu">{s.state}{s.detail ? ` · ${s.detail.slice(0, 18)}` : ""}</span>
        </li>
      ))}
    </ol>
  );
}

function short(address: string): string {
  return address.length > 16 ? `${address.slice(0, 12)}…${address.slice(-6)}` : address;
}

function hours(ms: number): string {
  const h = ms / 3_600_000;
  if (h === 1) return "hour";
  if (h === 24) return "day";
  if (h === 168) return "week";
  return `${h} hours`;
}

function ada(units?: string): string {
  if (!units) return "—";
  return `${lovelaceToAda(BigInt(units))} ADA`;
}

// Mesh's BrowserWallet and CIP-30 wallets reject with plain objects such as
// { code, info }, not Error instances, so their words would otherwise be lost.
function errorText(e: unknown, fallback: string): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string" && e) return e;
  if (e && typeof e === "object") {
    const o = e as { info?: unknown; message?: unknown };
    if (typeof o.info === "string" && o.info) return o.info;
    if (typeof o.message === "string" && o.message) return o.message;
    try { return `${fallback}: ${JSON.stringify(e)}`; } catch { /* circular */ }
  }
  return fallback;
}
