# The persistent devnet for `just dev`. Marks this launch with a random token
# in DEVNET_LAUNCH and records it as .devnet-launches/TOKEN before anything
# starts. The yaci-devkit wrapper, yaci-cli and every component it starts
# inherit the token (yaci-cli passes its environment to its components), so
# `just clean` (scripts/devnet-stop.sh) stops this launch and nothing else.
#
# Run from devnet/ (no exec bit; see the interface contract).
set -eu

token="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
[ "${#token}" -eq 32 ] || { echo "✗ Could not make a launch token; not starting the devnet."; exit 1; }
mkdir -p .devnet-launches
: > ".devnet-launches/$token"
node scripts/set-env.mjs
echo "Starting Yaci DevKit devnet (Ctrl-C to stop) ..."
export DEVNET_LAUNCH="$token"
# shellcheck disable=SC2086 # empty, or two words
exec yaci-devkit up --enable-yaci-store ${YACI_NODE_PORT:+--port $YACI_NODE_PORT}
