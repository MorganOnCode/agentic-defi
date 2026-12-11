# Stop the devnet this checkout started, for `just clean`.
#
# Every devnet on a machine shares ~/.yaci-cli: its PID file names whichever
# devnet started last, and every component's command line names that folder.
# Neither says which checkout a devnet belongs to, so stopping by them can stop
# another checkout's devnet. A yaci-cli started by this component's `dev` or
# `test` runs with this devnet/ folder as its working directory (it writes
# logs/ and yaci-cli.history there), so that is what this matches.
#
# Invoked via `sh scripts/devnet-stop.sh` from devnet/ (no exec bit; see the
# interface contract). A no-op when no devnet of this checkout is running.
set -eu

HERE="$(pwd -P)"
YACI_PIDFILE="$HOME/.yaci-cli/yaci-cli.pid"

# A process's working directory: /proc on Linux, lsof on macOS.
cwd_of() {
  if [ -d "/proc/$1" ]; then
    readlink "/proc/$1/cwd" 2>/dev/null || true
  else
    lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'
  fi
}

# The process tree under a PID, as it is right now.
process_tree() {
  ps -A -o pid= -o ppid= | awk -v root="$1" '
    { parent[$1] = $2 }
    END {
      keep[root] = 1
      do { n = 0; for (p in parent) if (!(p in keep) && (parent[p] in keep)) { keep[p] = 1; n++ } } while (n)
      for (p in keep) print p
    }'
}

any_alive() {
  for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done
  return 1
}

ours=""
for pid in $(pgrep -x yaci-cli 2>/dev/null || true); do
  if [ "$(cwd_of "$pid")" = "$HERE" ]; then ours="$ours $pid"; fi
done
[ -n "$ours" ] || exit 0

# Collect each tree before signalling: a component whose yaci-cli exits first
# is re-parented and could no longer be found.
set --
for pid in $ours; do
  # shellcheck disable=SC2046 # one PID per word
  set -- "$@" $(process_tree "$pid")
done
echo "Stopping this checkout's devnet (yaci-cli$ours) ..."
kill -TERM "$@" 2>/dev/null || true
waited=0
while any_alive "$@" && [ "$waited" -lt 15 ]; do
  sleep 1
  waited=$((waited + 1))
done
kill -KILL "$@" 2>/dev/null || true

# The wrapper removes its PID file only when yaci-cli exits cleanly, and a
# later `yaci-devkit` run kills whatever PID that file names. Remove it only
# when it names a yaci-cli stopped here; otherwise it is another devnet's.
if [ -f "$YACI_PIDFILE" ]; then
  named="$(cat "$YACI_PIDFILE")"
  for pid in $ours; do
    if [ "$named" = "$pid" ]; then rm -f "$YACI_PIDFILE"; fi
  done
fi
