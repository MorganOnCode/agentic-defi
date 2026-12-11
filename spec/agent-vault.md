# Agent vault (devex-hackathon)

A budget account for AI agents: give your agent a budget, not your wallet.

An **operator** (a developer or small team whose AI agents spend the team's
money) puts funds in one **vault** per agent. The agent holds its own key and a
small hot **float**. It refills the float from the vault, or pays an approved
recipient directly, inside limits the chain enforces. The operator can stop
every agent with one switch and can always close a vault and take the funds
back. Each agent refill pays a small **protocol fee** to the protocol treasury.

The vault is the ContractsLibrary smart wallet, unmodified. This project adds
one own script, the **agent rule**, which every vault runs on every spend.

## Actors

| Actor | Holds | Can do |
|---|---|---|
| Owner (operator) | An Ed25519 key: the wallet admin and the fleet Settings authority | Create, fund, reconfigure, freeze and close vaults; co-sign large spends |
| Agent | An Ed25519 key per vault, and the float address | Spend from its own vault inside the rule; spend its float freely |
| Seller | An address on the vault's allow-list | Receive payments |
| Protocol | The key that governs the protocol Settings instance, and the treasury address | Propose a new fee config, which applies only after the Settings delay and only below the ceilings |

## Assets and on-chain objects

- **Vault**: a ContractsLibrary smart wallet UTxO identified by its NFT, minted
  once from a seed UTxO. Admin: the owner's key. Its datum lists the delegated
  spender scripts below.
- **Fleet Settings**: a ContractsLibrary Settings instance (untyped variant)
  whose `current` value is the wallet's `WalletConfig { members, threshold }`.
  All of an owner's vaults read it. `members` lists the fleet's agent keys;
  `threshold` is 1 while the fleet runs, including at launch before any agent
  is enrolled; a freeze sets it to at least 2 and above the member count.
- **Protocol Settings**: a second Settings instance, governed by the protocol,
  whose `current` value is `FeeConfig { treasury, rate_bps, floor,
  token_floors }`: `floor` is in lovelace for ADA vaults, and `token_floors`
  lists `TokenFloor { policy, name, floor }` entries for token vaults. Its
  `apply_delay` is a parameter of that Settings script.
- **Treasury**: the address in `FeeConfig.treasury`.

## Scripts every vault spend runs

| Script | Source | Checks |
|---|---|---|
| `smart_wallet` | ContractsLibrary, unmodified | M-of-N floor from fleet Settings; every listed spender runs; the vault survives with no gain in value |
| `full_recipient_allow_list` | ContractsLibrary, unmodified | Every output not at the vault goes to an allowed address (the float, the treasury, approved sellers); no hidden outflows |
| `fee_cap` | ContractsLibrary, unmodified | The transaction fee is at most a set amount |
| `agent_rule` | This project (`on-chain/validators/agent_rule.ak`) | The four rules below |

Owner actions never run the spender scripts: `Deposit` runs only depositors
(none here), and `UpdatePermissions` and `Close` need only the admin key. So
the owner never pays the protocol fee.

## The agent rule

One withdraw-0 script per vault, parameterised by `AgentRule`:

| Parameter | Meaning |
|---|---|
| `wallet`, `wallet_token_name` | The vault it guards |
| `agent` | The agent's key hash |
| `expires_at` | POSIX ms; the agent key cannot spend after it |
| `owner` | The owner's key hash, for co-signs |
| `cosign_above` | Largest outflow of one spend without the owner's signature |
| `budget_policy`, `budget_name` | The budget asset; empty means ADA |
| `interval`, `max_spend` | Period length (ms) and budget per period |
| `max_token_floor` | Highest protocol fee floor a token vault accepts, in its token's units |
| `fee_settings_policy`, `fee_settings_token` | The protocol Settings instance |

State, in the wallet datum's `spenders` map under the rule's own hash:
`BudgetState { period, acc_spend }`, starting at `{ 0, 0 }` (checked when the
script is registered).

Registration uses the library's `reference_publish`. Spends read the state
with the library's `own_withdrawal_data_in` and `own_withdrawal_data` (the
authenticated input and output state) instead of `reference_withdraw`, which
requires the state to stay unchanged: the budget's running total must move.

The four rules live in one script on purpose. The owner can remove any
delegated script with `UpdatePermissions`; a fee in a separate script could be
dropped while the limits stay. Here, no fee means no limits.

### Rule 1: agent key and expiry

- The agent's key is among the transaction's signers.
- The validity range has finite bounds and ends no later than `expires_at`
  (strictly before it when the upper bound is inclusive).

### Rule 2: budget per period

On the library's `lovelace_spending_period_limit` pattern, for any one asset:

- `outflow` is the vault's net outflow of the budget asset: its NFT-bearing
  input minus its NFT-bearing outputs. It includes the protocol fee when the
  vault pays it.
- Periods are `[start, end)` buckets at fixed multiples of `interval`. Both
  validity bounds must fall in one period, whose end is `period`.
- `period >= state.period`: a spend dated in an earlier period than the stored
  one fails (no backdating).
- Spent so far is `state.acc_spend` when `state.period == period`, else 0.
  Spent so far plus `outflow` must be at most `max_spend`, and the new state
  must be exactly `{ period, spent so far + outflow }`.
- Only the budget asset is limited, so an agent spend may not lower the
  vault's holding of any other asset: not the ADA of a token-budget vault (the
  fee is paid in the token, and the minimum ADA of the fee and payout outputs
  comes from the agent's float) and not any other token deposited into any
  vault.

### Rule 3: owner co-sign

- If `outflow > cosign_above`, the owner's key must also sign.

### Rule 4: protocol fee

- The rule reads `FeeConfig { treasury, rate_bps, floor, token_floors }` from
  the protocol Settings reference input. A missing or malformed config fails
  the spend, and so do values above the ceilings: `rate_bps <= 100` (1%) and
  `floor <= 1_000_000` (1 ADA) in code, and a token vault's floor at most the
  vault's own `max_token_floor`, since token units have no common scale.
- The fee output is the output at `treasury` whose inline datum is the vault's
  script hash. That tag stops two vault spends in one transaction from both
  counting one fee output.
- `base = outflow - (budget asset in the fee output)`, the amount paid out
  besides the fee. The rate part is `ceil(base * rate_bps / 10_000)`.
- The fee output holds at least `max(floor, rate part)` of the budget asset,
  both compared in that asset: for an ADA vault the floor is `floor`
  (lovelace); for a token vault it is the token's entry in `token_floors`
  (0 when absent), and the ADA floor does not apply.
- A token vault's fee output also needs the ledger's minimum ADA. The agent's
  float supplies it; it is not part of the fee and does not leave the vault.

In practice the ledger's minimum output value for an ADA fee output (about
1.1 ADA with its tag) is above the 1 ADA floor ceiling, so an ADA vault's
treasury receives at least that much per refill whatever the config says.

## Changing limits

The owner changes a vault's limits (budget, period, co-sign amount, key or
expiry, allowed sellers, network fee cap) with the wallet's
`UpdatePermissions`, which checks only the admin key. The transaction swaps
the rule instance for one with the new parameters: it registers the new
instance (its `publish` accepts only valid parameters and an empty state) and
unregisters the old one, and likewise the allow-list or fee cap when sellers
or the fee cap change. The vault's address, NFT and funds stay. The new
instance starts with `{ period: 0, acc_spend: 0 }`, so the spend already
counted in the current period is not carried over: lowering limits mid-period
can let the agent spend up to the new budget again in that period. The agent
cannot do this; no fee is paid. The budget asset stays: budgeting another asset
takes a new vault. When the key or float changes, the deployment record keeps
the earlier rule instance's agent key and float, so the vault's history names
who signed each earlier spend by the terms then in force.

## Fleet freeze

The owner proposes, then applies, a fleet Settings value whose `threshold` is
higher than the number of members, and at least 2 so that a fleet with no
agents yet (threshold 1) is told apart from a frozen one. The client refuses to
change members while the fleet is frozen; only an unfreeze ends it. From the
next spend on, every vault's
M-of-N floor fails, so no agent can spend. The owner can still close any vault:
`Close` checks only the admin. Unfreezing sets `threshold` back to 1.

The owner chooses the fleet Settings delay when launching it; 0 lets a freeze
apply as soon as its proposal window closes.

## Vesting drip (optional)

A treasury can feed a vault on a schedule instead of funding it in one go. It
locks ADA in a ContractsLibrary linear vesting lock whose beneficiary is the
vault's **drip forwarder**, a withdraw-0 script parameterised by the vault's
wallet script hash, its NFT name and the vesting script hash. Anyone may claim
the vested part (the crank). The forwarder approves a claim only when:

- the spent locks naming it are grouped by their address and datum (their
  terms: beneficiary, locker and schedule); only outputs with a group's own
  address and datum count as kept back for that group, and each group releases
  ADA only. Any other output naming the forwarder counts as released, so a
  cranker cannot relock the release under terms they control, nor let one
  group keep back what another released; and
- the one output holding the vault's NFT is at the vault's own address and
  holds more ADA than the vault input did by at least the sum of the groups'
  positive ADA releases.

The vault takes the ADA through the wallet's `Deposit`, which needs no
signature. The forwarder's `publish` accepts registration and refuses
unregistration, so no one can turn the drip off by reclaiming its stake
deposit. The forwarder does not touch the agent rule: the vault's spending
limits, fee and freeze are unchanged.

What it gives: the treasury signs once per lock, and the vault holds only what
has vested; the rest stays in the lock. What it does not give: a lock cannot be
cancelled before its recovery time, so the treasury cannot take back the
unvested part early, not even after a theft. If the vault is closed, no crank
can find its NFT, and what is left waits in the lock until the locker recovers
it after the recovery time. The loss limit of a hijacked agent key is still the
float plus the budget per period.

## Midnight DUST link (optional)

Every transaction on Midnight pays its fee in DUST, which NIGHT generates.
NIGHT on Cardano (cNIGHT) generates DUST for a Midnight DUST address once a
**mapping entry** links the Cardano stake credential that holds the NIGHT to
that address. The entry is an output at Midnight's own mapping validator
(`cnight_generates_dust`, unparameterised; on preprod
`addr_test1wplxjzranravtp574s2wz00md7vz9rzpucu252je68u9a8qzjheng`), holding
that validator's auth token and the inline datum `DustMappingDatum {
c_wallet, dust_address }`. The mapping validator accepts a `Script`
credential as `c_wallet` when the transaction withdraws from that script.

The link is meant to give a vault's agent DUST for its Midnight fees from
NIGHT the operator owns, without handing the agent the NIGHT; whether it does
depends on Midnight crediting a script credential (below). DUST pays
Midnight fees only: the vault's Cardano fees stay in ADA. The vault itself
cannot hold the NIGHT: the library wallet sits at an address with no stake
part, keeps that address on every spend, and treats an output without its NFT
as no funds of its own.

So each vault gets one **`dust_link`** script, parameterised by `DustLink`:

| Parameter | Meaning |
|---|---|
| `owner` | The owner's key hash (the vault's admin) |
| `vault`, `vault_token_name` | The vault it serves |
| `fleet_settings_policy`, `fleet_settings_token` | The owner's fleet Settings instance: the freeze switch |
| `mapping` | Midnight's mapping validator hash |

The script is both parts of the **NIGHT address** (payment and stake
credential `Script(dust_link)`), and the `c_wallet` its mapping entry names.

- **spend** (the NIGHT address): the owner signs. The agent never touches the
  NIGHT, and the owner can always take it back, frozen or not.
- **withdraw-0** (the mapping entry): the owner signs, and the outputs at the
  mapping validator whose datum names `Script(dust_link)` are:
  - none: the entry is removed. Allowed while the fleet is frozen, so the
    owner can always cut the agent's DUST;
  - exactly one: a new entry or a move to another DUST address. The fleet
    Settings reference input must show the fleet running (`threshold` not
    above the distinct members, or 1), and a reference input at the vault's
    own address must hold the vault's NFT;
  - more than one: refused.
- **publish**: anyone may register the stake credential; only the owner may
  unregister it.

The client counts as NIGHT only preprod's test cNIGHT (policy
`d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1`, empty asset name,
counted in Stars: 1 NIGHT is 1,000,000 Stars) and refuses mainnet, whose
mapping validator is another script. It accepts a DUST address as bech32m
(`mn_dust_preprod1…`) or hex, and only when its bytes are a DUST public key
Midnight's node accepts: a SCALE-encoded scalar below the BLS12-381 group
order.

Midnight's node records the DUST recipient per NIGHT output, from the
registration in force when the output was created, and ends that output's
generation when it is spent. So a link or a move also spends the NIGHT
outputs and re-creates them at the same address, up to a batch per
transaction (10 by default); the client marks outputs made before the current
entry as pending, and a rotation re-creates them. Removing the entry moves no
NIGHT; taking NIGHT back spends a batch of outputs per transaction. When a
transaction would be too large, the operator retries with a smaller batch and
continues with another transaction; none of these needs every output in one.

What it gives: the mapping entry naming the agent's DUST address is under the
operator's key and the fleet's freeze, and an agent key never holds NIGHT.
What it does not give:

- **Midnight's side is outside this code, and not yet observed.** Whether
  Midnight's node credits DUST to a `Script` credential is decided by
  Midnight, not by this validator; Midnight's own dApp registers key
  credentials only. Until a preprod registration is seen generating DUST, the
  agent getting DUST is a goal, not a property. Midnight's documentation gives
  about 12 hours from registration to DUST.
- **A freeze does not stop DUST already generated or being generated.** It
  stops new entries and moves. Removing the entry stops outputs created after
  it from generating; outputs created while the entry stood keep generating
  for the DUST address they recorded until the owner spends them, so only
  taking the NIGHT back ends the agent's DUST.
- **Stray entries.** Anyone can send an output to the mapping validator's
  address with any datum, without the auth token; only the token's minting
  runs the mapping validator, and so this script; the client reads only
  entries holding the token. Two entries made in two transactions are not
  seen by either, and Midnight's node counts neither while both exist. The
  client refuses to link or move while one exists, lists both, and removes
  one by its reference. NIGHT created while more than one stood had no
  single recipient; the removal that leaves one entry re-creates, in the
  same transaction, every NIGHT output made since that entry, or is refused
  when they do not fit one, so no later read mistakes them for current.
- **NIGHT the client cannot spend.** An output sent to the NIGHT address with
  only a datum hash still generates on Midnight, but this client neither
  rotates nor takes it back; it is counted apart, never as moved or cut.
- **Reads.** Every decision reads the chain through a provider; an empty
  answer is confirmed before it counts as "nothing there", since the Mesh
  providers answer an empty list when a request fails, and only a documented
  empty reply counts.
- **The DUST address is the owner's word.** Nothing on Cardano proves it is
  the agent's.

## Transactions

| Transaction | Signed by | Scripts run | Fee to treasury |
|---|---|---|---|
| Launch fleet Settings | Owner | Settings mint | No |
| Create vault (mint NFT, register the three spenders) | Owner | Wallet mint, spender `publish` | No |
| Deposit | Anyone | Wallet `Deposit` | No |
| Refill the float, or pay an allowed seller | Agent (plus owner above `cosign_above`) | Wallet `Spend`, all spenders | Yes |
| Freeze or unfreeze the fleet | Owner | Settings propose, then apply | No |
| Change limits (swap rule instance) | Owner | Wallet `UpdatePermissions`, publish the new instance and unregister the old | No |
| Close vault | Owner | Wallet `Close` and burn, spender unregistration | No |
| Change fee config | Protocol | Settings propose, then apply after the delay | No |
| Lock a drip (vesting to the forwarder) | Treasury | None | No |
| Crank a drip (claim, deposit into the vault) | Anyone | Vesting `Claim`, forwarder withdraw-0, wallet `Deposit` | No |
| Put NIGHT in a vault's NIGHT address | Anyone | None | No |
| Link, or move the link to another DUST address | Owner | Mapping mint (link) or spend and withdraw-0 (move), `dust_link` withdraw-0 | No |
| Remove the link | Owner | Mapping spend and burn, `dust_link` withdraw-0 | No |
| Take NIGHT back | Owner | `dust_link` spend | No |

## Invariants

1. Only the vault's own agent key, before expiry, can move funds out of the
   vault without the owner.
2. Per period, the vault pays out at most `max_spend` of the budget asset,
   fee included. No other asset leaves the vault on an agent spend.
3. A single spend above `cosign_above` needs the owner's signature.
4. Every agent spend pays the treasury at least what the fee config asks, in an
   output tagged to that vault.
5. The protocol cannot raise the fee above the ceilings, cannot change it
   faster than the Settings delay, and cannot move vault funds or stop the
   owner closing a vault. It can stop agent spends: a missing, malformed or
   over-ceiling fee config makes every refill fail until it is fixed.
6. The owner can always close a vault and take all its funds back, whatever
   state the fee config is in.

## Threat model

**The loss limit.** A hijacked agent key takes at most the float plus
`max_spend` each period, until the key expires or the owner freezes the fleet.
With a 7-day key issued at the start of a period, a 10 ADA float and a 50 ADA
daily budget, that is at most 360 ADA in all. A key issued mid-period touches
one more period (seven days from noon reach eight daily periods), so the bound
is 410 ADA; `lossLimit` in the off-chain client counts the periods this way.
Payments to sellers must also be on the allow-list, so a
thief can only route vault funds to the float, the treasury or approved
sellers.

**Not protected:**

- **The float.** It is an ordinary key-held address. Anything in it is the
  agent's to spend; this is why it should stay small.
- **A stolen owner (admin) key.** The admin can close a vault and send
  everything anywhere; no rule runs. The admin key must be kept offline.
- **A closed or broken fee config.** If the protocol closes its Settings
  instance or sets values above the ceilings, agent spends fail until it is
  fixed. Funds are never stuck: the owner's `Close` does not read it.
- **Post-quantum attackers.** All keys are Ed25519.
- **Unaudited code.** The ContractsLibrary is a preview release, and this rule
  has not been audited.
