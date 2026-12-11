//// Tests for the Midnight DUST link: who may create, move and remove the
//// mapping entry naming a vault's link, the freeze and the vault's presence,
//// one entry per transaction, and who may move the NIGHT it holds.

use cardano/address.{Script, VerificationKey, from_script}
use cardano/assets
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletConfig} as wallet_types
use dust_link
use dust_link/link.{DustLink, DustMappingDatum}

const own = #"d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"

const owner = #"0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a"

const agent = #"a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9"

const vault = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const fleet = #"f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"

/// Midnight's preprod mapping validator hash.
const mapping = #"7e69087d98fac5869eac14e13dfb6f98228c41e638aa2a59d1f85e9c"

/// A 32-byte DUST address, as Midnight's dApp registers.
const dust_address =
  #"1111111111111111111111111111111111111111111111111111111111111111"

fn link() -> DustLink {
  DustLink {
    owner,
    vault,
    vault_token_name: "vault",
    fleet_settings_policy: fleet,
    fleet_settings_token: "settings",
    mapping,
  }
}

fn entry(wallet: ByteArray) -> Output {
  Output {
    address: from_script(mapping),
    value: assets.from_lovelace(1_586_080) |> assets.add(mapping, "", 1),
    datum: InlineDatum(
      DustMappingDatum { c_wallet: Script(wallet), dust_address },
    ),
    reference_script: None,
  }
}

fn ref(o: Output, i: Int) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"00", output_index: i },
    output: o,
  }
}

fn fleet_settings(members: List<ByteArray>, threshold: Int) -> Input {
  ref(
    Output {
      address: from_script(fleet),
      value: assets.from_lovelace(2_000_000) |> assets.add(fleet, "settings", 1),
      datum: InlineDatum(
        SettingsDatum {
          current: WalletConfig { members, threshold },
          next: None,
          next_apply: None,
        },
      ),
      reference_script: None,
    },
    7,
  )
}

fn vault_ref() -> Input {
  ref(
    Output {
      address: from_script(vault),
      value: assets.from_lovelace(200_000_000) |> assets.add(vault, "vault", 1),
      datum: NoDatum,
      reference_script: None,
    },
    8,
  )
}

/// A transaction leaving `outputs`, signed by `signers`, reading `refs`.
fn tx(
  outputs: List<Output>,
  signers: List<ByteArray>,
  refs: List<Input>,
) -> Transaction {
  Transaction {
    ..placeholder,
    outputs,
    extra_signatories: signers,
    reference_inputs: refs,
  }
}

fn running() -> List<Input> {
  [fleet_settings([agent], 1), vault_ref()]
}

fn authorises(t: Transaction) -> Bool {
  dust_link.dust_link.withdraw(link(), Void, Script(own), t)
}

test owner_registers_with_the_fleet_running() {
  authorises(tx([entry(own)], [owner], running()))
}

test a_fleet_with_no_agents_yet_runs() {
  // As launched: threshold 1 and no members is waiting, not frozen.
  authorises(tx([entry(own)], [owner], [fleet_settings([], 1), vault_ref()]))
}

test the_agent_alone_cannot_register() {
  !authorises(tx([entry(own)], [agent], running()))
}

test no_registration_while_the_fleet_is_frozen() {
  // The freeze sets the threshold above the distinct members, and at least 2.
  !authorises(
    tx([entry(own)], [owner], [fleet_settings([agent, agent], 2), vault_ref()]),
  )
}

test no_registration_for_a_vault_not_on_chain() {
  !authorises(tx([entry(own)], [owner], [fleet_settings([agent], 1)]))
}

test no_registration_with_the_vault_nft_elsewhere() {
  // The NFT counts only at the vault's own address.
  let stray = ref(
    Output {
      address: from_script(own),
      value: assets.from_lovelace(2_000_000) |> assets.add(vault, "vault", 1),
      datum: NoDatum,
      reference_script: None,
    },
    8,
  )
  !authorises(tx([entry(own)], [owner], [fleet_settings([agent], 1), stray]))
}

test two_entries_for_one_link_are_refused() {
  !authorises(tx([entry(own), entry(own)], [owner], running()))
}

test owner_removes_the_link_while_frozen() {
  // No entry left naming the link: allowed with no Settings or vault read.
  authorises(tx([], [owner], []))
}

test only_the_owner_removes_the_link() {
  !authorises(tx([], [agent], []))
}

test an_entry_naming_another_wallet_is_not_counted() {
  // Removing this link beside someone else's registration in one transaction.
  authorises(
    tx(
      [entry(#"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee")],
      [owner],
      [],
    ),
  )
}

test an_entry_elsewhere_is_not_counted() {
  // A mapping datum at another address does not register anything.
  let elsewhere = Output { ..entry(own), address: from_script(vault) }
  authorises(tx([elsewhere], [owner], []))
}

fn spends(signers: List<ByteArray>) -> Bool {
  dust_link.dust_link.spend(
    link(),
    None,
    Void,
    OutputReference { transaction_id: #"00", output_index: 0 },
    tx([], signers, []),
  )
}

test the_owner_moves_the_night() {
  spends([owner])
}

test the_agent_cannot_move_the_night() {
  !spends([agent])
}

test anyone_registers_the_credential() {
  dust_link.dust_link.publish(
    link(),
    Void,
    RegisterCredential { credential: Script(own), deposit: Never },
    tx([], [], []),
  )
}

test only_the_owner_unregisters_the_credential() {
  let cert = UnregisterCredential { credential: Script(own), refund: Never }
  and {
    dust_link.dust_link.publish(link(), Void, cert, tx([], [owner], [])),
    !dust_link.dust_link.publish(link(), Void, cert, tx([], [agent], [])),
  }
}

test a_key_credential_is_never_this_link() {
  // The mapping datum names the link only as a Script credential.
  let as_key = Output {
    ..entry(own),
    datum: InlineDatum(
      DustMappingDatum { c_wallet: VerificationKey(own), dust_address },
    ),
  }
  authorises(tx([as_key, as_key], [owner], []))
}
