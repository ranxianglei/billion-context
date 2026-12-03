// #8187: the process-wide envelope state + the host-agnostic attach helpers.
// docs/envelope-client-spec.md §4: "one instance per process, shared by all
// sessions" — every host integration (pi, dsh, opencode) imports this SAME
// instance; the ack table is keyed by session id, so sessions never collide
// and a session keeps its last-acked id across that host's turns. The pure
// helpers below (MINIMAL_BODY_KEYS / extractSystemContent / buildMinimalBody)
// are shared by every host's attach path so the minimal-body contract has
// exactly one definition.
import { EnvelopeClientState, type EnvPayload } from "./envelope-client.js";

export const envelopeClient = new EnvelopeClientState();

// Vendor keys a minimal envelope body keeps (upstream-call scalars + the
// model's capability surface). Everything else — messages, reasoning_* —
// is dropped: the envelope + the server ledger own the conversation.
// tools / tool_choice / parallel_tool_calls ARE host state, not
// conversation (v5 ruling 2026-11-30 — an agentic turn is dead without the
// tool schemas, same justification as x_bili_system).
export const MINIMAL_BODY_KEYS = [
    "model",
    "stream",
    "stream_options",
    "temperature",
    "top_p",
    "max_tokens",
    "max_completion_tokens",
    "stop",
    "presence_penalty",
    "frequency_penalty",
    "seed",
    "n",
    "user",
    "logit_bias",
    "response_format",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
] as const;

// The leading system/developer block as plain text (string content, or a
// pure-text parts array). undefined = no system block. "" = an exotic
// system (tool-bearing etc.) the minimal body can't carry — the caller
// then keeps the full body.
export function extractSystemContent(payload: Record<string, unknown>): string | undefined {
    const msgs = payload["messages"];
    if (!Array.isArray(msgs)) return undefined;
    for (const m of msgs as Record<string, unknown>[]) {
        if (m === null || typeof m !== "object" || Array.isArray(m)) continue;
        const role = m["role"];
        if (role !== "system" && role !== "developer") break; // leading block only
        const c = m["content"];
        if (typeof c === "string") return c;
        if (
            Array.isArray(c) &&
            c.length > 0 &&
            c.every(
                (p) =>
                    p !== null &&
                    typeof p === "object" &&
                    !Array.isArray(p) &&
                    (p as Record<string, unknown>)["type"] === "text" &&
                    typeof (p as Record<string, unknown>)["text"] === "string",
            )
        ) {
            return (c as Record<string, unknown>[]).map((p) => p["text"] as string).join("");
        }
        return "";
    }
    return undefined;
}

// The minimal envelope body: the vendor scalars the upstream call still
// needs (MINIMAL_BODY_KEYS) + x_bili_system (the leading system block) +
// x_bili_env (the envelope). The vendor `messages` array is dropped — the
// envelope + the server ledger own the conversation.
export function buildMinimalBody(
    payload: Record<string, unknown>,
    sys: string | undefined,
    env: EnvPayload,
): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    for (const k of MINIMAL_BODY_KEYS) {
        if (k in payload) body[k] = payload[k];
    }
    if (sys !== undefined) body["x_bili_system"] = sys;
    body["x_bili_env"] = env;
    return body;
}
