// #8657: MCP tool calls intermittently failed with `fetch failed` when a
// synchronous slow-ingest blocked the proxy event loop: the pooled keep-alive
// socket's idle deadline passed while the loop was blocked, and on wake the
// server reaped that socket even though the client had already written the
// tool POST on it. The shim must not reuse a pooled connection for tool
// forwards — each call goes on a fresh socket (`connection: close`), so there
// is no idle socket for the server to reap mid-request.
import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, beforeEach, describe, it } from "node:test";

import { forwardTool } from "../src/mcp.ts";

describe("#8657: MCP tool forward does not reuse a pooled connection", () => {
    let server: http.Server | null = null;
    let seen: { connection: string | undefined; remotePort: number | undefined }[] = [];

    beforeEach(async () => {
        seen = [];
        server = http.createServer((req, res) => {
            seen.push({ connection: req.headers.connection, remotePort: req.socket.remotePort });
            req.resume();
            req.on("end", () => {
                res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: "done" }));
            });
        });
        await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        process.env.BILI_MCP_PROXY = `http://127.0.0.1:${port}`;
    });

    afterEach(async () => {
        delete process.env.BILI_MCP_PROXY;
        if (server) await new Promise<void>((r) => server!.close(() => r()));
        server = null;
    });

    it("sends connection: close and uses a fresh socket per call", async () => {
        const first = await forwardTool("acp_status", {}, 3000, "t-8657");
        const second = await forwardTool("acp_status", {}, 3000, "t-8657");
        assert.equal(first.text, "done");
        assert.equal(second.text, "done");
        assert.equal(seen.length, 2);
        assert.deepEqual(seen.map((s) => s.connection), ["close", "close"]);
        assert.notEqual(seen[0].remotePort, seen[1].remotePort);
    });
});
