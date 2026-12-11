# The persistent devnet for `just dev`. Marks this launch with a random token
# in DEVNET_LAUNCH, then records it as .devnet-launches/TOKEN. The yaci-devkit
# wrapper, yaci-cli and every component it starts inherit the token, so
# `just clean` (scripts/devnet-stop.sh) stops this launch and nothing else.
#
# Run from devnet/ (no exec bit; see the interface contract).
set -eu

# Re-run this script with the token in its environment first, so a process
# carrying the token exists before the record does: a clean that finds the
# record then always finds this launch, from here until the devnet exits.
if [ "${1:-}" != --marked ]; then
  token="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  [ "${#token}" -eq 32 ] || { echo "✗ Could not make a launch token; not starting the devnet."; exit 1; }
  export DEVNET_LAUNCH="$token"
  exec sh "$0" --marked
fi

mkdir -p .devnet-launches
: > ".devnet-launches/$DEVNET_LAUNCH"
node scripts/set-env.mjs
echo "Starting Yaci DevKit devnet (Ctrl-C to stop) ..."
# shellcheck disable=SC2086 # empty, or two words
exec yaci-devkit up --enable-yaci-store ${YACI_NODE_PORT:+--port $YACI_NODE_PORT}
