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
   CSV and JSON, of the payments out of each vault that the console or
   `just trail` can read, with a warning where a history cannot be checked as
   complete. A refill names the agent's float; what the agent then buys from
   its float is outside the trail.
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
| Live demo | The loop closes: the chain's rules say no | 0:20 to 0:40 | 1:15 to 1:55 |
| Proof on chain | Real transfers on a public explorer | 0:40 to 0:51 | 1:55 to 2:15 |
| Honest limits | Builds trust, and keeps every claim true | 0:51 to 0:57 | 2:15 to 2:25 |
| Call to action | One ask | 0:57 to 1:00 | 2:25 to 2:35 |

The narration in each row is written to be said in its slot at about 2.2 to
2.6 words a second, so each beat fits without speeding up.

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
   protocol treasury, the 10 ADA refill and the co-signed 21 ADA refill. Add
   the two the cuts also show, from the walkthrough's
   [part 2](../demo-walkthrough.md#2-follow-the-story-on-chain-no-keys):
   a purchase (step 7,
   [a7d8613d…](https://preprod.cardanoscan.io/transaction/a7d8613dba06d33c99302fe0cf8fb5947d790d7ad9bd5ab4594993e35eee5e18))
   and the applied freeze (step 12,
   [1ee06d79…](https://preprod.cardanoscan.io/transaction/1ee06d79f179a73d783ce0887c0d8f813b1bf79078341d66d78a1bbaaec86f6a)).
   The purchases are real preprod transfers to a local stand-in for a paid
   API, not a real service; say "stand-in" in the narration or a caption.
5. Show commands and their output, never a key. Never put a key on screen. The agent keys live in the git-ignored
   `off-chain/.agent-keys.json`, the wallets in `off-chain/.env.local`, and a
   provider key in `.env.local` or `~/.config/devex-hackathon/provider.env`.
   Keep those files closed, set the terminal to a clean profile, and check
   every recording frame by frame before posting.
6. Record the screen at 1280 x 720 or larger, with a terminal font large
   enough to read a transaction hash on a phone. For Cut A, crop to the
   centre 9:16 of a 1920 x 1080 capture, or record the terminal in a narrow
   window.

## Cut A: 60 seconds, vertical

About 120 words, said at about 2 words a second so each beat has room for its
cut and captions, burned in. No music bed louder than the voice. Platform: a
vertical short on any short-video service.

| Time | Narration | On-screen text | Shot and B-roll notes |
|------|-----------|----------------|-----------------------|
| 0:00 to 0:03 | **"One leaked key empties an AI agent's hot wallet."** | **A KEY HAS NO LIMIT** (big, white on red, slams in on the first word) | Hard open, no logo, no greeting. Face to camera, tight, or a terminal with a blinking cursor. Cut on the word "wallet". |
| 0:03 to 0:12 | "Today an agent that pays needs a key, and a key has no limit. Or a service holds the key and applies limits off-chain." | "A key has no limit" then "Or trust a service that holds it" | Two quick cuts: a plain wallet icon with the treasury total, then a padlock held by a third party. Draw both in the editor. |
| 0:12 to 0:20 | "So give the agent a budget, not the treasury. Thirty ADA a day out of its vault, enforced by the chain." | **BUDGET, NOT THE TREASURY**, then "30 ADA / day from the vault" | Punch in to the console's agent-1 card, "Budget left" and "Loss limit" highlighted with a box. |
| 0:20 to 0:30 | "I'll ask the vault for a hundred ADA, using the agent's test key. Watch." | `just try agent-1 100` | Screen recording, typed live; show the command and its output only, never the key. Hold the cursor half a second before Enter. |
| 0:30 to 0:40 | "Refused. The on-chain rule fails, so there's no valid transaction to send. Five ADA passes." | Red **REFUSED BY THE ON-CHAIN RULES**, then green **ACCEPTED (not submitted)** | Zoom on the terminal output. Red flash, then green. If the budget is spent, drop the acceptance and keep the refusal. |
| 0:40 to 0:51 | "These transfers are real, on the preprod test network: purchases from a stand-in paid API, a co-signed refill, and the protocol fee." | "Real preprod transfers" and "Stand-in paid API" | Three explorer tabs flick past: a purchase (step 7), the co-signed 21 ADA refill (step 9), the treasury address. Hold 0.7 s on each hash so it can be paused on. |
| 0:51 to 0:57 | "Test network. Not audited. Working name: devex-hackathon." | "Testnet only. Not audited." | Face to camera again, deadpan. This line is what lets every claim above stand. |
| 0:57 to 1:00 | "A budget, not the treasury. Repo below." | "A budget, not the treasury" and the repository link (end card) | End card holds for the last second; the link is also in the description and pinned comment. |

Hook alternatives to A/B test, each true as stated. Each has a short opening
that fits Cut A's 0:00 to 0:03 slot (8 words or fewer) and a follow-up that
replaces the narration of the problem beat (0:03 to 0:12), so the cut stays
at 60 seconds and the caveats stay in. Keep that beat's on-screen text and its
two quick cuts under the follow-up. The longest follow-up is 20 words, which
fits the 9 seconds at about 2.2 words a second.

| Opening, 0:00 to 0:03 | Follow-up, from 0:03 (about 3 to 10 seconds) |
|-----------------------|-----------------------------------------------|
| "Ask an AI agent for a hundred ADA." | "Now watch the vault's rules say no." |
| "An AI agent's key has no limit." | "This one's vault does." |
| "Stolen agent key? Here's the worst case." | "At most its float plus thirty ADA a day, until the key expires or the owner freezes the fleet." |

Do not shorten the last follow-up to "at most thirty ADA a day": the float
comes on top of the budget.

## Cut B: 2 minutes 35, horizontal

About 350 words, said at about 135 words a minute: slower than a creator's
usual rush, so each line survives the cut. Platform: a video site or a feed
that takes a horizontal two to three minute video, and the top of the pitch
page.

| Time | Narration | On-screen text | Shot and B-roll notes |
|------|-----------|----------------|-----------------------|
| 0:00 to 0:05 | **"I'll try to drain an AI agent's vault. The chain should stop me."** | **I'M GOING TO TRY TO DRAIN THIS** | Cold open on the terminal with `just try agent-1 100` already typed, not run. Cut on "stop me". |
| 0:05 to 0:20 | "DAOs and teams are starting to let AI agents pay for APIs, data and compute. For that, an agent needs a key, and a key has no limit. Whoever holds it can take whatever that wallet holds." | "Agents are starting to pay" then "A key has no limit" | Three fast cuts: an agent paying an API (the stand-in seller's HTTP 402 quote on screen, captioned "stand-in"), a key icon, a draining balance. Draw them in the editor. |
| 0:20 to 0:30 | "The usual fixes: a hot wallet you top up by hand, with no limit, or a service that holds the key and applies limits off-chain." | "Hot wallet: no limit" and "Service: one more thing to trust" | Split screen, two panels, a red cross on each. |
| 0:30 to 0:55 | "Here's the turn. Each agent gets its own vault, a ContractsLibrary smart wallet. The agent holds only a small float, and refills it from the vault inside a budget the chain checks: a budget per day, an owner co-sign above a set amount, and a key that expires. One switch stops every vault spend." | **BUDGET, NOT THE TREASURY**, then four labelled chips: "Budget per day", "Co-sign above 10 ADA", "Key expires", "Freeze all" | Show the four chips one at a time. Cut to the console's Fleet panel with the "Freeze every agent" button for the last sentence. |
| 0:55 to 1:15 | "The owner key funds the vault, and can always close it and take its balance back. The agent rule is the script we added to every vault spend: it checks the agent's key, its expiry, its budget and a protocol fee. The library's scripts check who can be paid." | The README's "How it works" diagram, boxes lit one at a time | One diagram, one sentence per box. Zoom to the box as it is named. Do not read the box text. |
| 1:15 to 1:35 | "This is the treasury console, started with one command, just frontend. Agent-1 gets thirty ADA a day out of its vault. The console shows what's left today, the float, and the loss limit: the most a stolen key could take before it expires." | `just frontend`, then "Loss limit" circled | Screen recording of the console, header, Fleet, agent-1 card. Check the header names the provider you expect. |
| 1:35 to 1:55 | "Now the attack. The agent's key asks the vault for a hundred ADA, over its budget. Refused: the rule fails, so there's nothing valid to send. Five ADA, inside the budget, is accepted. Neither is submitted; the command only builds and checks them." | `just try agent-1 100`, red **REFUSED**, then `just try agent-1 5`, green **ACCEPTED** | Real terminal, typed live, command and output only; this is the payoff of the cold open, so hold the red output for a full second. |
| 1:55 to 2:15 | "Proof on a public explorer. Real preprod transfers. A stand-in paid API quoted three purchases, and the agent paid from its float. A refill the owner co-signed. The protocol fee reaching the treasury. And a freeze that the chain applied 88 seconds after the command." | Explorer URLs, "stand-in paid API", "88 s", "co-signed 21 ADA refill" | Explorer tabs in this order: purchase (step 7), co-signed 21 ADA refill (step 9), protocol treasury, then the applied freeze (step 12) with "88 s" over it. All five are in the [before-filming list](#before-filming). |
| 2:15 to 2:25 | "Testnet only, not mainnet. Not audited. A stolen owner key isn't covered, and the float stays the agent's. Working name: devex-hackathon." | "Testnet only", "Not audited", "Owner key = your job" | Face to camera, steady. Three captions in sequence. |
| 2:25 to 2:35 | "If you run a treasury or agents, the repo has a walkthrough and one command for the console. A budget, not the treasury." | "just frontend" and the repository link | End card with the link, then freeze on the title. |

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
| Real purchases, the 21 ADA co-signed refill and the treasury on preprod; the paid API is a local stand-in | README "Deployed on preprod"; walkthrough part 2, steps 7 and 9 |
| The applied freeze, 88 seconds after the command | Walkthrough part 2, step 12; README "Measured costs" |
| The agent pays sellers from its float, which is outside the vault and outside the limits | README "What it may and may not claim"; spec "Threat model" |
| The trail covers what the provider can read and warns when a history is incomplete | Walkthrough part 1 and part 3 (`just trail`) |
| What stays with the agent after a freeze, and the stolen owner key | Demo walkthrough story; README "What it may and may not claim" |
| Vesting drip as scheduled funding | README "Feed a vault on a schedule" |
