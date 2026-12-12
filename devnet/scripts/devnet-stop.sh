# Stop devnet launches this checkout recorded, checking each before every signal.
#
#   sh scripts/devnet-stop.sh       every launch in .devnet-launches/
#                                   (for `just clean`)
#   sh scripts/devnet-stop.sh ID    one launch (devnet-test.sh's own)
#
# Run from devnet/ (no exec bit; see the interface contract). A launch
# (devnet-launch.sh) leads a process group of its own and records it as
# .devnet-launches/ID, a name no other launch uses, holding the group and its
# leader's start (scripts/proc-start.sh); the yaci-devkit wrapper, yaci-cli and every component
# stay in that group. This reads no process environments. Before every signal
# it checks that the group is still the recorded launch: its leader alive with
# the recorded start time or, once that leader has exited during this
# shutdown, a member it saw while the leader was confirmed still alive with
# the same start time (the kernel does not hand out a group's number again
# while any member lives). It stops signalling as soon as the number belongs
# to another process or cannot be checked. The check and the signal are two
# steps this portable script does not join: shell and Node signal a group by
# its number, and only Linux pidfds (with PIDFD_SIGNAL_PROCESS_GROUP since
# Linux 6.9) can bind a group signal to the leader that was checked. So a
# group that empties and whose number is handed to a new group in between
# would get the signal; that rare case is accepted rather than refusing to
# stop where the two cannot be joined.
# A record is removed only when its
# group is empty or its number provably belongs to another process; otherwise
# it keeps the record and fails, so `just clean` stops before clearing ../.env
# and can run again. With a record it removes the launch's own wrapper home,
# devnet/.devnet-home/ID, which holds the wrapper's PID file; it never reads
# that file.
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

# kill -0 is a shell builtin, so unlike ps it cannot fail to run: it fails
# only when there is no such process of this user. A leader that has exited
# but is not yet reaped still answers, and still holds the group's number.
alive() { kill -0 "$1" 2>/dev/null; }

# start_of and group_start: a process's start as devnet-launch.sh records it;
# absent: a record confirmed removed, not merely one that cannot be read.
. scripts/proc-start.sh

# Members of the current launch seen while its group was confirmed, one
# "PID|start time" per line.
known=""

# Remember the members of group $1, whose process $2 started at $3 was just
# confirmed as part of the launch. The snapshot counts only if $2 is still in
# the group with that start time once it is taken: while $2 lives, the group's
# number cannot pass to another group, so every member read meanwhile is the
# launch's.
remember() {
  left="$(members "$1")" || return 1
  staged=""
  for p in $left; do
    gs="$(group_start "$p")"
    [ "${gs%% *}" = "$1" ] || continue # exited or left the group meanwhile
    staged="$staged
$p|${gs#* }"
  done
  [ "$(group_start "$2")" = "$1 $3" ] || return 1
  known="$known$staged"
}

# Is group $1 empty now? Fails when it cannot be listed.
ended() {
  left="$(members "$1")" || return 1
  [ -z "$left" ]
}

# Is group $1, whose leader started at $2, still the recorded launch?
# 0 yes, 1 its number now leads another process, 2 cannot tell, 4 empty.
# A launch shutting down loses processes between any two reads, so a check
# its anchor did not survive looks again, and a group that has emptied
# meanwhile counts as stopped (4), never as "cannot tell".
identity() {
  for _ in 1 2 3; do
    if ! alive "$1"; then
      left="$(members "$1")" || return 2
      [ -n "$left" ] || return 4
      for p in $left; do
        gs="$(group_start "$p")"
        if [ "${gs%% *}" = "$1" ] && printf '%s\n' "$known" | grep -q -x -F "$p|${gs#* }"; then
          if remember "$1" "$p" "${gs#* }"; then return 0; fi
          continue 2 # that member exited during the snapshot: look again
        fi
      done
      ended "$1" && return 4
      return 2
    fi
    s="$(start_of "$1")"
    if [ -n "$s" ]; then
      [ "$s" = "$2" ] || return 1
      if remember "$1" "$1" "$2"; then return 0; fi
      # The leader exited during the snapshot: look again.
    fi
    # Or it exited between the two reads: look again.
  done
  ended "$1" && return 4
  return 2
}

# Send $1 to group $2 (leader started at $3), or only to its yaci-cli when $4
# is set, if it is still the recorded launch. Returns as identity does.
signal_group() {
  r=0
  identity "$2" "$3" || r=$?
  [ "$r" -eq 0 ] || return "$r"
  if [ -n "${4:-}" ]; then
    s=0
    pkill "-$1" -g "$2" -x yaci-cli || s=$?
    [ "$s" -le 1 ] || return 2
  else
    kill "-$1" "-$2" 2>/dev/null || true
  fi
}

# Wait up to $3 seconds for group $1 (leader started at $2) to empty.
# 0 empty, 3 still running at the deadline, or what identity or members
# returned (1 changed, 2 cannot tell). yaci-cli goes first: the wrapper
# removes its PID file once it sees yaci-cli close, which it cannot do if
# signalled itself, and the launch's leader then ends what is left. Should the
# leader exit first, the rest is signalled here.
wait_empty() {
  waited=0
  while :; do
    left="$(members "$1")" || return 2
    [ -n "$left" ] || return 0
    [ "$waited" -lt "$3" ] || return 3
    sleep 1
    waited=$((waited + 1))
    r=0
    if alive "$1"; then identity "$1" "$2" || r=$?; else signal_group TERM "$1" "$2" || r=$?; fi
    case "$r" in 0 | 4) ;; *) return "$r" ;; esac
  done
}

# 0 stopped, 1 its number changed hands, 2 cannot tell, 3 will not stop.
stop_group() {
  echo "Stopping a devnet this checkout started (process group $1) ..."
  for step in "TERM yaci-cli 15" "KILL yaci-cli 5" "KILL group 5"; do
    set -- "$1" "$2" $step
    r=0
    if [ "$4" = yaci-cli ]; then signal_group "$3" "$1" "$2" yaci-cli || r=$?; else signal_group "$3" "$1" "$2" || r=$?; fi
    case "$r" in 0) ;; 4) return 0 ;; *) return "$r" ;; esac
    r=0
    wait_empty "$1" "$2" "$5" || r=$?
    [ "$r" -eq 3 ] || return "$r"
  done
  return 3
}

if [ -e "$DIR" ] && { [ ! -d "$DIR" ] || [ ! -r "$DIR" ] || [ ! -x "$DIR" ]; }; then
  echo "✗ Cannot read $DIR; kept every devnet record."
  exit 1
fi
if [ "$#" -gt 0 ]; then
  set -- "$1"
elif [ -d "$DIR" ]; then
  names="$(ls "$DIR")" || { echo "✗ Cannot read $DIR; kept every devnet record."; exit 1; }
  # shellcheck disable=SC2086 # one record per word
  set -- $names
else
  set --
fi
# The launch has ended: forget its wrapper home, then its record, so a home
# that cannot be removed keeps the record and the next clean tries again.
# The home also holds the request proxy's FIFO and state file of a test of
# this launch (scripts/devnet-clients.sh). A proxy still running keeps its
# FIFO open, so removing them ends no reservation; without the state file,
# which it cannot write again once the home is gone, any later ownership
# check fails, as it should once the launch has ended.
retire() {
  if rm -rf ".devnet-home/$id"; then
    rm -f "$rec"
  else
    echo "✗ Could not remove .devnet-home/$id; kept its record so the next 'just clean' tries again."
    status=1
  fi
}
for id in "$@"; do
  # Records only: not ID.tmp, ID.cancel or ID.refused.
  case "$id" in *[!0-9a-f]* | '') continue ;; esac
  rec="$DIR/$id"
  # Gone since it was listed: another clean, or the launch's own teardown,
  # removed it.
  if absent "$rec"; then continue; fi
  pgid="" started=""
  { IFS= read -r pgid && IFS= read -r started; } 2>/dev/null < "$rec" || true
  case "$pgid" in *[!0-9]* | '') pgid="" ;; esac
  if [ -z "$pgid" ] || [ -z "$started" ]; then
    # Removed between the two looks: retired by another caller.
    if absent "$rec"; then continue; fi
    echo "✗ Cannot read the devnet record $id; kept it."
    status=1
    continue
  fi
  known=""
  left="$(members "$pgid")" || { echo "✗ Cannot list process group $pgid; kept its record."; status=1; continue; }
  if [ -z "$left" ]; then
    retire # the launch has ended
    continue
  fi
  if ! alive "$pgid"; then
    if ended "$pgid"; then
      retire # its last processes exited meanwhile
      continue
    fi
    echo "✗ Process group $pgid has no leader left, so it cannot be confirmed as the devnet this checkout started; left it running and kept its record. See it with: pgrep -l -g $pgid"
    status=1
    continue
  fi
  r=0
  identity "$pgid" "$started" || r=$?
  case "$r" in 0) r=0; stop_group "$pgid" "$started" || r=$? ;; esac
  # Whatever the last check said, a group that is empty now has stopped.
  case "$r" in 1 | 2 | 3) if ended "$pgid"; then r=4; fi ;; esac
  case "$r" in
    0 | 4) retire ;;
    1)
      now="$(start_of "$pgid")"
      if [ -n "$now" ] && [ "$now" != "$started" ]; then
        retire # its number now leads another process: the launch has ended
      else
        echo "✗ Could not check process group $pgid; kept its record."
        status=1
      fi
      ;;
    2)
      echo "✗ Could not check process group $pgid; stopped signalling it and kept its record. Run 'just clean' again."
      status=1
      ;;
    *)
      echo "✗ Process group $pgid (a devnet this checkout started) is still running; kept its record. Run 'just clean' again."
      status=1
      ;;
  esac
done
exit "$status"
