# Demo walkthrough

devex-hackathon (a working name) gives each AI agent a vault with limits the
chain enforces, so a DAO or team treasury can let an agent spend without
handing it the treasury. This walkthrough shows the protocol working on the
public preprod network. It has four parts:

1. [Read the live deployment](#1-read-the-live-deployment-no-keys): anyone,
   no keys, about 5 minutes.
2. [Follow the story on chain](#2-follow-the-story-on-chain-no-keys): the
   preprod transactions in the order they happened, and what each one proves.
3. [Act on the live vault](#3-act-on-the-live-vault): public reads that need
   no key, then unsigned checks and signed writes that need the deployment's
   test-only keys.
4. [Check the tests](#4-check-the-tests): build, unit, property and devnet
   end-to-end tests.

The [video script](video-script.md) uses the same steps for an optional
submission video and the pitch call. The specification and threat model are
in [`spec/agent-vault.md`](../spec/agent-vault.md).

## The story

A team treasury runs a research agent that buys data from a paid API. The
treasury keeps the owner key and gives the agent a vault:

- 200 ADA deposited, a budget of 50 ADA a day, an owner co-sign for any
  single spend above 20 ADA, and an agent key valid for 7 days. Both limits
  count what leaves the vault, protocol fee included. The owner later lowered
  them to 30 ADA a day and 10 ADA, and moved the same key's expiry to 14 days
  out;
- the agent refills a small hot float from the vault, inside those limits, and
  pays the seller from the float;
- every refill pays a protocol fee to the protocol treasury;
- the owner can freeze every agent at once, which stops new spends from the
  vaults; what is already in an agent's float stays spendable by that agent;
- the owner can always close a vault and take back everything in it. The
  float is outside the vault, and a vesting lock feeding the vault waits for
  its recovery time.

A second vault, agent-2, has a key that expires minutes after creation, so the
demo can show an expired key being refused, and is then closed by the owner.

## 1. Read the live deployment (no keys)

You need [just](https://just.systems) 1.37 or later, Node 22 and Aiken 1.1.24.
From the repository root:

```bash
just frontend   # the treasury console against preprod
```

When no provider is configured, the console falls back to Koios's public
preprod API. It looks for a provider key in the environment, in the project's
`.env.local` and `.env`, and in `~/.config/devex-hackathon/provider.env`, so
check the header for the provider it actually uses. To add your own key,
copy the template only if you have no `.env.local` yet
(`cp -n .env.example .env.local`), then set `DEMETER_API_KEY` or
`BLOCKFROST_PROJECT_ID` in it; an existing `.env.local` keeps its settings.

The console reads [`deployments/preprod.json`](../deployments/preprod.json),
the record the deployment wrote, and needs no wallet to show:

| Panel | What to point at |
|-------|------------------|
| Header | "preprod via Koios public API" (or your provider) and the chain time |
| Fleet | "Running: 2 agent key(s)" and the red "Freeze every agent" button |
| Protocol fees earned | The total of every refill's fee output. The original demo run's four refills paid 4.55 ADA, 1.14 ADA each; later refills raise the total (agent-1's later refill `afa84fb4…` added another 1.14 ADA), so the screen can show more. with the fee rule: 0.5% of each refill, at least 1 ADA for ADA vaults, paid in the vault's own asset. It reads "at least" because the closed agent-2's history cannot be checked as complete |
| Waiting for your co-sign | Refills above the co-sign amount, waiting for the owner; "No refill is waiting." when the queue is empty |
| agent-1 | Budget left of 30 ADA until the next period (fees included), Float, Loss limit (the most a stolen agent key could take before it expires), Key expires, In the vault, Owner co-signs above 10 ADA, and Recent spends with their fees |
| agent-1, Vesting drip | Two active locks feeding the vault on a schedule: Held in them, Ready to move, Not yet releasable, and a "Move about … into the vault" button |
| agent-2 | "Closed by the owner.", a disabled trail download (no payment out of it could be read) and a note that its history is not checked as complete |

Each vault card has a "Download disbursement trail (CSV)" button; download it
from agent-1, since agent-2's is disabled. The CSV has one row per
payment out of the vault, with the payee, amount, protocol fee, budget used and
who signed, read from the transaction's key witnesses.

The same addresses on a block explorer:

| What | On preprod |
|------|------------|
| Vault agent-1 (open) | [`addr_test1wr4pwc9qes…304uph`](https://preprod.cardanoscan.io/address/addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph) |
| Agent-1's float | [`addr_test1qqxxp29fth…w9mzvv`](https://preprod.cardanoscan.io/address/addr_test1qqxxp29fthrwj3xfx49tyzduxrwdr3r3w5ynaygs944vlef4supk404deq32gdyun7m9vxhgcd6q27pjv62q08y0heyqw9mzvv) |
| Vault agent-2 (closed) | [`addr_test1wq7mqjg79f…j8dd5w`](https://preprod.cardanoscan.io/address/addr_test1wq7mqjg79fm0p9xg8wv7lhq29023mu99l4qtysm33jy2nggj8dd5w) |
| Protocol treasury | [`addr_test1qq9j9mc7lr…4n4sr3`](https://preprod.cardanoscan.io/address/addr_test1qq9j9mc7lr4m0cat8gsnwt928j2ur3tc26emnmm8sx5ckz7j2sqsdnph3llu72g9ehwkg7v8pm88yfrphsq5nw6dacds4n4sr3) |
| Demo seller's address (the paid API is a local stand-in) | [`addr_test1qz62v67xhc…k84mxh`](https://preprod.cardanoscan.io/address/addr_test1qz62v67xhcchpprcpap4ydn53ycgady20990w4hvslma4s60ltf9jz5rmvfyd953gvg6sszwwwyfx7f3jzn8p260ezrqk84mxh) |

## 2. Follow the story on chain (no keys)

Every transaction below settled on preprod, from the deployment run of
11 December 2026. The first column is the order they happened in. The
payments are real preprod transfers; the paid API that quoted them was a
local stand-in.

| # | Step | Transaction | What it proves |
|---|------|-------------|----------------|
| 1 | Protocol fee Settings launched: 50 bps, 1 ADA floor, 24-hour change delay | [b17a0e33…](https://preprod.cardanoscan.io/transaction/b17a0e332157148b67247fd43ebf8ca5f87aee52812b87fe44bf1d4704d50064) | The fee lives in a ContractsLibrary Settings instance; a change waits out a public delay |
| 2 | Fleet Settings launched | [aff7ac94…](https://preprod.cardanoscan.io/transaction/aff7ac94c99340abbac8465bc84fc4b640924f337211f28344a0a2be59b99e28) | One Settings instance per owner holds the fleet's agent keys: the freeze switch |
| 3 | Agent-1 added to the fleet ([proposal](https://preprod.cardanoscan.io/transaction/06c359b6d7b1de6a9b688c9b605134467a8be958aa0c3febbe4fb8c3fe640f59), [applied](https://preprod.cardanoscan.io/transaction/4c94e0d1ef2af5ed2d06946c4eb03c5a5f6879b03c1d7252b73c05216fa1bef0)) | | Agent keys come from the fleet, not from the vault |
| 4 | Vault agent-1 created with 200 ADA, and its reference scripts published | [72f6fa05…](https://preprod.cardanoscan.io/transaction/72f6fa05b10c0aea84fae1afdeca3f97cc9801321c81281123b85718088da8cd), [b026c5fe…](https://preprod.cardanoscan.io/transaction/b026c5fe7998f3b080e434981b4c390baf1e50bf331a186f30cf21ea679af3f6) | An unmodified ContractsLibrary smart wallet guarded by `agent_rule` and the library's allow-list and fee cap |
| 5 | Agent-2 added to the fleet ([proposal](https://preprod.cardanoscan.io/transaction/c6a13b52a38c364e2b642d941a38c269c28db4f27c2ded504557e8bd65d5c36d), [applied](https://preprod.cardanoscan.io/transaction/07cdb19772d65bf5601549413341a83306432f18b8230539dc218f1a2d2ce7ce)), vault created ([55cdbc16…](https://preprod.cardanoscan.io/transaction/55cdbc16023ed1a3314005362870944200f9e840e0440e397e4c33c996bbcfdf)) with its reference scripts ([a2dc65c3…](https://preprod.cardanoscan.io/transaction/a2dc65c35d76b5afebe392e14fa8cee3e02d4079fb09c0d633c4abbc92486cbc)) | | A second vault whose key expires minutes later |
| 6 | Agent-1 refills its float with 10 ADA | [c66321ce…](https://preprod.cardanoscan.io/transaction/c66321ce621dc33325539d0e48e5c2f617f7c40807ac10b0a7f4a57bdca3907f) | The agent signs alone inside its budget; the treasury receives a 1.14 ADA fee output |
| 7 | The agent buys three calls from the stand-in paid API, 1 ADA each, after an HTTP 402 quote | [a7d8613d…](https://preprod.cardanoscan.io/transaction/a7d8613dba06d33c99302fe0cf8fb5947d790d7ad9bd5ab4594993e35eee5e18), [da367509…](https://preprod.cardanoscan.io/transaction/da367509417e78512c99d5c1e5a02eabf05e4873161dc740a976dc0d0e69735a), [e8bacf95…](https://preprod.cardanoscan.io/transaction/e8bacf955aa30623ef19d530f2058d93fad90038c2d03771755ca0bc64c2750d) | The agent pays from its small hot float, not from the vault |
| 8 | A 100 ADA refill, over the 50 ADA daily budget | none: refused, never submitted | The rule script fails evaluation ("Reward[0] failed"), so no valid transaction exists to submit |
| 9 | A 21 ADA refill, above the 20 ADA co-sign amount, waits in the owner's queue; the owner co-signs it | [86d47b79…](https://preprod.cardanoscan.io/transaction/86d47b7932894a3ea6a242368f4df82c4e0bb629616fccc96e63a98dec564374) | Large spends need the owner's key as well as the agent's |
| 10 | A 1 ADA spend on agent-2's expired key | none: refused, never submitted | The rule refuses a key past its expiry ("Reward[2] failed") |
| 11 | The owner lowers agent-1's limits to 30 ADA a day and a 10 ADA co-sign amount, and moves the same agent key's expiry to 14 days out | [1dfb0c15…](https://preprod.cardanoscan.io/transaction/1dfb0c1573d631e8784be4d55e1e9bd986a1628986f2cbe767362bc92cb42db2) | Only the owner changes a vault's rules |
| 12 | The owner freezes the fleet ([proposal](https://preprod.cardanoscan.io/transaction/c3c6a1b6a24c1a9d383c9772a711595a67a99a908261349c3988e64705ec812e), [applied](https://preprod.cardanoscan.io/transaction/1ee06d79f179a73d783ce0887c0d8f813b1bf79078341d66d78a1bbaaec86f6a)); a 1 ADA spend from agent-1's vault is then refused ("Spend[0] failed", never submitted); the owner unfreezes ([proposal](https://preprod.cardanoscan.io/transaction/e43b3802ea10256b1dc0da76917a38d521238a0e2b313500bc9971028171b1ee), [applied](https://preprod.cardanoscan.io/transaction/b008dd37dc21bf41abe4924c1a6cf0fbdc11dd484025c1219bd4c45aff96ea2f)) | | One switch stops every agent spending from its vault: the freeze applied 88 s after the command, and the refused spend was a separate later command. It does not touch what an agent already holds in its float |
| 13 | The owner closes agent-2 and takes back everything in the vault | [4a31fb90…](https://preprod.cardanoscan.io/transaction/4a31fb905f131a5f30afc3eb0c226a28f85bcb0b5837db3748294ecaaa198c6f) | The owner can always exit with the vault's balance, with no fee; the agent's float is outside the vault |
| 14 | From the console, signed by an injected CIP-30 test wallet holding the test owner key: a co-signed 11 ADA refill, then a freeze ([proposal](https://preprod.cardanoscan.io/transaction/3d45bdc96dcf093a60b1248cc3fc53a1ff76a1008aa6e08582f29116710dc61e), [applied](https://preprod.cardanoscan.io/transaction/f193d331dd71640ffd2eda3a7ba15d4b0bd37f56f3b74a23b9ed2e651def1c44)) and unfreeze ([proposal](https://preprod.cardanoscan.io/transaction/5cde5325ed22af48f4bf96343e20504ac6e86ec1730b10ad95a61962defa7a57), [applied](https://preprod.cardanoscan.io/transaction/b278e0023672e8b5b76c3f7c63d4224b2be1f2b900db79a1f61a39ed8f583963)) | [c6eddfe0…](https://preprod.cardanoscan.io/transaction/c6eddfe0f627fb9961995024a206112d898ac536171acc6e79ea9485d27ab1f9) | The console's owner actions work through the CIP-30 wallet interface; no third-party wallet extension was used |
| 15 | From the MCP server, as an AI agent's tools: a 2 ADA refill and a 1 ADA payment to the seller | [0b15b95e…](https://preprod.cardanoscan.io/transaction/0b15b95efadb18b6ed835f11483d0e7e30ce05684b4670274f0699a246da1d0c), [cccf06bd…](https://preprod.cardanoscan.io/transaction/cccf06bdab2ba8e443ea4159c4253dff9a89f28f6a48382f4b71b050a873f76a) | The server runs locally and holds only the agent's key, so a model calling its tools can spend no more than the vault allows |
| 16 | Agent-1's drip forwarder registered, and two 3 ADA vesting locks feeding the vault over 1 and 3 days | [feea8ab4…](https://preprod.cardanoscan.io/transaction/feea8ab4aae4f267c192463800f5483a6f41c97f02d2a7f9c3bc8dbe0c56ec8d), [37297445…](https://preprod.cardanoscan.io/transaction/372974458191dcce5a9de5c934e1739e172d2e4bce40baf14501836d410ebe5c), [21d9fef5…](https://preprod.cardanoscan.io/transaction/21d9fef5782ac9d464cef10b8113384ff5adb4ab2b89f102d5ddeca760b6dbe6) | The treasury can fund a vault on a schedule with the library's linear vesting |
| 17 | A drip move from the console: 0.036909 ADA left a lock and reached the vault | [5750c87e…](https://preprod.cardanoscan.io/transaction/5750c87ec41aaf3577396bcb90243473d52e275decb9b78fba5879822d6b2e34) | Anyone may move what has vested; the forwarder accepts only a claim that puts all of it in the vault, and the sender paid only the network fee |

Steps 8, 10 and the spend in step 12 have no transaction by design: the
command (`just try`) builds the spend with the agent's key, evaluates every
script against the chain and never submits it, and the rule's failure means
there is nothing valid to submit. The devnet suite (part 4) also sends each
attack to a node and sees the node refuse it.

## 3. Act on the live vault

Run these from `off-chain/`. Before anything else, run `just status` and check
agent-1's key expiry and budget left.

### Public reads (no key)

These read the deployment record and the chain through the provider; they
need no wallet and change nothing on chain. `just trail` does write local
files: a rerun replaces the earlier exports under `trails/`, and removes the
earlier CSV when the new reading finds no payment and cannot be checked as
complete.

| Command | What you should see |
|---------|---------------------|
| `just status` | The network line, the protocol fee (50 bps, floor 1 ADA, the treasury), the fleet (running or frozen), and each vault's budget left, float, loss limit and key expiry |
| `just trail agent-1` | The disbursement trail written as CSV and JSON under `trails/`, one row per payment out of the vault |
| `just drip-status agent-1` | Each lock: what it holds, what can be moved now, what is still locked |

### Unsigned checks (agent key, nothing submitted)

`just try` builds a refill with agent-1's key from the git-ignored
`off-chain/.agent-keys.json`, evaluates it against the chain and never
submits it.

| Command | What you should see |
|---------|---------------------|
| `just try agent-1 100` | "Refused by the on-chain rules" with the failing script: 100 ADA plus its fee is over agent-1's 30 ADA daily budget |
| `just try agent-1 5` | "Accepted by every script (not submitted)" with its network fee, when the budget left covers 5 ADA plus the 1.14 ADA fee, about 6.14 ADA |

### Signed writes (test keys, test ADA)

These submit transactions signed with the deployment's test-only keys, which
live in the git-ignored `off-chain/.env.local` and `off-chain/.agent-keys.json`
on the machine that ran the deployment. They spend free preprod test ADA only.

| Command | Needs | What you should see |
|---------|-------|---------------------|
| `just refill agent-1 5` | Agent key; budget left of at least about 6.14 ADA (5 ADA plus the 1.14 ADA fee), which is under the 10 ADA co-sign amount | A refill inside the budget; the treasury receives the fee output |
| `just refill agent-1 11`, then `just pending` and `just cosign <id>` | Agent key, then the owner key; budget left of at least about 12.14 ADA | Above the 10 ADA co-sign amount the refill waits in the queue until the owner co-signs |
| `just drip-crank agent-1` | Any funded wallet (here the protocol's) | Moves what has vested into the vault; the sender pays only the network fee |

Both refills together take about 18.28 ADA of the 30 ADA daily budget, so run
them in a fresh period: the budget resets at 00:00 UTC each day. After the
recorded run on 11 December, agent-1 had 14.72 ADA left that day, enough for
either refill but not both. A refill whose outflow, fee included, is above
10 ADA waits for the owner, so `refill agent-1 9` would wait too. Agent-1's
key expires on 25 December 2026. Freeze and unfreeze also work live (from the
console's "Freeze every agent" button or `just freeze` / `just unfreeze`), at
two transactions each.

If a live write cannot run (no keys on hand, the budget spent, the provider
down), show the recorded transactions from part 2 instead: steps 6, 9 and 17
are the same operations.

To show the MCP server, point an MCP client at
`just -f mcp/Justfile serve agent-1` from the repository root. It offers
`vault_budget`, `vault_refill`, `vault_pay` and `vault_pending`. The server
runs on your machine and holds only agent-1's key; `vault_refill` and
`vault_pay` submit transactions.

## 4. Check the tests

The devnet suites need [Yaci DevKit](https://devkit.yaci.xyz)
(`npm install -g @bloxbean/yaci-devkit@0.12.0`, as the README says). From the
repository root, not `off-chain/`, whose own `build` and `test` recipes cover
only that component:

```bash
just build                               # on-chain blueprint, off-chain library, console, MCP server
CARDANO_INIT_REQUIRE_DEVNET=1 just test  # Aiken unit and property tests, client tests, devnet end-to-end suites
```

`CARDANO_INIT_REQUIRE_DEVNET=1` makes the run fail rather than skip the devnet
suites when Yaci DevKit is missing, so a passing run includes them. The
devnet suites (`off-chain/test/vault.integration.test.ts`,
`off-chain/test/drip.integration.test.ts`, `mcp/test/mcp.integration.test.ts`)
start a local Yaci DevKit chain and send every attack in the specification to
the node: over budget, backdated period, expired key, wrong agent key, frozen
fleet, missing co-sign, fee underpaid, fee to the wrong address, one fee
output for two vaults, fee values above the ceiling, and drip claims that
divert part of the release or leave the vault out. Each must be refused; an
honest partial drip claim, like step 17, is accepted. The README lists the
measured costs: about 0.6 ADA network fee per refill with reference scripts, a
1.14 ADA fee output on a small refill, and 75.48 ADA locked per vault, of
which 67.97 ADA is reference scripts the owner can spend back.

## What the demo covers, against the hackathon rules

The rules require the repository contents below and a pitch showing possible
profitability. A team may put the pitch as a PDF in the final commit by
13 December 18:00 UTC. Otherwise, shortlisted teams present the pitch on a
recorded call of about 20 minutes on 15 December, and teams not asked to
present must upload it as a PDF to the repository by 15 December 18:00 UTC.
The rules do not ask for a video; the [video script](video-script.md)'s short
video is optional and replaces neither the pitch nor the call.

| The rules ask for | Where the demo shows it |
|-------------------|-------------------------|
| Validators deployed to preprod, with script addresses and policy IDs in the README | Parts 1 and 2 show the addresses and every transaction of the original demo run; the README's preprod table lists the script addresses and the policy IDs of both vault NFTs and both Settings instances |
| A frontend that runs against preprod with one command and accepts a provider key, with `.env.example` | Part 1: `just frontend`, with `DEMETER_API_KEY`, `BLOCKFROST_PROJECT_ID` or `KOIOS_API_KEY` in `.env.local` |
| `just build` and `just test` passing, devnet end-to-end tests included, and tests for the team's own validators | Part 4 |
| Correct use of cardano-init and ContractsLibrary | The first commit is cardano-init's output; the vault is the library's smart wallet with its Settings, allow-list, fee cap and linear vesting, unmodified (part 2, steps 1 to 4 and 16) |
| Technical execution | Part 2 shows every vault operation on chain; part 3 shows the same commands live |
| Innovation and real-world use | The story: a treasury giving its agent a budget, with an MCP server for the agent (step 15) |
| Completion | Create, refill, pay, co-sign, change limits, freeze, close, trail, drip: all on preprod |
| Security | Steps 8, 10 and 12 refused by the rule; the devnet attack list in part 4; the threat model in [`spec/agent-vault.md`](../spec/agent-vault.md) |
| A pitch showing who pays, how it earns and why now | The [video script](video-script.md)'s pitch call segments; the pitch itself is a separate deliverable: presented on the call if shortlisted, otherwise a PDF in the repository |

## Limits to say out loud

- Nothing here is audited, and the ContractsLibrary is a preview release.
- Payments from the float are bounded by the refill rules, not checked one by
  one on chain. Freezing stops vault spends, not the float.
- The vault does not protect against a stolen owner key.
- The demo seller is a local stand-in for a paid API, and the console's wallet
  in the recorded run was an injected test wallet, not a third-party wallet
  extension.
