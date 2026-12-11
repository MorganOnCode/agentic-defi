# Video series plan: Saturday 12 to Monday 14 December 2026

Three days of short videos of Morgan building, understanding, learning and
knowing devex-hackathon (a working name only; preprod test network, not
audited). Times are Bangkok time (UTC+7) with the UTC time beside each fixed
deadline. The hook-first explainer is in [explainer-script.md](explainer-script.md);
every video here reuses its [before-filming checklist](explainer-script.md#before-filming)
and its [claims table](explainer-script.md#every-claim-and-where-the-repository-says-it).

## The arc

| Day | Verb | What the viewer sees |
|-----|------|----------------------|
| Saturday 12 December | **Build** | Morgan writes one check of the rule from a failing test to a pass, then runs the devnet suite and shows ten selected attacks it refuses |
| Sunday 13 December | **Understand and learn** | Morgan puts an agent on the vault over MCP, attacks his own design, then runs the final checklist before the deadline |
| Monday 14 December | **Know** | Morgan explains it cold, without notes, then rehearses the pitch's three questions: who pays, how it earns, why now |

## Deadlines, in both time zones

| Deadline | UTC | Bangkok |
|----------|-----|---------|
| Final form: the repository's tests pass, `just frontend` works, and a pitch PDF, if one is put in the final commit | Sunday 13 December, 18:00 | Monday 14 December, 1:00 AM |
| Pitch PDF uploaded to the repository, for a team not asked to present (the call is on 15 December) | Tuesday 15 December, 18:00 | Wednesday 16 December, 1:00 AM |
| Budget reset, which the live demos depend on | 00:00 each day | 7:00 AM each day |

The [walkthrough](../demo-walkthrough.md#what-the-demo-covers-against-the-hackathon-rules)
states the pitch rule. The organiser's rule the captain recorded for the
repository is that all the tests pass and `just frontend` works by the 13th at
18:00 UTC. The repository is watched and forked only at the deadline.

**Filming target: finish Sunday's recording by 10:00 PM Bangkok (3:00 PM UTC)**,
three hours before the deadline, so a failure in the last run leaves time to
act on it. This is advice for the filming schedule, not a rule about the
repository. Monday's videos show only what is already in the repository, and
say so if a viewer asks about a later change.

Every live write below spends preprod test ADA only, on the deployment's
test-only keys. Never show those keys, `off-chain/.env.local`,
`off-chain/.agent-keys.json` or a provider key.

---

## Saturday 12 December: build

Film the live parts after 7:00 AM, once the daily budget has reset.

### Video 1: "I built a spending limit that an AI can't talk its way past"

| | |
|---|---|
| **Slot** | Saturday, about 9:00 AM |
| **Length** | 7 to 9 minutes, plus a 45-second vertical cut |
| **Platform** | Long form on a video site; the vertical cut on a short-video feed |
| **Hook (first 3 seconds)** | "One rule an AI agent can't argue with." Then, within 8 seconds: "An agent does whatever you let it, so I wrote the check that decides what it may spend." |
| **What Morgan shows** | Building a check: in a scratch copy, writing the agent-key expiry check of the rule from a failing test to a passing one, then running the whole Aiken suite on the unchanged working copy. Also names the other checks (agent key, budget per period, owner co-sign above an amount, protocol fee) |
| **Real feature or task** | The `agent_rule` withdraw-0 script (`on-chain/validators/agent_rule.ak`, logic in `on-chain/lib/agent_vault/rule.ak`) and its unit and property tests (`on-chain/validators/agent_rule.test.ak`, for example `expired_key_rejected`); `just -f on-chain/Justfile test`. The project builds two validators: `agent_rule`, which every vault spend runs, and the optional `drip_forwarder`. The vault, Settings, allow-list, fee cap and vesting scripts are the ContractsLibrary's |
| **Learning beat** | Why the fee sits in the same script as the limits: the owner can remove any rule from their own vault, so a separate fee rule could be dropped while the limits stayed; in one script, no fee means no limits (README, "How it works") |

Shot list:

1. Face to camera, then cut to the editor on `agent_rule.ak` (3 seconds).
2. Scroll the rule's checks with a caption naming each one.
3. Terminal: `just -f on-chain/Justfile test`, passing output held for a second.
4. In a scratch copy of the repository (never the working copy), replace the
   body of the expiry check with a stub that always passes, so the test
   `expired_key_rejected` fails. Show the failing test, then write the check
   back from the spec's Rule 1 (the validity range ends by `expires_at`,
   strictly before it when the upper bound is inclusive) until the test
   passes. This is the visible build. Delete the scratch copy afterwards; the
   shipped project is unchanged.
5. End on the spec's threat-model heading in `spec/agent-vault.md` as a
   teaser for tomorrow.

### Video 2: "I sent ten attacks at my own chain"

| | |
|---|---|
| **Slot** | Saturday, about 2:00 PM |
| **Length** | 6 to 8 minutes, with the wait cut or sped up; plus a 60-second vertical cut |
| **Platform** | Long form on a video site; the vertical cut on a short-video feed |
| **Hook** | "Ten attacks, one chain. Guess which get through." Then: "I wrote down my guesses first." |
| **What Morgan shows** | Predicting, then running, the devnet suite on a local Yaci DevKit devnet, and reading aloud ten selected attack cases from it. The suite and spec hold more than these ten (for example early fee changes and diverted drip claims); say "ten of them" on camera |
| **Real feature or task** | `CARDANO_INIT_REQUIRE_DEVNET=1 just test`, which runs the Aiken tests, the client tests and the devnet end-to-end suite and fails rather than skips the devnet. It sends the spec's attacks to a node. The ten selected here are: over budget, backdated period, expired key, wrong agent key, frozen fleet, missing co-sign, underpaid fee, fee to the wrong address, one fee output for two vaults, and fee values above the ceiling |
| **Learning beat** | The difference between a unit test and a node refusing a transaction: the suite checks that the node itself says no |

Shot list:

1. A written list of the attacks on paper or on screen, with Morgan's guess
   beside each (3 seconds on the first line for the hook).
2. Terminal: `CARDANO_INIT_REQUIRE_DEVNET=1 just test`, with the long wait as a
   timelapse and a caption of the elapsed time.
3. For each attack, the test name and the refusal, with a tick.
4. Compare the guesses to the results; say plainly which guesses were wrong.
5. Close on `just test` passing from the repository root: one of the
   organiser's two conditions for the final form.

Needs Yaci DevKit installed (`npm install -g @bloxbean/yaci-devkit@0.12.0`),
as the README says. If the devnet test cannot run on the day, say so in the
video and show the Aiken tests instead; do not claim a pass that did not run.

---

## Sunday 13 December: understand, learn and ship

### Video 3: "I gave an AI its own wallet. Here's what it could and couldn't do."

| | |
|---|---|
| **Slot** | Sunday, about 9:00 AM |
| **Length** | 5 to 7 minutes, plus a 45-second vertical cut |
| **Platform** | Long form on a video site; the vertical cut on a short-video feed |
| **Hook** | "I'll let an AI spend. Watch what stops it." Then: "Test money, and the chain's rules." |
| **What Morgan shows** | Learning how an agent uses the vault through MCP: starting the server, listing the four tools, a small `vault_budget` and `vault_pay`, a refill above the co-sign amount that waits for the owner, and, separately, the rule refusing an over-budget refill with the non-submitting `just try agent-1 100` |
| **Real feature or task** | `just -f mcp/Justfile serve agent-1` from the repository root; the four tools `vault_budget`, `vault_refill`, `vault_pay` and `vault_pending`; the server holds only agent-1's key and never reads the owner's or the protocol's; `just try` and `just pending` and `just cosign <id>` in `off-chain/` |
| **Learning beat** | The float and the vault are different. `vault_pay` pays a seller from the agent's float, refilling first when needed, so a payment can succeed from the float even when the vault's budget left is smaller; an error from the client that a payment is unaffordable is not the chain refusing a transaction. What the chain checks is each refill out of the vault: budget per period, the owner co-sign above an amount, the key's expiry and the fee |

Shot list:

1. Cold open: the `just try agent-1 100` refusal in red, "Refused by the
   on-chain rules" (3 seconds). Show the command and its output, not the key.
2. The MCP client's tool list, four names highlighted.
3. `vault_budget`, then a small `vault_pay` to the stand-in seller, which pays
   from the float; cut to the explorer and show the transaction. Say aloud
   that this payment came from the float, not the vault.
4. `vault_refill` with an amount above 10 ADA that still fits the budget left
   (11 ADA is 11000000, in the smallest unit), then `vault_pending`, which
   shows the refill waiting for the owner. This step creates the request.
5. In `off-chain/`, `just pending` to list that request's id, then
   `just cosign <id>` with that id; cut to the explorer. The refill needs
   budget left of at least about 12.14 ADA (11 ADA plus the 1.14 ADA fee). If
   less is left, show the recorded co-signed refill instead (step 9 of the
   walkthrough's part 2) and say so.

Amounts are in the budget asset's smallest unit; say so on screen. Use an
amount well inside the budget left for the small payment.

### Video 4: "How I would steal from my own project"

| | |
|---|---|
| **Slot** | Sunday, about 1:00 PM |
| **Length** | 5 to 6 minutes |
| **Platform** | Long form on a video site, with a 60-second vertical cut of the "what it does not protect" list |
| **Hook** | "Four ways my project can still lose money." Then: "None of them are bugs." |
| **What Morgan shows** | Understanding the limits: working through the threat model in `spec/agent-vault.md` and the README's "What it may and may not claim" table, aloud |
| **Real feature or task** | The loss limit (float plus the budget each period, until the key expires or the owner freezes the fleet), the freeze, and what the spec lists as out of scope |
| **Learning beat** | Stating a limit is part of the design. The four: a stolen owner key is not covered; a stolen agent key still takes the float plus one budget per period; a freeze stops vault spends but not what is in the float; payments from the float are bounded by the refill rules and not checked one by one. Say separately that nothing here is audited |

Shot list:

1. Face to camera with the four ways on screen as a list (3 seconds).
2. Each in turn: the spec section, then the console's loss limit or the
   explorer's freeze transaction.
3. The freeze on preprod: applied 88 seconds after the command, and a later
   spend refused. The freeze and unfreeze transactions are in the README's
   "Deployed on preprod" list.
4. Close on "Not audited. Preprod only."

### Video 5: "Shipping day: the checklist that decides if it counts"

| | |
|---|---|
| **Slot** | Sunday, about 6:00 PM to 9:00 PM, recorded live in one take and cut afterwards |
| **Length** | 6 to 8 minutes, plus a 30-second vertical cut of the final green run |
| **Platform** | Long form on a video site; the vertical cut on a short-video feed |
| **Hook** | "Seven hours left. Everything must be true." Then: "This is the checklist before I stop." |
| **What Morgan shows** | Knowing the project is ready: running the final form's conditions from a clean checkout, each one on screen |
| **Real feature or task** | `just build`, `CARDANO_INIT_REQUIRE_DEVNET=1 just test` and `just frontend` from the repository root; the README's deployed addresses and policy IDs; `.env.example`; the first commit being cardano-init's untouched output; the pitch PDF at `pitch/pitch.pdf`; ContractsLibrary v0.2.0 named in the README |
| **Learning beat** | Why the checklist runs from a fresh clone, not the working copy: only what is committed counts |

Shot list:

1. A timer overlay set to the 6:00 PM UTC deadline, which is 1:00 AM Bangkok
   (3 seconds, in the hook).
2. Fresh clone into an empty folder, then `just build`, with the output held on
   its last green line.
3. `CARDANO_INIT_REQUIRE_DEVNET=1 just test`, timelapsed, ending on a pass.
4. `just frontend`, the console open in the browser with the header naming the
   provider.
5. The README's preprod table scrolled past, the `first commit` shown with
   `git log --reverse`, and `pitch/pitch.pdf` opened.
6. The last frame: the committed hash. Post only after the checks pass.

Aim to finish recording Video 5 by the 10:00 PM Bangkok filming target, so a
failure in a last run leaves time to act on it.

---

## Monday 14 December: know

By Monday the final form's deadline has passed (1:00 AM Bangkok). Show only
what is in the repository; the upload of the pitch PDF, for a team not asked
to present, is open until Tuesday 15 December 18:00 UTC (Wednesday 1:00 AM
Bangkok), and the recorded call is on the 15th.

### Video 6: "Explaining my own project to a stranger, with no notes"

| | |
|---|---|
| **Slot** | Monday, about 10:00 AM |
| **Length** | 4 to 5 minutes, plus a 60-second vertical cut of the cleanest take |
| **Platform** | Long form on a video site; the vertical cut on a short-video feed. Pin the [explainer](explainer-script.md) cuts beside it |
| **Hook** | "Explain it in sixty seconds, no notes." Then: "If you can't, you don't know it." |
| **What Morgan shows** | Knowing: explaining the project cold to the camera, then checking the take line by line against the README and the spec, with any wrong line marked on screen |
| **Real feature or task** | The explainer's [60-second cut](explainer-script.md#cut-a-60-seconds-vertical) as the standard; the README's "What it may and may not claim" table as the check |
| **Learning beat** | The gap between the first take and the checked one, named out loud |

Shot list:

1. A plain background and the hook, at once (3 seconds).
2. One cold take, uncut.
3. Split screen: the transcript against the README table, each wrong or
   unsupported line struck through.
4. A second take, using only the corrected lines.

### Video 7: "Who pays, how it earns, why now: the pitch, rehearsed"

| | |
|---|---|
| **Slot** | Monday, about 2:00 PM |
| **Length** | 6 to 8 minutes, plus a 60-second vertical cut of the "how it earns" answer |
| **Platform** | Long form on a video site; the vertical cut on a short-video feed |
| **Hook** | "Where does the money come from?" Then: "Here are my three answers, and the one I'm least sure of." |
| **What Morgan shows** | Rehearsing the pitch call aloud, page by page, from `pitch/talk-track.md` and `pitch/pitch.pdf` |
| **Real feature or task** | The pitch's three answers: who pays (a DAO or team treasury first, agent operators second), how it earns (the protocol fee on every refill: the larger of 0.5% and the floor, 1 ADA for an ADA vault, 1.14 ADA on a small refill), and why now (the AlphaGrowth audit's finding of no policy-bounded agentic wallet on Cardano); the [prepared answers](../video-script.md#prepared-answers) |
| **Learning beat** | Which answer was weakest on the first run-through, and the sentence that fixed it; the fee is test ADA on preprod and is not revenue yet |

Shot list:

1. Face to camera, with the three questions on screen as a numbered list
   (3 seconds).
2. Each answer to camera, then the PDF page that supports it, then the
   README or console number behind it (the "Protocol fees earned" panel).
3. A timer in the corner, to land on about 20 minutes' worth of material at
   the pace of `pitch/talk-track.md`.
4. The prepared answers, asked in random order by an off-screen question
   card.

### Video 8 (optional): "Sixty seconds, the final cut"

| | |
|---|---|
| **Slot** | Monday, about 6:00 PM, after the other two are edited |
| **Length** | 60 seconds vertical and 2 minutes 35 horizontal |
| **Platform** | The vertical cut on a short-video feed; the horizontal cut on a video site and at the top of the repository page |
| **Hook** | The first line of the [explainer's Cut A](explainer-script.md#cut-a-60-seconds-vertical) |
| **What Morgan shows** | Publishing the explainer's two cuts, recorded against the preprod deployment, after Monday's practice makes the lines natural |
| **Real feature or task** | The [explainer script](explainer-script.md), recorded with `just frontend`, `just try` and the explorer's recorded transactions |
| **Learning beat** | Which line changed between the script and the final take, and why |

---

## Checks before each post

1. Every claim matches the [claims table](explainer-script.md#every-claim-and-where-the-repository-says-it)
   or the README, and says preprod, test ADA, not audited and a working name
   wherever a viewer could take it for mainnet money.
2. The title and thumbnail do not promise more than the video shows: no
   "unhackable", "safe" or "audited".
3. No key or mnemonic is on screen, in a terminal history, in a tab title or
   in the audio.
4. The description names Morgan as the only author, with the repository link.
5. Each transaction hash on screen opens on the explorer.
6. The paid API is called a stand-in wherever it appears, the float is never
   called the vault, and the disbursement trail is described as what the
   provider could read, with its completeness warning.
