import { log } from "./logger.js";

export interface SummaryWork {
    readonly content: string;
    readonly instructions: string;
    readonly reference?: string;
    readonly minSummaryChars?: number;
    readonly maxSummaryChars?: number;
}

export interface SummaryCandidate {
    summarize(work: Readonly<SummaryWork>, signal: AbortSignal): Promise<string>;
}

export interface SummaryBudget {
    readonly totalTimeoutMs: number;
    readonly targetTimeoutMs: number;
    readonly maxSummaryBytes: number;
}

/** #4833: provenance of an abort raised by the executor itself. A candidate
 *  receives ONLY the executor's per-attempt signal, so a bare `signal.aborted`
 *  cannot tell "our per-target budget expired" from "the whole batch hit its
 *  total deadline" from "the caller's request was torn down" — all three used
 *  to surface as client-abort in the HTTP layer's warn line. The marker rides
 *  `signal.reason` from the aborting controller down to the fetch site. */
type SummaryAbortSource = "target-timeout" | "batch-deadline" | "cancelled";

export class SummaryAbortError extends Error {
    readonly source: SummaryAbortSource;
    constructor(source: SummaryAbortSource) {
        super(`external summary aborted (${source})`);
        this.name = "SummaryAbortError";
        this.source = source;
    }
}

/** Read the executor's abort provenance off a signal. Undefined when the signal
 *  was never aborted or was aborted without our marker (foreign signals keep
 *  the legacy transport classification). */
export function summaryAbortSource(signal: AbortSignal): SummaryAbortSource | undefined {
    const reason: unknown = signal.reason;
    return reason instanceof SummaryAbortError ? reason.source : undefined;
}

/** #4833: human-readable WHY for a timed-out attempt — the source, the budget
 *  it hit, and how much wall-clock the range had burned. Pure numbers and fixed
 *  words; never echoes payload. */
function timeoutDetail(source: SummaryAbortSource, limits: SummaryBudget, elapsedMs: number): string {
    const budgetMs = source === "target-timeout" ? limits.targetTimeoutMs : limits.totalTimeoutMs;
    return `${source} ${budgetMs}ms (elapsed ${Math.round(elapsedMs)}ms)`;
}

/** [#2657] Per-batch pool-size request for the shared queue. The pool grows
 *  to the LARGEST request among in-flight work and returns to its base size
 *  once that work settles — one batch never permanently resizes the pool for
 *  everyone else, so chains with different values can coexist safely. */
interface SummaryPoolOptions {
    readonly concurrency?: number;
}

interface SummaryAttempt {
    readonly targetIndex: number;
    readonly outcome: "success" | "error" | "timeout" | "invalid_summary" | "cancelled";
    /** #3635: WHY an invalid_summary reply was rejected wholesale — before, a
     *  discarded over-cap summary left only this bare outcome as a trace. */
    readonly detail?: string;
}

type ExternalSummaryResult =
    | { status: "success"; summary: string; targetIndex: number; attempts: SummaryAttempt[] }
    | { status: "failed"; reason: "invalid_plan" | "exhausted"; attempts: SummaryAttempt[] }
    | { status: "cancelled" | "deadline"; attempts: SummaryAttempt[] };

export type ExternalSummaryBatchResult =
    | { status: "finished" | "cancelled" | "deadline"; results: ExternalSummaryResult[] }
    | { status: "failed"; reason: "invalid_plan"; results: [] };

type AttemptResult = { kind: "value"; value: string } | { kind: "error"; detail?: string; warnedByCandidate?: boolean } | { kind: "aborted" };
type Release = () => void;
interface Waiter {
    signal: AbortSignal;
    resolve: (release: Release | undefined) => void;
    abort: () => void;
}

function positiveInteger(value: number): boolean {
    return Number.isSafeInteger(value) && value > 0;
}

/** #3635: name WHY a candidate reply failed the length/shape gate. Mirrors the
 *  validator's check order below so the stated reason always matches the cause
 *  that rejected the reply. Pure numbers + fixed words — never echoes payload. */
function invalidSummaryDetail(value: unknown, limits: SummaryBudget, request: Readonly<SummaryWork>): string {
    if (typeof value !== "string" || !value.trim()) return "empty or non-string response";
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > limits.maxSummaryBytes) return `response ${bytes} bytes exceeds byte cap ${limits.maxSummaryBytes}`;
    const chars = value.trim().length;
    const floor = request.minSummaryChars ?? 1;
    if (chars < floor) return `summary ${chars} chars below floor ${floor}`;
    return `summary ${chars} chars exceeds cap ${request.maxSummaryChars}`;
}

/** #6885: a non-fetch rejection's SAFE cause, if it has one. The executor used
 *  to drop every rejection reason, so a sync guard (context budget) or a
 *  post-fetch parse failure left only a bare `tN:error` with no warn line and
 *  no way to tell it from a network death. Only our own fixed error strings
 *  are named — the message itself, which carries no payload, status aside —
 *  so an unknown provider error stays opaque in the result (the no-leak rule
 *  the executor tests pin). `warnedByCandidate` is true for the upstream
 *  rejection, which the HTTP candidate already warns once per attempt with
 *  status + truncated body; the executor must not warn it a second time. */
interface SummaryErrorDetail { readonly detail: string; readonly warnedByCandidate: boolean; }
function summaryErrorDetail(error: unknown): SummaryErrorDetail | undefined {
    const message = error instanceof Error ? error.message : undefined;
    if (message === undefined) return undefined;
    if (message.startsWith("External summary upstream rejected the request with HTTP ")) return { detail: message, warnedByCandidate: true };
    for (const prefix of [
        "Summary attempt cancelled before dispatch",
        "External summary input exceeds the target context budget",
        "External summary response is empty",
        "External summary response exceeds its byte budget",
        "External summary response did not complete",
        "External summary response contains an invalid frame",
        "External summary response contains no summary",
    ]) {
        if (message.startsWith(prefix)) return { detail: message, warnedByCandidate: false };
    }
    return undefined;
}

/** #8080: the HTTP status of an upstream rejection, parsed from the fixed
 *  "External summary upstream rejected the request with HTTP {status}" detail
 *  the HTTP candidate throws. Undefined for any other detail. */
function upstreamRejectionStatus(detail: string | undefined): number | undefined {
    if (detail === undefined) return undefined;
    const prefix = "External summary upstream rejected the request with HTTP ";
    if (!detail.startsWith(prefix)) return undefined;
    const status = Number(detail.slice(prefix.length).trim());
    return Number.isSafeInteger(status) ? status : undefined;
}

/** #8080: a 4xx that is not a rate-limit (429) is a deterministic upstream
 *  rejection — wrong or removed model, bad credentials, bad params. Raising the
 *  budget cannot fix it, so the advice must name it as a configuration problem
 *  instead of recommending a budget increase. 5xx and 429 are transient (the
 *  HTTP layer already retried them) and are not configuration errors. */
function isDeterministicRejection(status: number | undefined): boolean {
    return status !== undefined && status >= 400 && status < 500 && status !== 429;
}

/** #6885: pick the advice a failed compress result carries, from the batch's
 *  own stop reason and attempt outcomes — a timeout/deadline means the budget
 *  ran out, an over-cap rejection means the summary cap, and a named
 *  non-fetch failure means the cause in the attempts, not the cap. The old
 *  text blamed maxSummaryLength for every failure, which sent the operator to
 *  a knob that cannot help a budget or parse failure. */
export function externalSummaryFailureAdvice(batch: ExternalSummaryBatchResult): string {
    const result = batch.status === "failed" ? undefined : (batch.results.find((entry) => entry.status !== "success") ?? batch.results[0]);
    if (result === undefined) return "see the attempt outcomes for the cause.";
    // #8080: a non-retryable upstream 4xx (wrong/removed model, bad credentials)
    // is a configuration problem, not a budget problem — name it and the target
    // FIRST, before the timeout branch can bury it under budget advice. Scan
    // every range's attempts: the 4xx may sit in a later range than the first
    // failing one the timeout branch would surface.
    const rejected = batch.results.flatMap((entry) => entry.attempts)
        .find((attempt) => attempt.outcome === "error" && isDeterministicRejection(upstreamRejectionStatus(attempt.detail)));
    if (rejected !== undefined) {
        return `target t${rejected.targetIndex} was rejected by its upstream with a non-retryable HTTP ${upstreamRejectionStatus(rejected.detail)} — a configuration problem (wrong or removed model, or bad credentials), not a budget problem; raising the budget will not fix it, so fix or remove that target in the external-summary settings.`;
    }
    if (result.status === "deadline" || result.attempts.some((attempt) => attempt.outcome === "timeout")) {
        return "candidates ran out of budget before a summary completed, so raise the external-summary budget (budget.totalTimeoutMs / budget.targetTimeoutMs) or request less via per-range summaryMaxChars.";
    }
    if (result.attempts.some((attempt) => attempt.outcome === "invalid_summary")) {
        return "summaries longer than the configured cap are rejected whole, so raise compress.maxSummaryLength or request less via per-range summaryMaxChars.";
    }
    if (result.attempts.some((attempt) => attempt.outcome === "error" && attempt.detail !== undefined)) {
        return "the attempts below name the failing cause — address that cause; a rejected or unparseable reply is not fixed by raising the summary cap.";
    }
    return "see the attempt outcomes for the cause; raising the summary cap only helps replies rejected for length.";
}

/** #1775/#3635: the length-budget clause every external-summarizer prompt
 *  carries — rendered up front with the EXACT cap the validator enforces, so
 *  the first attempt fits instead of paying full latency for a wholesale-
 *  discarded overshoot. Omitted below the minimum-summary floor (the kernel
 *  minimum-summary gate rejects such output anyway, so the instruction would
 *  be counterproductive) and when the cap is unbounded (<= 0 / Infinity). */
export function summaryLengthBudgetClause(budget: number | undefined, minChars: number): string {
    if (budget === undefined || !Number.isFinite(budget) || budget <= 0 || budget < minChars) return "";
    return `\n\nLENGTH BUDGET: Your ENTIRE response must be AT MOST ${budget} characters total — longer output is rejected by the pipeline. Be dense: compact bullets, no filler or repetition.`;
}

/** Describe why an external-summary batch yielded no usable summary (#2484):
 *  the batch stop reason plus each candidate attempt's outcome, so an operator
 *  can tell timeout / error / cancelled / invalid-plan apart instead of seeing
 *  one opaque "failed or exceeded their budget" line. #3635: invalid_summary
 *  attempts carry their rejection reason in parentheses. */
export function describeExternalSummaryFailure(batch: ExternalSummaryBatchResult): string {
    if (batch.status === "failed") return `batch=failed reason=${batch.reason}`;
    // #2678: multi-range batches report the FIRST failing range, not slot 0 —
    // slot 0 may have succeeded while a later range is what stopped the batch.
    // Single-range callers see identical output (find falls back to results[0]).
    const result = batch.results.find((entry) => entry.status !== "success") ?? batch.results[0];
    if (!result) return `batch=${batch.status} (no result)`;
    const parts = [`batch=${batch.status}`, `result=${result.status}`];
    if (result.status === "failed") parts.push(`reason=${result.reason}`);
    parts.push(`attempts=[${result.attempts.map((a) => `t${a.targetIndex}:${a.outcome}${a.detail ? ` (${a.detail})` : ""}`).join(",")}]`);
    return parts.join(" ");
}

function validBudget(budget: SummaryBudget): boolean {
    return positiveInteger(budget.totalTimeoutMs) && budget.totalTimeoutMs <= 2_147_483_647
        && positiveInteger(budget.targetTimeoutMs) && budget.targetTimeoutMs <= 2_147_483_647
        && positiveInteger(budget.maxSummaryBytes);
}

function awaitAttempt(operation: Promise<AttemptResult>, signal: AbortSignal): Promise<AttemptResult> {
    return new Promise((resolve) => {
        const abort = () => resolve({ kind: "aborted" });
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        void operation.then((result) => {
            signal.removeEventListener("abort", abort);
            resolve(result);
        });
    });
}

/** Internal execution boundary only: adapters resolve wire/auth; callers own fold commits. */
export class ExternalSummaryExecutor {
    private active = 0;
    private readonly waiting: Waiter[] = [];
    private readonly baseConcurrency: number;
    private readonly scopedConcurrency = new Map<number, number>();

    constructor(concurrency: number) {
        if (!positiveInteger(concurrency)) throw new TypeError("Summary concurrency must be a positive integer");
        this.baseConcurrency = concurrency;
    }

    async execute(work: SummaryWork, candidates: readonly SummaryCandidate[], budget: SummaryBudget, signal?: AbortSignal, options?: SummaryPoolOptions): Promise<ExternalSummaryResult> {
        const endScope = this.beginScope(options);
        try {
            return await this.executeUntil(work, candidates, budget, signal);
        } finally {
            endScope();
        }
    }

    async executeBatch(work: readonly SummaryWork[], candidates: readonly SummaryCandidate[], budget: SummaryBudget, signal?: AbortSignal, options?: SummaryPoolOptions): Promise<ExternalSummaryBatchResult> {
        const endScope = this.beginScope(options);
        try {
            return await this.executeBatchInner(work, candidates, budget, signal);
        } finally {
            endScope();
        }
    }

    private async executeBatchInner(work: readonly SummaryWork[], candidates: readonly SummaryCandidate[], budget: SummaryBudget, signal?: AbortSignal): Promise<ExternalSummaryBatchResult> {
        const results: ExternalSummaryResult[] = [];
        if (signal?.aborted) return { status: "cancelled", results };
        const limits = { ...budget };
        if (!validBudget(limits) || work.length === 0 || candidates.length === 0
            || candidates.some((target) => typeof target.summarize !== "function")) {
            return { status: "failed", reason: "invalid_plan", results: [] };
        }
        const deadline = performance.now() + limits.totalTimeoutMs;
        const requests = work.map((request) => Object.freeze({ ...request }));
        const targets = [...candidates];
        // #2667: workers pull indices from a shared counter so one batch runs up
        // to `concurrency` ranges in flight instead of strictly serial — the pool
        // now bounds a batch as well as cross-session calls. Results stay
        // index-aligned with `work`: the reported list is the DENSE PREFIX of
        // settled ranges (downstream zips entries with their work slot), and an
        // early stop (caller abort / any range hitting the shared deadline)
        // leaves unstarted ranges unreported rather than fabricated.
        const completed = new Map<number, ExternalSummaryResult>();
        let itemDeadline = false;
        const stop = new AbortController();
        const onAbort = (): void => stop.abort();
        signal?.addEventListener("abort", onAbort, { once: true });
        const nextIndex = { value: 0 };
        const worker = async (): Promise<void> => {
            for (;;) {
                if (stop.signal.aborted) return;
                const index = nextIndex.value++;
                if (index >= requests.length) return;
                const result = await this.executeUntil(requests[index], targets, limits, signal, deadline);
                completed.set(index, result);
                if (result.status === "deadline") itemDeadline = true;
                if (result.status === "cancelled" || result.status === "deadline") {
                    stop.abort();
                    return;
                }
            }
        };
        try {
            await Promise.all(Array.from({ length: Math.min(this.effectiveConcurrency(), requests.length) }, () => worker()));
        } finally {
            signal?.removeEventListener("abort", onAbort);
        }
        let prefix = 0;
        while (prefix < requests.length && completed.has(prefix)) prefix += 1;
        const settled: ExternalSummaryResult[] = [];
        for (let index = 0; index < prefix; index++) {
            const value = completed.get(index);
            if (value !== undefined) settled.push(value);
        }
        if (signal?.aborted) return { status: "cancelled", results: settled };
        if (itemDeadline || performance.now() >= deadline) return { status: "deadline", results: settled };
        return { status: "finished", results: settled };
    }

    private async executeUntil(work: SummaryWork, candidates: readonly SummaryCandidate[], budget: SummaryBudget, signal?: AbortSignal, sharedDeadline?: number): Promise<ExternalSummaryResult> {
        const attempts: SummaryAttempt[] = [];
        if (signal?.aborted) return { status: "cancelled", attempts };
        const limits = { ...budget };
        if (!validBudget(limits) || !work.content.trim() || !work.instructions.trim()
            || candidates.length === 0 || candidates.some((target) => typeof target.summarize !== "function")) {
            return { status: "failed", reason: "invalid_plan", attempts };
        }
        const targets = [...candidates];
        const request = Object.freeze({ ...work });
        const startedAt = performance.now();
        const overall = new AbortController();
        // #4833: every internal abort carries its provenance so the candidate's
        // warn line names the real source instead of guessing client-abort.
        const cancel = (source: Exclude<SummaryAbortSource, "target-timeout">): void => { if (!overall.signal.aborted) overall.abort(new SummaryAbortError(source)); };
        const onCallerAbort = (): void => cancel("cancelled");
        signal?.addEventListener("abort", onCallerAbort, { once: true });
        if (signal?.aborted) cancel("cancelled");
        const deadline = Math.min(performance.now() + limits.totalTimeoutMs, sharedDeadline ?? Infinity);
        const totalTimer = setTimeout(() => cancel("batch-deadline"), Math.max(0, deadline - performance.now()));
        const stopped = (): ExternalSummaryResult => ({ status: signal?.aborted ? "cancelled" : "deadline", attempts });
        try {
            for (const [targetIndex, target] of targets.entries()) {
                const release = await this.acquire(overall.signal);
                if (performance.now() >= deadline) cancel("batch-deadline");
                if (!release || overall.signal.aborted) {
                    release?.();
                    return stopped();
                }
                const attempt = new AbortController();
                // Propagate the overall abort WITH its reason so the candidate
                // sees which budget (or whose cancellation) killed this attempt.
                const propagateOverall = (): void => { attempt.abort(overall.signal.reason); };
                overall.signal.addEventListener("abort", propagateOverall, { once: true });
                if (overall.signal.aborted) propagateOverall();
                const targetDeadline = performance.now() + limits.targetTimeoutMs;
                const expireTarget = (): void => { attempt.abort(new SummaryAbortError("target-timeout")); };
                const timer = setTimeout(expireTarget, limits.targetTimeoutMs);
                // Retain the permit until the actual call settles, even if it ignores cancellation.
                const operation: Promise<AttemptResult> = Promise.resolve().then(() => {
                    if (performance.now() >= deadline) cancel("batch-deadline");
                    if (performance.now() >= targetDeadline) expireTarget();
                    if (attempt.signal.aborted) throw new Error("Summary attempt cancelled before dispatch");
                    return target.summarize(request, attempt.signal);
                }).then<AttemptResult, AttemptResult>((value) => ({ kind: "value", value }), (error) => {
                    const known = summaryErrorDetail(error);
                    return known === undefined ? { kind: "error" } : { kind: "error", detail: known.detail, warnedByCandidate: known.warnedByCandidate };
                }).finally(release);
                let result: AttemptResult;
                try {
                    result = await awaitAttempt(operation, attempt.signal);
                } finally {
                    clearTimeout(timer);
                    overall.signal.removeEventListener("abort", propagateOverall);
                }
                if (performance.now() >= deadline) cancel("batch-deadline");
                if (overall.signal.aborted) {
                    if (signal?.aborted) attempts.push({ targetIndex, outcome: "cancelled", detail: "caller abort" });
                    else attempts.push({ targetIndex, outcome: "timeout", detail: timeoutDetail(summaryAbortSource(overall.signal) ?? "batch-deadline", limits, performance.now() - startedAt) });
                    return stopped();
                }
                if (performance.now() >= targetDeadline) expireTarget();
                if (result.kind === "aborted" || attempt.signal.aborted) {
                    attempts.push({ targetIndex, outcome: "timeout", detail: timeoutDetail(summaryAbortSource(attempt.signal) ?? "target-timeout", limits, performance.now() - startedAt) });
                } else if (result.kind === "error") {
                    if (result.detail === undefined) {
                        attempts.push({ targetIndex, outcome: "error" });
                    } else {
                        attempts.push({ targetIndex, outcome: "error", detail: result.detail });
                        // #6885: a sync guard or a post-fetch parse failure used
                        // to vanish without any warn line — the candidate logs
                        // its fetch failures, but these never reached one. Log
                        // it once here, unless the candidate already warned
                        // (upstream rejection).
                        if (!result.warnedByCandidate) log("warn", `[external-summary] candidate <t${targetIndex}> failed: ${result.detail}`);
                    }
                } else if (typeof result.value !== "string" || !result.value.trim()
                    || Buffer.byteLength(result.value, "utf8") > limits.maxSummaryBytes
                    || result.value.trim().length < (request.minSummaryChars ?? 1)
                    || ((request.maxSummaryChars ?? 0) > 0 && result.value.trim().length > request.maxSummaryChars!)) {
                    attempts.push({ targetIndex, outcome: "invalid_summary", detail: invalidSummaryDetail(result.value, limits, request) });
                } else {
                    attempts.push({ targetIndex, outcome: "success" });
                    return { status: "success", summary: result.value, targetIndex, attempts };
                }
            }
            return { status: "failed", reason: "exhausted", attempts };
        } finally {
            clearTimeout(totalTimer);
            signal?.removeEventListener("abort", onCallerAbort);
        }
    }

    /** [#2657] Register one batch's pool-size demand for its lifetime; the
     *  returned release restores the previous sizing. No-op when the batch
     *  requests no size (the base pool applies). */
    private beginScope(options?: SummaryPoolOptions): () => void {
        const requested = options?.concurrency;
        if (requested === undefined) return () => {};
        if (!positiveInteger(requested)) throw new TypeError("Summary concurrency must be a positive integer");
        const live = this.scopedConcurrency.get(requested) ?? 0;
        if (live === 0) {
            this.scopedConcurrency.set(requested, 1);
            this.drain();
        } else {
            this.scopedConcurrency.set(requested, live + 1);
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const remaining = (this.scopedConcurrency.get(requested) ?? 1) - 1;
            if (remaining > 0) this.scopedConcurrency.set(requested, remaining);
            else this.scopedConcurrency.delete(requested);
        };
    }

    private effectiveConcurrency(): number {
        let cap = this.baseConcurrency;
        for (const requested of this.scopedConcurrency.keys()) if (requested > cap) cap = requested;
        return cap;
    }

    private acquire(signal: AbortSignal): Promise<Release | undefined> {
        if (signal.aborted) return Promise.resolve(undefined);
        return new Promise((resolve) => {
            const waiter: Waiter = {
                signal, resolve,
                abort: () => {
                    const index = this.waiting.indexOf(waiter);
                    if (index >= 0) this.waiting.splice(index, 1);
                    signal.removeEventListener("abort", waiter.abort);
                    resolve(undefined);
                    this.drain();
                },
            };
            this.waiting.push(waiter);
            signal.addEventListener("abort", waiter.abort, { once: true });
            this.drain();
        });
    }

    private drain(): void {
        while (this.active < this.effectiveConcurrency() && this.waiting.length > 0) {
            const waiter = this.waiting.shift();
            if (!waiter) break;
            waiter.signal.removeEventListener("abort", waiter.abort);
            if (waiter.signal.aborted) {
                waiter.resolve(undefined);
                continue;
            }
            this.active++;
            let released = false;
            waiter.resolve(() => {
                if (released) return;
                released = true;
                this.active--;
                this.drain();
            });
        }
    }
}
