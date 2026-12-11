# Video script

Two scripts for devex-hackathon (a working name), both built from the
[demo walkthrough](demo-walkthrough.md) and the live preprod deployment:

1. [A three-minute video](#1-the-three-minute-video), optional: the rules
   do not ask for a video.
2. [A run of show for the recorded pitch call](#2-the-pitch-call-about-20-minutes),
   about 20 minutes, if the project is shortlisted.

The rules require a pitch showing possible profitability. A team may put it
as a PDF in the final commit by 13 December 18:00 UTC. Otherwise, shortlisted
teams present it on a recorded call of about 20 minutes on 15 December, and
teams not asked to present must upload it as a PDF to the repository by
15 December 18:00 UTC. The short video replaces none of these. The
pitch must show where the money comes from: who pays, how it earns and why
now. Both scripts answer those three, and the call also walks the five judging
criteria: technical execution, innovation, completion, security and tools.

## Before recording

- Run `just frontend` from the repository root and open the console. When no
  provider is configured (in the environment, `.env.local`, `.env` or
  `~/.config/devex-hackathon/provider.env`) it falls back to Koios's public
  preprod API; check the header for the provider in use. To add a key,
  create `.env.local` only if it is missing (`cp -n .env.example .env.local`) and set
  `DEMETER_API_KEY` or `BLOCKFROST_PROJECT_ID`.
- Open these tabs on a block explorer: vault
  [agent-1](https://preprod.cardanoscan.io/address/addr_test1wr4pwc9qesdek4nqk5d7tyntwqsy6w5f4kvc5hw5xcl2kjg304uph),
  the [protocol treasury](https://preprod.cardanoscan.io/address/addr_test1qq9j9mc7lr4m0cat8gsnwt928j2ur3tc26emnmm8sx5ckz7j2sqsdnph3llu72g9ehwkg7v8pm88yfrphsq5nw6dacds4n4sr3),
  the [10 ADA refill](https://preprod.cardanoscan.io/transaction/c66321ce621dc33325539d0e48e5c2f617f7c40807ac10b0a7f4a57bdca3907f)
  and the [co-signed 21 ADA refill](https://preprod.cardanoscan.io/transaction/86d47b7932894a3ea6a242368f4df82c4e0bb629616fccc96e63a98dec564374).
- For the terminal shots, work in `off-chain/`. `just status` and
  `just trail agent-1` are public reads that need no key. `just try` needs
  agent-1's test key, so run it on the machine that holds the deployment's
  test-only keys; it never submits anything. Run `just status` first and check
  the key has not expired.
- Record at 1280 x 720 or larger, with a terminal font big enough to read
  transaction hashes.

## 1. The three-minute video

About 350 words of narration, read at about 140 words a minute, which leaves room for pauses.

| Time | On screen | Narration |
|------|-----------|-----------|
| 0:00 to 0:20 | Title: "devex-hackathon: give the agent a budget, not the treasury" | DAOs and team treasuries are starting to let AI agents pay for APIs, data and compute. To do that today, the agent needs a key. And a key has no limit: whoever holds it can take the whole treasury. |
| 0:20 to 0:48 | The README's "How it works" diagram | devex-hackathon gives each agent its own vault. It is the ContractsLibrary smart wallet, unmodified, plus one script of ours, the agent rule. The chain enforces a budget per day, an owner co-sign above a set amount, a key that expires, and one switch that stops every vault spend. The owner can always close the vault and take back its balance. |
| 0:48 to 1:15 | The console: header, Fleet, Protocol fees earned, the agent-1 card | This is the treasury console, running against preprod with one command, `just frontend`. Agent-1 has a budget of 30 ADA a day, fees included. The console shows what is left today, the agent's float, and the loss limit: the most a stolen agent key could ever take before it expires. |
| 1:15 to 1:40 | The three purchase transactions on the explorer ([a7d8613d…](https://preprod.cardanoscan.io/transaction/a7d8613dba06d33c99302fe0cf8fb5947d790d7ad9bd5ab4594993e35eee5e18), [da367509…](https://preprod.cardanoscan.io/transaction/da367509417e78512c99d5c1e5a02eabf05e4873161dc740a976dc0d0e69735a), [e8bacf95…](https://preprod.cardanoscan.io/transaction/e8bacf955aa30623ef19d530f2058d93fad90038c2d03771755ca0bc64c2750d)) | The agent buys data from a paid API, here a local stand-in. The API answers with an HTTP 402 quote, and the agent pays from its small hot float. When the float runs low, the agent refills itself from the vault, inside its budget. These three payments are on preprod now. |
| 1:40 to 2:05 | Terminal: `just try agent-1 100`, showing "Refused by the on-chain rules" | Now the agent asks for 100 ADA, over its daily budget. The rule script fails, so there is no valid transaction to send. The same happened on preprod for an expired key, and for a spend while the fleet was frozen. |
| 2:05 to 2:22 | The explorer: the co-signed 21 ADA refill, then the console's "Waiting for your co-sign" panel | A refill above the co-sign amount waits for the owner. Here the owner co-signed a 21 ADA refill. Small spends flow on their own; large ones need a person. |
| 2:22 to 2:45 | The console's "Protocol fees earned" panel, then the treasury address | Every refill pays a protocol fee from the same script as the limits: half a percent, at least 1 ADA on this ADA vault. In the original demo run, four refills earned the treasury 4.55 ADA. The fee can only rise to a ceiling, and only after a public delay. |
| 2:45 to 3:00 | The README's "Deployed on preprod" table and `CARDANO_INIT_REQUIRE_DEVNET=1 just test` | The transfers shown settled on preprod; the refusals were checked, never sent. Devnet tests send every attack in our spec to a node. devex-hackathon: give the agent a budget, not the treasury. |

## 2. The pitch call (about 20 minutes)

The call is recorded. Keep the live part to the console and read-only
commands, so nothing waits on a block during the call; the transactions that
change the chain are already on preprod and are shown on the explorer.

| Time | Segment | What to show | What to say |
|------|---------|--------------|-------------|
| 0:00 to 1:30 | Who we are and the problem | The title slide | Who is on the team. Treasuries want agents that can pay, and today that means handing the agent a key with no limit, or trusting a service that holds the key and applies limits off-chain. |
| 1:30 to 4:00 | Who pays | A slide with the two buyers | **The lead buyer is a DAO or team treasury** whose agents spend the treasury's money: it keeps the owner key, sets each agent's budget, and gets a disbursement trail of every payment out of each vault. **The second buyer is an agent operator** running its own agents, who needs the same loss limit. Why they choose this over what exists: a hot wallet refilled by hand has no limit, and a custodial service is one more party holding a key. Here no third-party service holds the treasury's owner key or sits between the agents and the chain; each agent's own key stays with whoever runs the agent. |
| 4:00 to 6:00 | How it earns | The console's "Protocol fees earned" panel and the treasury address | Every agent refill pays the protocol treasury the larger of 0.5% of the refill and a floor, in the vault's own asset: 1 ADA for an ADA vault like the demo's, and for a token vault a floor set per token (none if unset); on a small ADA refill the output is 1.14 ADA, the floor raised to the ledger's minimum. The fee sits in the same script as the limits, because an owner can remove any rule from their own vault: no fee, no limits. The fee can rise only to a ceiling written in the code (1%, and a 1 ADA floor for ADA vaults) and only after the fee Settings' public delay, 24 hours on preprod. The protocol can never move vault funds or stop an owner closing a vault. The original demo run: four refills, 4.55 test ADA, which is not revenue; the console's total grows with each later refill. Revenue grows with the number of agents and how often they refill. The protocol pays nothing per refill, so it covers its costs once refills per month times the fee per refill reach its monthly operating costs (hosting, maintenance, audits). For ADA vaults at about 1.14 ADA per small refill, every 1,000 ADA of monthly costs needs about 880 refills a month, for example 30 agents refilling once a day. |
| 6:00 to 7:30 | Why now | A slide quoting the AlphaGrowth audit | The AlphaGrowth Cardano DeFi Ecosystem Audit (September 2026) found that "an agentic wallet with policy-bounded keys ... were not identified" on Cardano (section 2.20), and scored multisig and treasury tools 43.8 out of 100, one of Cardano's weakest categories. Agents that pay for services are arriving now, and the ContractsLibrary smart wallet makes a chain-enforced budget possible without new custody. |
| 7:30 to 12:30 | Live demo | The console, then the terminal, then the explorer | Follow the [walkthrough](demo-walkthrough.md): the console panels (part 1); `just status`; `just try agent-1 100` refused and `just try agent-1 5` accepted, both with agent-1's test key and neither submitted (part 3 gives the budget each needs); `just trail agent-1` and agent-1's CSV download (agent-2's button is disabled, since no payment out of it could be read); then, instead of live writes, on the explorer the 10 ADA refill with its fee output, the three seller payments, the co-signed 21 ADA refill, the freeze and the owner closing agent-2 (part 2, steps 6 to 13). |
| 12:30 to 14:00 | The agent's side | The MCP tool list, then the two MCP transactions | An AI agent gets its vault as four MCP tools: budget, refill, pay and pending. The server runs on the agent operator's machine and holds only the agent's key, so a model calling the tools can spend no more than the vault allows. On preprod, the MCP server made a 2 ADA refill and a 1 ADA payment. |
| 14:00 to 15:30 | Security | The spec's threat model and the devnet attack list | The loss limit is the float plus the budget each period, until the key expires or the owner freezes the fleet. On preprod the freeze applied 88 seconds after the command, and a spend tried afterwards was refused; freezing stops vault spends, and what is already in the float stays with the agent. The devnet suite sends each attack in the spec to the node: over budget, backdated period, expired key, wrong key, frozen fleet, missing co-sign, underpaid or misdirected fee, and fee values above the ceiling. What it does not claim: an audit, protection against a stolen owner key, or a check of each payment from the float. |
| 15:30 to 17:00 | Tools and technical execution | The repository: first commit, `on-chain/`, the provenance list in the README | The first commit is cardano-init's untouched output. The vault, Settings, allow-list, fee cap and linear vesting are the ContractsLibrary's, unmodified; this project adds the `agent_rule` withdraw-0 script and the optional `drip_forwarder`. From the repository root, with Yaci DevKit installed, `just build` and `CARDANO_INIT_REQUIRE_DEVNET=1 just test` run the Aiken tests, the client tests and the devnet end-to-end suites, and fail rather than skip the devnet. |
| 17:00 to 18:00 | What comes next | A roadmap slide | Next steps to propose: mainnet after an audit; token budgets for stablecoin treasuries (the rule already supports a budget asset); a hosted console for treasuries; funding vaults on a schedule with the vesting drip, already live on preprod for agent-1. |
| 18:00 to 20:00 | Questions | The walkthrough's coverage table | See the prepared answers below. |

### Prepared answers

- **What stops the agent from spending the float on anything?** Nothing on
  chain: the float is the agent's own small hot balance. The vault bounds what
  leaves it: at most the budget each period, paid only to the float, the
  protocol treasury and the sellers on the vault's allow-list.
- **What if the agent key is stolen?** The thief can take at most the float
  plus the budget each period until the key expires or the owner freezes the
  fleet. The console shows that number as the loss limit. Freezing stops new vault
  spends and closing recovers the vault's balance; neither reaches what is
  already in the float.
- **What if the owner key is stolen?** The vault does not protect against
  that: the owner key is the treasury's own, and keeping it safe stays the
  treasury's job.
- **Can the protocol change the fee to take more?** Only up to the ceiling in
  the code, and only after the public delay, during which owners can see the
  change and close their vaults.
- **Is it audited?** No. Neither this code nor the ContractsLibrary preview is
  audited.
- **What does it cost to run a vault?** About 0.6 ADA network fee per refill
  with reference scripts, plus the protocol fee. A vault locks 75.48 ADA, of
  which 67.97 ADA is reference scripts the owner can spend back separately.
