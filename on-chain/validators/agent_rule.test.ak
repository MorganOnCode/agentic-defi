//// Tests for the agent rule: one test per rule in `spec/agent-vault.md`
//// (agent key and expiry, budget per period, owner co-sign, protocol fee),
//// plus registration and property tests over amounts.

use agent_rule
use agent_vault/rule.{AgentRule, BudgetState, FeeConfig, TokenFloor}
use aiken/crypto.{VerificationKeyHash}
use aiken/fuzz
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, from_script, from_verification_key}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types

const own_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wallet_hash = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const other_wallet_hash =
  #"bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc"

const wallet_token = "vault"

const agent = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const intruder = #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

const owner = #"0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e"

const treasury_key = #"7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e"

const seller_key = #"5e115e115e115e115e115e115e115e115e115e115e115e115e115e11"

const fee_policy = #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe"

const fee_token = "fees"

const usdm_policy = #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"

const usdm_name = "USDM"

/// One day in POSIX ms; the period used throughout.
const day = 86_400_000

/// A time inside the period [day * 100, day * 101).
const t0 = 8_640_000_000 + 3_600_000

const ada = 1_000_000

fn treasury() -> Address {
  from_verification_key(treasury_key)
}

fn seller() -> Address {
  from_verification_key(seller_key)
}

fn wallet_address() -> Address {
  from_script(wallet_hash)
}

/// The ADA vault of the spec's examples: 50 ADA a day, owner co-sign above
/// 20 ADA in one spend, key valid for 7 days from t0.
fn ada_rule() -> AgentRule {
  AgentRule {
    wallet: wallet_address().payment_credential,
    wallet_token_name: wallet_token,
    agent,
    expires_at: t0 + 7 * day,
    owner,
    cosign_above: 20 * ada,
    budget_policy: assets.ada_policy_id,
    budget_name: assets.ada_asset_name,
    interval: day,
    max_spend: 50 * ada,
    max_token_floor: 0,
    fee_settings_policy: fee_policy,
    fee_settings_token: fee_token,
  }
}

/// A token vault: 50 USDM a day, co-sign above 20 USDM, and a protocol fee
/// floor of at most 1 USDM accepted.
fn usdm_rule() -> AgentRule {
  AgentRule {
    ..ada_rule(),
    budget_policy: usdm_policy,
    budget_name: usdm_name,
    max_spend: 50_000_000,
    cosign_above: 20_000_000,
    max_token_floor: 1_000_000,
  }
}

/// The spec fee with a floor of `floor` USDM units for USDM vaults.
fn usdm_floor_config(floor: Int) -> FeeConfig {
  FeeConfig {
    ..fee_config(),
    token_floors: [TokenFloor { policy: usdm_policy, name: usdm_name, floor }],
  }
}

/// A 10 USDM refill paying `fee` USDM from the vault, with the fee output's
/// minimum ADA from the agent's float.
fn usdm_spend(fee: Int, cfg: FeeConfig) -> Spend {
  Spend {
    ..ada_spend(),
    held: assets.from_lovelace(5 * ada)
      |> assets.add(usdm_policy, usdm_name, 100_000_000),
    payout: assets.from_asset(usdm_policy, usdm_name, 10_000_000),
    fee: assets.from_asset(usdm_policy, usdm_name, fee),
    fee_extra_ada: 1_200_000,
    fee_cfg: cfg,
    next: BudgetState {
      period: t0 / day * day + day,
      acc_spend: 10_000_000 + fee,
    },
  }
}

/// 0.5% with a 0.5 ADA floor.
fn fee_config() -> FeeConfig {
  FeeConfig {
    treasury: treasury(),
    rate_bps: 50,
    floor: 500_000,
    token_floors: [],
  }
}

fn nft() -> Assets {
  assets.from_asset(wallet_hash, wallet_token, 1)
}

fn wallet_datum(state: BudgetState) -> WalletDatum {
  let d: Data = state
  WalletDatum { spenders: [Pair(own_hash, d)], depositors: [] }
}

fn fee_settings_input(fee: FeeConfig) -> Input {
  let current: Data = fee
  Input {
    output_reference: OutputReference { transaction_id: #"ee", output_index: 0 },
    output: Output {
      address: from_script(fee_policy),
      value: assets.from_lovelace(2 * ada)
        |> assets.add(fee_policy, fee_token, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn tag(hash: ByteArray) -> Data {
  let d: Data = hash
  d
}

/// One vault spend, described by what a test changes.
type Spend {
  /// Vault contents before the spend (the NFT is added).
  held: Assets,
  /// What the seller or float receives from the vault.
  payout: Assets,
  /// What the tagged treasury output receives from the vault.
  fee: Assets,
  /// ADA added to the fee output from the agent's float, not the vault.
  fee_extra_ada: Int,
  fee_address: Address,
  fee_tag: Data,
  signers: List<VerificationKeyHash>,
  lower: Int,
  upper: Int,
  upper_inclusive: Bool,
  current: BudgetState,
  next: BudgetState,
  fee_cfg: FeeConfig,
}

/// A 10 ADA payout with a 1.2 ADA fee output (the ledger minimum for a
/// tagged output, above the 0.5 ADA floor), first spend of the period.
fn ada_spend() -> Spend {
  Spend {
    held: assets.from_lovelace(200 * ada),
    payout: assets.from_lovelace(10 * ada),
    fee: assets.from_lovelace(1_200_000),
    fee_extra_ada: 0,
    fee_address: treasury(),
    fee_tag: tag(wallet_hash),
    signers: [agent],
    lower: t0,
    upper: t0 + 600_000,
    upper_inclusive: False,
    current: BudgetState { period: 0, acc_spend: 0 },
    next: BudgetState { period: t0 / day * day + day, acc_spend: 11_200_000 },
    fee_cfg: fee_config(),
  }
}

fn to_tx(s: Spend) -> Transaction {
  let remaining = s.held
    |> assets.merge(assets.negate(s.payout))
    |> assets.merge(assets.negate(s.fee))
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: OutputReference {
          transaction_id: #"01",
          output_index: 0,
        },
        output: Output {
          address: wallet_address(),
          value: assets.merge(s.held, nft()),
          datum: InlineDatum(wallet_datum(s.current)),
          reference_script: None,
        },
      },
    ],
    reference_inputs: [fee_settings_input(s.fee_cfg)],
    outputs: [
      Output {
        address: seller(),
        value: s.payout,
        datum: NoDatum,
        reference_script: None,
      },
      Output {
        address: s.fee_address,
        value: assets.add(
          s.fee,
          assets.ada_policy_id,
          assets.ada_asset_name,
          s.fee_extra_ada,
        ),
        datum: InlineDatum(s.fee_tag),
        reference_script: None,
      },
      Output {
        address: wallet_address(),
        value: assets.merge(remaining, nft()),
        datum: InlineDatum(wallet_datum(s.next)),
        reference_script: None,
      },
    ],
    extra_signatories: s.signers,
    validity_range: Interval {
      lower_bound: IntervalBound {
        bound_type: Finite(s.lower),
        is_inclusive: True,
      },
      upper_bound: IntervalBound {
        bound_type: Finite(s.upper),
        is_inclusive: s.upper_inclusive,
      },
    },
  }
}

fn run(rule: AgentRule, s: Spend) -> Bool {
  agent_rule.agent_rule.withdraw(
    rule,
    Void,
    from_script(own_hash).payment_credential,
    to_tx(s),
  )
}

// ------------------------------------------------------------- happy paths

test agent_spend_within_budget_with_fee() {
  run(ada_rule(), ada_spend())
}

test second_spend_in_period_accumulates() {
  let period = t0 / day * day + day
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      current: BudgetState { period, acc_spend: 30 * ada },
      next: BudgetState { period, acc_spend: 41_200_000 },
    },
  )
}

test new_period_resets_budget() {
  let period = t0 / day * day + day
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      current: BudgetState { period: period - day, acc_spend: 50 * ada },
      next: BudgetState { period, acc_spend: 11_200_000 },
    },
  )
}

test large_spend_with_owner_cosign() {
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      payout: assets.from_lovelace(30 * ada),
      signers: [agent, owner],
      next: BudgetState { period: t0 / day * day + day, acc_spend: 31_200_000 },
    },
  )
}

test token_budget_pays_rate_in_token() {
  // 10 USDM out; 0.5% is 0.05 USDM, above the (absent) USDM floor. The fee
  // is paid in USDM from the vault; its output's ADA comes from the float.
  run(usdm_rule(), usdm_spend(50_000, fee_config()))
}

test token_budget_ignores_the_ada_floor() {
  // The 0.5 ADA floor is for ADA vaults: a USDM vault owes no ADA fee.
  run(
    usdm_rule(),
    usdm_spend(50_000, FeeConfig { ..fee_config(), floor: 1_000_000 }),
  )
}

test token_floor_applies_in_token() {
  // A 0.1 USDM floor is above the 0.05 USDM rate, so 0.1 USDM is owed.
  run(usdm_rule(), usdm_spend(100_000, usdm_floor_config(100_000)))
}

test token_floor_underpaid_rejected() fail {
  run(usdm_rule(), usdm_spend(50_000, usdm_floor_config(100_000)))
}

test token_floor_above_vault_cap_refused() fail {
  // 2 USDM is above the 1 USDM floor this vault accepts, even when paid.
  run(usdm_rule(), usdm_spend(2_000_000, usdm_floor_config(2_000_000)))
}

test token_budget_vault_ada_cannot_leave() fail {
  // The same spend, but the fee's ADA comes out of the vault.
  run(
    usdm_rule(),
    Spend {
      ..ada_spend(),
      held: assets.from_lovelace(5 * ada)
        |> assets.add(usdm_policy, usdm_name, 100_000_000),
      payout: assets.from_asset(usdm_policy, usdm_name, 10_000_000),
      fee: assets.from_lovelace(1_200_000)
        |> assets.add(usdm_policy, usdm_name, 50_000),
      next: BudgetState { period: t0 / day * day + day, acc_spend: 10_050_000 },
    },
  )
}

const other_policy = #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"

test other_token_in_ada_vault_stays() {
  // A token deposited into an ADA vault is not budgeted, so it stays put.
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      held: assets.from_lovelace(200 * ada)
        |> assets.add(other_policy, "NFT", 1),
    },
  )
}

test other_token_in_ada_vault_cannot_leave() fail {
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      held: assets.from_lovelace(200 * ada)
        |> assets.add(other_policy, "NFT", 1),
      payout: assets.from_lovelace(10 * ada)
        |> assets.add(other_policy, "NFT", 1),
    },
  )
}

test other_token_in_token_vault_cannot_leave() fail {
  run(
    usdm_rule(),
    Spend {
      ..ada_spend(),
      held: assets.from_lovelace(5 * ada)
        |> assets.add(usdm_policy, usdm_name, 100_000_000)
        |> assets.add(other_policy, "NFT", 1),
      payout: assets.from_asset(usdm_policy, usdm_name, 10_000_000)
        |> assets.add(other_policy, "NFT", 1),
      fee: assets.from_asset(usdm_policy, usdm_name, 50_000),
      fee_extra_ada: 1_200_000,
      next: BudgetState { period: t0 / day * day + day, acc_spend: 10_050_000 },
    },
  )
}

// -------------------------------------------------- agent key and expiry

test wrong_agent_key_rejected() fail {
  run(ada_rule(), Spend { ..ada_spend(), signers: [intruder] })
}

test owner_alone_cannot_spend_as_agent() fail {
  run(ada_rule(), Spend { ..ada_spend(), signers: [owner] })
}

test expired_key_rejected() fail {
  let rule = AgentRule { ..ada_rule(), expires_at: t0 + 300_000 }
  run(rule, ada_spend())
}

test validity_ending_exactly_at_expiry_accepted() {
  let rule = AgentRule { ..ada_rule(), expires_at: t0 + 600_000 }
  run(rule, ada_spend())
}

test inclusive_validity_ending_at_expiry_rejected() fail {
  let rule = AgentRule { ..ada_rule(), expires_at: t0 + 600_000 }
  run(rule, Spend { ..ada_spend(), upper_inclusive: True })
}

// ------------------------------------------------------- budget per period

test over_budget_in_one_spend_rejected() fail {
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      payout: assets.from_lovelace(49 * ada),
      signers: [agent, owner],
      next: BudgetState { period: t0 / day * day + day, acc_spend: 50_200_000 },
    },
  )
}

test over_budget_across_spends_rejected() fail {
  let period = t0 / day * day + day
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      current: BudgetState { period, acc_spend: 40 * ada },
      next: BudgetState { period, acc_spend: 51_200_000 },
    },
  )
}

test backdated_period_rejected() fail {
  // The state already charges the next period; a spend dated in the earlier
  // one must not reopen that period's budget.
  let period = t0 / day * day + day
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      current: BudgetState { period: period + day, acc_spend: 50 * ada },
      next: BudgetState { period, acc_spend: 11_200_000 },
    },
  )
}

test validity_across_period_boundary_rejected() fail {
  run(ada_rule(), Spend { ..ada_spend(), upper: t0 + day })
}

test understated_next_state_rejected() fail {
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      next: BudgetState { period: t0 / day * day + day, acc_spend: 0 },
    },
  )
}

// --------------------------------------------------------- owner co-sign

test large_spend_without_cosign_rejected() fail {
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      payout: assets.from_lovelace(30 * ada),
      next: BudgetState { period: t0 / day * day + day, acc_spend: 31_200_000 },
    },
  )
}

// ---------------------------------------------------------- protocol fee

test fee_underpaid_rejected() fail {
  // 0.4 ADA is below the 0.5 ADA floor.
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      fee: assets.from_lovelace(400_000),
      next: BudgetState { period: t0 / day * day + day, acc_spend: 10_400_000 },
    },
  )
}

test fee_rate_above_floor_applies() fail {
  // With no floor the rate alone applies: 1% of 15 ADA is 0.15 ADA, so a
  // 0.1 ADA fee output fails.
  let cfg = FeeConfig {
    treasury: treasury(),
    rate_bps: 100,
    floor: 0,
    token_floors: [],
  }
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      payout: assets.from_lovelace(15 * ada),
      fee: assets.from_lovelace(100_000),
      fee_cfg: cfg,
      next: BudgetState { period: t0 / day * day + day, acc_spend: 15_100_000 },
    },
  )
}

test fee_to_wrong_address_rejected() fail {
  run(ada_rule(), Spend { ..ada_spend(), fee_address: seller() })
}

test fee_tagged_to_another_vault_rejected() fail {
  run(ada_rule(), Spend { ..ada_spend(), fee_tag: tag(other_wallet_hash) })
}

// The ceilings are the spec's: 1% (100 basis points) and 1 ADA.

test fee_rate_above_ceiling_refused() fail {
  let cfg = FeeConfig { ..fee_config(), rate_bps: 101 }
  run(ada_rule(), Spend { ..ada_spend(), fee_cfg: cfg })
}

test fee_floor_above_ceiling_refused() fail {
  let cfg = FeeConfig { ..fee_config(), floor: 1_000_001 }
  run(ada_rule(), Spend { ..ada_spend(), fee_cfg: cfg })
}

test fee_at_ceilings_accepted() {
  // 1% of 10 ADA is 0.1 ADA, below the 1 ADA floor; 1.2 ADA covers both.
  let cfg = FeeConfig {
    treasury: treasury(),
    rate_bps: 100,
    floor: 1_000_000,
    token_floors: [],
  }
  run(ada_rule(), Spend { ..ada_spend(), fee_cfg: cfg })
}

test missing_fee_settings_rejected() fail {
  let tx = Transaction { ..to_tx(ada_spend()), reference_inputs: [] }
  agent_rule.agent_rule.withdraw(
    ada_rule(),
    Void,
    from_script(own_hash).payment_credential,
    tx,
  )
}

test token_fee_without_rate_in_token_rejected() fail {
  run(
    usdm_rule(),
    Spend {
      ..ada_spend(),
      held: assets.from_lovelace(5 * ada)
        |> assets.add(usdm_policy, usdm_name, 100_000_000),
      payout: assets.from_asset(usdm_policy, usdm_name, 10_000_000),
      fee: assets.zero,
      fee_extra_ada: 1_200_000,
      next: BudgetState { period: t0 / day * day + day, acc_spend: 10_000_000 },
    },
  )
}

// ---------------------------------------------------------- registration

fn register_tx(state: BudgetState) -> Transaction {
  Transaction {
    ..placeholder,
    outputs: [
      Output {
        address: wallet_address(),
        value: assets.merge(assets.from_lovelace(2 * ada), nft()),
        datum: InlineDatum(wallet_datum(state)),
        reference_script: None,
      },
    ],
  }
}

test register_with_fresh_state() {
  agent_rule.agent_rule.publish(
    ada_rule(),
    Void,
    RegisterCredential {
      credential: from_script(own_hash).payment_credential,
      deposit: Never,
    },
    register_tx(BudgetState { period: 0, acc_spend: 0 }),
  )
}

test register_with_spent_state_rejected() fail {
  agent_rule.agent_rule.publish(
    ada_rule(),
    Void,
    RegisterCredential {
      credential: from_script(own_hash).payment_credential,
      deposit: Never,
    },
    register_tx(BudgetState { period: 0, acc_spend: 5 }),
  )
}

test register_with_zero_interval_rejected() fail {
  agent_rule.agent_rule.publish(
    AgentRule { ..ada_rule(), interval: 0 },
    Void,
    RegisterCredential {
      credential: from_script(own_hash).payment_credential,
      deposit: Never,
    },
    register_tx(BudgetState { period: 0, acc_spend: 0 }),
  )
}

test unregister_out_of_band_rejected() fail {
  agent_rule.agent_rule.publish(
    ada_rule(),
    Void,
    UnregisterCredential {
      credential: from_script(own_hash).payment_credential,
      refund: Never,
    },
    placeholder,
  )
}

// ------------------------------------------------------- property tests

/// Required fee on an ADA payout, from the spec's definition: the least fee
/// that is at least the floor and at least `rate_bps / 10_000` of the payout.
/// Worked out with a remainder rather than the rule's rounding.
fn expected_fee(payout: Int, cfg: FeeConfig) -> Int {
  let scaled = payout * cfg.rate_bps
  let rate = if scaled % 10_000 == 0 {
    scaled / 10_000
  } else {
    scaled / 10_000 + 1
  }
  if rate > cfg.floor {
    rate
  } else {
    cfg.floor
  }
}

/// Whether `fee` meets the spec's two inequalities on `payout`.
fn fee_meets_spec(payout: Int, fee: Int, cfg: FeeConfig) -> Bool {
  fee >= cfg.floor && fee * 10_000 >= payout * cfg.rate_bps
}

fn spend_paying(payout: Int, fee: Int, cfg: FeeConfig) -> Spend {
  Spend {
    ..ada_spend(),
    held: assets.from_lovelace(1_000_000 * ada),
    payout: assets.from_lovelace(payout),
    fee: assets.from_lovelace(fee),
    signers: [agent, owner],
    fee_cfg: cfg,
    next: BudgetState { period: t0 / day * day + day, acc_spend: payout + fee },
  }
}

fn big_rule() -> AgentRule {
  AgentRule { ..ada_rule(), max_spend: 1_000_000 * ada }
}

fn fee_case() -> Fuzzer<(Int, FeeConfig)> {
  fuzz.and_then(
    fuzz.int_between(0, 500_000 * ada),
    fn(payout) {
      fuzz.and_then(
        fuzz.int_between(0, 100),
        fn(rate_bps) {
          fuzz.map(
            fuzz.int_between(0, 1_000_000),
            fn(floor) {
              (
                payout,
                FeeConfig {
                  treasury: treasury(),
                  rate_bps,
                  floor,
                  token_floors: [],
                },
              )
            },
          )
        },
      )
    },
  )
}

test prop_exact_fee_accepted(case via fee_case()) {
  let (payout, cfg) = case
  let fee = expected_fee(payout, cfg)
  expect fee_meets_spec(payout, fee, cfg)
  run(big_rule(), spend_paying(payout, fee, cfg))
}

test prop_fee_one_lovelace_short_rejected(case via fee_case()) fail {
  let (payout, cfg) = case
  let fee = expected_fee(payout, cfg)
  if fee == 0 {
    // Nothing is owed, so nothing can be short; fail to keep the property.
    fail
  } else {
    // A fee that misses the spec's inequalities by one lovelace.
    expect !fee_meets_spec(payout, fee - 1, cfg)
    run(big_rule(), spend_paying(payout, fee - 1, cfg))
  }
}

fn over_budget_case() -> Fuzzer<(Int, Int)> {
  fuzz.both(fuzz.int_between(0, 50 * ada), fuzz.int_between(1, 100 * ada))
}

test prop_period_total_never_exceeds_budget(case via over_budget_case()) fail {
  // Whatever was spent before, a spend taking the period past 50 ADA fails.
  let (spent, extra) = case
  let period = t0 / day * day + day
  let payout = 50 * ada - spent + extra
  run(
    ada_rule(),
    Spend {
      ..spend_paying(payout, expected_fee(payout, fee_config()), fee_config()),
      current: BudgetState { period, acc_spend: spent },
      next: BudgetState {
        period,
        acc_spend: spent + payout + expected_fee(payout, fee_config()),
      },
    },
  )
}

fn past_expiry_case() -> Fuzzer<Int> {
  // How far past the key's expiry the validity interval ends, in ms.
  fuzz.int_between(1, 30 * day)
}

test prop_spend_ending_after_expiry_rejected(late via past_expiry_case()) fail {
  // The key expires `late` ms before the spend's validity ends.
  let rule = AgentRule { ..ada_rule(), expires_at: t0 + 600_000 - late }
  run(rule, ada_spend())
}

fn above_cosign_case() -> Fuzzer<Int> {
  // A payout above the 20 ADA co-sign limit and within the 50 ADA budget
  // once the 1.2 ADA fee is added.
  fuzz.int_between(20 * ada + 1, 48 * ada)
}

test prop_spend_above_cosign_needs_owner(payout via above_cosign_case()) fail {
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      payout: assets.from_lovelace(payout),
      next: BudgetState {
        period: t0 / day * day + day,
        acc_spend: payout + 1_200_000,
      },
    },
  )
}

test prop_spend_above_cosign_with_owner_accepted(payout via above_cosign_case()) {
  run(
    ada_rule(),
    Spend {
      ..ada_spend(),
      payout: assets.from_lovelace(payout),
      signers: [agent, owner],
      next: BudgetState {
        period: t0 / day * day + day,
        acc_spend: payout + 1_200_000,
      },
    },
  )
}
