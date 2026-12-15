import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from "node:worker_threads";
import { packageRootFrom } from "../version.js";
import type { SqliteEngineName } from "./driver.js";
import { EgressBlockCorruptError } from "./egress-block.js";
import { EgressIdentityFaultError, EgressInvariantFaultError } from "./egress-record.js";
import { EgressConcurrentWriteError, EgressStateCorruptError } from "./egress-state.js";
import { StorageIntegrityError, UnifiedStore } from "./store.js";

type Response = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: SerializedError };
type SerializedError = { name?: string; message: string; stack?: string; detail?: string; dbPath?: string; code?: string };
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
export type WorkerSqliteOptions = { walJournalSizeLimitBytes?: number; legacyTables?: boolean; testIngestDelayMs?: number; testDisableWorker?: boolean };

const WRITE_METHODS = new Set([
    "archiveBlock",
    "archiveSession",
    "backupInto",
    "clearIngestWatermark",
    "cloneSessionRows",
    "close",
    "deleteCheckpoint",
    "deleteKv",
    "deleteSession",
    "deleteSessionExt",
    "egressAppendFold",
    "egressAppendTurn",
    "egressBlockAppendOps",
    "egDebugInsert",
    "egDebugSetResponse",
    "egressFlowWalkBack",
    "egressForkSession",
    "egressPointForkSession",
    "egressStateTruncateAfter",
    "egressUsageAppend",
    "deleteEgressOps",
    "deleteEgressBlockOps",
    "ensureEgressIdentity",
    "ensureSessionRow",
    "gc",
    "ingestSession",
    "insertCheckpoint",
    "noteForeignWriterSeen",
    "noteIntegrityOk",
    "primeIngestTrust",
    "probeWritable",
    "reapBlocks",
    "restoreArchived",
    "restoreBlock",
    "setKv",
    "setSessionExt",
    "snapR3Latch",
    "snapR3LatchClear",
    "snapStage0",
    "snapStage0Reset",
    "vacuum",
    "writeUsageStats",
    "writeUsageStatsBestEffort",
]);

function reviveError(error: SerializedError): Error {
    const revived = error.name === "StorageIntegrityError"
        ? new StorageIntegrityError(error.dbPath ?? "", error.detail ?? error.message)
        : new Error(error.message);
    revived.name = error.name ?? "Error";
    const prototype = {
        EgressBlockCorruptError,
        EgressConcurrentWriteError,
        EgressIdentityFaultError,
        EgressInvariantFaultError,
        EgressStateCorruptError,
    }[revived.name] as (new (...args: never[]) => Error) | undefined;
    if (prototype) Object.setPrototypeOf(revived, prototype.prototype);
    if (error.stack) revived.stack = error.stack;
    if (error.code) (revived as Error & { code?: string }).code = error.code;
    return revived;
}

export class SqliteWorkerClient {
    private readonly worker: Worker;
    private readonly port: MessagePort;
    private readonly syncPort: MessagePort;
    private readonly signal: Int32Array;
    private readonly pending = new Map<number, Pending>();
    private nextId = 1;
    private closing = false;
    private failure: Error | null = null;

    constructor(path: string, engine?: SqliteEngineName, options: WorkerSqliteOptions = {}) {
        const root = packageRootFrom(import.meta.url);
        const workerPath = import.meta.url.endsWith(".ts")
            ? join(root, "src", "storage", "sqlite-worker.ts")
            : join(root, "dist", "storage", "sqlite-worker.js");
        if (!existsSync(workerPath)) throw new Error(`SQLite worker entry is missing: ${workerPath}`);
        const channel = new MessageChannel();
        const syncChannel = new MessageChannel();
        this.port = channel.port2;
        this.syncPort = syncChannel.port2;
        this.signal = new Int32Array(new SharedArrayBuffer(4));
        const execArgv: string[] = [];
        for (let i = 0; i < process.execArgv.length; i++) {
            const arg = process.execArgv[i];
            if (/^--import$/.test(arg) && process.execArgv[i + 1]) execArgv.push(arg, process.execArgv[++i]);
            else if (/^--import=/.test(arg)) execArgv.push(arg);
        }
        this.worker = new Worker(pathToFileURL(workerPath), {
            workerData: { path, engine, options, port: channel.port1, syncPort: syncChannel.port1, signal: this.signal },
            transferList: [channel.port1, syncChannel.port1],
            execArgv,
        });
        this.port.on("message", (response: Response) => this.settle(response));
        this.port.unref();
        this.worker.on("error", (error) => this.failAll(error));
        this.worker.on("exit", (code) => {
            if (!this.closing) this.failAll(new Error(`SQLite worker exited with code ${code}`));
        });
        this.worker.unref();
        this.waitSync(0);
    }

    call(method: string, args: unknown[] = []): Promise<unknown> {
        if (this.failure) return Promise.reject(this.failure);
        if (this.closing && method !== "close") return Promise.reject(new Error("SQLite worker is closing"));
        const id = this.nextId++;
        const promise = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
        this.port.ref();
        this.worker.ref();
        this.worker.postMessage({ id, method, args, sync: false });
        return promise;
    }

    callSync(method: string, args: unknown[] = []): unknown {
        if (this.failure) throw this.failure;
        if (this.closing && method !== "close") throw new Error("SQLite worker is closing");
        const id = this.nextId++;
        this.worker.postMessage({ id, method, args, sync: true });
        return this.waitSync(id);
    }

    async close(): Promise<void> {
        if (this.closing) return;
        this.closing = true;
        try {
            await this.call("close");
        } finally {
            this.port.close();
            this.syncPort.close();
            await this.worker.terminate();
        }
    }

    closeSync(): void {
        if (this.closing) return;
        this.closing = true;
        try {
            this.callSync("close");
        } finally {
            while (this.pending.size > 0) {
                const received = receiveMessageOnPort(this.port);
                if (!received) break;
                this.settle(received.message as Response);
            }
            if (this.pending.size > 0) this.failAll(new Error(`SQLite worker closed with ${this.pending.size} unsettled request(s)`));
            this.port.close();
            this.syncPort.close();
            void this.worker.terminate();
        }
    }

    private waitSync(id: number): unknown {
        for (;;) {
            if (this.failure) throw this.failure;
            const received = receiveMessageOnPort(this.syncPort);
            if (received) {
                const response = received.message as Response;
                if (response.id !== id) throw new Error(`SQLite worker response id mismatch: ${response.id} !== ${id}`);
                if (response.ok) return response.value;
                throw reviveError(response.error);
            }
            const phase = Atomics.load(this.signal, 0);
            Atomics.wait(this.signal, 0, phase);
        }
    }

    private settle(response: Response): void {
        const pending = this.pending.get(response.id);
        if (!pending) return;
        this.pending.delete(response.id);
        if (this.pending.size === 0) {
            this.port.unref();
            this.worker.unref();
        }
        if (response.ok) pending.resolve(response.value);
        else pending.reject(reviveError(response.error));
    }

    private failAll(error: Error): void {
        this.failure ??= error;
        for (const pending of this.pending.values()) pending.reject(this.failure);
        this.pending.clear();
        this.port.unref();
        this.worker.unref();
        Atomics.add(this.signal, 0, 1);
        Atomics.notify(this.signal, 0);
    }
}

export function openWorkerBackedStore(path: string, engine?: SqliteEngineName, options: WorkerSqliteOptions = {}): { store: UnifiedStore; client: SqliteWorkerClient; reader: UnifiedStore } {
    const client = new SqliteWorkerClient(path, engine, options);
    try {
        const reader = UnifiedStore.openReadOnly(path, engine);
        const store = new Proxy(reader, {
            get(target, property) {
                if (property === "recordEgressTurnAsync") return (input: unknown) => client.call("recordEgressTurn", [input]);
                if (property === "ensureEgressIdentityAsync") return (input: unknown) => client.call("ensureEgressIdentity", [input]);
                const value = Reflect.get(target, property, target);
                if (typeof value !== "function" || typeof property !== "string") return value;
                if (WRITE_METHODS.has(property)) {
                    return (...args: unknown[]) => {
                        const transported = property === "writeUsageStatsBestEffort" ? args.slice(0, 2) : args;
                        return client.callSync(property, transported);
                    };
                }
                return (...args: unknown[]) => {
                    if (property !== "closeReadOnly") client.callSync("barrier");
                    return value.apply(target, args);
                };
            },
        });
        return { store, client, reader };
    } catch (error) {
        void client.close();
        throw error;
    }
}
