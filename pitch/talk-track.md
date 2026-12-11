# Talk track: 20-minute pitch call

Spoken notes for the recorded call, one block per page of `pitch.pdf`. Times add
up to about 17 and a half minutes, leaving the rest for questions. All dollar figures use
ADA = $0.13.

## 1. Cover (0:30)

devex-hackathon gives each AI agent that a treasury runs its own budget account on
the ContractsLibrary smart wallet. The line to remember: give the agent a
budget, not the treasury.

## 2. The problem (1:00)

A treasury that wants an agent to pay for data or compute has three options
today. Native multisig is safe, but a human signs every payment, so the agent
cannot run. A hot wallet lets it run, but whoever takes the key takes the
balance. A service can apply limits off-chain, but then that service holds a
key. What is missing is the layer in between.

## 3. The gap, in the audit's words (1:30)

Read the two quotes. Section 2.15, page 20: the missing layer is a smart
account that "supports modules and spending policies, and is integrated across
applications as a signer". Section 2.20, page 21: "an agentic wallet with
policy-bounded keys ... were not identified". Point to the two things the audit
says are not currently possible for treasuries: operating under policy control
at no account-level cost, and handing an auditor a disbursement trail by
default. Say that the audit calls the agentic area early on every chain, which
is why we quote it rather than claim to be first.

## 4. Where it sits (1:00)

We pitch under C2, multisig, smart accounts and treasury tooling: Tier 2,
scored 43.8, against an Ethereum reference of 93.8. Not C1 Wallets. The buyer
is an organisation moving funds under policy control, which is how the audit
defines C2.

## 5. Lead buyer (1:30)

DAO and team treasuries. The treasury keeps the owner key and gives each agent
a vault with a budget per period, a co-sign threshold on vault spends, an
expiry and an allow-list. In return: one switch that stops every agent drawing
on its vault, the right to close any vault, a trail of agent spending from
each vault, marked incomplete if the history cannot be verified (a refill
names the float, not what the agent buys with it), a
vesting drip, and an MCP server so an AI model can use the vault without ever
seeing more than the agent's key. Agent operators come later.

## 6. How it works (1:30)

One vault per agent: an unmodified library smart wallet. Every agent spend runs
our `agent_rule` plus three library rules. Refills go to a small hot float that
pays sellers; each refill also pays the protocol fee. The fee sits in the same
script as the limits, so an owner who strips the fee also strips the limits.

## 7. The promise, in dollars (1:30)

Walk the example: a $10 float, $50 a day, a 7-day key. A thief with the agent's
key takes at most $360, or $410 if the key was issued mid-day. Agent
withdrawals end on their own when the key expires, or within about a minute
and a half of a freeze on preprod; the owner can still close a frozen vault
and recover its funds. Say plainly what is not covered: what is
already in the float, which a freeze does not reach, and the owner key.

## 8. Live on preprod (2:00)

This is the demo segment. Show the README's preprod table, or play the demo
recording if one is ready. Point to the refill that paid the treasury, the
three seller purchases, the co-signed refills, the freeze, the close, the MCP
refill and the drip move. Four refills paid the treasury 4.55 test ADA. Test
ADA has no value; at the mainnet price it would be 59 cents. These were demo
transactions, not sales.

## 9. What it costs a treasury (1:00)

No protocol fee to open. A vault locks 75.48 ADA, $9.81, all recoverable:
7.51 ADA comes back on close, and the owner spends the other 67.97 ADA of
reference-script outputs back separately. A refill costs 8 to 10 cents in
network fees. Owner actions pay no protocol fee. A token refill also sends
about 1.2 ADA from the float with the fee output, which is our estimate.

## 10. How it earns (1:30)

Line one is built: the larger of 0.5% and a floor on each refill, paid in the
vault's budget asset. ADA vaults have a 1 ADA floor; token vaults use a
per-token floor the protocol sets, none on preprod. The rate is capped in code
at 1% and the ADA floor at 1 ADA, with a 24-hour public delay on any change. Line two is
proposed: a $49 a month hosted console per fleet. Explain why not a cut of
payments: all x402 payments ever are about $42 million.

## 11. Unit economics (1:00)

Five agents refilling $50 of stablecoin a day is $37.50 a month in fees, plus
the console plan, $86.50. That refill rate is our assumption: the preprod demo
made 4 refills in about 36 minutes, which says nothing about monthly demand.
Against an estimated $200 a month to run, three such treasuries break even, or
six on fees alone.

## 12. Alternatives and what we do not claim (1:00)

Run the table: a hot wallet can lose its whole balance, kept small only by
topping up by hand. Then the four things we do not claim: every payment checked,
an audit, protection from a stolen owner key or quantum attackers, being first.

## 13. Mainnet plan and the ask (1:30)

Pilots on preprod in January, a review of our two scripts in February, a capped
mainnet launch in March, the cap lifted once the library's audit and proofs
land. From Always True: a review of how we use the library, help with the
mainnet deployment and with lowering the ADA each vault locks, and
introductions to pilot treasuries. The Cardano
Foundation's $5,000, paid on mainnet delivery, goes toward the review and the
deployment.

## 14. Later markets (0:45)

Agent operators next; protocol admin keys, where the audit finds single-key
administration at 22% of its substantive respondents; MCP access already built;
payroll and grants as a possible use of the drip, which is built while payroll
is not; Midnight as a possible later direction; post-quantum admin as an idea only.

## 15. Team and sources (0:15)

One developer, built in the three hacking days. Sources on the page.
