# Start a devnet as a recorded launch of this checkout:
#
#   sh scripts/devnet-launch.sh --publish   `just dev`: also writes ../.env
#   sh scripts/devnet-launch.sh             `just test` (scripts/devnet-test.sh)
#
# Run from devnet/ (no exec bit; see the interface contract) as the leader of
# a process group of its own: devnet/Justfile and devnet-test.sh start it with
# job control or setsid. It records the group as .devnet-launches/PGID, holding
# this leader's start time, then becomes the yaci-devkit wrapper, so the
# wrapper, yaci-cli and every component share the group and
# scripts/devnet-stop.sh stops this launch and nothing else. The record is
# written by the leader itself, so it never exists without its launch.
set -eu

if [ "$(ps -o pgid= -p $$ | tr -d ' ')" != "$$" ]; then
  echo "✗ Not in a process group of its own, so 'just clean' could not stop this devnet; not starting it."
  exit 1
fi
mkdir -p .devnet-launches
# One fixed time format, which devnet-stop.sh reads back the same way.
LC_ALL=C TZ=UTC ps -o lstart= -p $$ > ".devnet-launches/$$.tmp"
[ -s ".devnet-launches/$$.tmp" ] || { rm -f ".devnet-launches/$$.tmp"; echo "✗ Could not read this launch's start time; not starting the devnet."; exit 1; }
mv ".devnet-launches/$$.tmp" ".devnet-launches/$$"
if [ "${1:-}" = --publish ]; then
  node scripts/set-env.mjs
  echo "Starting Yaci DevKit devnet (Ctrl-C to stop) ..."
fi
# shellcheck disable=SC2086 # empty, or two words
exec yaci-devkit up --enable-yaci-store ${YACI_NODE_PORT:+--port $YACI_NODE_PORT}
