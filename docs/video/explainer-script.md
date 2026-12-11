# Explainer video: what devex-hackathon is useful for

A hook-first script for two cuts of one video, in the pacing of creator-style
explainers: a pattern-interrupt opening, an open loop that pays off in the
demo, captions on every line, a cut or a new picture about every two to four
seconds, and one idea per beat.

- [Cut A: 60 seconds, vertical (9:16)](#cut-a-60-seconds-vertical)
- [Cut B: 2 minutes 35, horizontal (16:9)](#cut-b-2-minutes-35-horizontal)

It builds on, and does not repeat, the existing
[video script](../video-script.md) (the quiet, measured three-minute
submission video and the 20-minute pitch call) and the
[demo walkthrough](../demo-walkthrough.md) (every step and transaction). Take
a step number, a command's expected output or a transaction link from the
walkthrough; this file adds the hook, the story shape and the shot notes.

devex-hackathon is a working name only. It runs on the Cardano preprod test
network with test ADA, and neither this code nor the ContractsLibrary it uses
is audited. Say all three out loud in the video (the last beat of both cuts
does).

## What it is useful for

Use these four lines for the description, the pinned comment and the
"who is this for" beat.

1. **A DAO or team treasury that wants an AI agent to pay for APIs, data or
   compute** without handing the agent the treasury. The treasury keeps the
   owner key and sets each agent's budget.
2. **An agent operator running their own agents** who needs a known worst
   case if an agent key leaks: the float plus one budget per period, until the
   key expires or the owner freezes the fleet.
3. **A treasurer or reviewer** who needs a record: a disbursement trail, as
   CSV, of every payment out of each vault.
4. **A treasury that wants to fund an agent on a schedule**, using the
   ContractsLibrary's linear vesting through the project's drip forwarder.

Not useful for, and not claimed: mainnet funds today, protection against a
stolen owner key, or a check of each small payment the agent makes from its
float.

## The shape

| Beat | What it does for the viewer | Cut A | Cut B |
|------|-----------------------------|-------|-------|
| Hook | Stops the scroll and opens a loop | 0:00 to 0:03 | 0:00 to 0:05 |
| Problem | An AI agent holding a hot wallet | 0:03 to 0:12 | 0:05 to 0:30 |
| The turn | A budget, not the treasury | 0:12 to 0:20 | 0:30 to 0:55 |
| How, in one picture | One diagram, one sentence per box | skipped | 0:55 to 1:15 |
| Live demo | The loop closes: the chain says no | 0:20 to 0:38 | 1:15 to 1:55 |
| Proof on chain | Real transactions on a public explorer | 0:38 to 0:50 | 1:55 to 2:15 |
| Honest limits | Builds trust, and keeps every claim true | 0:50 to 0:56 | 2:15 to 2:25 |
| Call to action | One ask | 0:56 to 1:00 | 2:25 to 2:35 |

## Before filming

Do these once. They apply to both cuts and to every video in the
[series plan](series-plan.md).

1. From the repository root, run `just frontend` and open the console. Check
   the header names the provider you expect.
2. In `off-chain/`, run `just status`. Check agent-1's key has not expired
   (it expires on 25 December 2026) and note its budget left. The budget
   resets at 00:00 UTC, which is 7:00 AM in Bangkok, so film the demo after
   that.
3. `just try agent-1 100` is refused whatever the budget left, because 100 ADA
   is over the 30 ADA daily budget. `just try agent-1 5` is accepted only
   while the budget left covers 5 ADA plus the 1.14 ADA fee, about 6.14 ADA;
   neither command submits anything. If the budget is spent, film only the
   refusal and cover the acceptance with the recorded transactions.
4. Open the explorer tabs listed in the
   [video script](../video-script.md#before-recording): agent-1's vault, the
   protocol treasury, the 10 ADA refill and the co-signed 21 ADA refill.
5. Never put a key on screen. The agent keys live in the git-ignored
   `off-chain/.agent-keys.json`, the wallets in `off-chain/.env.local`, and a
   provider key in `.env.local` or `~/.config/devex-hackathon/provider.env`.
   Keep those files closed, set the terminal to a clean profile, and check
   every recording frame by frame before posting.
6. Record the screen at 1280 x 720 or larger, with a terminal font large
   enough to read a transaction hash on a phone. For Cut A, crop to the
   centre 9:16 of a 1920 x 1080 capture, or record the terminal in a narrow
   window.

## Cut A: 60 seconds, vertical

About 170 words at a fast creator pace of about 170 words a minute, burned-in captions, no music
bed louder than the voice. Platform: a vertical short on any short-video
service.

| Time | Narration | On-screen text | Shot and B-roll notes |
|------|-----------|----------------|-----------------------|
| 0:00 to 0:03 | **"This AI agent has a wallet. One leaked key, and the whole treasury is gone."** | **ONE KEY = THE WHOLE TREASURY** (big, white on red, slams in on the first word) | Hard open, no logo, no greeting. Face to camera, tight, or a terminal with a blinking cursor. Cut on the word "gone". |
| 0:03 to 0:12 | "That is how agents pay today. They need a key, and a key has no limit. Or you hand the key to a service that applies limits off-chain, and now you trust the service." | "A key has no limit" then "Or trust a service that holds it" | Two quick cuts: a plain wallet icon with the treasury total, then a padlock held by a third party. Stock-free: draw both in the editor. |
| 0:12 to 0:20 | "So don't give the agent the treasury. Give it a **budget**. Thirty ADA a day, and the chain enforces it, not a promise." | **BUDGET, NOT THE TREASURY**, then "30 ADA / day" | Punch in to the console's agent-1 card, "Budget left" and "Loss limit" highlighted with a box. |
| 0:20 to 0:30 | "Here's agent-1's test key. I ask for a hundred ADA. Watch." | `just try agent-1 100` | Screen recording, typed live. Hold on the cursor for half a second before Enter. |
| 0:30 to 0:38 | "Refused. Not by me, not by a server. The rule script on the chain fails, so there is no valid transaction to send. Now five ADA: accepted." | Red **REFUSED BY THE ON-CHAIN RULES**, then green **ACCEPTED (not submitted)** | Zoom on the terminal output. Red flash, then green. If the budget is spent, drop the acceptance and keep the refusal. |
| 0:38 to 0:50 | "And it's not a mock. These are real transactions on the Cardano preprod test network: the agent buying data, a refill the owner co-signed, and the protocol fee, paid by the same script that enforces the limits." | "Real transactions. Preprod test network." | Three explorer tabs flick past: a purchase, the co-signed 21 ADA refill, the treasury address. Pause 0.7 s on each transaction hash so it can be paused on. |
| 0:50 to 0:56 | "It's a test network. It's not audited. It's a working name, devex-hackathon." | "Testnet only. Not audited." | Face to camera again, deadpan. This line is what lets every claim above stand. |
| 0:56 to 1:00 | "Give the agent a budget, not the treasury. Repo link below." | "Give the agent a budget" and the repository link (end card) | End card holds for the last second; caption keeps the link in the description and pinned comment too. |

Hook alternatives to A/B test, each true as stated:

- "Ask an AI agent for a hundred ADA. Now watch the blockchain say no."
- "Your AI agent's wallet has no limit. This one does."
- "A stolen agent key takes at most its float plus thirty ADA a day, until
  the key expires or the owner freezes the fleet. Here's how."

Do not shorten the last one to "at most thirty ADA a day": the float comes on
top of the budget.

## Cut B: 2 minutes 35, horizontal

About 400 words at a quick, conversational pace of about 155 words a
minute. Platform: a video site or a feed that takes a horizontal two to three
minute video, and the top of the pitch page.

| Time | Narration | On-screen text | Shot and B-roll notes |
|------|-----------|----------------|-----------------------|
| 0:00 to 0:05 | **"I'm going to try to steal from an AI agent's wallet, and the blockchain is going to stop me."** | **I'M GOING TO TRY TO STEAL THIS** | Cold open on the terminal with `just try agent-1 100` already typed, not run. Cut on "stop me". |
| 0:05 to 0:20 | "First, why this matters. DAOs and teams are starting to let AI agents pay for APIs, data and compute. For that, the agent needs a key. And a key has no limit. Whoever holds it can take the whole treasury." | "Agents are starting to pay" then "A key has no limit" | Three fast cuts: an agent paying an API (the demo seller's HTTP 402 quote on screen), a key icon, a draining balance. Draw them in the editor. |
| 0:20 to 0:30 | "The usual fixes are a hot wallet you top up by hand, which has no limit, or a service that holds the key and applies limits off-chain, which is one more party to trust." | "Hot wallet: no limit" and "Service: one more thing to trust" | Split screen, two panels, a red cross on each. |
| 0:30 to 0:55 | "Here's the turn. Give each agent its own vault, a smart wallet from the ContractsLibrary. The agent never holds the treasury. It holds a small float, and it can refill that from the vault, but only inside a budget the chain checks on every spend: a budget per day, an owner co-sign above a set amount, and a key that expires. And one switch stops every agent." | **BUDGET, NOT THE TREASURY**, then four labelled chips: "Budget per day", "Co-sign above 10 ADA", "Key expires", "Freeze all" | Show the four chips one at a time. Cut to the console's Fleet panel with the "Freeze every agent" button for the last sentence. |
| 0:55 to 1:15 | "That's the whole design. The owner key funds the vault and can always close it and take everything back. The agent rule, the one script we wrote, checks the agent's key, its expiry, its budget and a protocol fee. The library's own scripts check who can be paid." | The README's "How it works" diagram, boxes lit one at a time | One diagram, one sentence per box. Zoom to the box as it is named. Do not read the box text. |
| 1:15 to 1:35 | "This is the treasury console, one command, `just frontend`. Agent-1 gets thirty ADA a day. The console shows what's left today, its float, and the loss limit: the most a stolen key could ever take before it expires." | `just frontend`, then "Loss limit" circled | Screen recording of the console, header, Fleet, agent-1 card. Check the header names the provider you expect. |
| 1:35 to 1:55 | "Now the attack. The agent asks for a hundred ADA, over its budget. Refused: the rule fails, so there is nothing valid to send. Five ADA, inside the budget: accepted. Neither is submitted; the agent's key just builds and checks them." | `just try agent-1 100`, red **REFUSED**, then `just try agent-1 5`, green **ACCEPTED** | Real terminal, typed live; this is the payoff of the cold open, so hold the red output for a full second. |
| 1:55 to 2:15 | "And here's the proof it's real. Agent purchases, a refill the owner co-signed, a protocol fee paid to the treasury, and a freeze that the chain applied 88 seconds after the command. All public, all on the preprod test network." | Explorer URLs, "88 s", "co-signed 21 ADA refill" | Explorer tabs from the [video script](../video-script.md#before-recording) in this order: purchase, co-signed 21 ADA refill, protocol treasury. Overlay "88 s" over the freeze transaction page. |
| 2:15 to 2:25 | "To be straight about it: this is a test network, not mainnet. Neither our code nor the library is audited. It doesn't protect against a stolen owner key, and what's already in the agent's float stays with the agent. devex-hackathon is a working name." | "Testnet only", "Not audited", "Owner key = your job" | Face to camera, steady. Three captions in sequence. |
| 2:25 to 2:35 | "If you run a treasury, or you run agents, the repo has the walkthrough and one command to run the console. Give the agent a budget, not the treasury." | "just frontend" and the repository link | End card with the link, then freeze on the title. |

## Shot and sound notes

- **Pace.** Cut on every sentence. Never hold a still longer than four seconds
  without a caption change, a zoom or a highlight.
- **Captions.** Burn them in. Put the loss limit and the refusal in the
  largest type, since they carry the payoff. Keep a safe margin at the bottom
  of Cut A, where the platform draws its own controls.
- **Colour.** Red is "refused" and green is "accepted" in both cuts; keep
  every other highlight in one accent colour.
- **Sound.** One short hit on the refusal, nothing else. No music under the
  demo, so the typed command is audible.
- **Thumbnail for Cut B.** The word REFUSED in red beside the face, with
  "100 ADA" under it.
- **Description.** The four useful-for lines, the repository link, the
  [demo walkthrough](../demo-walkthrough.md) link, and the sentence "Testnet
  only. Not audited. devex-hackathon is a working name."

## Every claim, and where the repository says it

| Claim in the script | Source in the repository |
|---------------------|--------------------------|
| Preprod test network only, not audited, working name | README "Status" and "What it may and may not claim"; this project's naming rule |
| Agent-1: 30 ADA a day, co-sign above 10 ADA, key expires 25 December 2026 | [Demo walkthrough](../demo-walkthrough.md) (the story and part 3) |
| `just try agent-1 100` refused, `just try agent-1 5` accepted, neither submitted | Demo walkthrough, part 3 |
| Loss limit: the most a stolen agent key could take before it expires | README; the console's agent-1 card |
| A key has no limit; the limits live in the chain, no service holds the key | README opening sections |
| Protocol fee on every refill, paid by the same script as the limits | README "How it works" |
| The freeze was applied 88 seconds after the command | README "Measured costs" |
| Real purchases, the 21 ADA co-signed refill and the treasury on preprod | README "Deployed on preprod" |
| What stays with the agent after a freeze, and the stolen owner key | Demo walkthrough story; README "What it may and may not claim" |
| Vesting drip as scheduled funding | README "Feed a vault on a schedule" |
