// Which processes serve the devnet's API (8080) and admin (10000) ports on
// 127.0.0.1, the address scripts/devnet-test.sh and its suites use:
//
//   node scripts/devnet-owner.mjs --free          exit 0 when nothing accepts
//                                                 a TCP connection on either
//                                                 port (127.0.0.1 or ::1)
//   node scripts/devnet-owner.mjs PGID STARTED [--via FILE API ADMIN PID PSTARTED]
//                                                 exit 0 when the launch whose
//                                                 leader PGID started at STARTED
//                                                 serves both; 3 when not yet,
//                                                 with the reason on stdout;
//                                                 1 otherwise, with the reason
//                                                 on stderr. With --via, also
//                                                 1 unless the proxy below,
//                                                 process PID started at
//                                                 PSTARTED, still runs and its
//                                                 FILE still reads "API ADMIN"
//   node scripts/devnet-owner.mjs --proxy PGID STARTED FILE PARENT
//                                                 serve both ports on new
//                                                 127.0.0.1 ports, written to
//                                                 FILE as "API ADMIN"; each
//                                                 connection reaches the
//                                                 devnet only once the server
//                                                 end of its own upstream
//                                                 connection is that launch's
//                                                 (else it is dropped unsent);
//                                                 a server of another group or
//                                                 an ended launch appends
//                                                 "failed" to FILE, after which
//                                                 every connection is dropped
//                                                 unsent while the proxy keeps
//                                                 both ports, so no other
//                                                 program can take them while
//                                                 the test uses them; it stops
//                                                 when PARENT, the process that
//                                                 started it, exits (checked
//                                                 from the start, so a parent
//                                                 that is already gone is
//                                                 noticed)
//
// STARTED and PSTARTED are starts as scripts/proc-start.sh prints them.
//
// Run from devnet/ (no exec bit; see the interface contract). It sends no
// HTTP. A listener is attributed through a connection to the exact address
// the test uses: lsof names the process holding the server end of that very
// connection (both addresses and both ports), which is the process a request
// would reach, whatever address the listener was bound to. lsof shows only
// this user's processes, so a server end it cannot name counts as not yet
// attributed and is never used. Every ps and lsof call is bounded, so a
// stalled one fails the check instead of holding up the test.
import net from "node:net";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const PORTS = [8080, 10000];
const HOST = "127.0.0.1";

// Set once the proxy listens: a failure then marks FILE and is thrown, so
// the connection it came from is dropped and the ports stay held.
let failed = null;
const fail = (message) => {
  if (failed) {
    if (!failed.marked) {
      console.error(message);
      appendFileSync(failed.file, "failed\n");
      failed.marked = true;
    }
    throw new Error(message);
  }
  console.error(message);
  process.exit(1);
};

const run = (cmd, args, env = {}) => {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 5000,
    killSignal: "SIGKILL",
  });
  if (result.error?.code === "ETIMEDOUT") fail(`${cmd} did not answer within 5s`);
  if (result.error) fail(`could not run ${cmd}: ${result.error.message}`);
  return result;
};

// Only a refusal means nothing listens. Other errors (no local port left,
// unreachable, no such address) say nothing about a listener, so they leave
// the check inconclusive.

// "open" with the socket, "closed" when nothing can be listening, "stalled"
// when the handshake does not finish in 2s (something holds the port), or
// "unknown" with the error that stopped the check.
const connect = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve({ state: "stalled" });
    });
    socket.once("connect", () => {
      socket.setTimeout(0);
      // The client port is read now: once the server closes the connection,
      // the socket no longer reports it.
      resolve({ state: "open", socket, clientPort: socket.localPort });
    });
    socket.once("error", (err) =>
      resolve(err.code === "ECONNREFUSED" ? { state: "closed" } : { state: "unknown", reason: err.code ?? err.message }),
    );
  });

if (process.argv[2] === "--free") {
  // ::1 is checked only where this machine has that address; without it,
  // nothing can listen there.
  const hasIPv6Loopback = Object.values(os.networkInterfaces())
    .flat()
    .some((iface) => iface?.address === "::1");
  for (const host of hasIPv6Loopback ? [HOST, "::1"] : [HOST]) {
    for (const port of PORTS) {
      const { state, socket, reason } = await connect(host, port);
      socket?.destroy();
      if (state === "unknown") fail(`could not check ${host} port ${port}: ${reason}`);
      if (state === "stalled") fail(`could not check ${host} port ${port}: a connection neither opened nor was refused within 2s`);
      if (state === "open") fail(`something already listens on ${host} port ${port}`);
    }
  }
  process.exit(0);
}

const proxy = process.argv[2] === "--proxy";
const [group, started, stateFile, parent] = process.argv.slice(proxy ? 3 : 2);
const via = !proxy && process.argv[4] === "--via" ? process.argv.slice(5) : null;
const number = /^[1-9][0-9]*$/;
if (
  !number.test(group ?? "") ||
  !started ||
  (proxy && (!stateFile || !number.test(parent ?? ""))) ||
  (!proxy && process.argv.length > 4 && !(via?.length === 5 && number.test(via[3]) && via[4]))
) {
  fail("usage: devnet-owner.mjs PGID STARTED [--via FILE API ADMIN PID PSTARTED], --proxy PGID STARTED FILE PARENT, or --free");
}
if (proxy) process.on("exit", (code) => code === 0 || appendFileSync(stateFile, "failed\n"));

// Start of process pid, read by scripts/proc-start.sh, the one place that
// says how; "" when there is no such process.
const startOf = (pid) =>
  run("sh", ["-c", '. scripts/proc-start.sh && start_of "$1"', "sh", pid]).stdout.trim();

// The launch is current while its leader, the yaci-devkit wrapper, lives with
// the recorded start. While it lives, no other group can take its number.
const leaderStarted = () => startOf(group);
const groupOf = (pid) => run("ps", ["-o", "pgid=", "-p", pid]).stdout.trim();

// Processes holding the server end of the connection from HOST:clientPort to
// HOST:port; [] when lsof cannot name one within 2s (not accepted yet, closed,
// or another user's process).
const serverPids = async (clientPort, port) => {
  const serverEnd = `${HOST}:${port}->${HOST}:${clientPort}`;
  const until = Date.now() + 2000;
  for (;;) {
    // -w: warnings about unrelated mounts are not errors. lsof exits 1 both
    // for "nothing found" and for an error; only an error prints a message.
    // -F pn: a "p<pid>" line, then an "n<name>" line per socket it holds.
    const result = run("lsof", ["-w", "-nP", "-F", "pn", `-iTCP@${HOST}:${clientPort}`]);
    if (result.status !== 0 && (result.status !== 1 || result.stderr.trim())) {
      fail(`could not inspect the devnet's ports with lsof: ${result.stderr.trim() || `exit ${result.status}`}`);
    }
    const pids = new Set();
    let pid = "";
    for (const line of result.stdout.split("\n")) {
      if (line.startsWith("p")) pid = line.slice(1);
      // An IPv6 socket serving IPv4 shows [::ffff:127.0.0.1]:port.
      if (line.startsWith("n") && line.slice(1).replace(/\[::ffff:([0-9.]+)\]/g, "$1") === serverEnd) pids.add(pid);
    }
    if (pids.size > 0) return [...pids];
    if (Date.now() > until) return [];
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

if (proxy) {
  const orphaned = () => String(process.ppid) !== parent;
  if (orphaned()) process.exit(0);
  setInterval(() => orphaned() && process.exit(0), 1000);
  const listening = [];
  for (const port of PORTS) {
    const server = net.createServer((client) => {
      client.on("error", () => {});
      if (failed?.marked) return client.destroy();
      client.pause();
      const upstream = net.connect({ host: HOST, port });
      const drop = () => {
        upstream.destroy();
        client.destroy();
      };
      upstream.on("error", drop);
      upstream.once("connect", async () => {
        try {
          const clientPort = upstream.localPort;
          const pids = await serverPids(clientPort, port);
          if (pids.length === 0) return drop();
          for (const pid of pids) {
            if (groupOf(pid) !== group) fail(`process ${pid}, not this devnet launch, serves ${HOST} port ${port}`);
          }
          // Checked after the group: while the leader lives its group number,
          // and so every process just matched, is this launch's.
          if (leaderStarted() !== started.trim()) fail("the devnet launch has ended");
          if (failed?.marked) return drop();
        } catch {
          return drop();
        }
        upstream.on("close", () => client.destroy());
        client.on("close", () => upstream.destroy());
        upstream.pipe(client);
        client.pipe(upstream);
        client.resume();
      });
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, HOST, resolve));
    listening.push(server.address().port);
  }
  writeFileSync(stateFile, `${listening.join(" ")}\n`);
  failed = { file: stateFile, marked: false };
} else {
if (via) {
  const [file, api, admin, pid, pstarted] = via;
  let state;
  try {
    state = readFileSync(file, "utf8").split("\n");
  } catch (err) {
    fail(`cannot read the request proxy's state: ${err.code ?? err.message}`);
  }
  if (state[0] !== `${api} ${admin}` || state.includes("failed")) fail("the request proxy has stopped forwarding");
  const stat = run("ps", ["-o", "stat=", "-p", pid]).stdout.trim();
  if (!stat || stat.startsWith("Z") || startOf(pid) !== pstarted.trim()) fail("the request proxy has stopped");
}
if (leaderStarted() !== started.trim()) fail("the devnet launch has ended");
let waiting = "";
for (const port of PORTS) {
  const { state, socket, reason, clientPort } = await connect(HOST, port);
  if (state === "unknown") fail(`could not check ${HOST} port ${port}: ${reason}`);
  if (state !== "open") {
    waiting ||= `nothing accepts connections on ${HOST} port ${port} yet`;
    continue;
  }
  let pids;
  try {
    pids = await serverPids(clientPort, port);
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
}
