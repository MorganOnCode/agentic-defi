# Stop one devnet launch: its whole process group.
#
#   sh scripts/devnet-stop.sh        the launch `just dev` recorded in
#                                    .devnet.pgid (for `just clean`)
#   sh scripts/devnet-stop.sh PGID   a launch the caller made (devnet-test.sh)
#
# Run from devnet/ (no exec bit; see the interface contract). Every launch
# leads its own process group (devnet-dev.sh, devnet-test.sh) and everything it
# starts stays in it, including a node yaci-cli restarts while shutting down.
# A group's number is not reused while any member lives, so signalling the
# group reaches this launch and nothing else: not another checkout's devnet,
# nor one started by hand in this folder. The shared ~/.yaci-cli/yaci-cli.pid
# belongs to the npm `yaci-devkit` wrapper, which removes it when its yaci-cli
# closes; this never reads or removes it.
set -eu

RECORD=.devnet.pgid

# A process's working directory: /proc on Linux, lsof on macOS.
cwd_of() {
  if [ -d "/proc/$1" ]; then
    readlink "/proc/$1/cwd" 2>/dev/null || true
  else
    lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'
  fi
}

if [ "$#" -gt 0 ]; then
  pgid="$1"
else
  pgid="$(cat "$RECORD" 2>/dev/null)" || exit 0
  rm -f "$RECORD"
  # A record left by a devnet that already exited can name a number since
  # reused by an unrelated group. A launch from here runs from this folder.
  here="$(pwd -P)"
  mine=""
  for pid in $(pgrep -g "$pgid" 2>/dev/null || true); do
    if [ "$(cwd_of "$pid")" = "$here" ]; then mine=1; fi
  done
  [ -n "$mine" ] || exit 0
fi
pgrep -g "$pgid" >/dev/null 2>&1 || exit 0

echo "Stopping the devnet (process group $pgid) ..."
# yaci-cli first: the wrapper, the group's leader, removes its PID file once
# it sees yaci-cli close, which it cannot do if it is signalled itself. Then
# whatever is left of the group; force it after 15s.
pkill -TERM -g "$pgid" -x yaci-cli 2>/dev/null || true
waited=0
while pgrep -g "$pgid" >/dev/null 2>&1 && [ "$waited" -lt 15 ]; do
  kill -0 "$pgid" 2>/dev/null || kill -TERM "-$pgid" 2>/dev/null || true
  sleep 1
  waited=$((waited + 1))
done
kill -KILL "-$pgid" 2>/dev/null || true
