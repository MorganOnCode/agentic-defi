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

API_URL="http://localhost:8080/api/v1/"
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
  exec node integration.test.mjs
fi

LAUNCH_ID=""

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
  : > "$rec.cancel"
  waited=0
  while [ ! -e "$rec" ] && [ ! -e "$rec.refused" ] && [ "$waited" -lt 10 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if [ -e "$rec" ]; then
    r=0
    sh scripts/devnet-stop.sh "$LAUNCH_ID" || r=$?
    rm -f "$rec.cancel"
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
  exit "$status"
}
trap teardown EXIT
trap 'teardown 130' INT
trap 'teardown 143' TERM

# Never test against a devnet this test did not start: nothing may answer on
# the devnet's API or admin port before the launch.
if ! node -e "
const urls = ['${API_URL}blocks/latest', 'http://localhost:10000/local-cluster/api/admin/devnet/tip'];
Promise.all(urls.map((u) => fetch(u, { signal: AbortSignal.timeout(2000) }).then(() => u, () => null)))
  .then((answered) => process.exit(answered.some(Boolean) ? 1 : 0));
"; then
  echo "✗ Something already answers on the devnet's ports (8080 or 10000); not testing against a devnet this test did not start."
  exit 1
fi

echo "Starting ephemeral Yaci devnet (logs: $LOG) ..."
# Start the devnet as a recorded launch leading its own process group
# (scripts/devnet-launch.sh), so teardown, or a later `just clean` if this
# script is killed outright, stops exactly this devnet. `setsid` gives it the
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
LAUNCH_PGID="$(head -n 1 ".devnet-launches/$LAUNCH_ID")" || LAUNCH_PGID=""
case "$LAUNCH_PGID" in
  '' | 0* | *[!0-9]*) echo "✗ Cannot read the devnet launch's record."; exit 1 ;;
esac

echo "Waiting for the devnet node, indexer and faucet (up to 150s) ..."
# Only this launch may answer: every listener on the API and admin ports must
# be a process of its group (ss on Linux; lsof on macOS, which sees only this
# user's processes, so another user's listener leaves the port looking free
# and no request is sent). The group number is passed as data, not code.
node -e "
const { execFileSync } = require('node:child_process');
const group = process.argv[1];
const run = (cmd, args) => {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    if (err.status === 1) return ''; // pgrep and lsof: no match
    throw err;
  }
};
// For each listening socket on the port, the processes holding it; a socket
// whose processes ss cannot show belongs to another user.
const listeners = (port) => {
  if (process.platform === 'linux') {
    return run('ss', ['-Hltnp', 'sport = :' + port]).split('\\n').filter(Boolean)
      .map((line) => [...line.matchAll(/pid=(\\d+)/g)].map((m) => m[1]));
  }
  return run('lsof', ['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t']).split(/\\s+/).filter(Boolean)
    .map((pid) => [pid]);
};
// 'ours', 'starting' (a port has no listener yet), 'foreign' or 'ended'.
const ownership = () => {
  const ours = new Set(run('pgrep', ['-g', group]).split(/\\s+/).filter(Boolean));
  if (ours.size === 0) return 'ended';
  let state = 'ours';
  for (const port of [8080, 10000]) {
    const sockets = listeners(port);
    if (sockets.some((pids) => pids.length === 0 || pids.some((pid) => !ours.has(pid)))) return 'foreign';
    if (sockets.length === 0) state = 'starting';
  }
  return state;
};
const owned = () => {
  let state;
  try {
    state = ownership();
  } catch (err) {
    console.error('could not check which processes serve the devnet ports: ' + err.message);
    process.exit(1);
  }
  if (state === 'ended') {
    console.error('the devnet launch ended before it was ready');
    process.exit(1);
  }
  if (state === 'foreign') {
    console.error('another process serves port 8080 or 10000, not this devnet launch');
    process.exit(1);
  }
  return state === 'ours';
};
const url = '${API_URL}blocks/latest';
const adminUrl = 'http://localhost:10000/local-cluster/api/admin/devnet/tip';
const faucetUrl = 'http://localhost:10000/local-cluster/api/addresses/topup';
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
    if (!owned()) {
      // Still starting: nothing is sent until this launch holds both ports.
    } else if (!chainReady) {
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
      : 'timed out waiting for the devnet node and indexer');
    process.exit(1);
  }
  setTimeout(probe, 3000);
};
probe();
" "$LAUNCH_PGID" || { echo "✗ Devnet did not become ready."; exit 1; }

# Devnet is up. Point the test at it explicitly (overrides ../.env) and run the
# standalone smoke test.
INDEXER_URL="$API_URL" node integration.test.mjs

# Run any off-chain or fullstack component's suite against this devnet too. Its
# integration tests pick up INDEXER_URL and self-skip when no devnet is set.
for component in off-chain protocol mcp; do
  if [ -f "../$component/Justfile" ]; then
    echo "Running $component integration tests against the devnet ..."
    INDEXER_URL="$API_URL" YACI_ADMIN_URL="http://localhost:10000" \
      just -f "../$component/Justfile" test
  fi
done
