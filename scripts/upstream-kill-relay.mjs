#!/usr/bin/env node
// upstream-kill-relay: a deliberately killable TCP forwarder between the bili
// proxy and the real upstream (sglang/relay). Release gate Lane E6 (upstream
// disconnect scenarios, owner request 2026-12-01): the gate spawns this as a
// child, runs envelope turns through it, then `kill -15` / `kill -9`s the
// child MID-STREAM and restarts it — the proxy's in-flight upstream connection
// dies with it, exactly like the user's `bili -c eg pi` field test (upstream
// killed, client resumes, first post-disconnect request must keep the envelope
// and the ledger must not degrade to h_ / collapse).
//
// Raw byte pipe (no HTTP parsing, no buffering): an SSE stream in flight is
// cut at the byte boundary when the process dies. Nothing here recovers —
// recovery is the SUBJECT under test.
//
// Usage: node upstream-kill-relay.mjs <listenPort> <upstreamHost> <upstreamPort>
//   listenPort   local port to bind (127.0.0.1 only)
//   upstreamHost upstream host (e.g. 127.0.0.1)
//   upstreamPort upstream port (e.g. 8299)
//
// Exit: 0 on SIGTERM/SIGINT after closing the listener; SIGKILL is
// (obviously) unhandled — that is the point.

import net from "node:net";

const argv = process.argv.slice(2);
const [listenPort, upstreamHost, upstreamPort] = [Number(argv[0]), argv[1] ?? "", Number(argv[2])];
if (!listenPort || !upstreamHost || !upstreamPort || Number.isNaN(listenPort) || Number.isNaN(upstreamPort)) {
  console.error("usage: upstream-kill-relay.mjs <listenPort> <upstreamHost> <upstreamPort>");
  process.exit(2);
}

const server = net.createServer((client) => {
  const upstream = net.connect({ host: upstreamHost, port: upstreamPort });
  client.pipe(upstream).pipe(client);
  // Any half dying must kill the other half — a stranded socket would let a
  // retry silently reuse a half-closed pipe (and mask the disconnect).
  client.on("error", () => { try { upstream.destroy(); } catch {} });
  upstream.on("error", () => { try { client.destroy(); } catch {} });
  client.on("close", () => { try { upstream.destroy(); } catch {} });
});

server.on("error", (err) => {
  console.error(`kill-relay listen error: ${err.message}`);
  process.exit(1);
});

server.listen(listenPort, "127.0.0.1", () => {
  // The gate polls stdout for this exact line before driving traffic.
  console.log(`KILL-RELAY-READY port=${listenPort} upstream=${upstreamHost}:${upstreamPort}`);
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    console.log(`KILL-RELAY-${sig} closing listener`);
    server.close(() => process.exit(0));
    // In-flight pipes are intentionally NOT drained: the disconnect is the
    // test input. Give close a short grace, then hard-exit.
    setTimeout(() => process.exit(0), 500).unref();
  });
}
