# Ephemeral Yaci devnet lifecycle for `just test`.
#
# Starts a throwaway devnet, waits until its Blockfrost-compatible API is
# serving, runs the integration test against it, then ALWAYS tears it down —
# the whole round-trip from a single `just test`, with no `just dev` first.
#
# Degrades gracefully when yaci-devkit is not installed, so CI without it (and
# the per-tool build/test smoke gate) stays green: the integration test then
# runs with no devnet and skips itself.
#
# Set CARDANO_INIT_REQUIRE_DEVNET=1 to turn every graceful skip into a hard
# failure. The end-to-end CI smoke test uses this so a green run proves the
# devnet actually came up and the seam ran — never a vacuous skip.
#
# DEVNET_READY_TIMEOUT sets how many seconds to wait for the devnet to become
# ready (default 150). The project's CI workflow (.github/workflows/ci.yml)
# sets both variables.
#
# Invoked via `sh scripts/devnet-test.sh` (no exec bit; see the interface
# contract). Yaci DevKit supports Linux x64 and macOS arm64 (not Windows).
set -eu

LOG=".yaci-devnet.log"

if ! command -v yaci-devkit >/dev/null 2>&1; then
  if [ -n "${CARDANO_INIT_REQUIRE_DEVNET:-}" ]; then
    echo "✗ yaci-devkit is not installed, but CARDANO_INIT_REQUIRE_DEVNET is set."
    echo "  Install it: npm install -g @bloxbean/yaci-devkit"
    exit 1
  fi
  echo "• yaci-devkit not installed — running the test without a devnet (it will skip)."
  echo "  Install it for the full integration test:"
  echo "  npm install -g @bloxbean/yaci-devkit"
  # An empty INDEXER_URL makes the smoke test skip, rather than reach a devnet
  # named in the environment or ../.env that this script never checked.
  INDEXER_URL= exec node integration.test.mjs
fi

# The first `yaci-devkit up` on a machine also downloads the node, Ogmios and
# Yaci Store (about 1 GB unpacked) before anything listens, so a fresh CI
# runner sets a longer wait. scripts/devnet-clients.sh, which waits, reads
# the same variable.
READY_TIMEOUT="${DEVNET_READY_TIMEOUT:-150}"
case "$READY_TIMEOUT" in
  ''|*[!0-9]*) echo "✗ DEVNET_READY_TIMEOUT must be a whole number of seconds."; exit 1 ;;
esac

. scripts/proc-start.sh
LAUNCH_ID=""
REGISTERED=""
CLIENTS_PID=""
CLIENTS_STARTED=""

# Stop the whole devnet: the wrapper, yaci-cli and every component
# (cardano-node, submit-api, ogmios, yaci-store), by this launch's process
# group, the way `just clean` stops the launch `just dev` made
# (scripts/devnet-stop.sh).
# The npm CLI has no `down` command, and killing just the `yaci-devkit` wrapper
# orphans the `yaci-cli` it spawned, which keeps running (and restarts the node
# it supervises). Upstream: https://github.com/bloxbean/yaci-devkit/issues/220
# A launch that has not registered yet is cancelled through its .cancel file,
# which it checks before it starts anything, never by a process number.
stop_devnet() {
  [ -n "$LAUNCH_ID" ] || return 0
  rec=".devnet-launches/$LAUNCH_ID"
  if [ ! -d .devnet-launches ] || [ ! -r .devnet-launches ] || [ ! -x .devnet-launches ]; then
    echo "✗ Cannot read .devnet-launches; could not confirm the devnet launch stopped."
    return 1
  fi
  # Once registered, a missing record means another caller (`just clean`, or
  # a new `just dev`) already stopped this launch; waiting for it to register
  # or refuse would only wait for a start that is over.
  # Only a lookup that finds no such file is a removed record, not one that
  # fails for lack of access (scripts/proc-start.sh).
  if [ -n "$REGISTERED" ] && absent "$rec"; then
    echo "The devnet launch was already stopped and its record removed."
    return 0
  fi
  : > "$rec.cancel"
  # A registered launch is stopped through its record, never waited for
  # again: the stopper treats a record another caller removed meanwhile as
  # stopped. The .cancel file stays when the stop fails, for a launch still
  # before its own check.
  if [ -n "$REGISTERED" ]; then
    r=0
    sh scripts/devnet-stop.sh "$LAUNCH_ID" || r=$?
    [ "$r" -ne 0 ] || rm -f "$rec.cancel" "$rec.refused"
    return "$r"
  fi
  waited=0
  while [ ! -e "$rec" ] && [ ! -e "$rec.refused" ] && [ "$waited" -lt 10 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if [ -e "$rec" ]; then
    r=0
    sh scripts/devnet-stop.sh "$LAUNCH_ID" || r=$?
    # Keep $rec.cancel unless stopped: a launch paused before its own check
    # still refuses.
    [ "$r" -ne 0 ] || rm -f "$rec.cancel" "$rec.refused"
    return "$r"
  fi
  if [ -e "$rec.refused" ]; then
    rm -f "$rec.cancel" "$rec.refused"
    return 0
  fi
  # Keep $rec.cancel, so a launch that is only slow still refuses.
  echo "✗ The devnet launch neither registered nor refused within 10s; could not confirm it stopped."
  return 1
}

# The exit status: the script's own, or the signal's 128+n (a trap's `$?` is
# the interrupted command's, so Ctrl-C would otherwise exit 0).
teardown() {
  status=${1:-$?}
  trap - EXIT INT TERM # run once, even when a signal's exit re-fires EXIT
  # Interrupted while the clients run (see below): stop them too, as a
  # Ctrl-C would if they shared this script's process group. The target is
  # this script's own child, CLIENTS_PID, signalled as a group only while it
  # leads one: with the start this script read when it started it, or, if
  # that read failed, while it is still this script's child, which it stays
  # until this script reaps it. The clients look for devnet-clients-cancel in
  # the launch's folder once they lead their group, before starting
  # anything, so clients interrupted before they lead it stop by themselves.
  [ -z "$REGISTERED" ] || (: > ".devnet-home/$LAUNCH_ID/devnet-clients-cancel") 2>/dev/null || true
  if [ -n "$CLIENTS_PID" ]; then
    if [ -n "$CLIENTS_STARTED" ]; then
      ids="$(group_start "$CLIENTS_PID")"
      want="$CLIENTS_PID $CLIENTS_STARTED"
    else
      ids="$(ps -o ppid=,pgid= -p "$CLIENTS_PID" 2>/dev/null)" || ids=""
      ids="$(echo $ids)"
      want="$$ $CLIENTS_PID"
    fi
    [ "$ids" != "$want" ] || kill -TERM "-$CLIENTS_PID" 2>/dev/null || true
  fi
  # The log is this launch's only once it started; before that it is a
  # previous run's.
  if [ "$status" -ne 0 ] && [ -n "$LAUNCH_ID" ]; then
    echo "Recent devnet log:"
    # Drop any line naming key material: the devkit can print the keys of
    # the wallets it generates, and this output ends up in CI logs.
    tail -n 80 "$LOG" 2>/dev/null | grep -v -i -E 'skey|signing ?key|payment key|staking key|_sk1|private|mnemonic|xprv|cborhex' || true
  fi
  echo "Tearing down the ephemeral devnet ..."
  if ! stop_devnet; then
    [ "$status" -ne 0 ] || status=1
  fi
  exit "$status"
}
trap teardown EXIT
trap 'teardown 130' INT
trap 'teardown 143' TERM

if ! command -v lsof >/dev/null 2>&1; then
  echo "✗ lsof is not installed; it checks that only this test's devnet serves ports 8080 and 10000."
  echo "  Install it (Debian/Ubuntu: sudo apt-get install lsof; macOS has it)."
  exit 1
fi

# Never test against a devnet this test did not start: nothing may listen on
# the devnet's API or admin port before the launch (checked without HTTP).
if ! node scripts/devnet-owner.mjs --free; then
  echo "✗ Could not confirm the devnet's ports (8080 and 10000) are free (reason above); not starting a devnet."
  exit 1
fi

echo "Starting ephemeral Yaci devnet (logs: $LOG) ..."
# Start the devnet as a recorded launch leading its own process group
# (scripts/devnet-launch.sh), so teardown, or a later `just clean` if this
# script is killed outright, stops this devnet and checks it before every
# signal (see scripts/devnet-stop.sh). `setsid` gives it the
# group on Linux; job control does elsewhere (macOS). Without one,
# devnet-launch.sh refuses to start, and this fails before probing anything.
LAUNCH_ID="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
[ "${#LAUNCH_ID}" -eq 32 ] || { LAUNCH_ID=""; echo "✗ Could not make a launch id."; exit 1; }
mkdir -p .devnet-launches
if command -v setsid >/dev/null 2>&1; then
  nohup setsid sh scripts/devnet-launch.sh "$LAUNCH_ID" >"$LOG" 2>&1 &
else
  set -m 2>/dev/null
  nohup sh scripts/devnet-launch.sh "$LAUNCH_ID" >"$LOG" 2>&1 &
  set +m
fi

# The launch records itself, under the id this test chose, before it starts
# anything, or leaves a .refused file. Wait for either.
waited=0
until [ -e ".devnet-launches/$LAUNCH_ID" ]; do
  [ ! -e ".devnet-launches/$LAUNCH_ID.refused" ] || { echo "✗ The devnet launch refused to start."; exit 1; }
  [ "$waited" -lt 30 ] || { echo "✗ The devnet launch did not register within 30s."; exit 1; }
  sleep 1
  waited=$((waited + 1))
done
LAUNCH_PGID="$(sed -n 1p ".devnet-launches/$LAUNCH_ID")" || LAUNCH_PGID=""
LAUNCH_STARTED="$(sed -n 2p ".devnet-launches/$LAUNCH_ID")" || LAUNCH_STARTED=""
REGISTERED=1
case "$LAUNCH_PGID" in
  '' | 0* | *[!0-9]*) echo "✗ Cannot read the devnet launch's record."; exit 1 ;;
esac
[ -n "$LAUNCH_STARTED" ] || { echo "✗ Cannot read the devnet launch's record."; exit 1; }

# The proxy, the readiness probe, the smoke test and the suites run in
# scripts/devnet-clients.sh, as this script's child leading a process group of
# its own (setsid on Linux, job control elsewhere, as for the launch), so the
# group the proxy follows holds this test's clients and nothing of the
# caller's. A child that does not lead its own group, or is not this script's
# child, refuses to run.
#
# An interrupt while this starts the child and reads its identity is held
# until both are known, so teardown never runs knowing only part of it. The
# start counts only if the process still has this script as its parent
# after the start was read: it stops being this script's child only when
# this script reaps it, and no other process takes its number as this
# script's child meanwhile, so the start read was the child's. Once the
# child has been waited for, its number is forgotten and teardown signals
# nothing.
pending=""
trap 'pending=130' INT
trap 'pending=143' TERM
if command -v setsid >/dev/null 2>&1; then
  setsid sh scripts/devnet-clients.sh "$LAUNCH_ID" "$LAUNCH_PGID" "$LAUNCH_STARTED" "$$" &
else
  set -m 2>/dev/null
  sh scripts/devnet-clients.sh "$LAUNCH_ID" "$LAUNCH_PGID" "$LAUNCH_STARTED" "$$" &
  set +m
fi
CLIENTS_PID=$!
CLIENTS_STARTED="$(s="$(start_of "$CLIENTS_PID")" &&
  [ "$(ps -o ppid= -p "$CLIENTS_PID" 2>/dev/null | tr -d ' ')" = "$$" ] && printf '%s\n' "$s")" ||
  CLIENTS_STARTED=""
trap 'teardown 130' INT
trap 'teardown 143' TERM
[ -z "$pending" ] || teardown "$pending"
r=0
wait "$CLIENTS_PID" || r=$?
CLIENTS_PID=""
exit "$r"
