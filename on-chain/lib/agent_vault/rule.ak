//// The agent rule: the own withdraw-0 spender script every agent vault runs
//// on each `Spend` of its ContractsLibrary smart wallet.
////
//// Four checks live in this one script on purpose. The vault owner (the
//// wallet admin) can remove any delegated script with `UpdatePermissions`, so
//// a protocol fee kept in a separate script could be dropped while the limits
//// stay. Here the fee and the limits stand or fall together.
////
//// 1. Agent key and expiry: the vault's agent key signs, and the whole
////    validity range ends by `expires_at`.
//// 2. Budget: the vault's net outflow of one asset (ADA or a token) is capped
////    per fixed period, on the library's `lovelace_spending_period_limit`
////    pattern.
//// 3. Owner co-sign: a spend whose outflow exceeds `cosign_above` also needs
////    the owner's Ed25519 signature.
//// 4. Protocol fee: the spend pays the protocol treasury, in an output tagged
////    with this vault's script hash, the larger of a floor and a rate, both in
////    the budget asset. The values come from a protocol Settings instance read
////    as a reference input; values above the ceilings are refused (in this
////    module for ADA, in the vault's own `max_token_floor` for a token floor).

use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal

/// Highest fee rate the rule accepts, in basis points (100 = 1%).
pub const max_rate_bps = 100

/// Highest fee floor the rule accepts, in lovelace (1 ADA).
pub const max_floor = 1_000_000

/// Compile-time parameters of one vault's agent rule. Every value is fixed in
/// the script hash; the owner changes one by swapping the script with
/// `UpdatePermissions`, which resets the budget state.
pub type AgentRule {
  /// The vault: the smart wallet's payment credential (a script).
  wallet: Credential,
  /// Asset name of the vault's identifying NFT.
  wallet_token_name: AssetName,
  /// The agent's key; it must sign every spend.
  agent: VerificationKeyHash,
  /// POSIX ms after which the agent key can no longer spend.
  expires_at: Int,
  /// The owner's key; it co-signs spends above `cosign_above`.
  owner: VerificationKeyHash,
  /// Largest outflow of the budget asset one spend may make without the
  /// owner's signature.
  cosign_above: Int,
  /// The budget asset; the empty policy and name mean ADA (lovelace).
  budget_policy: PolicyId,
  budget_name: AssetName,
  /// Period length in POSIX ms.
  interval: Int,
  /// Most of the budget asset the vault may pay out per period, fee included.
  max_spend: Int,
  /// Highest token fee floor this vault accepts, in the budget token's units:
  /// the token counterpart of `max_floor`, set by the owner because token
  /// units have no common scale. Unused by an ADA vault.
  max_token_floor: Int,
  /// The protocol Settings instance holding the `FeeConfig`. Its apply delay
  /// is a parameter of that Settings script, so pinning the instance here
  /// also pins the delay a fee change must wait out.
  fee_settings_policy: PolicyId,
  fee_settings_token: AssetName,
}

/// Mutable state kept in the wallet datum's `spenders` map under this
/// script's hash: `period` is the end (POSIX ms) of the charged period, a
/// multiple of `interval` (0 before the first spend); `acc_spend` is the
/// outflow so far in it.
pub type BudgetState {
  period: Int,
  acc_spend: Int,
}

/// The protocol fee, stored as the protocol Settings instance's `current`
/// value.
pub type FeeConfig {
  treasury: Address,
  rate_bps: Int,
  /// Floor for ADA-budget vaults, in lovelace.
  floor: Int,
  /// Floors for token-budget vaults, each in its own token's units; a token
  /// not listed has no floor.
  token_floors: List<TokenFloor>,
}

pub type TokenFloor {
  policy: PolicyId,
  name: AssetName,
  floor: Int,
}

pub fn params_valid(rule: AgentRule) -> Bool {
  and {
    rule.interval > 0,
    rule.max_spend >= 0,
    rule.cosign_above >= 0,
    rule.max_token_floor >= 0,
  }
}

/// A vault adding this script must start with no period and nothing spent.
pub fn initial_state_valid(data: Data) -> Bool {
  expect state: BudgetState = data
  state.period == 0 && state.acc_spend == 0
}

pub fn fee_config_valid(fee: FeeConfig) -> Bool {
  and {
    fee.rate_bps >= 0,
    fee.rate_bps <= max_rate_bps,
    fee.floor >= 0,
    fee.floor <= max_floor,
    list.all(fee.token_floors, fn(t) { t.floor >= 0 }),
  }
}

/// The floor that applies to this vault, in the budget asset: the lovelace
/// floor for an ADA vault, the token's listed floor (or none) for a token
/// vault. Fails when a token floor is above the vault's `max_token_floor`.
pub fn floor_for(fee: FeeConfig, rule: AgentRule) -> Int {
  if rule.budget_policy == assets.ada_policy_id {
    fee.floor
  } else {
    let floor = when
      list.find(
        fee.token_floors,
        fn(t) { t.policy == rule.budget_policy && t.name == rule.budget_name },
      )
    is {
      Some(t) -> t.floor
      None -> 0
    }
    expect floor <= rule.max_token_floor
    floor
  }
}

/// Read the fee config from the protocol Settings reference input. Fails the
/// transaction when it is missing, malformed or above a ceiling.
pub fn read_fee_config(self: Transaction, rule: AgentRule) -> FeeConfig {
  let settings = get_settings_datum(
    self,
    rule.fee_settings_policy,
    rule.fee_settings_token,
  )
  expect fee: FeeConfig = settings.current
  expect fee_config_valid(fee)
  fee
}

/// Quantity of the budget asset in a value.
pub fn budget_quantity(value: Assets, rule: AgentRule) -> Int {
  if rule.budget_policy == assets.ada_policy_id {
    assets.lovelace_of(value)
  } else {
    assets.quantity_of(value, rule.budget_policy, rule.budget_name)
  }
}

/// The vault's NFT-bearing value before (inputs) and after (outputs) the
/// transaction.
pub fn vault_values(self: Transaction, rule: AgentRule) -> (Assets, Assets) {
  let input = sum_at_credential(
    list.map(self.inputs, fn(input) { input.output }),
    rule.wallet,
    rule.wallet_token_name,
  )
  let output = sum_at_credential(
    self.outputs,
    rule.wallet,
    rule.wallet_token_name,
  )
  (input, output)
}

/// Whether `policy`/`name` is the budget asset.
fn is_budget(policy: PolicyId, name: AssetName, rule: AgentRule) -> Bool {
  if rule.budget_policy == assets.ada_policy_id {
    policy == assets.ada_policy_id
  } else {
    policy == rule.budget_policy && name == rule.budget_name
  }
}

/// Only the budget asset is limited, so an agent spend may not take anything
/// else from the vault: not ADA from a token-budget vault (the fee is paid in
/// the token, and the outputs' minimum ADA comes from the agent's float) and
/// not other tokens deposited into any vault.
pub fn others_kept(input: Assets, output: Assets, rule: AgentRule) -> Bool {
  list.all(
    assets.flatten(input),
    fn(entry) {
      let (policy, name, quantity) = entry
      is_budget(policy, name, rule) || assets.quantity_of(output, policy, name) >= quantity
    },
  )
}

/// Rate part of the fee on `base`, rounded up so the treasury is never paid
/// less than the rate.
pub fn rate_fee(base: Int, rate_bps: Int) -> Int {
  if base <= 0 {
    0
  } else {
    ( base * rate_bps + 9_999 ) / 10_000
  }
}

/// The fee output for this vault: at the treasury address, with the vault's
/// script hash as its inline datum. The tag stops two vault spends in one
/// transaction from both pointing at one fee output.
pub fn fee_output(
  outputs: List<Output>,
  treasury: Address,
  wallet_hash: ScriptHash,
) -> Option<Output> {
  let tag: Data = wallet_hash
  list.find(
    outputs,
    fn(output) {
      output.address == treasury && output.datum == InlineDatum(tag)
    },
  )
}

/// Whether `paid` covers the fee on a spend that pays out `base` of the
/// budget asset: at least the larger of the floor and the rate, both in the
/// budget asset. A token vault's fee output also needs the ledger's minimum
/// ADA, which the agent's float supplies and the fee does not count.
pub fn fee_covered(
  paid: Assets,
  base: Int,
  fee: FeeConfig,
  rule: AgentRule,
) -> Bool {
  budget_quantity(paid, rule) >= max(
    floor_for(fee, rule),
    rate_fee(base, fee.rate_bps),
  )
}

fn max(a: Int, b: Int) -> Int {
  if a >= b {
    a
  } else {
    b
  }
}

/// The end of the `[start, end)` period containing `time`.
pub fn period_end(time: Int, interval: Int) -> Int {
  ( time / interval + 1 ) * interval
}

/// Validate one agent spend of the vault.
pub fn validate_spend(
  self: Transaction,
  rule: AgentRule,
  own_hash: ScriptHash,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  expect Script(wallet_hash) = rule.wallet
  expect current: BudgetState = withdrawal.own_withdrawal_data_in(
    self,
    rule.wallet,
    rule.wallet_token_name,
    own_hash,
  )
  expect next: BudgetState = withdrawal.own_withdrawal_data(
    self,
    rule.wallet,
    rule.wallet_token_name,
    own_hash,
  )
  let fee = read_fee_config(self, rule)
  expect Some(fee_out) = fee_output(self.outputs, fee.treasury, wallet_hash)
  let (vault_in, vault_out) = vault_values(self, rule)
  let outflow = budget_quantity(vault_in, rule) - budget_quantity(
    vault_out,
    rule,
  )
  // The rate is charged on what leaves the vault besides the fee itself.
  let base = outflow - budget_quantity(fee_out.value, rule)
  let inclusive = self.validity_range.upper_bound.is_inclusive
  let before_expiry = if inclusive {
    upper < rule.expires_at
  } else {
    upper <= rule.expires_at
  }
  let period = period_end(lower, rule.interval)
  let same_period = if inclusive {
    upper < period
  } else {
    upper <= period
  }
  let spent_before = if current.period == period {
    current.acc_spend
  } else {
    0
  }
  and {
    params_valid(rule),
    list.has(self.extra_signatories, rule.agent),
    before_expiry,
    outflow <= rule.cosign_above || list.has(self.extra_signatories, rule.owner),
    fee_covered(fee_out.value, base, fee, rule),
    same_period,
    period >= current.period,
    spent_before + outflow <= rule.max_spend,
    others_kept(vault_in, vault_out, rule),
    next.period == period,
    next.acc_spend == spent_before + outflow,
  }
}
