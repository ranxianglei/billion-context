import { AsyncLocalStorage } from "node:async_hooks";
import type { FetchOptions } from "./fetch-util.js";

export type FetchTransport = (url: string, options: FetchOptions) => Promise<Response>;

const transports = new AsyncLocalStorage<FetchTransport>();

/** Mark only the Codex WS lane, so its replay compatibility is not applied to
 * generic Responses clients, plugins, or regular HTTP requests. */
const codexWsReplayTransports = new WeakSet<FetchTransport>();

export function markCodexWsReplayTransport(transport: FetchTransport): FetchTransport {
    codexWsReplayTransports.add(transport);
    return transport;
}

export function isCodexWsReplayTransport(): boolean {
    const transport = transports.getStore();
    return transport !== undefined && codexWsReplayTransports.has(transport);
}

export function withFetchTransport<T>(transport: FetchTransport, run: () => T): T {
    return transports.run(transport, run);
}

export function currentFetchTransport(): FetchTransport | undefined {
    return transports.getStore();
}
