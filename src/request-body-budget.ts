import { limitsOutboundBytes, limitsReceiveBytes } from "./knobs.js";

export const MAX_REQUEST_BYTES = 100 * 1024 * 1024;
export const MAX_DECODED_REQUEST_BYTES = 2 * MAX_REQUEST_BYTES;
const MAX_LARGE_DECODED_REQUESTS = 2;
let largeDecodedRequests = 0;

// #5794: the slot budget above was keyed on limitsReceiveBytes() — whose #3128
// default is 5 GiB — so it could only count a body OVER 5 GiB and the 2-slot
// cap was effectively dead: #5794's 51.2 MiB / 6s-ingest request (29,619
// messages, 54.6% of all local CPU, 747 s event-loop FATAL → #4762 self-restart)
// never consumed a slot. Key the budget on a cost-meaningful threshold
// instead: a decoded body this size costs seconds of single-threaded
// ingest+parse per request, so at most TWO such bodies may be admitted at once
// and the third gets 503 retry-after. The Math.min with limitsReceiveBytes()
// keeps any operator-set SMALLER receive cap binding (strictly stricter, never
// looser than before).

export const LARGE_DECODED_ADMISSION_BYTES = 32 * 1024 * 1024;
const DEFAULT_LARGE_DECODE_WAIT_MS = 15_000;

interface AdmissionWaiter {
    grant(): void;
}

const largeDecodeWaiters: AdmissionWaiter[] = [];

function resolveLargeDecodeWaitMs(overrideMs?: number): number {
    if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs >= 0) {
        return overrideMs;
    }
    const raw = process.env.BILI_LARGE_DECODE_WAIT_MS;
    if (raw !== undefined) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return DEFAULT_LARGE_DECODE_WAIT_MS;
}

function makeAbortError(): Error {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    return err;
}

export class DecodedRequestBusyError extends Error {
    constructor() {
        super("large decoded request budget is busy; retry after an active request finishes");
        this.name = "DecodedRequestBusyError";
    }
}

/** #5794：超过 min(limitsReceiveBytes(), 32MiB) 的解码请求占用超大正文名额；
 *  普通请求不占。阈值取 min 保持单调：运维把接收预算调小时仍按更小者生效，
 *  同时补上 32MiB 成本带（51.2MiB 的请求体一次摄入口约 6s）——旧阈值默认 5GiB，名额实际从未生效。 */
export class DecodedRequestAdmission {
    private admitted = false;
    private readonly exempt: boolean;
    constructor(options?: { exempt?: boolean }) {
        this.exempt = options?.exempt === true;
    }
    private exceedsBand(bytes: number): boolean {
        if (this.exempt) return false;
        return bytes > Math.min(limitsReceiveBytes(), LARGE_DECODED_ADMISSION_BYTES);
    }
    observe(bytes: number): void {
        if (!this.exceedsBand(bytes) || this.admitted) return;
        if (largeDecodedRequests >= MAX_LARGE_DECODED_REQUESTS || largeDecodeWaiters.length > 0) {
            throw new DecodedRequestBusyError();
        }
        largeDecodedRequests++;
        this.admitted = true;
    }
    tryObserve(bytes: number): boolean {
        if (!this.exceedsBand(bytes) || this.admitted) return true;
        if (largeDecodedRequests >= MAX_LARGE_DECODED_REQUESTS || largeDecodeWaiters.length > 0) {
            return false;
        }
        largeDecodedRequests++;
        this.admitted = true;
        return true;
    }
    async waitAndObserve(bytes: number, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
        if (!this.exceedsBand(bytes) || this.admitted) return;
        const signal = opts?.signal;
        if (signal?.aborted) throw makeAbortError();
        if (largeDecodedRequests < MAX_LARGE_DECODED_REQUESTS && largeDecodeWaiters.length === 0) {
            largeDecodedRequests++;
            this.admitted = true;
            return;
        }
        const waitMs = resolveLargeDecodeWaitMs(opts?.timeoutMs);
        if (waitMs <= 0) throw new DecodedRequestBusyError();
        await new Promise<void>((resolve, reject) => {
            let settled = false;
            const waiter: AdmissionWaiter = {
                grant: () => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    this.admitted = true;
                    resolve();
                },
            };
            const removeWaiter = (): void => {
                const idx = largeDecodeWaiters.indexOf(waiter);
                if (idx >= 0) largeDecodeWaiters.splice(idx, 1);
            };
            const onAbort = (): void => {
                if (settled) return;
                settled = true;
                removeWaiter();
                cleanup();
                reject(makeAbortError());
            };
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                removeWaiter();
                cleanup();
                reject(new DecodedRequestBusyError());
            }, waitMs);
            timer.unref?.();
            const cleanup = (): void => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
            };
            if (signal) {
                signal.addEventListener("abort", onAbort, { once: true });
                if (signal.aborted) {
                    onAbort();
                    return;
                }
            }
            largeDecodeWaiters.push(waiter);
        });
    }
    release(): void {
        if (!this.admitted) return;
        this.admitted = false;
        if (largeDecodeWaiters.length > 0) {
            const next = largeDecodeWaiters.shift()!;
            next.grant();
            return;
        }
        largeDecodedRequests--;
    }
}

export class OutboundBodyTooLargeError extends Error {
    constructor(public readonly bytes: number) {
        super(`rebuilt request exceeds ${limitsOutboundBytes()} bytes (${bytes} bytes); reduce historical images or content before retrying`);
        this.name = "OutboundBodyTooLargeError";
    }
}

export function checkOutboundBody(body: unknown): void {
    const bytes = typeof body === "string" ? Buffer.byteLength(body) : Buffer.isBuffer(body) ? body.byteLength : 0;
    if (bytes > limitsOutboundBytes()) throw new OutboundBodyTooLargeError(bytes);
}
