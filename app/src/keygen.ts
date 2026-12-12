import { deserializeAddress, MeshWallet } from "@meshsdk/core";

// The agent's key is made on the agent's own machine. This process prints it
// and exits. It does not open a socket and does not write a key file.

const brewed = MeshWallet.brew();
const words = Array.isArray(brewed) ? brewed : brewed.split(" ");
const wallet = new MeshWallet({
  networkId: 0,
  key: { type: "mnemonic", words },
});
const address = await wallet.getChangeAddress();
const keyHash = deserializeAddress(address).pubKeyHash;
if (!keyHash) throw new Error("The new key has no payment hash");

process.stdout.write(
  [
    "Agent key, made on this machine. Save the mnemonic somewhere only this agent can read.",
    "Do not paste the mnemonic into the app, a ticket or a commit.",
    "",
    `mnemonic: ${words.join(" ")}`,
    `key hash: ${keyHash}`,
    `float address: ${address}`,
    "",
    "Paste the key hash and the float address into Add an agent.",
    "",
  ].join("\n"),
);
