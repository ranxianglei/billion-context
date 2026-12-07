// Loopback capture server for session-identity audits: record every request a
// real agent CLI puts on the wire (method, path, headers, body up to 8 MB)
// into a JSONL file and answer 400 so the client gives up quickly. Run the
// client against it (e.g. a custom provider pointing at this port), then feed
// the JSONL to scripts/audit-session-identity-replay.ts to check which
// conversation identity bili's real resolvers extract.
//
// Usage: node scripts/audit-session-identity-capture.mjs [port] [out.jsonl]
//        (defaults: 18232, ./session-identity-capture.jsonl)
//
// WARNING: captured entries contain the client's auth headers and full
// conversation bodies. Keep the output file out of the repo and delete it
// after the audit.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 18232);
const out = process.argv[3] ?? "session-identity-capture.jsonl";
const MAX_BODY = 8 * 1024 * 1024;

createServer((req, res) => {
  const chunks = [];
  let length = 0;
  req.on("data", (c) => {
    chunks.push(c);
    length += c.length;
  });
  req.on("end", () => {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers))
      headers[k] = Array.isArray(v) ? v.join(", ") : v;
    const entry = { method: req.method, path: req.url, headers };
    if (length > 0) {
      entry.body = Buffer.concat(chunks)
        .subarray(0, MAX_BODY)
        .toString("utf-8");
      if (length > MAX_BODY) entry.body_truncated = true;
    }
    appendFileSync(out, JSON.stringify(entry) + "\n");
    res.writeHead(400, {
      "content-type": "application/json",
      "content-length": 2,
    });
    res.end("{}");
  });
}).listen(port, "127.0.0.1", () => {
  console.log(
    `capturing → ${out} on http://127.0.0.1:${port} (Ctrl-C to stop)`,
  );
});
