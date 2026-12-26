// #3662: the always-on half of the #3354 compaction gate. bili-native used to
// own BOTH the load-time overlay and the service the four web-profile presets
// inject — so disabling or kill-switching it removed the service and left the
// presets pending forever, bricking session creation. The overlay now lives in
// this separate entry, which has no dependencies of its own and therefore
// activates whenever the bundle patch / launcher overlay is mounted, whatever
// bili-native's state. It registers the transform and provides the gate
// service atomically (the #3354 ordering guarantee survives the split);
// WHETHER the transform actually disables rows is decided per process by the
// verdict bili-native declares — see dsh-compaction-disable.ts.
import {
    hostPlaneOverrideLostWarning,
    hostPlaneRowsMissingAutoFalse,
    registerCompactionDisable,
    type CompactionDisableHost,
} from "./dsh-compaction-disable.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { logHostEvent } from "./host-log.js";

/** What the #7113 scan needs from the host loader (never a hard dependency:
 *  a required `loader` here would restore the #3662 failure mode — this entry
 *  would pend and the presets would keep waiting on a service it never
 *  publishes). */
export type LoaderFace = { loader?: { entries?: () => Iterable<unknown> } };

type GateContext = CompactionDisableHost & {
    inject?: (deps: string[], callback: (inner: LoaderFace) => void) => unknown;
};

export const name = "bili-compaction-gate";
export const inject: string[] = [];

/** Boot-time alarm text for a profile whose host-plane override is gone
 *  (null = the declaration survived, or the row is stock-disabled). */
export function hostPlaneWarningFor(inner: LoaderFace): string | null {
    const entries = inner.loader?.entries?.();
    if (entries === undefined) return null;
    const lost = hostPlaneRowsMissingAutoFalse(entries);
    return lost.length === 0 ? null : hostPlaneOverrideLostWarning(lost);
}

export function apply(ctx: GateContext): void {
    installAcpMeter(ctx);
    registerCompactionDisable(ctx);
    ctx.inject?.(["loader"], (inner) => {
        const warning = hostPlaneWarningFor(inner);
        if (warning !== null) logHostEvent("warn", "bili-compaction-gate", warning);
    });
}

type Receipt = { folded: boolean };
type Session = object;
type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalTokens?: number };
type Delivery = { session: Session; seq: number; usage: Usage; used?: number };
type Meter = { measure(session: Session): { totalTokens: number } };
type AcpHost = {
    fiber: { entry?: { options?: { name?: string; isolate?: { tokenMeter?: boolean } } } };
    sessions: { get(sid: string): Session | undefined };
    provide(name: string, value: unknown): void;
    on(name: string, fn: (...args: any[]) => unknown, options?: unknown): () => void;
};

// DSH normalizes cached input into disjoint buckets. Reasoning is already
// included in output. Match the meter's post-response occupancy convention.
function occupancy(usage: Usage): number | undefined {
    const { inputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens, totalTokens } = usage;
    if (![inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) return;
    const prompt = inputTokens + cacheReadTokens + cacheWriteTokens;
    const used = prompt + outputTokens;
    if (prompt > 0 && Number.isSafeInteger(used) && (totalTokens === undefined || totalTokens === used)) return used;
}

function installAcpMeter(ctx: GateContext): void {
    if (!ctx.get || !ctx.on) return;
    // Cordis exposes the registering context as the receiver. Install only
    // inside the bridge's private scope, never on the shared TokenMeter.
    const on = ctx.on.bind(ctx) as AcpHost["on"];
    const installed = new WeakSet<object>();
    on("internal/listener", function (this: AcpHost, name, listener, options) {
        if (name !== "session/event") return;
        const entry = this.fiber?.entry?.options;
        if (entry?.name !== "@deepseek-ai/dsh-acp" || entry.isolate?.tokenMeter !== true) return;
        if (installed.has(this.fiber)) return;
        installed.add(this.fiber);
        const delivery = new AsyncLocalStorage<Delivery>();
        const attempts = new WeakMap<Session, Map<string, Receipt>>();
        const committing = new WeakMap<Session, Delivery>();
        const waiting = new WeakMap<Session, Set<Receipt>>();
        const sessions = this.sessions;
        this.provide("biliAcpUsage", {
            // live.start() precedes iteration, including when another
            // waterfall listener lazily enters the rest of llm/stream.
            claim(sid: string) {
                const session = sessions.get(sid);
                if (!session) return;
                const candidates = waiting.get(session);
                if (!candidates) return;
                waiting.delete(session);
                if (candidates.size === 1) return candidates.values().next().value;
            },
        });
        // The stock service may still be booting during ACP registration.
        // With no host meter ACP normally omits usage_update altogether.
        const acp = this;
        let provided = false;
        function ensureMeter() {
            if (provided) return;
            const stock = ctx.get?.("tokenMeter") as Meter | undefined;
            if (!stock) return;
            acp.provide("tokenMeter", {
                measure(session: Session) {
                    const current = delivery.getStore();
                    if (current?.session === session && current.used !== undefined) return { totalTokens: current.used };
                    return stock.measure(session);
                },
            });
            provided = true;
        }
        this.on("agent/assistant-stream", ({ agent, frame }) => {
            if (frame.type === "chunk") return;
            const session: Session = agent.session;
            if (frame.type === "start") {
                const receipt = { folded: false };
                const candidates = waiting.get(session) ?? new Set<Receipt>();
                candidates.add(receipt);
                waiting.set(session, candidates);
                const map = attempts.get(session) ?? new Map<string, Receipt>();
                map.set(frame.attemptId, receipt);
                attempts.set(session, map);
            } else if (frame.type === "end") {
                const map = attempts.get(session);
                const receipt = map?.get(frame.attemptId);
                map?.delete(frame.attemptId);
                const candidates = waiting.get(session);
                if (receipt && candidates?.delete(receipt) && !candidates.size) waiting.delete(session);
                const current = committing.get(session);
                committing.delete(session);
                if (current && receipt?.folded && frame.outcome.kind === "committed"
                    && frame.outcome.eventType === "assistant/message" && frame.outcome.seq === current.seq) {
                    current.used = occupancy(current.usage);
                }
            }
        });
        // Session.append emits before the attempt end frame. ACP queues
        // conversion on outputTail, so bind the exact event across awaits.
        return this.on(name, function (this: unknown, session: Session, event) {
            if (event.type === "assistant/message") ensureMeter();
            if (event.type !== "assistant/message" || event.data.interrupted || !event.data.usage)
                return listener.call(this, session, event);
            const current: Delivery = { session, seq: event.seq, usage: event.data.usage };
            committing.set(session, current);
            return delivery.run(current, () => listener.call(this, session, event));
        }, options);
    }, { global: true });
}
