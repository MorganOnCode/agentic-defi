# devex-hackathon: budget accounts for treasuries that let AI agents spend

**Give the agent a budget, not the treasury.**

A DAO or team treasury that lets an AI agent pay for APIs, data or compute has
to hand that agent a key, and a key has no limit. This project gives each agent
a **vault** on the
[ContractsLibrary](https://github.com/input-output-hk/contracts-library) smart
wallet with limits the chain enforces:

- a **loss limit**: a hijacked agent key takes at most its float plus its budget
  each period, until the key expires or you freeze it;
- **agents that refill themselves** inside that limit, paying sellers from a
  small hot float;
- **one switch that stops every agent** of a fleet;
- an **owner co-sign** for any single spend above a set amount;
- the owner can **always close a vault** and take everything back.

Every agent refill pays a small **protocol fee** to the protocol treasury, from
the same script as the limits. No server sits between the agents and the chain,
and none holds a key.

It is built first for DAO and team treasuries whose agents spend the treasury's
money: the treasury keeps the owner key, sets each agent's budget, and gets a
disbursement trail of every payment out of each vault (a refill names the
agent's float; what the agent then buys from the float is its own small hot
balance, outside the trail). Agent operators running their own agents are
a second market for the same vault. The alternatives are a hot wallet refilled
by hand, or a service that holds the key and applies limits off-chain.

The AlphaGrowth Cardano DeFi Ecosystem Audit (September 2026) found that "an
agentic wallet with policy-bounded keys ... were not identified" on Cardano
(section 2.20, page 21), and that the missing smart account is one that
"supports modules and spending policies, and is integrated across applications
as a signer" (section 2.15, page 20); this vault is built for that gap.

## What it may and may not claim

| It does | It does not |
|---|---|
| A hijacked agent takes at most the float plus the budget each period, until the key expires or the owner freezes the fleet | Check every payment on-chain: payments from the float are bounded by the refill rules, not checked one by one |
| The chain enforces the limits; no service holds the key | Carry an audit or formal verification: neither this code nor the ContractsLibrary preview is audited |
| The owner can always close the vault and take the funds back | Protect against a stolen owner key, or against quantum attackers: all keys are Ed25519 |
| The protocol earns a fee on each refill (see the preprod transactions below) | Let the protocol move or take vault funds, or stop the owner closing a vault. A broken fee config does stop agent refills until it is fixed |
| The fee can rise only to a ceiling (1%; a 1 ADA floor for ADA vaults, the owner's chosen cap for a token vault's floor) and only after a public delay | |

## How it works

```
Owner (admin key) ──funds, sets rules, freezes, closes: no fee──┐
                                                                 ▼
         ┌──────────── Vault: ContractsLibrary smart wallet ────────────┐
         │ every agent spend must pass:                                  │
         │   agent_rule (this project): agent key + expiry, budget per   │
         │     period, owner co-sign above an amount, protocol fee       │
         │   full_recipient_allow_list (library): float, treasury,       │
         │     approved sellers only                                     │
         │   fee_cap (library): network fee at most 3 ADA                │
         │   M-of-N floor (library): agent keys from the fleet Settings  │
         └───────────────────────────────────────────────────────────────┘
              │ refill (checked on-chain)          │ protocol fee
              ▼                                    ▼
      Agent float (hot key) ──HTTP 402──▶ Sellers       Protocol treasury
```

- **Vault**: one ContractsLibrary smart wallet per agent, unmodified. Its admin
  is the owner's key.
- **Fleet Settings**: one ContractsLibrary Settings instance per owner holds the
  wallet's `WalletConfig` (the fleet's agent keys). Freezing sets its threshold
  above the number of agents, so every vault's next spend fails.
- **Protocol Settings**: a second Settings instance holds the fee config
  (treasury, rate, an ADA floor and per-token floors). Each refill pays the
  larger of floor and rate in the vault's own budget asset. A change waits out
  the instance's apply delay, and the rule refuses values above its ceilings.
- **`agent_rule`** (`on-chain/validators/agent_rule.ak`): the script every
  vault spend runs that this project adds. The fee lives in the same script as
  the limits because the owner can remove any rule from their own vault: no
  fee, no limits.
- **`drip_forwarder`** (`on-chain/validators/drip_forwarder.ak`), optional:
  the beneficiary of the library's linear vesting locks that feed a vault on a
  schedule (see "Feed a vault on a schedule" below). It runs only when a lock
  is claimed and never on a vault spend.

The full specification, invariants and threat model are in
[`spec/agent-vault.md`](spec/agent-vault.md).

## Deployed on preprod

_Filled in by the preprod deploy; see `deployments/preprod.json` for the full
record._

## Measured costs

Measured on a local Yaci DevKit devnet by the integration test, which prints
them (`just test-integration`); preprod figures follow the preprod run.

| What | Devnet |
|------|--------|
| ADA a vault locks | 75.48 ADA: 67.97 in its reference script outputs, which the owner holds and can spend back separately; 6 in stake deposits for its three scripts and 1.51 in the vault output, both returned on close |
| Network fee per refill, scripts by reference | 0.60 ADA (1.02 ADA with the scripts attached) |
| Protocol fee output on a small ADA refill | 1.14 ADA: the 1 ADA floor raised to the output's ledger minimum |
| Freeze to the first refused spend | 23 s, with a 20 s proposal window and no apply delay |

## Run it

Requirements: [just](https://just.systems) 1.37 or later, Aiken 1.1.24, Node 22,
and for the devnet tests `npm install -g @bloxbean/yaci-devkit@0.12.0`.

```bash
just build                               # on-chain blueprint, off-chain library, console
CARDANO_INIT_REQUIRE_DEVNET=1 just test  # Aiken tests, unit tests, devnet end-to-end suite
just frontend                            # the treasury console against preprod
```

`just frontend` reads `CARDANO_NETWORK` from `.env` (preprod) and a provider
key from `.env.local`: copy [`.env.example`](.env.example) and set
`DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID`, or leave both empty to use
Koios's public API. The key is handed only to the console the local dev
server serves; a production build embeds no key and reads Koios's public API.
Each vault's card, closed vaults included, has a button that downloads
its disbursement trail as CSV, with a note when the reading could not be
checked as complete. Each row names who signed (agent, owner or another key),
read from the transaction's key witnesses, or "unknown" where the provider
serves no transaction bytes (a Yaci devnet keeps none by default).
Owner actions in the console (freeze, co-sign) use a
CIP-30 browser wallet.

On a machine where port 3001 is taken, set `YACI_NODE_PORT` (for example
`YACI_NODE_PORT=4011 just test`) to move the devnet node.

### Operate a vault from the command line

Put test-only wallets in `off-chain/.env.local` (see
[`off-chain/.env.example`](off-chain/.env.example)). The demo plays a team
treasury (the owner key) giving its research agent a daily budget to buy data
from a paid API:

```bash
cd off-chain
just fund-protocol 20                    # the owner pays the protocol wallet's launch costs
just protocol-init 50 1000000 86400000   # fee 0.5%, 1 ADA floor, 24 h change delay
just fleet-init
just vault-create agent-1 50 24 20 7 200 <seller address>
                                         # the treasury funds 200 ADA: 50 ADA a day, co-sign above 20 ADA, 7-day key
just refill agent-1 10                   # the agent refills its float
just demo-seller &                       # a paid data API answering HTTP 402
just demo-agent agent-1 3                # the research agent buys three calls, refilling itself
just try agent-1 100                     # shows the rule refusing an over-budget refill
just trail agent-1                       # every payment out of the vault, as CSV and JSON
just vault-limits agent-1 30 10 14       # owner lowers the budget to 30 ADA a day, co-sign above 10, new 14-day key
just freeze                              # stop every agent
just close agent-1                       # the owner takes everything back
```

`just demo-preprod <transcript>` runs this whole path in one go with a second
vault, adds a co-signed refill, an expired key and a freeze, closes the second
vault rather than agent-1, and keeps every command's output in the transcript
(the demo seller's own log goes to `off-chain/seller.log`). It runs only on preprod or a local devnet,
refuses to start over an existing deployment, and pins the connection it
checked first: if `.env` changes mid-run, the next command stops instead of
acting on another chain. The demo agent and seller get no operator key; the
agent's own key reaches it through its environment, never its arguments.

### Feed a vault on a schedule (vesting drip)

Instead of funding a vault in one go, the treasury can lock ADA in the
ContractsLibrary's linear vesting with the vault's drip forwarder as
beneficiary. Anyone may then move what has vested into the vault; the
forwarder approves only a claim that puts all of it there. ADA vaults only.

```bash
just drip-init agent-1          # register agent-1's forwarder, once
just drip-lock agent-1 300 30   # 300 ADA vesting into agent-1 over 30 days
just drip-crank agent-1         # any wallet moves what has vested (here the protocol's)
just drip-status agent-1        # each lock: scheduled, releasable now, still locked
```

The treasury signs once per lock and the vault holds only what has vested. A
lock cannot be cancelled before its recovery time (a day after its end).

### Give an AI agent its vault over MCP

`mcp/` is an MCP server that holds only the agent's key and offers four
tools: `vault_budget` (budget left this period, float, co-sign amount, key
expiry, whether the fleet is frozen), `vault_refill` (move an amount from the
vault to the float; above the co-sign amount it waits for the owner),
`vault_pay` (pay a seller from the float, refilling first when needed) and
`vault_pending` (its refills waiting for the owner, and until when). Amounts
are in the budget asset's smallest unit. The vault enforces every limit on
chain, so a model calling the tools can spend no more than the key may. Point
an MCP client's server command at:

```bash
just -f mcp/Justfile serve agent-1
```

It shares the operator commands' deployment record and co-sign queue, so
`just cosign <id>` in `off-chain/` approves a refill it queued. The server
process gets only this agent's key; it never reads the owner's or the
protocol's.

## Tests

- `on-chain/validators/agent_rule.test.ak`: unit tests for each check of the
  rule and property tests over fee amounts and period totals.
- `off-chain/src/vault.test.ts`: the client against the blueprint, fee and
  loss-limit arithmetic.
- `off-chain/test/vault.integration.test.ts`: the devnet suite. It creates
  vaults, refills, pays sellers, co-signs, freezes and closes, and sends each
  attack in the spec to the node: over budget, backdated period, expired key,
  wrong agent key, frozen fleet, missing co-sign, fee underpaid, fee to the
  wrong address, one fee output for two vaults, fee values above the ceiling.
  It also closes a vault while the fee config is broken.
- `on-chain/validators/drip_forwarder.test.ak` and
  `off-chain/test/drip.integration.test.ts`: the drip forwarder approves a full
  release into the vault and refuses a diverted release, a claim without the
  vault, an output without the vault's NFT, a token release and unregistering;
  on the devnet a third party cranks, and the node refuses the diversions.
- `mcp/test/mcp.integration.test.ts`: an MCP client calls the four tools
  against a vault on the devnet: budget, a refill, a payment, a refill that
  waits for the co-sign and shows in the pending list, and a payment refused
  past the budget.

## Upgrade path

There is no upgrade registry. The owner changes a vault's rules with the
library's `UpdatePermissions`, which swaps the rule instance; nobody else can.
A new protocol version is a new rule script that owners opt into.

## Team

- Morgan ([@MorganOnCode](https://github.com/MorganOnCode))

## Pre-existing and open-source components

- The first commit is the untouched output of
  [cardano-init](https://github.com/input-output-hk/cardano-init) 0.6.1
  (`--contracts-library --devnet yaci`); its gift card example has since been
  replaced.
- [ContractsLibrary](https://github.com/input-output-hk/contracts-library)
  v0.2.0, Apache-2.0: the smart wallet, Settings, recipient allow-list, fee
  cap and linear vesting scripts (`contracts-library-aiken` on-chain,
  `@contracts-library/meshjs` off-chain), unmodified. The agent rule follows the pattern of its
  `lovelace_spending_period_limit` script.
- [MeshJS](https://meshjs.dev) 2.0.1, [Aiken](https://aiken-lang.org) stdlib and
  fuzz, [Yaci DevKit](https://devkit.yaci.xyz), [Vite](https://vite.dev), the
  [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).
- Everything under `on-chain/lib/agent_vault`, `on-chain/lib/drip`,
  `on-chain/validators/agent_rule*`, `on-chain/validators/drip_forwarder*`,
  `off-chain/src`, `off-chain/test`, `frontend/`, `mcp/` and
  `spec/agent-vault.md` was written during the hackathon.

## Status

A hackathon entry, on preprod only. Not audited. The ContractsLibrary is a
preview release whose script hashes may change between 0.x versions.

Known limits of the demo tooling, none of which the chain relies on:

- The demo seller is a local stand-in for a paid API, listening on 127.0.0.1
  only. It checks each payment on chain, and a payment counts once, for
  whoever shows its hash first; it does not tie a payment to the request it
  was made for, as a real seller would.
- The demo script checks that the server on its port quotes the configured
  seller address, not that it is the process the script started.
- The demo agent exits normally when it skips a call or stops early (a refill
  waiting for the co-sign, an invoice it will not pay); count the purchases
  from its transaction hashes and the seller's receipts, not the script's
  last line.
- The pinned connection names the network and provider kind (for example
  "preprod via Koios public API"), not a particular API key.
- On a plain Yaci devnet the trail's "who signed" is "unknown": Yaci serves no
  transaction bytes to read the key witnesses from.
