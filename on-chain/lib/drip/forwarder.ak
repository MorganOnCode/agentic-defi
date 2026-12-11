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

/// A claim the forwarder approves: nothing but ADA leaves the locks naming it,
/// and the vault's NFT-bearing output, at the vault's own address, gains at
/// least all the ADA they release.
///
/// Locks are settled per terms: the spent locks sharing one address and datum
/// (beneficiary, locker and schedule) form a group, and only outputs with that
/// same address and datum count as kept back for that group. Each group's
/// release is counted on its own and only positive releases add up, so value
/// kept under one group's terms cannot stand in for another group's release
/// (say, a lock whose locker the cranker controls absorbing what an honest
/// lock released). An output naming the forwarder under terms no spent lock
/// has counts as released too.
pub fn forwards_all(tx: Transaction, drip: Drip, own: ByteArray) -> Bool {
  let spent = list.map(tx.inputs, fn(i) { i.output })
  let locks = list.filter(spent, names(_, drip, own))
  let terms = list.unique(list.map(locks, fn(l) { (l.address, l.datum) }))
  let releases = list.map(
    terms,
    fn(t) {
      let (address, datum) = t
      let same = fn(o: Output) { o.address == address && o.datum == datum }
      assets.merge(
        total(list.filter(locks, same)),
        assets.negate(total(list.filter(tx.outputs, same))),
      )
    },
  )
  let required = list.foldl(
    releases,
    0,
    fn(r, acc) {
      let l = assets.lovelace_of(r)
      if l > 0 {
        acc + l
      } else {
        acc
      }
    },
  )
  let before = vault_output(spent, drip)
  let after = vault_output(tx.outputs, drip)
  and {
    list.all(releases, fn(r) { assets.is_zero(assets.without_lovelace(r)) }),
    after.address.payment_credential == Script(drip.vault),
    assets.lovelace_of(after.value) - assets.lovelace_of(before.value) >= required,
  }
}

pub fn credential_hash(c: Credential) -> ByteArray {
  expect Script(h) = c
  h
}
