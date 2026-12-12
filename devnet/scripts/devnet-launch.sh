# Start a devnet as a recorded launch of this checkout:
#
#   sh scripts/devnet-launch.sh --publish   `just dev`: a new launch id; also
#                                           writes ../.env
#   sh scripts/devnet-launch.sh ID          `just test` (scripts/devnet-test.sh),
#                                           under the id it generated
#
# Run from devnet/ (no exec bit; see the interface contract) as the leader of
# a process group of its own: devnet/Justfile and devnet-test.sh start it with
# job control or setsid. It records itself as .devnet-launches/ID, a name no
# other launch uses, holding its process group and its start time, then
# becomes the yaci-devkit wrapper, so the wrapper, yaci-cli and every
# component share the group and scripts/devnet-stop.sh stops this launch,
# checking it before every signal (see there for the one case that check
# cannot cover). The record is written by the leader itself, so it never exists
# without its launch. If it does not start, it leaves ID.refused instead; a
# caller cancels it by creating ID.cancel, which it checks after its record is
# in place, so a caller that finds no record finds the refusal instead.
set -eu

if [ "${1:-}" = --publish ]; then
  id="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
else
  id="${1:-}"
fi
case "$id" in
  *[!0-9a-f]* | '') echo "✗ No valid launch id; not starting the devnet."; exit 1 ;;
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

# A new `just dev` replaces this checkout's running devnet, as the wrapper's
# own restart did when every launch shared one PID file; devnet-stop.sh
# stops it through its record, checking it is that launch first. This launch
# is not recorded yet, so it is not among them.
if [ "${1:-}" = --publish ]; then
  sh scripts/devnet-stop.sh || refuse "Could not stop this checkout's running devnet; not starting another."
fi
# Each launch keeps its own yaci-devkit PID file. The npm wrapper writes it
# as $HOME/.yaci-cli/yaci-cli.pid, kills whatever process it names when it
# starts, and deletes it when its yaci-cli closes, so a file two launches
# share lets one launch's start or stop act on the other's devnet. The
# wrapper therefore runs with HOME set to devnet/.devnet-home/ID, which this
# launch creates before it publishes its record, so a record always names a
# home its own launch made; no other launch, in this checkout or another, uses
# it, devnet-stop.sh removes it with the record, and a file a crash leaves
# there is never read again. The user's
# ~/.yaci-cli/devkit.properties still applies through a link, and yaci-cli
# keeps its downloads and data in the real ~/.yaci-cli unless that file or
# YACI_CLI_HOME names another place.
real_home=$HOME
own_home="$(pwd)/.devnet-home/$id"
# Before the record is published, only the home is this launch's to undo.
unmake() {
  rm -rf "$own_home"
  refuse "$1"
}
# After it: removes the home first, so a record whose home is still there
# stays and the next clean retries.
gone() {
  rm -rf "$own_home" && rm -f "$rec"
  refuse "$1"
}
# mkdir without -p fails on a folder that is already there: a launch never
# adopts, or later removes, a home it did not make.
{ mkdir -p .devnet-home && mkdir "$own_home"; } ||
  refuse "Could not create $own_home, or it already exists; not starting the devnet."
mkdir "$own_home/.yaci-cli" || unmake "Could not create $own_home/.yaci-cli; not starting the devnet."
if [ -e "$real_home/.yaci-cli/devkit.properties" ]; then
  ln -s "$real_home/.yaci-cli/devkit.properties" "$own_home/.yaci-cli/devkit.properties" ||
    unmake "Could not link ~/.yaci-cli/devkit.properties into $own_home; not starting the devnet."
fi
# One fixed time format, which devnet-stop.sh reads back the same way.
started="$(LC_ALL=C TZ=UTC ps -o lstart= -p $$)" || started=""
[ -n "$started" ] || unmake "Could not read this launch's start time; not starting the devnet."
printf '%s\n%s\n' "$$" "$started" > "$rec.$$.tmp"
# ln, unlike mv, fails when the name is taken: one record per id.
if ! ln "$rec.$$.tmp" "$rec" 2>/dev/null; then
  rm -f "$rec.$$.tmp"
  rm -rf "$own_home"
  echo "✗ Launch id $id is already in use; not starting the devnet."
  exit 1
fi
rm -f "$rec.$$.tmp"
if [ -e "$rec.cancel" ]; then
  gone "Cancelled before it started."
fi
if [ -z "${YACI_CLI_HOME:-}" ] &&
  ! grep -Eq '^[[:space:]]*yaci\.cli\.home([[:space:]=:]|$)' "$real_home/.yaci-cli/devkit.properties" 2>/dev/null; then
  YACI_CLI_HOME="$real_home/.yaci-cli"
  export YACI_CLI_HOME
fi
if [ "${1:-}" = --publish ]; then
  node scripts/set-env.mjs
  echo "Starting Yaci DevKit devnet (Ctrl-C to stop) ..."
fi
# YACI_NODE_PORT moves the devnet node off its default port (3001) on a
# machine where something else already listens there.
export HOME="$own_home"
# shellcheck disable=SC2086 # empty, or two words
exec yaci-devkit up --enable-yaci-store ${YACI_NODE_PORT:+--port $YACI_NODE_PORT}
