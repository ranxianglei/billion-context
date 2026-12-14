// Disposable child for the process-restart/egress regression.
import { startServer } from "../../src/server.ts";
import { loadOptions } from "../../src/config.ts";
import { defaultConfig } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../../src/persist.ts";
import { listSessions } from "../../src/session.ts";
const [dir, upstream, limit] = process.argv.slice(2),
    n = Number(limit);
const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 60000 });
_setStoreForTest(store);
const server = await startServer({
    ...loadOptions({}),
    port: 0,
    host: "127.0.0.1",
    upstream,
    modelContextLimit: n,
    routes: { [upstream]: { models: { "claude-test": { context: n } } } },
    kernelConfig: defaultConfig(n),
    compress: {
        injectTool: true,
        injectNudge: true,
        preserveRecentMessages: 1,
        preserveRecentTokens: 0,
        minCompressRangeChars: 100,
    },
    log: false,
    debug: false,
    autoUpdate: false,
    autoRestartOnUpdate: false,
});
if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
process.send(server.address().port);
process.on("message", async () => {
    await store.flushAll(listSessions());
    process.exit(0);
});
