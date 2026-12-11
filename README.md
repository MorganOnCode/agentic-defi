<div align="center">

<img src="pitch/assets/core.png" alt="The LG1 mascot, a round robot" width="160">

# LG1

[![CI](https://github.com/MorganOnCode/agentic-defi/actions/workflows/ci.yml/badge.svg)](https://github.com/MorganOnCode/agentic-defi/actions/workflows/ci.yml)

<p align="center">
  <b>Give the agent a budget, not the treasury.</b><br>
  On-chain budget vaults on Cardano that let AI agents spend a treasury's money inside limits the chain enforces.
</p>

<p align="center">
  <a href="#deployed-on-preprod"><img alt="Live on Cardano preprod" src="https://img.shields.io/badge/live-Cardano%20preprod-6d4aff"></a>
  <a href="#hackathon-requirements"><img alt="Built on ContractsLibrary v0.2.0" src="https://img.shields.io/badge/ContractsLibrary-v0.2.0-2f6feb"></a>
  <a href="#give-an-ai-agent-its-vault-over-mcp"><img alt="MCP server with four vault tools" src="https://img.shields.io/badge/MCP-4%20vault%20tools-1f883d"></a>
  <a href="#tests"><img alt="56 Aiken tests and a devnet attack suite" src="https://img.shields.io/badge/Aiken%20tests-56-0a7ea4"></a>
</p>

<p align="center">
  <a href="https://preprod.adastat.net/addresses/addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph"><b>Live vault on preprod</b></a>
  (<a href="https://preprod.cardanoscan.io/address/addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph">Cardanoscan</a>) ·
  <a href="docs/demo-walkthrough.md">Demo walkthrough</a> ·
  <a href="pitch/pitch.pdf">Pitch (PDF)</a> ·
  <a href="pitch/one-pager.pdf">One-pager</a> ·
  <a href="spec/agent-vault.md">Spec and threat model</a>
</p>

</div>

<img align="right" width="380" src="docs/assets/console-agent-1.png" alt="The treasury console's card for the live preprod vault agent-1: budget left today, float, loss limit, key expiry, the owner co-sign amount, its recent refills with their protocol fees, a disbursement trail CSV button and two active vesting drip locks">

A DAO or team treasury that lets an AI agent pay for APIs, data or compute has
to hand that agent a key, and a key has no limit. LG1 gives each agent a
**vault** on the
[ContractsLibrary](https://github.com/input-output-hk/contracts-library) smart
wallet with limits the chain enforces:

- a **loss limit**: a hijacked agent key takes at most its float plus its budget
  each period, until the key expires or you freeze it;
- **agents that refill themselves** inside that limit, paying sellers from a
  small hot float;
- **one switch that stops every agent** of a fleet from spending its vault
  (what is already in a float stays the agent's to spend);
- an **owner co-sign** for any single vault spend above a set amount;
- the owner can **always close a vault** and take everything back.

Every agent refill pays a small **protocol fee** to the protocol treasury, from
the same script as the limits. No server sits between the agents and the chain,
and none holds a key.

Pictured: the live vault agent-1 in the treasury console, read from preprod.

<br clear="right">

## Hackathon requirements

| Requirement | Where it is met |
|---|---|
| First commit from `cardano-init` | The first commit is the untouched output of cardano-init 0.6.1 (`--contracts-library --devnet yaci`); see [Pre-existing and open-source components](#pre-existing-and-open-source-components) |
| Uses ContractsLibrary | The smart wallet, Settings, recipient allow-list, fee cap and linear vesting scripts of v0.2.0, unmodified; this project adds the `agent_rule` and `drip_forwarder` scripts |
| `just build`, `just test`, `just frontend` | All three run from the repository root; see [Run it](#run-it) |
| Tests | 56 Aiken unit and property tests, off-chain unit tests, and a devnet suite that sends every attack in the spec to a node; see [Tests](#tests) |
| Deployed on a testnet | Two vaults, the fee and fleet Settings and a drip on preprod, with every transaction linked in [Deployed on preprod](#deployed-on-preprod) |
| Specification and security | [`spec/agent-vault.md`](spec/agent-vault.md): actors, transactions, invariants and threat model |
| Business pitch with profitability | [`pitch/pitch.pdf`](pitch/pitch.pdf), [`pitch/one-pager.pdf`](pitch/one-pager.pdf) and the [talk track](pitch/talk-track.md) |
| Team | Morgan ([@MorganOnCode](https://github.com/MorganOnCode)) |

## What only LG1 does

Citax Vault, another entry in this hackathon, also puts AI agents on
ContractsLibrary smart accounts with on-chain spending limits and an
allow-list, and cites the same AlphaGrowth audit sections. Its treasury side
offers M-of-N partial signing, milestone escrow and linear vesting payroll.
This is what LG1 adds for agents, compared with what the
[Citax Vault README](https://github.com/Niquinhoo/DevExHackathonCitax#readme)
describes; it is a reading of that README, not of its code.

| | LG1 | Citax Vault |
|---|---|---|
| On-chain agent limits | Budget per period, key expiry, recipient allow-list, fee cap | Spending limit, period limit, allow-list, fee cap |
| **Only in LG1** | **MCP tools**: a model gets its vault as four tools<br>**Self-refilling float**: agents refill themselves and pay sellers over HTTP 402<br>**One-switch fleet freeze**: the owner stops every agent's vault spends at once<br>**Co-sign queue**: an agent refill above a set amount waits for the owner's co-sign<br>**Disbursement trail CSV**: each confirmed agent spend from a vault, with who signed where the provider serves it and a note when the history is incomplete<br>**Drip feed**: vesting locks that pay into an agent's vault on a schedule | Its README describes none of these for its agent cards; its multisig signs treasury batches, and its vesting pays people |

It is built first for DAO and team treasuries whose agents spend the treasury's
money: the treasury keeps the owner key, sets each agent's budget, and gets a
disbursement trail of each vault's confirmed agent spends (a refill names the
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

```mermaid
flowchart TB
  owner["<b>Owner</b><br/>treasury key"]
  subgraph vault["Vault: ContractsLibrary smart wallet"]
    direction TB
    rule["<b>agent_rule</b> (this project)<br/>agent key and expiry<br/>budget per period<br/>owner co-sign above an amount<br/>protocol fee"]
    allow["<b>full_recipient_allow_list</b> (library)<br/>float, treasury, approved sellers only"]
    cap["<b>fee_cap</b> (library)<br/>network fee at most 3 ADA"]
    floor["<b>M-of-N floor</b> (library)<br/>agent keys from the fleet Settings"]
  end
  float["<b>Agent float</b><br/>hot key"]
  sellers["<b>Sellers</b><br/>HTTP 402 APIs"]
  treasury["<b>Protocol treasury</b>"]
  owner -- "funds, sets rules, freezes, closes: no protocol fee" --> vault
  vault -- "refill, checked on chain" --> float
  vault -- "protocol fee" --> treasury
  float -- "pays" --> sellers
```

Every agent spend from the vault must pass all four checks. One agent's day,
as the MCP tools and the console run it:

```mermaid
sequenceDiagram
  autonumber
  participant A as AI agent (MCP)
  participant S as Seller API
  participant F as Agent float
  participant V as Vault
  participant T as Protocol treasury
  participant O as Owner
  A->>S: Ask for data
  S-->>A: HTTP 402: pay 1 ADA
  A->>V: vault_pay finds the float low and refills
  V->>F: Refill inside the day's budget
  V->>T: Protocol fee, same transaction
  F->>S: 1 ADA
  A->>S: Ask again with the payment's transaction hash
  S-->>A: Data, once the payment is on chain
  A->>V: vault_refill above the co-sign amount
  Note over A,O: Waits in the co-sign queue
  O->>V: Co-signs
  V->>F: Refill, with its protocol fee to the treasury
  O->>V: Freezes the fleet
  A-xV: Next refill refused on chain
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

The demo ran on the public preprod test network through Koios's public API,
with test-only wallets. [`deployments/preprod.json`](deployments/preprod.json)
is the full record, and the console reads it (`just frontend`).

| What | On preprod |
|------|------------|
| Vault agent-1 (open, the live example) | [`addr_test1wr4pwc9qes…304uph`](https://preprod.cardanoscan.io/address/addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph); vault NFT policy [`ea1760a0…3eab49`](https://preprod.cardanoscan.io/tokenPolicy/ea1760a0cc1b9b5660b51be5926b70204d3a89ad998a5dd4363eab49) (token `vault`) |
| Agent-1's float | [`addr_test1qqxxp29fth…w9mzvv`](https://preprod.cardanoscan.io/address/addr_test1qqxxp29fthrwj3xfx49tyzduxrwdr3r3w5ynaygs944vlef4supk404deq32gdyun7m9vxhgcd6q27pjv62q08y0heyqw9mzvv) |
| Agent-1's `agent_rule` (the withdraw-0 script every vault spend runs) | script hash `72020c2790037c38be2bad57591b60589d31cb903d733009aeee4f1f`; reward address [`stake_test17peqyrp8jqphcw979wk4wkgmvpvf6vwtjq7hxvqf4mhy78c6gule2`](https://preprod.cardanoscan.io/stakekey/stake_test17peqyrp8jqphcw979wk4wkgmvpvf6vwtjq7hxvqf4mhy78c6gule2) |
| Vault agent-2 (closed by the owner) | [`addr_test1wq7mqjg79f…j8dd5w`](https://preprod.cardanoscan.io/address/addr_test1wq7mqjg79fm0p9xg8wv7lhq29023mu99l4qtysm33jy2nggj8dd5w); vault NFT policy [`3db0491e…88a9a1`](https://preprod.cardanoscan.io/tokenPolicy/3db0491e2a76f094c83b99efdc0a2bd51df0a5fd40b243718c88a9a1) (burned on close) |
| Protocol treasury, which every refill pays | [`addr_test1qq9j9mc7lr…4n4sr3`](https://preprod.cardanoscan.io/address/addr_test1qq9j9mc7lr4m0cat8gsnwt928j2ur3tc26emnmm8sx5ckz7j2sqsdnph3llu72g9ehwkg7v8pm88yfrphsq5nw6dacds4n4sr3) |
| Protocol fee Settings (50 bps, 1 ADA floor, 24 h change delay) | [`addr_test1wzt9v8el54…4wzpcq`](https://preprod.cardanoscan.io/address/addr_test1wzt9v8el540e4wzzrvw32sywll2nk0eut7k2g8dcuwknczg4wzpcq), policy [`96561f3f…ad3c09`](https://preprod.cardanoscan.io/tokenPolicy/96561f3fa55f9ab8421b1d15408effd53b3f3c5faca41db8e3ad3c09) (token `settings`); [launch transaction](https://preprod.cardanoscan.io/transaction/b17a0e332157148b67247fd43ebf8ca5f87aee52812b87fe44bf1d4704d50064) |
| Fleet Settings (the freeze switch) | [`addr_test1wpccg3pc0g…gyjyg9`](https://preprod.cardanoscan.io/address/addr_test1wpccg3pc0gwtgvfj4d82up3sawwz90p37n8qghxs9j77v4sgyjyg9), policy [`71844438…bde656`](https://preprod.cardanoscan.io/tokenPolicy/718444387a1cb43132ab4eae0630eb9c22bc31f4ce045cd02cbde656) (token `settings`); [launch transaction](https://preprod.cardanoscan.io/transaction/aff7ac94c99340abbac8465bc84fc4b640924f337211f28344a0a2be59b99e28) |
| Agent-1's drip forwarder | script hash `c2405082c4fd779b6283893e7bf68509a94b508e314d732f2d23c30d`; [registration](https://preprod.cardanoscan.io/transaction/feea8ab4aae4f267c192463800f5483a6f41c97f02d2a7f9c3bc8dbe0c56ec8d); locks [3 ADA over 1 day](https://preprod.cardanoscan.io/transaction/372974458191dcce5a9de5c934e1739e172d2e4bce40baf14501836d410ebe5c) and [3 ADA over 3 days](https://preprod.cardanoscan.io/transaction/21d9fef5782ac9d464cef10b8113384ff5adb4ab2b89f102d5ddeca760b6dbe6) |

Transactions from the run, in order:

- Refill of 10 ADA, which paid the treasury 1.14 ADA: [c66321ce…](https://preprod.cardanoscan.io/transaction/c66321ce621dc33325539d0e48e5c2f617f7c40807ac10b0a7f4a57bdca3907f)
- Three purchases from the demo seller, 1 ADA each from the float: [a7d8613d…](https://preprod.cardanoscan.io/transaction/a7d8613dba06d33c99302fe0cf8fb5947d790d7ad9bd5ab4594993e35eee5e18), [da367509…](https://preprod.cardanoscan.io/transaction/da367509417e78512c99d5c1e5a02eabf05e4873161dc740a976dc0d0e69735a), [e8bacf95…](https://preprod.cardanoscan.io/transaction/e8bacf955aa30623ef19d530f2058d93fad90038c2d03771755ca0bc64c2750d)
- Refill of 21 ADA, above the co-sign amount, co-signed by the owner: [86d47b79…](https://preprod.cardanoscan.io/transaction/86d47b7932894a3ea6a242368f4df82c4e0bb629616fccc96e63a98dec564374)
- Limits changed: [1dfb0c15…](https://preprod.cardanoscan.io/transaction/1dfb0c1573d631e8784be4d55e1e9bd986a1628986f2cbe767362bc92cb42db2)
- Fleet frozen ([proposal](https://preprod.cardanoscan.io/transaction/c3c6a1b6a24c1a9d383c9772a711595a67a99a908261349c3988e64705ec812e), [applied](https://preprod.cardanoscan.io/transaction/1ee06d79f179a73d783ce0887c0d8f813b1bf79078341d66d78a1bbaaec86f6a)) and unfrozen ([proposal](https://preprod.cardanoscan.io/transaction/e43b3802ea10256b1dc0da76917a38d521238a0e2b313500bc9971028171b1ee), [applied](https://preprod.cardanoscan.io/transaction/b008dd37dc21bf41abe4924c1a6cf0fbdc11dd484025c1219bd4c45aff96ea2f)) from the command line; the over-budget, expired-key and frozen spends were refused before anything was sent
- Agent-2 closed by the owner: [4a31fb90…](https://preprod.cardanoscan.io/transaction/4a31fb905f131a5f30afc3eb0c226a28f85bcb0b5837db3748294ecaaa198c6f)
- From the console with a browser wallet: a co-signed 11 ADA refill [c6eddfe0…](https://preprod.cardanoscan.io/transaction/c6eddfe0f627fb9961995024a206112d898ac536171acc6e79ea9485d27ab1f9), the fleet frozen ([proposal](https://preprod.cardanoscan.io/transaction/3d45bdc96dcf093a60b1248cc3fc53a1ff76a1008aa6e08582f29116710dc61e), [applied](https://preprod.cardanoscan.io/transaction/f193d331dd71640ffd2eda3a7ba15d4b0bd37f56f3b74a23b9ed2e651def1c44)) and unfrozen ([proposal](https://preprod.cardanoscan.io/transaction/5cde5325ed22af48f4bf96343e20504ac6e86ec1730b10ad95a61962defa7a57), [applied](https://preprod.cardanoscan.io/transaction/b278e0023672e8b5b76c3f7c63d4224b2be1f2b900db79a1f61a39ed8f583963))
- From the MCP server: a 2 ADA refill [0b15b95e…](https://preprod.cardanoscan.io/transaction/0b15b95efadb18b6ed835f11483d0e7e30ce05684b4670274f0699a246da1d0c) and a 1 ADA payment to the seller [cccf06bd…](https://preprod.cardanoscan.io/transaction/cccf06bdab2ba8e443ea4159c4253dff9a89f28f6a48382f4b71b050a873f76a)
- A drip move from the console: 0.036909 ADA left a lock and reached the vault, and the wallet that sent it paid only the network fee: [5750c87e…](https://preprod.cardanoscan.io/transaction/5750c87ec41aaf3577396bcb90243473d52e275decb9b78fba5879822d6b2e34)

After the run the console showed 4.55 ADA of protocol fees earned: four
refills at 1.14 ADA each.

To present this deployment, follow the
[demo walkthrough](docs/demo-walkthrough.md): it reads the live vaults with no
keys, follows these transactions in order, and lists the live commands by the
keys they need. The [video script](docs/video-script.md) has an optional
three-minute video and a plan for a 20-minute pitch call.

## Measured costs

Measured on a local Yaci DevKit devnet by the integration test, which prints
them (`just test-integration`), and read from the preprod run's transactions.

| What | Devnet | Preprod |
|------|--------|---------|
| ADA a vault locks | 75.48 ADA: 67.97 in its reference script outputs, which the owner holds and can spend back separately; 6 in stake deposits for its three scripts and 1.51 in the vault output, both returned on close | The same 67.97 ADA of reference scripts and 6 ADA of deposits for agent-1 |
| Network fee per refill, scripts by reference | 0.60 ADA (1.02 ADA with the scripts attached) | 0.59 to 0.74 ADA across the run's refills |
| Protocol fee output on a small ADA refill | 1.14 ADA: the 1 ADA floor raised to the output's ledger minimum | 1.14 ADA |
| Freeze to the first refused spend | 23 s, with a 20 s proposal window and no apply delay | 88 s to apply the freeze, from the command line, with the earlier 60 s proposal window; the refused spend was a separate later command. On preprod the window now runs three minutes from when the proposal is built (from at most five minutes after the latest block), so a freeze there takes about two minutes longer to apply |

## Run it

Requirements: [just](https://just.systems) 1.37 or later, Aiken 1.1.24, Node 22,
and for the devnet tests `npm install -g @bloxbean/yaci-devkit@0.12.0` and `lsof`
(included on macOS; `sudo apt-get install lsof` on Debian or Ubuntu).

```bash
just build                               # on-chain blueprint, off-chain library, console
CARDANO_INIT_REQUIRE_DEVNET=1 just test  # Aiken tests, unit tests, devnet end-to-end suite
just frontend                            # the treasury console against preprod
just app                                 # LG1, the user app, beside the landing page
```

`just app` serves the user app, LG1 by Lovegate, at `http://127.0.0.1:4174`. It is a separate client from the judges' landing page and the operator console in `frontend/`. Chain writes run only when `.env` points at a local devnet. Sign-in is a CIP-30 wallet; an agent's mnemonic is made with `just -f app/Justfile keygen` and is not sent to the server.

`just frontend` reads `CARDANO_NETWORK` from `.env` (preprod) and a provider
key from `.env.local`: copy [`.env.example`](.env.example) and set
`DEMETER_API_KEY`, `BLOCKFROST_URL` with its key in `BLOCKFROST_PROJECT_ID`
(a Blockfrost-compatible API such as a Demeter port, which takes the key in
its `dmtr-api-key` header), or `BLOCKFROST_PROJECT_ID` alone, or leave them
empty to use Koios's public API. The same keys can live outside the working
copy in `~/.config/devex-hackathon/provider.env`, which the console, the CLI
and the MCP server read after the project's own files. A Demeter key allows 5
requests a second. Each Node process (the CLI, the MCP server, the demo agent
and seller) sends a Demeter or `BLOCKFROST_URL` endpoint at most
`BLOCKFROST_MAX_RPS` requests a second (above 0 and at most 5; default 4),
spaced evenly. Each console page sends 4 a second, fixed: `BLOCKFROST_MAX_RPS`
does not reach the page. Processes and pages do not share a schedule, so two
pages, or a page and a command, on one key at once can go over the key's
limit: lowering `BLOCKFROST_MAX_RPS` lowers only the Node processes' share,
so keep one console page open per key. A hosted demo that runs a page, an
agent and a seller on one key needs its own lower rates for each, page
included, set in its own build. A `BLOCKFROST_PROJECT_ID` for blockfrost.io is
neither paced nor retried. On a Demeter or `BLOCKFROST_URL` endpoint, a 429
holds the process's requests until its Retry-After, or 1, 2, 4 … seconds
without one; reads are then sent again, up to six times, and a Retry-After
over a minute fails the read at once. A transaction submit is never sent
again: its hash is looked up with one request, and unless the chain shows that
very transaction the submit is reported as unknown, naming the hash to check
before sending again. The key is handed only to the console the local dev
server serves, which also relays Koios (its public API sends no CORS header,
so a page cannot read it directly); a production build embeds no key and has
no such relay.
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
[`off-chain/.env.example`](off-chain/.env.example)). The repository ships the
published preprod deployment in `deployments/preprod.json`, which the console
and the read-only commands (`just status`, `just trail`) use as it is. To
create a deployment of your own, move that file away first, for example
`mv deployments/preprod.json deployments/preprod.published.json`:
`fund-protocol` and `protocol-init` refuse to start while a deployment is
recorded, so nothing is sent before you do. The demo plays a team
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

An agent connected from the user app uses `just -f mcp/Justfile serve-own <name>`
instead. That command reads the vault from the app with the agent's token, not
from `deployments/`. The app prints the command and the token when the agent
is registered. On a local devnet the MCP server gives an agent's spends a
four-minute validity window instead of ten, because a young devnet's ledger
refuses validity past its time horizon; an approval in the app must land
inside that window.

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
  "preprod via Koios public API"); a keyed provider adds a short digest of
  its address and key, so every process of the run must reach the same
  endpoint. The digest is not a secret, but it is not the key either.
- On a plain Yaci devnet the trail's "who signed" is "unknown": Yaci serves no
  transaction bytes to read the key witnesses from.
