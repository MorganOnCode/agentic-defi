//// The vesting drip's forwarder script. See `drip/forwarder`.

use cardano/address.{Credential}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{Transaction}
use drip/forwarder.{Drip, credential_hash, forwards_all}

validator drip_forwarder(drip: Drip) {
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> False
    }
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    forwards_all(self, drip, credential_hash(account))
  }

  else(_) {
    fail
  }
}
