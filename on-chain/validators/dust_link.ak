//// The Midnight DUST link script. See `dust_link/link`.

use aiken/collection/list
use cardano/address.{Credential}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{OutputReference, Transaction}
use dust_link/link.{DustLink, authorises, credential_hash}

validator dust_link(link: DustLink) {
  /// The NIGHT held at the link's address is the owner's alone to move.
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    _own: OutputReference,
    self: Transaction,
  ) {
    list.has(self.extra_signatories, link.owner)
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    authorises(self, link, credential_hash(account))
  }

  /// Anyone may register the stake credential (the withdraw-0 needs it); only
  /// the owner may unregister it and take back its deposit.
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      UnregisterCredential { .. } ->
        list.has(self.extra_signatories, link.owner)
      _ -> False
    }
  }

  else(_) {
    fail
  }
}
