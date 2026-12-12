# Devnet — Yaci DevKit

[Yaci DevKit](https://devkit.yaci.xyz) runs a private Cardano **devnet** on your
machine: a local node plus the **Yaci Store** indexer, which exposes a
**Blockfrost-compatible API** (`http://localhost:8080/api/v1/`). You deploy and
exercise your contracts against it end-to-end — no public testnet, no real
funds. A built-in faucet tops up test wallets on demand.

It is a development/testing tool, never deployed, which is why it fills the
**devnet** role rather than infrastructure.

## Tasks

| Command | What it does |
|---|---|
| `just test` | **Self-contained.** Spins up a throwaway devnet, runs the integration test against it, then tears it down — one command, no `just dev` first. It fails without starting one if something already listens on the devnet's ports (8080 or 10000), such as a devnet from `just dev` (stop that first), or if it cannot check them. Every request it and its suites send goes through a local proxy that forwards a connection only once `lsof` names its own devnet as the server and keeps its ports reserved while the test or anything it started is still running (the test runs its clients in a process group of their own, so a program that only reads the test's output, such as `tee`, does not hold them), so no request reaches another server, and the test fails if the ports change hands or the proxy stops. If `yaci-devkit` isn't installed, it skips and passes (so CI without it stays green). |
| `just dev` | Start a **persistent** devnet (for iterating on transactions with the off-chain `create`/`redeem`) and write its connection details into `../.env`. Long-running — Ctrl-C to stop. Running it again stops this checkout's running devnet first; two starts at once run in turn, the later one waiting for the earlier to start, then replacing it. |
| `just clean` | Stop any devnet this checkout's `just dev` or `just test` started and left running and clear the connection details from `../.env`. If it cannot confirm a running devnet is one of these, it leaves it alone and fails. It recognises a devnet by its process group and the start time of its first process, to the clock tick (typically a hundredth of a second) on Linux but only to the second on macOS, where a new program given the same group number within the same second would look the same. It checks a devnet again before every signal, but cannot make the check and the signal one step: in the rare case that the devnet ends and the system hands its process group number to a new program in between, that program could receive the signal. |
| `just build` | No-op (a devnet has nothing to build). |

`just test` drives the devnet lifecycle in `scripts/devnet-test.sh` (start →
wait until the chain is advancing and the faucet can fund an address → run
`integration.test.mjs` → always tear down); the waiting and the tests run in
`scripts/devnet-clients.sh`. `just dev` is only for interactive
work where you want a devnet to stay up.

The project's CI workflow (`.github/workflows/ci.yml`) runs the root `just test`
with `CARDANO_INIT_REQUIRE_DEVNET=1`, so a missing or unready devnet fails the
run instead of skipping, and sets `DEVNET_READY_TIMEOUT=600` (seconds; the
default is 150) because a fresh runner first downloads the devnet components.

## How off-chain connects to it

`just dev` writes the standard connection keys into the shared `../.env`:

```
INDEXER_URL=http://localhost:8080/api/v1/
INDEXER_PORT=8080
YACI_ADMIN_URL=http://localhost:10000
```

Off-chain components read `INDEXER_URL` and, when it is set, talk to this local
devnet (MeshJS uses its `YaciProvider`); when it is absent they fall back to a
public provider (Demeter's Blockfrost-compatible API). Nothing about the off-chain code is
Yaci-specific — it just reacts to the presence of `INDEXER_URL`. This is the
interface contract's connection seam, owned by whichever component provisions a
local endpoint.

## Installing Yaci DevKit

`just dev` uses the npm-distributed CLI:

```bash
npm install -g @bloxbean/yaci-devkit
```

Each devnet launch keeps its own process ID file, in
`devnet/.devnet-home/<launch>/.yaci-cli/`, so starting or stopping one devnet, in this checkout or another,
does not act on another's through that file. Your `~/.yaci-cli/devkit.properties` still applies,
and downloaded components stay in `~/.yaci-cli`.

`just test` also needs `lsof`, which macOS includes; on Debian or Ubuntu,
`sudo apt-get install lsof`. Without it, the test stops before starting a
devnet and says so. `just dev` uses `perl`, which macOS and most Linux
distributions include, to let two starts take turns.

Prefer the Docker distribution? It runs the devnet in containers, which
`just dev` does not start and `just clean` cannot stop. From `devnet/`, publish
the connection details with `node scripts/set-env.mjs`, start the devnet with
the devkit directory's `./bin/devkit.sh start` and stop it with its
`./bin/devkit.sh stop`; `just clean` still clears `../.env`. See the
[DevKit docs](https://devkit.yaci.xyz/introduction) for both paths.

## Funding test wallets

Inside the running devnet shell you can top up any address:

```
devnet:default> topup addr_test1... 1000
```

or fund programmatically from off-chain via the admin API at `YACI_ADMIN_URL`
(MeshJS: `await provider.addressTopup(address, lovelace)`).

## Extending the test

`integration.test.mjs` is dependency-free (Node's built-in `fetch`). It checks
that the devnet serves protocol parameters and that the on-chain blueprint (if
built) loads. Grow it into real deploy/spend round-trips as your protocol takes
shape — add a `package.json` and a richer test runner if you outgrow plain Node.
