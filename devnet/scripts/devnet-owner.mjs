// Which processes serve the devnet's API (8080) and admin (10000) ports on
// 127.0.0.1, the address scripts/devnet-test.sh and its suites use:
//
//   node scripts/devnet-owner.mjs --free          exit 0 when nothing accepts
//                                                 a TCP connection on either
//                                                 port (127.0.0.1 or ::1)
//   node scripts/devnet-owner.mjs PGID STARTED    exit 0 when the launch whose
//                                                 leader PGID started at STARTED
//                                                 serves both; 3 when not yet,
//                                                 with the reason on stdout;
//                                                 1 otherwise, with the reason
//                                                 on stderr
//
// Run from devnet/ (no exec bit; see the interface contract). It sends no
// HTTP. A listener is attributed through a connection to the exact address
// the test uses: lsof names the process holding the server end of that
// connection, which is the process a request would reach, whatever address
// the listener was bound to. lsof shows only this user's processes, so a
// server end it cannot name counts as not yet attributed and is never used.
import net from "node:net";
import { spawnSync } from "node:child_process";

const PORTS = [8080, 10000];
const HOST = "127.0.0.1";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const run = (cmd, args, env = {}) => {
  const result = spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, ...env } });
  if (result.error) fail(`could not run ${cmd}: ${result.error.message}`);
  return result;
};

// "open" with the socket, "closed" when refused or unreachable, or "stalled"
// when the handshake does not finish in 2s (something holds the port).
const connect = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve({ state: "stalled" });
    });
    socket.once("connect", () => {
      socket.setTimeout(0);
      resolve({ state: "open", socket });
    });
    socket.once("error", () => resolve({ state: "closed" }));
  });

if (process.argv[2] === "--free") {
  for (const host of [HOST, "::1"]) {
    for (const port of PORTS) {
      const { state, socket } = await connect(host, port);
      socket?.destroy();
      if (state !== "closed") fail(`something already listens on ${host} port ${port}`);
    }
  }
  process.exit(0);
}

const [group, started] = process.argv.slice(2);
if (!/^[1-9][0-9]*$/.test(group ?? "") || !started) fail("usage: devnet-owner.mjs PGID STARTED, or --free");

// The launch is current while its leader, the yaci-devkit wrapper, lives with
// the recorded start time (the same fixed format devnet-launch.sh records).
// While it lives, no other group can take its number.
const leaderStarted = () => run("ps", ["-o", "lstart=", "-p", group], { LC_ALL: "C", TZ: "UTC" }).stdout.trim();
const groupOf = (pid) => run("ps", ["-o", "pgid=", "-p", pid]).stdout.trim();

// Processes holding the server end of `socket`, other than this one; [] when
// lsof cannot name one yet (not accepted yet, or another user's process).
const serverPids = async (socket) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    // -w: warnings about unrelated mounts are not errors. lsof exits 1 both
    // for "nothing found" and for an error; only an error prints a message.
    const result = run("lsof", ["-w", "-nP", "-t", `-iTCP@${HOST}:${socket.localPort}`]);
    if (result.status !== 0 && (result.status !== 1 || result.stderr.trim())) {
      fail(`could not inspect the devnet's ports with lsof: ${result.stderr.trim() || `exit ${result.status}`}`);
    }
    const pids = result.stdout.split(/\s+/).filter((pid) => pid && pid !== String(process.pid));
    if (pids.length > 0) return pids;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return [];
};

if (leaderStarted() !== started.trim()) fail("the devnet launch has ended");
let waiting = "";
for (const port of PORTS) {
  const { state, socket } = await connect(HOST, port);
  if (state !== "open") {
    waiting ||= `nothing accepts connections on ${HOST} port ${port} yet`;
    continue;
  }
  let pids;
  try {
    pids = await serverPids(socket);
  } finally {
    socket.destroy();
  }
  if (pids.length === 0) {
    waiting ||= `the process serving ${HOST} port ${port} cannot be named (not this user's, or not accepting yet)`;
    continue;
  }
  for (const pid of pids) {
    if (groupOf(pid) !== group) fail(`process ${pid}, not this devnet launch, serves ${HOST} port ${port}`);
  }
}
if (leaderStarted() !== started.trim()) fail("the devnet launch has ended");
if (waiting) {
  console.log(waiting);
  process.exit(3);
}
