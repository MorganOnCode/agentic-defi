//// The Midnight DUST link: one script per vault that holds the owner's NIGHT
//// and authorises the Midnight mapping entry naming it, so the NIGHT's DUST
//// goes to the vault's agent. See `spec/agent-vault.md`, "Midnight DUST link".
////
//// Midnight's mapping validator (`cnight_generates_dust`) accepts a Script
//// credential as the registering wallet when the transaction withdraws from
//// that script. This script is that credential: its withdraw-0 decides who may
//// create, move or remove the entry. The same script is also the payment and
//// stake part of the address that holds the NIGHT, because Midnight counts the
//// NIGHT held under the registered stake credential.

use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use contracts_library/smart_wallet/utils.{get_wallet_config}

/// What fixes one vault's link.
pub type DustLink {
  /// The owner's payment key hash: the vault's admin.
  owner: VerificationKeyHash,
  /// The vault's smart wallet script hash: its payment credential and the
  /// policy of its identifying NFT.
  vault: PolicyId,
  vault_token_name: AssetName,
  /// The owner's fleet Settings instance, whose `WalletConfig` is the freeze
  /// switch.
  fleet_settings_policy: PolicyId,
  fleet_settings_token: AssetName,
  /// Midnight's mapping validator (`cnight_generates_dust`) script hash.
  mapping: ScriptHash,
}

/// Midnight's mapping datum, field for field as `cnight_generates_dust.ak`
/// declares it.
pub type DustMappingDatum {
  c_wallet: Credential,
  dust_address: ByteArray,
}

/// The outputs at the mapping validator whose datum names `own` as the wallet.
/// An output whose datum is not a mapping datum names no one.
pub fn entries_naming(
  outputs: List<Output>,
  link: DustLink,
  own: ScriptHash,
) -> List<Output> {
  list.filter(
    outputs,
    fn(o) {
      o.address.payment_credential == Script(link.mapping) && when o.datum is {
        InlineDatum(d) ->
          if d is m: DustMappingDatum {
            m.c_wallet == Script(own)
          } else {
            False
          }
        _ -> False
      }
    },
  )
}

/// Whether the fleet runs: as the off-chain `isFrozen`, a threshold above what
/// the distinct members can reach, and above 1, is a freeze. Fails the
/// transaction when the fleet Settings reference input is missing.
pub fn fleet_running(tx: Transaction, link: DustLink) -> Bool {
  let config = get_wallet_config(
    tx,
    link.fleet_settings_policy,
    link.fleet_settings_token,
  )
  let reachable = list.length(list.unique(config.members))
  config.threshold <= if reachable > 1 {
    reachable
  } else {
    1
  }
}

/// Whether the vault is still on chain: a reference input at the vault's own
/// address holds its NFT.
pub fn vault_on_chain(tx: Transaction, link: DustLink) -> Bool {
  list.any(
    tx.reference_inputs,
    fn(i: Input) {
      i.output.address.payment_credential == Script(link.vault) && assets.quantity_of(
        i.output.value,
        link.vault,
        link.vault_token_name,
      ) == 1
    },
  )
}

/// The withdraw-0 rule. The owner signs every change. A transaction that
/// leaves no mapping entry naming this link removes it, and is allowed even
/// while the fleet is frozen: cutting the agent's DUST is part of the kill
/// switch. A transaction that leaves one entry (a new registration or a move)
/// needs the fleet running and the vault on chain. More than one entry for the
/// same link in one transaction is refused.
pub fn authorises(tx: Transaction, link: DustLink, own: ScriptHash) -> Bool {
  list.has(tx.extra_signatories, link.owner) && when
    entries_naming(tx.outputs, link, own)
  is {
    [] -> True
    [_] -> fleet_running(tx, link) && vault_on_chain(tx, link)
    _ -> False
  }
}

pub fn credential_hash(c: Credential) -> ScriptHash {
  expect Script(h) = c
  h
}
