//// The agent vault's own spender script, delegated by a ContractsLibrary smart
//// wallet. See `agent_vault/rule` for the checks and `spec/agent-vault.md` for
//// the protocol.

use agent_vault/rule.{
  AgentRule, initial_state_valid, params_valid, validate_spend,
}
use cardano/address.{Credential, Script}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal

validator agent_rule(rule: AgentRule) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      rule.wallet,
      rule.wallet_token_name,
      withdrawal.Spender,
      fn(d) { params_valid(rule) && initial_state_valid(d) },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    validate_spend(self, rule, own_hash)
  }

  else(_) {
    fail
  }
}
