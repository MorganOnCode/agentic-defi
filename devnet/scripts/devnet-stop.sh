# Stop devnet launches this checkout recorded, and nothing else.
#
#   sh scripts/devnet-stop.sh         every launch in .devnet-launches/
#                                     (for `just clean`)
#   sh scripts/devnet-stop.sh PGID    one launch (devnet-test.sh's own)
#
# Run from devnet/ (no exec bit; see the interface contract). A launch
# (devnet-launch.sh) leads a process group of its own and records it as
# .devnet-launches/PGID with its leader's start time; the yaci-devkit wrapper,
# yaci-cli and every component stay in that group. This signals only that
# group, and only after finding its leader alive with the recorded start time
# (so the number is still this launch's), or, once the leader has exited during
# this shutdown, while members remain: the kernel never hands out a group's
# number while any member lives. It reads no process environments. A record is
# removed only when its launch has no process left. When a group cannot be
# listed, or cannot be confirmed as the recorded launch, or will not stop, this
# leaves it alone, keeps the record and fails, so clean can run again. The
# shared ~/.yaci-cli/yaci-cli.pid belongs to the npm wrapper, which removes it
# when its yaci-cli closes; this never touches it.
set -eu

DIR=.devnet-launches
status=0

# ps must report this very process, or an empty answer below could not be
# told apart from "no such process".
if [ "$(ps -o pid= -p $$ | tr -d ' ')" != "$$" ]; then
  echo "✗ Cannot list processes; kept every devnet record. Run 'just clean' again."
  exit 1
fi

# Members of group $1, one per line, none if it is empty. Fails on an error
# (pgrep exits 1 for no match, 2 or 3 for an error).
members() {
  s=0
  out="$(pgrep -g "$1")" || s=$?
  [ "$s" -le 1 ] || return 1
  printf '%s' "$out"
}

# Signal $1 to group $2's yaci-cli (pkill exits 1 for no match).
signal_yaci_cli() {
  s=0
  pkill "-$1" -g "$2" -x yaci-cli || s=$?
  [ "$s" -le 1 ]
}

# Wait up to $3 seconds for group $1 (leader started at $2) to empty; fails
# if members remain or cannot be listed. yaci-cli goes first: the wrapper, the
# leader, removes its PID file once it sees yaci-cli close, which it cannot do
# if signalled itself. Once the leader has exited, the rest of the group is
# signalled.
wait_empty() {
  waited=0
  while :; do
    left="$(members "$1")" || return 1
    [ -n "$left" ] || return 0
    [ "$waited" -lt "$3" ] || return 1
    sleep 1
    waited=$((waited + 1))
    if [ "$(ps -o lstart= -p "$1")" != "$2" ]; then kill -TERM "-$1" 2>/dev/null || true; fi
  done
}

stop_group() { # pgid started
  echo "Stopping a devnet this checkout started (process group $1) ..."
  signal_yaci_cli TERM "$1" || return 1
  wait_empty "$1" "$2" 15 && return 0
  signal_yaci_cli KILL "$1" || return 1
  wait_empty "$1" "$2" 5 && return 0
  kill -KILL "-$1" 2>/dev/null || true
  wait_empty "$1" "$2" 5
}

if [ "$#" -gt 0 ]; then
  set -- "$1"
elif [ -d "$DIR" ]; then
  names="$(ls "$DIR")" || { echo "✗ Cannot read $DIR; kept every devnet record."; exit 1; }
  # shellcheck disable=SC2086 # one record per word
  set -- $names
else
  set --
fi
for pgid in "$@"; do
  case "$pgid" in *[!0-9]* | '') continue ;; esac
  [ -f "$DIR/$pgid" ] || continue
  started="$(cat "$DIR/$pgid")" || { echo "✗ Cannot read the record of process group $pgid; kept it."; status=1; continue; }
  left="$(members "$pgid")" || { echo "✗ Cannot list process group $pgid; kept its record."; status=1; continue; }
  if [ -z "$left" ]; then
    rm -f "$DIR/$pgid" # the launch has ended
  elif [ "$(ps -o lstart= -p "$pgid")" = "$started" ]; then
    if stop_group "$pgid" "$started"; then
      rm -f "$DIR/$pgid"
    else
      echo "✗ Process group $pgid (a devnet this checkout started) is still running, or could not be listed; kept its record. Run 'just clean' again."
      status=1
    fi
  elif [ -z "$(ps -o pid= -p "$pgid")" ]; then
    echo "✗ Process group $pgid has no leader left, so it cannot be confirmed as the devnet this checkout started; left it running and kept its record. See it with: pgrep -l -g $pgid"
    status=1
  else
    rm -f "$DIR/$pgid" # its number now belongs to another process: the launch has ended
  fi
done
exit "$status"
