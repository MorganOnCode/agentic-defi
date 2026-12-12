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

# 127.0.0.1, not localhost: scripts/devnet-owner.mjs checks who serves this
# exact address before anything is sent to it. Once the launch is recorded,
# every request goes through its proxy instead (see below).
API_URL="http://127.0.0.1:8080/api/v1/"
ADMIN_URL="http://127.0.0.1:10000"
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

. scripts/proc-start.sh
LAUNCH_ID=""
REGISTERED=""
PROXY_STATE=""
CLIENTS=""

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
  [ -z "$PROXY_STATE" ] || rm -f "$PROXY_STATE"
  [ -z "$CLIENTS" ] || rm -f "$CLIENTS"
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

# Every request of the readiness probe, the smoke test and the suites goes
# through devnet-owner.mjs --proxy, which forwards a connection only after
# naming this launch as the server of its upstream connection, so no request
# reaches another server, even briefly. This script holds the write end of
# the CLIENTS FIFO on descriptor 8, which every process it starts inherits;
# the proxy, and a keeper of its two ports, run while any process holding it,
# or any other process in this script's process group, remains (see remain in
# devnet-owner.mjs), even if the proxy stops forwarding or is killed, so the
# ports stay this test's while any client may still use them. The proxy
# itself does not hold it. Once both ports are reserved, it replaces
# PROXY_STATE whole with "forwarding API ADMIN", read here once.
PROXY_STATE=".devnet-launches/$LAUNCH_ID.proxy"
CLIENTS=".devnet-launches/$LAUNCH_ID.clients"
mkfifo "$CLIENTS" || { echo "✗ Could not create the devnet request proxy's FIFO."; exit 1; }
exec 8<> "$CLIENTS"
node scripts/devnet-owner.mjs --proxy "$LAUNCH_PGID" "$LAUNCH_STARTED" "$PROXY_STATE" "$CLIENTS" 8>&- &
PROXY_PID=$!
PROXY_STARTED="$(start_of "$PROXY_PID")"
[ -n "$PROXY_STARTED" ] || { echo "✗ The devnet request proxy did not start."; exit 1; }
waited=0
until [ -s "$PROXY_STATE" ]; do
  [ "$waited" -lt 100 ] || { echo "✗ The devnet request proxy did not start within 10s."; exit 1; }
  sleep 0.1
  waited=$((waited + 1))
done
read -r PROXY_SAYS PROXY_API PROXY_ADMIN < "$PROXY_STATE" || PROXY_SAYS=""
[ "$PROXY_SAYS" = forwarding ] && [ "$PROXY_API" != "$PROXY_ADMIN" ] ||
  { echo "✗ The devnet request proxy reported no valid ports."; exit 1; }
for port in "$PROXY_API" "$PROXY_ADMIN"; do
  case "$port" in
    '' | 0* | *[!0-9]*) echo "✗ The devnet request proxy reported no valid ports."; exit 1 ;;
  esac
  [ "${#port}" -le 5 ] && [ "$port" -le 65535 ] || { echo "✗ The devnet request proxy reported no valid ports."; exit 1; }
done
API_URL="http://127.0.0.1:$PROXY_API/api/v1/"
ADMIN_URL="http://127.0.0.1:$PROXY_ADMIN"

# The proxy still runs, listening on the ports above and forwarding to them
# in that order, and this launch, and only it, serves the devnet's ports on
# 127.0.0.1 (exit 0); 3 while it does not yet; 1 with the reason otherwise.
# A proxy that has exited, or a state file that does not read exactly as
# forwarding to these ports, fails it.
owner_check() { node scripts/devnet-owner.mjs "$LAUNCH_PGID" "$LAUNCH_STARTED" --via "$PROXY_STATE" "$PROXY_API" "$PROXY_ADMIN" "$PROXY_PID" "$PROXY_STARTED"; }

echo "Waiting for the devnet node, indexer and faucet (up to 150s) ..."
# Nothing is sent until scripts/devnet-owner.mjs finds this launch serving
# both ports; it is asked again before every request round. The URLs and
# owner_check's arguments are passed as data, not code.
node -e "
const { spawnSync } = require('node:child_process');
const [apiUrl, adminBase, ...ownerArgs] = process.argv.slice(1);
let waitingFor = 'no check yet';
const owned = () => {
  // Bounded by the readiness deadline: a check still running then fails it.
  const r = spawnSync('node', ['scripts/devnet-owner.mjs', ...ownerArgs], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: Math.max(1000, deadline - Date.now()),
    killSignal: 'SIGKILL',
  });
  if (r.error?.code === 'ETIMEDOUT') {
    console.error('timed out checking which processes serve the devnet ports (last ownership check: ' + waitingFor + ')');
    process.exit(1);
  }
  if (r.status === 0) return true;
  if (r.status === 3) {
    waitingFor = r.stdout.trim();
    return false;
  }
  process.exit(1); // devnet-owner.mjs printed why
};
const url = apiUrl + 'blocks/latest';
const adminUrl = adminBase + '/local-cluster/api/admin/devnet/tip';
const faucetUrl = adminBase + '/local-cluster/api/addresses/topup';
// An enterprise address with an all-zero key hash. Nobody can spend from it,
// so the probe's ADA never shows up in a test wallet.
const probeAddress = 'addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t';
// Read the digits as data: as JavaScript source, 0600 would be octal (384).
const deadline = Date.now() + Number('${READY_TIMEOUT}') * 1000;
let firstHeight;
let chainReady = false;
let lastFaucet = 'no response';
const probe = async () => {
  try {
    // Ownership is checked before each request: once before the two reads,
    // and again right before the top-up, since the reads take time.
    if (!chainReady && owned()) {
      const [res, admin] = await Promise.all([
        fetch(url, { signal: AbortSignal.timeout(5000) }),
        fetch(adminUrl, { signal: AbortSignal.timeout(5000) }),
      ]);
      if (res.ok && admin.ok) {
        const block = await res.json();
        const { tips } = await admin.json();
        const tip = tips?.find((value) => value.nodeName === 'node-1');
        if (Number.isInteger(tip?.blockNumber) && tip.blockNumber >= 0 &&
            Number.isInteger(block.height) && block.height >= 0) {
          firstHeight ??= tip.blockNumber;
          // HTTP 200 (including a genesis/bootstrapped tip) is not readiness:
          // wait for the live node to forge and the indexer to catch up.
          chainReady = tip.blockNumber > firstHeight && block.height >= firstHeight;
        }
      }
    }
    // A moving chain doesn't mean the faucet can submit yet: on slow machines
    // its first top-ups fail with HTTP 500. Wait for one to succeed (it returns
    // once the transaction is in a block).
    if (chainReady && owned()) {
      const res = await fetch(faucetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: probeAddress, adaAmount: 2 }),
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) process.exit(0);
      lastFaucet = 'HTTP ' + res.status + ' ' + (await res.text());
    }
  } catch (err) {
    if (chainReady) lastFaucet = String(err);
  }
  if (Date.now() > deadline) {
    console.error(chainReady
      ? 'timed out waiting for the devnet faucet (last response: ' + lastFaucet + ')'
      : 'timed out waiting for the devnet node and indexer (last ownership check: ' + waitingFor + ')');
    process.exit(1);
  }
  setTimeout(probe, 3000);
};
probe();
" "$API_URL" "$ADMIN_URL" "$LAUNCH_PGID" "$LAUNCH_STARTED" --via "$PROXY_STATE" "$PROXY_API" "$PROXY_ADMIN" "$PROXY_PID" "$PROXY_STARTED" ||
  { echo "✗ Devnet did not become ready."; exit 1; }

# Before and after each suite, this launch must still be the one serving the
# ports; a suite that ran while they changed hands does not count as a pass.
still_ours() {
  owner_check >/dev/null || {
    echo "✗ This test's devnet no longer serves ports 8080 and 10000; not running $1 against them."
    exit 1
  }
}
was_ours() {
  owner_check >/dev/null || {
    echo "✗ This test's devnet stopped serving ports 8080 and 10000 while $1 ran (no request reached another server); its result does not count."
    exit 1
  }
}

# Devnet is up. Point the test at it explicitly (overrides ../.env) and run the
# standalone smoke test.
still_ours "the smoke test"
INDEXER_URL="$API_URL" node integration.test.mjs
was_ours "the smoke test"

# Run any off-chain or fullstack component's suite against this devnet too. Its
# integration tests pick up INDEXER_URL and self-skip when no devnet is set.
for component in off-chain protocol mcp; do
  if [ -f "../$component/Justfile" ]; then
    still_ours "the $component suite"
    echo "Running $component integration tests against the devnet ..."
    INDEXER_URL="$API_URL" YACI_ADMIN_URL="$ADMIN_URL" \
      just -f "../$component/Justfile" test
    was_ours "the $component suite"
  fi
done
