// Replay captured real-client requests (from
// scripts/audit-session-identity-capture.mjs) through bili's REAL identity
// resolvers, to prove each client's wiring actually yields a conversation
// identity — "wired" in a doc is not the same as "works" on the wire.
//
// Usage (from the repo root, needs kernel built once: `npm --prefix kernel run build`):
//   node --import tsx scripts/audit-session-identity-replay.ts <capture.jsonl> [...]
//
// Per request it prints: client (from UA), protocol (from path), the identity
// the resolver chain produces (header → prompt_cache_key → thread_id promotion),
// plus codex turn metadata / claude request-class / claude subagent splits
// where applicable. `NONE→anonymous` means the request would fall through to
// prefix affinity (or the #286 refusal) — fine for anonymous clients, a wiring
// gap for clients that claim to send an id.
//
// Captured files contain auth headers and conversation bodies: keep them out
// of the repo, delete after the audit.
import { readFileSync } from "node:fs";
import {
    claudeRequestClassOf,
    claudeSubagentSplit,
    codexTurnIdentity,
    conversationHeaderSource,
    preferPromptCacheKeyIdentity,
    preferZedThreadIdIdentity,
    type ConversationIdentity,
} from "../src/session-id.ts";

type Entry = { method: string; path: string; headers: Record<string, string>; body?: string };

function protocolOf(path: string): string {
    if (path.includes("/v1/responses")) return "responses";
    if (path.includes("/v1/messages")) return "anthropic";
    if (path.includes("/v1beta/models")) return "google";
    if (path.includes("/chat/completions")) return "openai";
    return "?";
}

function clientOf(h: Record<string, string>): string {
    const ua = h["user-agent"] ?? "";
    if (/codex/i.test(ua)) return "codex " + (ua.match(/([\d.]+)$/)?.[1] ?? "");
    if (/claude-cli/.test(ua)) return "claude " + (ua.match(/claude-cli\/([\d.]+)/)?.[1] ?? "");
    if (/opencode/.test(ua)) return "opencode " + (ua.match(/opencode\/([\d.]+)/)?.[1] ?? "");
    if (/GeminiCLI/.test(ua)) return "gemini-cli " + (ua.match(/GeminiCLI-tui\/([\d.]+)/)?.[1] ?? "");
    if (/iFlow-Cli/.test(ua)) return "iflow " + (ua.match(/iFlow-Cli\/([\d.]+)/)?.[1] ?? "cli");
    return ua.slice(0, 40) || "?";
}

const files = process.argv.slice(2);
if (files.length === 0) {
    console.error("usage: node --import tsx scripts/audit-session-identity-replay.ts <capture.jsonl> [...]");
    process.exit(2);
}

for (const f of files) {
    let entries: Entry[];
    try {
        entries = readFileSync(f, "utf-8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Entry);
    } catch (e) {
        console.log(`\n### ${f}: (unreadable: ${e instanceof Error ? e.message : e})`);
        continue;
    }
    console.log(`\n### ${f} (${entries.length} requests)`);
    let lastClient = "";
    let lastId = "";
    entries.forEach((e, i) => {
        const h = e.headers ?? {};
        const proto = protocolOf(e.path ?? "");
        const client = clientOf(h);
        let body: Record<string, unknown> = {};
        try {
            body = JSON.parse(e.body ?? "{}") as Record<string, unknown>;
        } catch {
            /* truncated bodies still carry the headers — that is the point */
        }

        const conv = conversationHeaderSource(h);
        let identity: ConversationIdentity | undefined = conv
            ? { value: conv.value, source: "header", clientProvided: true }
            : undefined;
        identity = preferPromptCacheKeyIdentity(identity, body as { prompt_cache_key?: unknown });
        if (proto === "google" || proto === "responses") {
            identity = preferZedThreadIdIdentity(identity, body["thread_id"]);
        }
        let extra = "";
        if (proto === "responses") {
            const codex = codexTurnIdentity(h);
            if (codex) extra += ` codexTurn=${JSON.stringify(codex).slice(0, 90)}`;
        }
        if (proto === "anthropic") {
            const rc = claudeRequestClassOf(h);
            if (rc) extra += ` reqClass=${rc}`;
            const sysRaw = body["system"];
            const sysBlocks: string[] = Array.isArray(sysRaw)
                ? sysRaw.map((b) => (typeof b === "string" ? b : ((b as { text?: string })?.text ?? ""))).filter(Boolean)
                : typeof sysRaw === "string"
                  ? [sysRaw]
                  : [];
            if (identity) {
                const split = claudeSubagentSplit(identity.value, h, sysBlocks);
                if (split !== identity.value) extra += ` SPLIT->${split}`;
            }
            if (!h["x-claude-code-request-class"]) extra += " (no request-class header)";
        }
        const idStr = identity
            ? `${identity.value.slice(0, 44)}${identity.value.length > 44 ? "…" : ""} [${identity.source}${identity.clientProvided ? ",client" : ""}]`
            : "NONE→anonymous(pfa/400)";
        const stable = client === lastClient && idStr === lastId ? "  (same as prev)" : "";
        console.log(`  req${String(i).padStart(2)} ${client.padEnd(22)} ${proto.padEnd(9)} ${idStr}${extra}${stable}`);
        lastClient = client;
        lastId = idStr;
    });
}