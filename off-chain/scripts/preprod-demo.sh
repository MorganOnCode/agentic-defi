#!/bin/bash
# The demo path on a public test network, end to end, in one go: launch the
# protocol fee and the fleet, create vaults, refill, buy from the demo seller,
# show the rules refusing, co-sign, change limits, freeze and close, then
# export the trails. Every step's output goes to the transcript given (and to
# the terminal); the transcript holds addresses and transaction hashes only.
#
# Needs: CARDANO_NETWORK=preprod in ../.env, test-only wallets in .env.local
# (OWNER_MNEMONIC funded from the faucet, SELLER_ADDRESS), and the on-chain
# build (../blueprint/plutus.json). Run from off-chain/: just demo-preprod <transcript>
set -euo pipefail
out=${1:?usage: preprod-demo.sh <transcript>}
: > "$out"
last=$(mktemp)
cli() { echo "\$ just $*" | tee -a "$out"; npx tsx src/cli.ts "$@" 2>&1 | tee "$last" | tee -a "$out"; }
# Checks the output of the command just run.
expect() { grep -q -- "$1" "$last" || { echo "✗ expected: $1" | tee -a "$out"; exit 1; }; }
seller=${SELLER_ADDRESS:-$(grep -E '^SELLER_ADDRESS=' .env.local | cut -d= -f2-)}
[ -n "$seller" ] || { echo "SELLER_ADDRESS is not set (.env.local)"; exit 1; }

# Test networks only, and a fresh deployment: checked before anything is signed.
cli wallets
connection=$(grep -m1 '^Network: ' "$last" | cut -d' ' -f2- || true)
case "$connection" in
  "preprod via local devnet"*) record=../deployments/devnet.json ;;
  "preprod via"*) record=../deployments/preprod.json ;;
  *) echo "✗ this demo runs only on preprod or a local devnet, not: ${connection:-no network read}" | tee -a "$out"; exit 1 ;;
esac
[ ! -e "$record" ] || { echo "✗ $record exists: this demo starts a new deployment; move it away first" | tee -a "$out"; exit 1; }
# Every later process refuses to act on any other connection (see loadEnv).
export CARDANO_INIT_EXPECT_CONNECTION="$connection"
# The agent and seller read fewer files than the CLI (no operator keys), so
# check now that they reach the same chain, before any funds move.
env -u OWNER_MNEMONIC -u PROTOCOL_MNEMONIC -u SELLER_MNEMONIC -u AGENT_MNEMONIC node --import tsx src/demo/check-connection.ts 2>&1 | tee -a "$out" || { echo "✗ the demo agent and seller would use another connection than $connection" | tee -a "$out"; exit 1; }
cli fund-protocol 20
cli protocol-init 50 1000000 86400000
cli fleet-init
# agent-1: 50 ADA a day, co-sign above 20 ADA, 7-day key, 200 ADA deposit.
cli vault-create agent-1 50 24 20 7 200 "$seller"
# agent-2: a key that expires about four minutes from now, closed at the end.
cli vault-create agent-2 10 24 5 0.003 20 "$seller"
cli refill agent-1 10
cli status

# The research agent buys three calls from the paid API, refilling itself.
# The seller and the agent get no operator key, inherited or read: the seller
# only its address, the agent only its own key.
# Node itself runs the seller (tsx as a loader, not a launcher that starts it
# as a child), so the PID below is the seller's and stopping it frees the port.
env -u OWNER_MNEMONIC -u PROTOCOL_MNEMONIC -u SELLER_MNEMONIC -u AGENT_MNEMONIC SELLER_ADDRESS="$seller" node --import tsx src/demo/seller.ts > seller.log 2>&1 &
seller_pid=$!
trap 'kill $seller_pid 2>/dev/null || true; rm -f "$last"' EXIT
# Pay only once our seller answers on the port with our address.
for _ in $(seq 1 30); do
  payto=$(curl -s http://127.0.0.1:4402/quote | grep -o '"payTo":"[^"]*"' | cut -d'"' -f4 || true)
  [ -n "$payto" ] && break
  kill -0 $seller_pid 2>/dev/null || { echo "✗ the demo seller did not start" | tee -a "$out"; exit 1; }
  sleep 1
done
[ "$payto" = "$seller" ] || { echo "✗ the server on port 4402 is not the demo seller for $seller" | tee -a "$out"; exit 1; }
echo "\$ just demo-agent agent-1 3" | tee -a "$out"
# The key goes into the agent's environment by shell assignment, never into
# any program's arguments, where other processes could read it.
(
  unset OWNER_MNEMONIC PROTOCOL_MNEMONIC SELLER_MNEMONIC
  AGENT_MNEMONIC=$(node -e 'const k = JSON.parse(require("fs").readFileSync(".agent-keys.json", "utf8"))[process.argv[1]]; if (!k) process.exit(1); process.stdout.write(k)' agent-1)
  export AGENT_MNEMONIC SELLER_ADDRESS="$seller"
  exec npx tsx src/demo/agent.ts agent-1 3 http://127.0.0.1:4402/quote
) 2>&1 | tee -a "$out"

# The rules refusing: over the budget left.
cli try agent-1 100
expect "Refused by the on-chain rules"

# Above the co-sign amount the refill waits for the owner, who checks and signs it.
cli refill agent-1 21
id=$(grep -o 'just cosign [0-9a-f]\{64\}' "$last" | cut -d' ' -f3)
[ -n "$id" ] || { echo "✗ no co-sign request queued" | tee -a "$out"; exit 1; }
cli pending
cli cosign "$id"

# The expired key: wait past agent-2's expiry, then a spend is refused.
echo "\$ (waiting for agent-2's key to expire)" | tee -a "$out"
sleep 300
cli try agent-2 1 expired
expect "Refused by the on-chain rules"

# The owner lowers agent-1's limits; the trail keeps the earlier rows.
cli vault-limits agent-1 30 10 14

# Freeze stops every agent; unfreeze resumes them.
cli freeze
cli try agent-1 1
expect "Refused by the on-chain rules"
cli unfreeze

# The owner closes agent-2 and takes its funds back.
cli close agent-2
cli status
cli trail agent-1
cli trail agent-2
cli wallets
echo "✓ demo path complete" | tee -a "$out"
