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

LAUNCH=""

# Stop the whole devnet: the wrapper, yaci-cli and every component
# (cardano-node, submit-api, ogmios, yaci-store), by this launch's process
# group, the way `just clean` stops the launch `just dev` made
# (scripts/devnet-stop.sh).
# The npm CLI has no `down` command, and killing just the `yaci-devkit` wrapper
# orphans the `yaci-cli` it spawned, which keeps running (and restarts the node
# it supervises). Upstream: https://github.com/bloxbean/yaci-devkit/issues/220
stop_devnet() {
  [ -n "$LAUNCH" ] || return 0
  waited=0
  while [ ! -f ".devnet-launches/$LAUNCH" ] && launcher_running && [ "$waited" -lt 10 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if [ ! -f ".devnet-launches/$LAUNCH" ]; then
    # Exited without registering: it refused, and started nothing.
    launcher_running || return 0
    # Still unregistered, so it has started nothing yet. It is this script's
    # own child, which keeps its number until this script reaps it.
    kill -KILL "$LAUNCH" 2>/dev/null || true
    [ -f ".devnet-launches/$LAUNCH" ] || return 0
  fi
  sh scripts/devnet-stop.sh "$LAUNCH"
}

# The launcher is this script's child: until reaped, its number stays its
# own. An exited but unreaped one shows as a zombie.
launcher_running() {
  kill -0 "$LAUNCH" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$LAUNCH" 2>/dev/null)" in Z*) return 1 ;; esac
}

# The exit status: the script's own, or the signal's 128+n (a trap's `$?` is
# the interrupted command's, so Ctrl-C would otherwise exit 0).
teardown() {
  status=${1:-$?}
  trap - EXIT INT TERM # run once, even when a signal's exit re-fires EXIT
  if [ "$status" -ne 0 ]; then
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

# YACI_NODE_PORT moves the devnet node off its default port (3001) on a
# machine where something else already listens there.
PORT_ARGS="${YACI_NODE_PORT:+--port $YACI_NODE_PORT}"

echo "Starting ephemeral Yaci devnet (logs: $LOG) ..."
# Start the devnet as a recorded launch leading its own process group
# (scripts/devnet-launch.sh), so teardown, or a later `just clean` if this
# script is killed outright, stops exactly this devnet. `setsid` gives it the
# group on Linux; job control does elsewhere (macOS). Without one,
# devnet-launch.sh refuses to start, and this fails before probing anything.
if command -v setsid >/dev/null 2>&1; then
  nohup setsid sh scripts/devnet-launch.sh >"$LOG" 2>&1 &
else
  set -m 2>/dev/null
  nohup sh scripts/devnet-launch.sh >"$LOG" 2>&1 &
  set +m
fi
LAUNCH=$!

# The launch records itself before it starts anything. Wait for that, or for
# its refusal, so the probe below never reaches a devnet this test did not
# start.
waited=0
until [ -f ".devnet-launches/$LAUNCH" ]; do
  launcher_running || { echo "✗ The devnet launch refused to start."; exit 1; }
  [ "$waited" -lt 30 ] || { echo "✗ The devnet launch did not register within 30s."; exit 1; }
  sleep 1
  waited=$((waited + 1))
done

echo "Waiting for the devnet node, indexer and faucet (up to 150s) ..."
node -e "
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
    if (!chainReady) {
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
    if (chainReady) {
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
" || { echo "✗ Devnet did not become ready."; exit 1; }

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
