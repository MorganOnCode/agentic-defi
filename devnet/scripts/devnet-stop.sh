# Stop devnet launches this checkout recorded, and nothing else.
#
#   sh scripts/devnet-stop.sh         every launch in .devnet-launches/
#                                     (for `just clean`)
#   sh scripts/devnet-stop.sh TOKEN   one launch (devnet-test.sh's own)
#
# Run from devnet/ (no exec bit; see the interface contract). A launch
# (devnet-dev.sh, devnet-test.sh) carries a random token in DEVNET_LAUNCH,
# which the yaci-devkit wrapper, yaci-cli and every component it starts
# inherit, and is recorded as .devnet-launches/TOKEN. Only processes carrying
# a recorded token are signalled, found afresh just before each signal, so
# another devnet, or a process reusing a number, is not matched. A record is
# removed only once none of its processes is left, so an interrupted clean can
# simply run again. The shared ~/.yaci-cli/yaci-cli.pid belongs to the npm
# wrapper, which removes it when its yaci-cli closes; this never touches it.
set -eu

DIR=.devnet-launches

# Processes whose environment holds DEVNET_LAUNCH=$1: /proc on Linux, ps -E on
# macOS (matched in awk, whose own command line does not hold the token).
launch_pids() {
  if [ -d /proc/self ]; then
    grep -l -s -z -x -F "DEVNET_LAUNCH=$1" /proc/[0-9]*/environ |
      sed 's|^/proc/\([0-9]*\)/environ$|\1|'
  else
    ps -A -E -ww -o pid= -o command= |
      LAUNCH="$1" awk 'index($0, " DEVNET_LAUNCH=" ENVIRON["LAUNCH"]) { print $1 }'
  fi
}

# Signal $1 to the processes of launch $2, or only those named $3.
signal_launch() {
  for pid in $(launch_pids "$2"); do
    if [ -z "${3:-}" ] || [ "$(ps -o comm= -p "$pid" 2>/dev/null)" = "$3" ]; then
      kill "-$1" "$pid" 2>/dev/null || true
    fi
  done
}

has_yaci_cli() {
  for pid in $(launch_pids "$1"); do
    [ "$(ps -o comm= -p "$pid" 2>/dev/null)" = yaci-cli ] && return 0
  done
  return 1
}

# Wait up to $2 seconds for launch $1 to have no processes left.
wait_gone() {
  waited=0
  while [ -n "$(launch_pids "$1")" ] && [ "$waited" -lt "$2" ]; do
    sleep 1
    waited=$((waited + 1))
    # yaci-cli first: the wrapper removes its PID file once it sees yaci-cli
    # close, which it cannot do if it is signalled itself. Then the rest.
    has_yaci_cli "$1" || signal_launch TERM "$1"
  done
}

if [ "$#" -gt 0 ]; then
  set -- "$1"
else
  # shellcheck disable=SC2046 # one token per word
  set -- $(ls "$DIR" 2>/dev/null)
fi
for token in "$@"; do
  case "$token" in *[!0-9a-f]* | '') continue ;; esac
  if [ -n "$(launch_pids "$token")" ]; then
    echo "Stopping a devnet this checkout started ..."
    signal_launch TERM "$token" yaci-cli
    wait_gone "$token" 15
    signal_launch KILL "$token" yaci-cli
    wait_gone "$token" 5
    signal_launch KILL "$token"
    wait_gone "$token" 5
  fi
  if [ -z "$(launch_pids "$token")" ]; then
    rm -f "$DIR/$token"
  else
    echo "! Part of a devnet this checkout started is still running; run 'just clean' again."
  fi
done
