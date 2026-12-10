//// The vesting drip's forwarder: the beneficiary of ContractsLibrary linear
//// vesting locks that feed one agent vault. Anyone may claim a lock naming it,
//// as long as every unit the claim releases lands in that vault. See
//// `spec/agent-vault.md`, "Vesting drip".

use aiken/collection/list
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/vesting/types.{VestingDatum}

/// The vault the forwarder feeds, and the vesting script whose locks it claims.
pub type Drip {
  /// The vault's smart wallet script hash: its payment credential and the
  /// policy of its identifying NFT.
  vault: PolicyId,
  vault_token_name: AssetName,
  /// The ContractsLibrary linear vesting script hash.
  vesting: ByteArray,
}

/// Whether `o` is a vesting lock whose beneficiary is the forwarder `own`. A
/// datum that is not a vesting datum names no one.
pub fn names(o: Output, drip: Drip, own: ByteArray) -> Bool {
  o.address.payment_credential == Script(drip.vesting) && when o.datum is {
    InlineDatum(d) ->
      if d is v: VestingDatum {
        v.beneficiary == Script(own)
      } else {
        False
      }
    _ -> False
  }
}

fn total(outputs: List<Output>) -> Assets {
  list.foldl(outputs, assets.zero, fn(o, acc) { assets.merge(acc, o.value) })
}

/// The only output in `outputs` holding the vault's NFT.
fn vault_output(outputs: List<Output>, drip: Drip) -> Output {
  expect [o] = list.filter(
    outputs,
    fn(o) {
      assets.quantity_of(o.value, drip.vault, drip.vault_token_name) == 1
    },
  )
  o
}

/// A claim the forwarder approves: what leaves the locks naming it is ADA
/// only, and the vault's NFT-bearing output, at the vault's own address, gains
/// at least all of it.
///
/// Only an output with the address and datum of a lock spent here counts as
/// kept back: it stays under that lock's own terms (beneficiary, locker and
/// schedule). An output naming the forwarder under any other terms, such as a
/// locker the cranker controls, counts as released, so its ADA must reach the
/// vault too.
pub fn forwards_all(tx: Transaction, drip: Drip, own: ByteArray) -> Bool {
  let spent = list.map(tx.inputs, fn(i) { i.output })
  let locks = list.filter(spent, names(_, drip, own))
  let kept = list.filter(
    tx.outputs,
    fn(o) {
      list.any(locks, fn(l) { l.address == o.address && l.datum == o.datum })
    },
  )
  let released = assets.merge(total(locks), assets.negate(total(kept)))
  let before = vault_output(spent, drip)
  let after = vault_output(tx.outputs, drip)
  and {
    assets.is_zero(assets.without_lovelace(released)),
    after.address.payment_credential == Script(drip.vault),
    assets.lovelace_of(after.value) - assets.lovelace_of(before.value) >= assets.lovelace_of(
      released,
    ),
  }
}

pub fn credential_hash(c: Credential) -> ByteArray {
  expect Script(h) = c
  h
}
