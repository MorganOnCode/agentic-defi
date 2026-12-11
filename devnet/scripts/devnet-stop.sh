# Stop devnet launches this checkout recorded, and nothing else.
#
#   sh scripts/devnet-stop.sh         every launch in .devnet-launches/
#                                     (for `just clean`)
#   sh scripts/devnet-stop.sh TOKEN   one launch (devnet-test.sh's own)
#
# Run from devnet/ (no exec bit; see the interface contract). A launch
# (devnet-dev.sh, devnet-test.sh) is a process carrying a random token in
# DEVNET_LAUNCH that then writes .devnet-launches/TOKEN and becomes the
# yaci-devkit wrapper; yaci-cli and every component it starts inherit the
# token. Only this user's processes whose environment holds that exact entry
# are signalled, each one checked again just before its signal. Nothing else
# in any environment is kept or shown. A record is removed only once none of
# its processes is left; otherwise, or when processes cannot be listed, this
# keeps the record and fails, so clean can simply run again. The shared
# ~/.yaci-cli/yaci-cli.pid belongs to the npm wrapper, which removes it when
# its yaci-cli closes; this never touches it.
set -eu

DIR=.devnet-launches
ME="$(id -u)"

# The processes (this user's, or only PID $2) whose environment holds the
# entry DEVNET_LAUNCH=$1. Fails when the process list cannot be read, so a
# failed lookup is never taken for "none left".
launch_pids() {
  if [ -d /proc/self ]; then
    if [ -n "${2:-}" ]; then list="$2"; else list="$(ps -u "$ME" -o pid=)" || return 1; fi
    for pid in $list; do
      if grep -q -s -z -x -F "DEVNET_LAUNCH=$1" "/proc/$pid/environ"; then echo "$pid"; fi
    done
  else
    # macOS has no /proc: ps -E appends the environment to the command line,
    # so the environment is what follows the plain command line, compared as
    # whole space-separated entries.
    if [ -n "${2:-}" ]; then sel="-p $2"; else sel="-u $ME"; fi
    # shellcheck disable=SC2086 # two words
    args="$(ps $sel -ww -o pid= -o command=)" || return 1
    # shellcheck disable=SC2086 # two words
    full="$(ps $sel -E -ww -o pid= -o command=)" || return 1
    printf '%s\n#full\n%s\n' "$args" "$full" | LAUNCH="$1" awk '
      $0 == "#full" { full = 1; next }
      { pid = $1; line = $0; sub(/^ *[0-9]+ /, "", line) }
      !full { args[pid] = line; next }
      (pid in args) && index(line, args[pid]) == 1 &&
        index(" " substr(line, length(args[pid]) + 1) " ", " DEVNET_LAUNCH=" ENVIRON["LAUNCH"] " ") { print pid }'
  fi
}

name_of() {
  n="$(ps -o comm= -p "$1" 2>/dev/null)" || return 0
  echo "${n##*/}"
}

# Signal $1 to each process of launch $2 (only those named $3, if given),
# checking that each still carries the token just before its signal.
signal_launch() {
  pids="$(launch_pids "$2")" || return 1
  for pid in $pids; do
    if [ -n "${3:-}" ] && [ "$(name_of "$pid")" != "$3" ]; then continue; fi
    if [ -n "$(launch_pids "$2" "$pid")" ]; then kill "-$1" "$pid" 2>/dev/null || true; fi
  done
}

has_yaci_cli() {
  pids="$(launch_pids "$1")" || return 1
  for pid in $pids; do
    if [ "$(name_of "$pid")" = yaci-cli ]; then return 0; fi
  done
  return 1
}

# Wait up to $2 seconds for launch $1 to have no processes left; fails if some
# are left or they cannot be listed. yaci-cli goes first: the wrapper removes
# its PID file once it sees yaci-cli close, which it cannot do if it is
# signalled itself. Once no yaci-cli is left, the rest is signalled.
wait_gone() {
  waited=0
  while :; do
    left="$(launch_pids "$1")" || return 1
    [ -n "$left" ] || return 0
    [ "$waited" -lt "$2" ] || return 1
    sleep 1
    waited=$((waited + 1))
    has_yaci_cli "$1" || signal_launch TERM "$1" || return 1
  done
}

stop_launch() {
  left="$(launch_pids "$1")" || return 1
  [ -n "$left" ] || return 0
  echo "Stopping a devnet this checkout started ..."
  signal_launch TERM "$1" yaci-cli || return 1
  wait_gone "$1" 15 && return 0
  signal_launch KILL "$1" yaci-cli || return 1
  wait_gone "$1" 5 && return 0
  signal_launch KILL "$1" || return 1
  wait_gone "$1" 5
}

if [ "$#" -gt 0 ]; then
  set -- "$1"
else
  # shellcheck disable=SC2046 # one token per word
  set -- $(ls "$DIR" 2>/dev/null)
fi
status=0
for token in "$@"; do
  case "$token" in *[!0-9a-f]* | '') continue ;; esac
  if stop_launch "$token"; then
    rm -f "$DIR/$token"
  else
    echo "✗ A devnet this checkout started is still running, or its processes could not be listed; kept its record. Run 'just clean' again."
    status=1
  fi
done
exit "$status"
