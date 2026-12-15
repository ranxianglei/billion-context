import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import type { SqliteEngineName } from "./driver.js";
import { recordEgressTurn, type EgressRecordTurnInput } from "./egress-record.js";
import { UnifiedShadow, type StorageMode } from "./shadow.js";
import type { LegacySessionLike } from "./ingest.js";
import { UnifiedStore } from "./store.js";

type Init = { path: string; engine?: SqliteEngineName; options: { walJournalSizeLimitBytes?: number; legacyTables?: boolean; testIngestDelayMs?: number }; port: MessagePort; syncPort: MessagePort; signal: Int32Array };
type Request = { id: number; method: string; args: unknown[]; sync: boolean };
type SerializedError = { name?: string; message: string; stack?: string; detail?: string; dbPath?: string; code?: string };

const init = workerData as Init;
let store: UnifiedStore | undefined;
let recorder: UnifiedShadow | undefined;

if (!init || !parentPort) throw new Error("SQLite worker requires worker data and a parent port");

function serializeError(error: unknown): SerializedError {
    const value = error as { name?: string; message?: string; stack?: string; detail?: string; dbPath?: string; code?: string };
    return {
        name: value?.name,
        message: value?.message ?? String(error),
        stack: value?.stack,
        detail: value?.detail,
        dbPath: value?.dbPath,
        code: value?.code,
    };
}

function respond(id: number, response: { ok: true; value?: unknown } | { ok: false; error: SerializedError }, sync = true): void {
    (sync ? init.syncPort : init.port).postMessage({ id, ...response });
    if (sync) {
        Atomics.add(init.signal, 0, 1);
        Atomics.notify(init.signal, 0);
    }
}

try {
    store = UnifiedStore.open(init.path, init.engine, init.options);
    respond(0, { ok: true });
} catch (error) {
    respond(0, { ok: false, error: serializeError(error) });
    throw error;
}

parentPort.on("message", (request: Request) => {
    const respondToRequest = (response: { ok: true; value?: unknown } | { ok: false; error: SerializedError }) => respond(request.id, response, request.sync);
    try {
        const active = store;
        if (!active) throw new Error("SQLite worker store is not open");
        if (request.method === "barrier") {
            respondToRequest({ ok: true, value: true });
            return;
        }
        if (request.method === "recordEgressTurn") {
            const input = request.args[0] as EgressRecordTurnInput;
            if (init.options.testIngestDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, init.options.testIngestDelayMs);
            respondToRequest({ ok: true, value: recordEgressTurn({ ...input, store: active }) });
            return;
        }
        if (request.method === "recordLegacy") {
            recorder ??= UnifiedShadow.forWorker(request.args[1] as StorageMode, active, init.path);
            if (init.options.testIngestDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, init.options.testIngestDelayMs);
            recorder.record(request.args[0] as LegacySessionLike);
            respondToRequest({ ok: true, value: { stats: { ...recorder.stats }, ingestFailures: recorder.ingestFailures } });
            return;
        }
        if (request.method === "writeUsageStatsBestEffort") {
            const [sessionId, json] = request.args as [string, string];
            respondToRequest({ ok: true, value: active.writeUsageStatsBestEffort(sessionId, json, () => undefined) });
            return;
        }
        const method = Reflect.get(active, request.method) as unknown;
        if (typeof method !== "function") throw new Error(`Unknown SQLite worker method: ${request.method}`);
        if (request.method === "ingestSession" && init.options.testIngestDelayMs) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, init.options.testIngestDelayMs);
        }
        const value = (method as (...args: unknown[]) => unknown).apply(active, request.args);
        respondToRequest({ ok: true, value });
        if (request.method === "close") init.port.close();
    } catch (error) {
        respondToRequest({ ok: false, error: serializeError(error) });
    }
});
