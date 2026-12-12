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
# other launch uses, holding its process group and its start
# (scripts/proc-start.sh), then
# runs the yaci-devkit wrapper and stays the group's leader until the rest of
# it has exited, so the wrapper, yaci-cli and every component share the
# group and scripts/devnet-stop.sh stops this launch,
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
lock=.devnet-launches/start.lock
locked=""
release() { [ -z "$locked" ] || exec 9>&-; locked=""; }
refuse() {
  release
  : > "$rec.refused"
  echo "✗ $1"
  exit 1
}

[ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ] ||
  refuse "Not in a process group of its own, so 'just clean' could not stop this devnet; not starting it."
. scripts/proc-start.sh
started="$(start_of $$)"
[ -n "$started" ] || refuse "Could not read this launch's start time; not starting the devnet."

# A new `just dev` replaces this checkout's running devnet, as the wrapper's
# own restart did when every launch shared one PID file; devnet-stop.sh
# stops it through its record, checking it is that launch first. This launch
# is not recorded yet, so it is not among them.
# Starts queue: each holds an exclusive lock on .devnet-launches/start.lock
# from before that stop until its own record is published, so a second start
# waits for the first to register, then replaces it in turn. The lock is
# flock(2)'s, taken by perl on this shell's descriptor 9 (sh has no flock and
# macOS no flock command): it belongs to the open file, so it stays held
# after perl exits, until this shell closes 9 or exits, a crash or Ctrl-C
# included, and the file itself is never removed.
if [ "${1:-}" = --publish ]; then
  command -v perl >/dev/null 2>&1 ||
    refuse "perl is not installed; it lets two starts of this checkout's devnet take turns. Not starting the devnet."
  # Tried in a subshell first: a failed redirection of exec would end this
  # shell before it could refuse.
  (: >> "$lock") 2>/dev/null || refuse "Could not open $lock; not starting the devnet."
  exec 9>> "$lock"
  locked=1
  # 0 once held; 2 on an error, which is not waiting.
  perl -e 'use Fcntl qw(:flock);
    open(my $fh, ">>&=", 9) or exit 2;
    exit 0 if flock($fh, LOCK_EX | LOCK_NB);
    exit 2 unless $!{EWOULDBLOCK};
    $| = 1;
    print "Waiting for another start of this devnet to finish ...\n";
    exit(flock($fh, LOCK_EX) ? 0 : 2);' ||
    refuse "Could not lock $lock; not starting the devnet."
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
printf '%s\n%s\n' "$$" "$started" > "$rec.$$.tmp" ||
  { rm -f "$rec.$$.tmp"; unmake "Could not write $rec.$$.tmp; not starting the devnet."; }
# ln, unlike mv, fails when the name is taken: one record per id.
if ! ln "$rec.$$.tmp" "$rec" 2>/dev/null; then
  rm -f "$rec.$$.tmp"
  rm -rf "$own_home"
  release
  echo "✗ Launch id $id is already in use; not starting the devnet."
  exit 1
fi
rm -f "$rec.$$.tmp"
release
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
# This shell stays the group's leader until every other process in the group
# has exited. devnet-stop.sh confirms the group through its live leader; a
# component started after the stopper's last look, left behind once the
# leader had gone, would sit in a group it can no longer confirm, and it
# refuses to signal that. HUP (the terminal running `just dev` closing), INT
# and TERM are caught, not ignored, so the wrapper still gets them; when it
# ends, this shell ends what it left: TERM, then KILL for the whole group
# (this shell included) if anything is left after 10s.
trap : HUP INT TERM
r=0
# shellcheck disable=SC2086 # empty, or two words
yaci-devkit up --enable-yaci-store ${YACI_NODE_PORT:+--port $YACI_NODE_PORT} || r=$?
kill -TERM 0 2>/dev/null || true
# Another member: not this shell, and not a child of it (the subshell a
# command substitution may leave for pgrep).
others() {
  for p in $(pgrep -g $$); do
    [ "$p" != $$ ] || continue
    pp="$(ps -o ppid= -p "$p" | tr -d ' ')"
    [ -z "$pp" ] || [ "$pp" = $$ ] || return 0
  done
  return 1
}
waited=0
while others; do
  [ "$waited" -lt 10 ] || kill -KILL 0
  sleep 1
  waited=$((waited + 1))
done
exit "$r"
