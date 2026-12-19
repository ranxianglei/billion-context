import type { PluginMessage } from "../server/prepare-core.js";
import type { PluginPrepareResponse } from "../plugin-prepare.js";

const DIRECT_PREPARE_PROVIDERS = new Set(["google-ai-plan"]);
const HOST_MSG_ID_RE = /^msg_[A-Za-z0-9]+$/;
const ACP_SUMMARY_PREFIX = "acp_summary_";

type OpencodeContextPart = {
    type: string;
    text?: unknown;
    id?: unknown;
    name?: unknown;
    input?: unknown;
    result?: unknown;
    encrypted?: unknown;
    media?: unknown;
    ignored?: unknown;
    synthetic?: unknown;
    [key: string]: unknown;
};

type OpencodeContextMessage = {
    id?: string;
    role: string;
    content?: unknown;
    [key: string]: unknown;
};

export type OpencodeSystemItem = {
    type?: string;
    text?: string;
    [key: string]: unknown;
};

export type OpencodeContextEvent = {
    sessionID?: string;
    agent?: string;
    model?: { providerID?: string; id?: string; variant?: string };
    system?: OpencodeSystemItem[];
    messages?: OpencodeContextMessage[];
};

export function shouldUseDirectPrepare(providerID: string | undefined): boolean {
    return typeof providerID === "string" && DIRECT_PREPARE_PROVIDERS.has(providerID);
}

export function extractOpencodeSystemText(system: readonly OpencodeSystemItem[] | undefined): string {
    if (!Array.isArray(system)) return "";
    const parts: string[] = [];
    for (const item of system) {
        if (item && typeof item.text === "string" && item.text.length > 0) {
            parts.push(item.text);
        }
    }
    return parts.join("\n\n");
}

function stablePartId(baseId: string, ordinal: number): string {
    if (!baseId) return "";
    return ordinal === 0 ? baseId : `${baseId}#p${ordinal}`;
}

function serializeValue(v: unknown): string {
    if (typeof v === "string") return v;
    if (v === undefined || v === null) return "";
    try {
        return JSON.stringify(v);
    } catch {
        return String(v);
    }
}

function extractToolResultText(raw: unknown): { text: string; isError: boolean } {
    if (typeof raw === "string") return { text: raw, isError: false };
    if (raw === null || typeof raw !== "object") return { text: serializeValue(raw), isError: false };
    const r = raw as Record<string, unknown>;
    const isError = r.type === "error";
    if (typeof r.value === "string") return { text: r.value, isError };
    if (Array.isArray(r.value)) {
        const chunks: string[] = [];
        for (const item of r.value) {
            if (item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string") {
                chunks.push((item as Record<string, unknown>).text as string);
            } else {
                chunks.push(serializeValue(item));
            }
        }
        return { text: chunks.join("\n"), isError };
    }
    if (r.value !== undefined) return { text: serializeValue(r.value), isError };
    return { text: serializeValue(raw), isError };
}

function extractImagePart(mediaRaw: unknown): { mediaType?: string; base64?: string } | undefined {
    if (mediaRaw === null || typeof mediaRaw !== "object") return undefined;
    const media = mediaRaw as Record<string, unknown>;
    if (media.kind !== "image") return undefined;
    const mediaType = typeof media.mediaType === "string" ? media.mediaType : undefined;
    let base64: string | undefined;
    const src = media.source;
    if (src && typeof src === "object") {
        const s = src as Record<string, unknown>;
        if (s.type === "base64" && typeof s.data === "string") {
            base64 = s.data;
        } else if (typeof s.base64 === "string") {
            base64 = s.base64;
        }
    }
    return { mediaType, base64 };
}

export function opencodeMessagesToPluginMessages(messages: readonly OpencodeContextMessage[]): PluginMessage[] {
    const out: PluginMessage[] = [];
    for (let wireIndex = 0; wireIndex < messages.length; wireIndex++) {
        const msg = messages[wireIndex];
        if (!msg || typeof msg !== "object") continue;
        const role = msg.role;
        if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "system") continue;
        const baseId = typeof msg.id === "string" && HOST_MSG_ID_RE.test(msg.id) ? msg.id : "";
        const content = msg.content;
        if (typeof content === "string") {
            out.push({
                id: stablePartId(baseId, 0),
                role,
                contentType: "text",
                text: content,
                wireIndex,
            });
            continue;
        }
        if (!Array.isArray(content)) continue;
        let ordinal = 0;
        const emittedBefore = out.length;
        for (const rawPart of content) {
            if (rawPart === null || typeof rawPart !== "object") continue;
            const part = rawPart as OpencodeContextPart;
            switch (part.type) {
                case "text": {
                    if (part.ignored === true) continue;
                    const text = typeof part.text === "string" ? part.text : "";
                    out.push({
                        id: stablePartId(baseId, ordinal++),
                        role,
                        contentType: "text",
                        text,
                        wireIndex,
                    });
                    break;
                }
                case "reasoning": {
                    const text = typeof part.text === "string" ? part.text : "";
                    const encrypted = typeof part.encrypted === "string" ? part.encrypted : undefined;
                    const pm: PluginMessage = {
                        id: stablePartId(baseId, ordinal++),
                        role: "assistant",
                        contentType: "reasoning",
                        text,
                        wireIndex,
                    };
                    if (text.length === 0 && encrypted && encrypted.length > 0) {
                        pm.thinkingTokens = Math.max(1, Math.ceil(encrypted.length / 4));
                    }
                    out.push(pm);
                    break;
                }
                case "tool-call": {
                    const callId = typeof part.id === "string" ? part.id : undefined;
                    const toolName = typeof part.name === "string" ? part.name : undefined;
                    out.push({
                        id: stablePartId(baseId, ordinal++),
                        role: "assistant",
                        contentType: "tool-call",
                        toolCallId: callId,
                        toolName,
                        text: serializeValue(part.input),
                        wireIndex,
                    });
                    break;
                }
                case "tool-result": {
                    const callId = typeof part.id === "string" ? part.id : undefined;
                    const toolName = typeof part.name === "string" ? part.name : undefined;
                    const { text, isError } = extractToolResultText(part.result);
                    const pm: PluginMessage = {
                        id: stablePartId(baseId, ordinal++),
                        role: "tool",
                        contentType: "tool-result",
                        toolCallId: callId,
                        toolName,
                        text,
                        wireIndex,
                    };
                    if (isError) pm.toolIsError = true;
                    out.push(pm);
                    break;
                }
                case "media": {
                    const img = extractImagePart(part.media);
                    const pm: PluginMessage = {
                        id: stablePartId(baseId, ordinal++),
                        role: role === "assistant" ? "assistant" : "user",
                        contentType: "text",
                        text: img ? "[image]" : "[media]",
                        wireIndex,
                    };
                    if (img) {
                        pm.imagePart = true;
                        if (img.mediaType) pm.imageMediaType = img.mediaType;
                        if (img.base64) pm.imageBase64 = img.base64;
                    }
                    out.push(pm);
                    break;
                }
                default:
                    break;
            }
        }
        if (out.length === emittedBefore && role === "system") {
            out.push({
                id: stablePartId(baseId, 0),
                role: "system",
                contentType: "text",
                text: "",
                wireIndex,
            });
        }
    }
    return out;
}

function updateToolResultPartText(part: OpencodeContextPart, nextText: string): OpencodeContextPart {
    const { text: origText } = extractToolResultText(part.result);
    if (nextText === origText) return part;
    const raw = part.result;
    if (typeof raw === "string") {
        return { ...part, result: nextText };
    }
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
        const r = raw as Record<string, unknown>;
        if (typeof r.value === "string") {
            return { ...part, result: { ...r, value: nextText } };
        }
        if (Array.isArray(r.value)) {
            const items = r.value as unknown[];
            const nonText = items.filter((item) => !(item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string"));
            return {
                ...part,
                result: {
                    ...r,
                    value: [{ type: "text", text: nextText }, ...nonText],
                },
            };
        }
    }
    return part;
}

function projectedPartDescriptor(part: OpencodeContextPart): { contentType: "text" | "reasoning" | "tool-call" | "tool-result"; toolCallId?: string; isImage?: boolean } | null {
    switch (part.type) {
        case "text":
            return part.ignored === true ? null : { contentType: "text" };
        case "reasoning":
            return { contentType: "reasoning" };
        case "tool-call":
            return { contentType: "tool-call", toolCallId: typeof part.id === "string" ? part.id : undefined };
        case "tool-result":
            return { contentType: "tool-result", toolCallId: typeof part.id === "string" ? part.id : undefined };
        case "media":
            return { contentType: "text", isImage: extractImagePart(part.media) !== undefined };
        default:
            return null;
    }
}

function spliceOriginalMessageWithGroup(
    orig: OpencodeContextMessage,
    group: readonly PluginMessage[],
): OpencodeContextMessage | null {
    if (typeof orig.content === "string") {
        const upd = group.find((m) => m.contentType === "text" && m.imagePart !== true && typeof m.text === "string");
        if (!upd || upd.text === orig.content) return orig;
        return { ...orig, content: upd.text };
    }
    if (!Array.isArray(orig.content)) return orig;

    const baseId = typeof orig.id === "string" && HOST_MSG_ID_RE.test(orig.id) ? orig.id : "";
    const byId = new Map<string, PluginMessage>();
    if (baseId.length > 0) {
        for (const m of group) {
            if (typeof m.id === "string" && m.id.length > 0) byId.set(m.id, m);
        }
    }
    const usedGroupIndices = new Set<number>();
    const matchByOrder = (desc: { contentType: string; toolCallId?: string; isImage?: boolean }): PluginMessage | undefined => {
        for (let gi = 0; gi < group.length; gi++) {
            if (usedGroupIndices.has(gi)) continue;
            const g = group[gi]!;
            if (g.contentType !== desc.contentType) continue;
            if (desc.toolCallId !== undefined && g.toolCallId !== desc.toolCallId) continue;
            if (desc.isImage === true && g.imagePart !== true) continue;
            usedGroupIndices.add(gi);
            return g;
        }
        return undefined;
    };

    let ordinal = 0;
    let changed = false;
    let hadNonReasoningProjected = false;
    let keptNonReasoningProjected = false;
    let projectedCount = 0;
    const nextParts: unknown[] = [];

    for (const rawPart of orig.content) {
        if (rawPart === null || typeof rawPart !== "object") {
            nextParts.push(rawPart);
            continue;
        }
        const part = rawPart as OpencodeContextPart;
        const desc = projectedPartDescriptor(part);
        if (desc === null) {
            nextParts.push(rawPart);
            continue;
        }
        projectedCount++;
        if (desc.contentType !== "reasoning") hadNonReasoningProjected = true;
        const expectedId = stablePartId(baseId, ordinal++);
        const upd = expectedId.length > 0 ? byId.get(expectedId) : matchByOrder(desc);
        if (!upd) {
            // Part was folded/hidden by the kernel (e.g. consumed compress tool-call, absorbed call, mid-element fold).
            changed = true;
            continue;
        }
        if (desc.contentType !== "reasoning") keptNonReasoningProjected = true;
        if (part.type === "text" && typeof upd.text === "string" && upd.text !== part.text) {
            changed = true;
            nextParts.push({ ...part, text: upd.text });
        } else if (part.type === "tool-result" && typeof upd.text === "string") {
            const updatedPart = updateToolResultPartText(part, upd.text);
            if (updatedPart !== part) changed = true;
            nextParts.push(updatedPart);
        } else {
            // reasoning, tool-call, media, and unchanged text/tool-result keep exact object identity (signatures intact).
            nextParts.push(rawPart);
        }
    }

    if (projectedCount === 0) {
        // Synthetic placeholder (e.g. mid-conversation system message carrying tools only) stays intact.
        return orig;
    }
    if (nextParts.length === 0) return null;
    // If an assistant message had tool-call/text parts and ALL non-reasoning parts were pruned by the kernel
    // (e.g. hidden consumed compress call), drop the orphaned reasoning-only shell rather than sending a bare thought turn.
    if (orig.role === "assistant" && hadNonReasoningProjected && !keptNonReasoningProjected) {
        return null;
    }
    return changed ? { ...orig, content: nextParts } : orig;
}

export function applyPrepareResultToOpencodeContext(
    event: OpencodeContextEvent,
    result: PluginPrepareResponse,
): void {
    if (result.passthrough) return;
    if (!Array.isArray(event.messages)) return;
    const origMessages = event.messages.slice();
    const rebuilt: OpencodeContextMessage[] = [];

    let i = 0;
    while (i < result.messages.length) {
        const cur = result.messages[i]!;
        if (typeof cur.wireIndex === "number" && cur.wireIndex >= 0 && cur.wireIndex < origMessages.length) {
            const wi = cur.wireIndex;
            const group: PluginMessage[] = [cur];
            while (i + 1 < result.messages.length && result.messages[i + 1]!.wireIndex === wi) {
                i++;
                group.push(result.messages[i]!);
            }
            const orig = origMessages[wi];
            if (orig) {
                const spliced = spliceOriginalMessageWithGroup(orig, group);
                if (spliced !== null) rebuilt.push(spliced);
            }
        } else if (
            cur.id.startsWith(ACP_SUMMARY_PREFIX)
            || (typeof cur.summaryOfBlockId === "string" && cur.summaryOfBlockId.length > 0)
            || (typeof cur.text === "string" && cur.text.length > 0)
        ) {
            rebuilt.push({
                role: cur.role === "assistant" ? "assistant" : "user",
                content: [{ type: "text", text: cur.text ?? "" }],
            });
        }
        i++;
    }

    if (result.nudge && typeof result.nudge.text === "string" && result.nudge.text.length > 0) {
        rebuilt.push({
            role: "user",
            content: [{ type: "text", text: result.nudge.text }],
        });
    }

    event.messages.length = 0;
    event.messages.push(...rebuilt);

    if (typeof result.systemAppend === "string" && result.systemAppend.length > 0 && Array.isArray(event.system)) {
        event.system.push({ type: "text", text: result.systemAppend });
    }
}
