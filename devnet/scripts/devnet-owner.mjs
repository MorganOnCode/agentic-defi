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
//                                                 "failed" to FILE and stops
//                                                 the proxy, as does the exit
//                                                 of PARENT, the process that
//                                                 started it (checked from the
//                                                 start, so a parent that is
//                                                 already gone is noticed)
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
import { appendFileSync, writeFileSync } from "node:fs";

const PORTS = [8080, 10000];
const HOST = "127.0.0.1";

const fail = (message) => {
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
if (!/^[1-9][0-9]*$/.test(group ?? "") || !started || (proxy && (!stateFile || !/^[1-9][0-9]*$/.test(parent ?? "")))) {
  fail("usage: devnet-owner.mjs PGID STARTED, --proxy PGID STARTED FILE PARENT, or --free");
}
if (proxy) process.on("exit", (code) => code === 0 || appendFileSync(stateFile, "failed\n"));

// The launch is current while its leader, the yaci-devkit wrapper, lives with
// the recorded start time (the same fixed format devnet-launch.sh records).
// While it lives, no other group can take its number.
const leaderStarted = () => run("ps", ["-o", "lstart=", "-p", group], { LC_ALL: "C", TZ: "UTC" }).stdout.trim();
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
      client.pause();
      client.on("error", () => {});
      const upstream = net.connect({ host: HOST, port });
      const drop = () => {
        upstream.destroy();
        client.destroy();
      };
      upstream.on("error", drop);
      upstream.once("connect", async () => {
        const clientPort = upstream.localPort;
        const pids = await serverPids(clientPort, port);
        if (pids.length === 0) return drop();
        for (const pid of pids) {
          if (groupOf(pid) !== group) fail(`process ${pid}, not this devnet launch, serves ${HOST} port ${port}`);
        }
        // Checked after the group: while the leader lives its group number,
        // and so every process just matched, is this launch's.
        if (leaderStarted() !== started.trim()) fail("the devnet launch has ended");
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
} else {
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
