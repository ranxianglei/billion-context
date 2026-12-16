// Explicit opt-in host-local entry. Not mounted by the default bili bundle.
import { prepare, verify } from "./dsh-compress-history.js";
import type { CompressContext, CompressInvocation, CompressOutcome } from "./dsh-compress-types.js";

export const name = "bili-command-compress";
export const inject = ["commands", "sessions", "tokenMeter"];

const failure = (text: string): CompressOutcome => ({ kind: "error", text });
const format = (n: number): string => n.toLocaleString("en-US");

export async function executeCompress(ctx: CompressContext, invocation: CompressInvocation): Promise<CompressOutcome> {
    const { agent, commandId, signal } = invocation;
    if (invocation.rawInput?.trim() || invocation.attachments?.length) return failure("Use /compress alone, without arguments or attachments.");
    if (!commandId || !signal || !agent?.id || typeof agent.runMaintenance !== "function" || typeof ctx.sessions?.flush !== "function" ||
        typeof ctx.tokenMeter?.measure !== "function" || typeof ctx.tokenMeter?.estimateMessage !== "function") {
        return failure("This DSH build does not expose the maintenance and token-meter APIs required by /compress. History was not changed.");
    }
    let entered = false, writing = false, committed = false, saved = false;
    try {
        signal.throwIfAborted();
        return await agent.runMaintenance(async lease => {
            entered = true;
            const joint = AbortSignal.any([signal, lease]);
            joint.throwIfAborted();
            const session = agent.session;
            if (session.id !== agent.id || session.header.version !== 4) return failure("Session identity or format is unsupported. History was not changed.");
            // A title observer may append during flush. Capture seq only after it.
            const initial = session.seq;
            const durable = await ctx.sessions.flush(session);
            joint.throwIfAborted();
            const base = session.seq;
            const events = await session.readEvents(0, base);
            joint.throwIfAborted();
            if (events.length !== base || session.seq !== base || events.slice(initial).some(e => e.type !== "session/title")) return failure("Session changed while reading. History was not changed.");
            const plan = prepare(session, events, ctx.tokenMeter, commandId);
            if (!plan.batch.length) return { kind: "success", text: "No old records can be safely reduced. User messages, recent steps and existing checkpoints were retained." };
            if (!durable) return failure("The host could not confirm the original history was saved. Nothing was compacted.");
            joint.throwIfAborted();
            // No await between revision check and the host's prevalidated batch.
            if (session.seq !== base || agent.session !== session) return failure("Session changed. No checkpoint was written.");
            writing = true;
            session.append(plan.batch);
            committed = true;
            saved = await ctx.sessions.flush(session);
            if (!saved) return failure("Compaction was written but persistence is unconfirmed. Inspect the session before retrying.");
            const written = await session.readEvents(base, base + plan.batch.length);
            const after = verify(session, plan, ctx.tokenMeter, written);
            const actions: string[] = [];
            if (plan.folded) actions.push(`${format(plan.folded)} old records replaced by lossy local extracts`);
            if (plan.offloaded) actions.push(`${format(plan.offloaded)} old tool images offloaded (${format(plan.imageBytes)} original bytes)`);
            const usage = after.totalTokens === plan.before.totalTokens ? "host token estimate unchanged" :
                `host estimate ${format(plan.before.totalTokens)} → ${format(after.totalTokens)} tokens`;
            const media = plan.offloaded ? " Image references remain; access to the files depends on host storage." : "";
            return { kind: "success", text: `DSH local compaction saved: ${actions.join("; ")}; ${usage}. This changes future replay. The original message events remain in the DSH log.${media} No model was called.` };
        });
    } catch (error) {
        if (committed) return failure(`Compaction was written; ${saved ? "saved, but readback verification failed" : "persistence is unconfirmed"}. Inspect the session before retrying.`);
        if (writing) return failure("The host did not confirm the write. Inspect the session before retrying.");
        if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return failure("Compaction cancelled. History was not changed.");
        if (!entered) return failure("Stop the current response or wait for the session to become idle, then run /compress.");
        return failure("Could not validate this session. Check for unfinished turns, tool calls or compaction. Nothing was written by /compress.");
    }
}

export function apply(ctx: CompressContext): void {
    const active = new Set<Promise<CompressOutcome>>();
    const handler = (invocation: CompressInvocation): Promise<CompressOutcome> => {
        const operation = executeCompress(ctx, invocation);
        active.add(operation);
        const retire = () => { active.delete(operation); };
        void operation.then(retire, retire);
        return operation;
    };
    ctx.effect(function* () {
        yield async () => { await Promise.allSettled(active); };
        yield ctx.commands.register({ definitionId: "billion-context/dsh-compress", name: "compress",
            description: "Permanently shorten replay with lossy extracts and omit old tool images (idle session, no model)", recordInput: false, handler });
    }, "bili /compress lifecycle");
}
