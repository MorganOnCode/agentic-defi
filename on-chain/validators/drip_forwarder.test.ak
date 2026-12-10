//// Tests for the vesting drip's forwarder: a full release into the vault, a
//// claim that diverts part of it or relocks it under other terms, a vault left
//// unspent, a vault output without its NFT, a lock releasing a token,
//// unregistering, and two locks claimed together under different terms.

use cardano/address.{
  Script, VerificationKey, from_script, from_verification_key,
}
use cardano/assets.{Assets}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/vesting/types.{VestedAsset, VestingDatum}
use drip/forwarder.{Drip}
use drip_forwarder

const own = #"f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0"

const vault = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const vesting = #"7e517e517e517e517e517e517e517e517e517e517e517e517e517e51"

const token = "vault"

const cranker = #"c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4"

const treasury = #"0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e"

const ada = 1_000_000

fn drip() -> Drip {
  Drip { vault, vault_token_name: token, vesting }
}

/// 20 ADA vesting to the forwarder; a claim at the test's time releases 2 ADA.
fn lock_datum() -> VestingDatum {
  VestingDatum {
    beneficiary: Script(own),
    locker: VerificationKey(treasury),
    vesting: [VestedAsset { policy: "", name: "", total: 20 * ada }],
    start_time: 0,
    end_time: 10_000,
    recovery_time: 20_000,
  }
}

fn at_vesting(value: Assets) -> Output {
  Output {
    address: from_script(vesting),
    value,
    datum: InlineDatum(lock_datum()),
    reference_script: None,
  }
}

fn vault_out(lovelace: Int) -> Output {
  Output {
    address: from_script(vault),
    value: assets.add(assets.from_lovelace(lovelace), vault, token, 1),
    datum: NoDatum,
    reference_script: None,
  }
}

fn to_cranker(lovelace: Int) -> Output {
  Output {
    address: from_verification_key(cranker),
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn input(o: Output, i: Int) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"00", output_index: i },
    output: o,
  }
}

/// A crank: the lock of 20 ADA and the vault of 100 ADA in, the given outputs out.
fn crank(outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(at_vesting(assets.from_lovelace(20 * ada)), 0),
      input(vault_out(100 * ada), 1),
      input(to_cranker(5 * ada), 2),
    ],
    outputs,
  }
}

fn forwards(tx: Transaction) -> Bool {
  drip_forwarder.drip_forwarder.withdraw(drip(), Void, Script(own), tx)
}

test full_release_into_the_vault() {
  // 2 ADA leave the lock (18 stay) and the vault gains exactly 2 ADA.
  forwards(
    crank(
      [
        at_vesting(assets.from_lovelace(18 * ada)),
        vault_out(102 * ada),
        to_cranker(5 * ada - 200_000),
      ],
    ),
  )
}

test the_last_claim_with_no_lock_left() {
  forwards(crank([vault_out(120 * ada), to_cranker(5 * ada - 200_000)]))
}

test diverting_part_of_a_release_is_refused() {
  // 2 ADA released, the vault gains 1.5 ADA and the cranker keeps the rest.
  !forwards(
    crank(
      [
        at_vesting(assets.from_lovelace(18 * ada)),
        vault_out(101_500_000),
        to_cranker(5 * ada + 300_000),
      ],
    ),
  )
}

test a_claim_that_leaves_the_vault_unspent_is_refused() fail {
  let tx = Transaction {
    ..placeholder,
    inputs: [
      input(at_vesting(assets.from_lovelace(20 * ada)), 0),
      input(to_cranker(5 * ada), 2),
    ],
    outputs: [
      at_vesting(assets.from_lovelace(18 * ada)),
      to_cranker(7 * ada - 200_000),
    ],
  }
  forwards(tx)
}

test paying_the_vault_address_without_its_nft_is_refused() fail {
  // The NFT goes to the cranker; a plain output at the vault's address
  // carries the released ADA.
  let nft_to_cranker = Output {
    ..to_cranker(5 * ada - 200_000),
    value: assets.add(assets.from_lovelace(5 * ada - 200_000), vault, token, 1),
  }
  forwards(
    crank(
      [
        at_vesting(assets.from_lovelace(18 * ada)),
        Output {
          ..vault_out(102 * ada),
          value: assets.from_lovelace(102 * ada),
        },
        nft_to_cranker,
      ],
    ),
  )
}

test the_nft_output_away_from_the_vault_address_is_refused() {
  let elsewhere = Output {
    ..vault_out(102 * ada),
    address: from_verification_key(cranker),
  }
  !forwards(
    crank(
      [
        at_vesting(assets.from_lovelace(18 * ada)),
        elsewhere,
        to_cranker(5 * ada - 200_000),
      ],
    ),
  )
}

test a_lock_releasing_a_token_is_refused() {
  let usd = #"c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0"
  let lock_in = assets.add(assets.from_lovelace(20 * ada), usd, "USD", 10)
  let tx = Transaction {
    ..placeholder,
    inputs: [
      input(at_vesting(lock_in), 0),
      input(vault_out(100 * ada), 1),
      input(to_cranker(5 * ada), 2),
    ],
    outputs: [
      at_vesting(assets.from_lovelace(18 * ada)),
      vault_out(102 * ada),
      Output {
        ..to_cranker(5 * ada - 200_000),
        value: assets.add(
          assets.from_lovelace(5 * ada - 200_000),
          usd,
          "USD",
          10,
        ),
      },
    ],
  }
  !forwards(tx)
}

test registering_is_allowed() {
  drip_forwarder.drip_forwarder.publish(
    drip(),
    Void,
    RegisterCredential { credential: Script(own), deposit: Never },
    placeholder,
  )
}

test unregistering_is_refused() {
  !drip_forwarder.drip_forwarder.publish(
    drip(),
    Void,
    UnregisterCredential { credential: Script(own), refund: Never },
    placeholder,
  )
}

test relocking_the_release_under_the_crankers_terms_is_refused() {
  // The required 18 ADA continuation stays, but the 2 ADA released go to a new
  // lock naming the forwarder with the cranker as locker, who could cancel it
  // and keep it. The vault gains nothing.
  let relock = Output {
    ..at_vesting(assets.from_lovelace(2 * ada)),
    datum: InlineDatum(
      VestingDatum { ..lock_datum(), locker: VerificationKey(cranker) },
    ),
  }
  !forwards(
    crank(
      [
        at_vesting(assets.from_lovelace(18 * ada)),
        relock,
        vault_out(100 * ada),
        to_cranker(5 * ada - 200_000),
      ],
    ),
  )
}

test splitting_a_continuation_under_the_same_terms_releases_nothing() {
  // Two outputs under the spent lock's own terms keep all 20 ADA locked for
  // the vault; nothing is released, so the vault need not gain anything.
  forwards(
    crank(
      [
        at_vesting(assets.from_lovelace(18 * ada)),
        at_vesting(assets.from_lovelace(2 * ada)),
        vault_out(100 * ada),
        to_cranker(5 * ada - 200_000),
      ],
    ),
  )
}

/// The cranker's own lock for the forwarder: 2 ADA under the cranker as
/// locker, who can recover it once its recovery time passes.
fn crankers_lock(lovelace: Int) -> Output {
  Output {
    ..at_vesting(assets.from_lovelace(lovelace)),
    datum: InlineDatum(
      VestingDatum { ..lock_datum(), locker: VerificationKey(cranker) },
    ),
  }
}

test a_release_absorbed_by_another_locks_terms_is_refused() {
  // The honest lock releases 2 ADA; the cranker's own lock, spent alongside,
  // continues with 2 ADA more than it held. Netted together nothing leaves the
  // locks, but the vault gains nothing and the cranker can later recover the
  // 2 ADA as that lock's locker.
  let tx = Transaction {
    ..placeholder,
    inputs: [
      input(at_vesting(assets.from_lovelace(20 * ada)), 0),
      input(crankers_lock(2 * ada), 3),
      input(vault_out(100 * ada), 1),
      input(to_cranker(5 * ada), 2),
    ],
    outputs: [
      at_vesting(assets.from_lovelace(18 * ada)),
      crankers_lock(4 * ada),
      vault_out(100 * ada),
      to_cranker(5 * ada - 200_000),
    ],
  }
  !forwards(tx)
}

test two_locks_released_together_into_the_vault() {
  // Both locks release in one claim (2 ADA and 1 ADA) and the vault gains the
  // 3 ADA they release between them.
  let tx = Transaction {
    ..placeholder,
    inputs: [
      input(at_vesting(assets.from_lovelace(20 * ada)), 0),
      input(crankers_lock(2 * ada), 3),
      input(vault_out(100 * ada), 1),
      input(to_cranker(5 * ada), 2),
    ],
    outputs: [
      at_vesting(assets.from_lovelace(18 * ada)),
      crankers_lock(1 * ada),
      vault_out(103 * ada),
      to_cranker(5 * ada - 200_000),
    ],
  }
  forwards(tx)
}
