# Start a devnet as a recorded launch of this checkout:
#
#   sh scripts/devnet-launch.sh --publish   `just dev`: also writes ../.env
#   sh scripts/devnet-launch.sh             `just test` (scripts/devnet-test.sh),
#                                           with DEVNET_LAUNCH_ID set
#
# Run from devnet/ (no exec bit; see the interface contract) as the leader of
# a process group of its own: devnet/Justfile and devnet-test.sh start it with
# job control or setsid. It records itself as .devnet-launches/ID, a name no
# other launch uses, holding its process group and its start time, then
# becomes the yaci-devkit wrapper, so the wrapper, yaci-cli and every
# component share the group and scripts/devnet-stop.sh stops this launch and
# nothing else. The record is written by the leader itself, so it never exists
# without its launch. If it does not start, it leaves ID.refused instead; a
# caller cancels it before it starts by creating ID.cancel.
set -eu

id="${DEVNET_LAUNCH_ID:-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')}"
case "$id" in
  *[!0-9a-f]* | '') echo "✗ Could not make a launch id; not starting the devnet."; exit 1 ;;
esac
mkdir -p .devnet-launches
rec=".devnet-launches/$id"
refuse() {
  : > "$rec.refused"
  echo "✗ $1"
  exit 1
}

[ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ] ||
  refuse "Not in a process group of its own, so 'just clean' could not stop this devnet; not starting it."
[ ! -e "$rec.cancel" ] || refuse "Cancelled before it started."
# One fixed time format, which devnet-stop.sh reads back the same way.
started="$(LC_ALL=C TZ=UTC ps -o lstart= -p $$)" || started=""
[ -n "$started" ] || refuse "Could not read this launch's start time; not starting the devnet."
printf '%s\n%s\n' "$$" "$started" > "$rec.tmp"
mv "$rec.tmp" "$rec"
if [ "${1:-}" = --publish ]; then
  node scripts/set-env.mjs
  echo "Starting Yaci DevKit devnet (Ctrl-C to stop) ..."
fi
# shellcheck disable=SC2086 # empty, or two words
exec yaci-devkit up --enable-yaci-store ${YACI_NODE_PORT:+--port $YACI_NODE_PORT}
