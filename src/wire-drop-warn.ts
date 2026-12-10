// #1205: the acp-kernel openai wire codec used to keep only text parts —
// plus image_url parts on user messages — silently dropping every other
// content-part type on the parse→rebuild round trip (DeepSeek's default
// attachment flow sends {"type":"file","file_id":…} parts, so the model
// never saw the pixels). acp-kernel 0.0.85 (PR #365) fixed the dominant
// class: user-message content parts are ALL carried through verbatim via the
// rawOpenaiContentParts sidecar, so user messages no longer drop anything.
// The remaining drop class is assistant/tool roles plus the LEADING
// system/developer run: the codec still reduces those to text-only
// (stringContent), so parts riding them (assistant-carried
// images/attachments some clients emit) still vanish. Mid-conversation
// system/developer messages ride verbatim via the rawOpenaiMessage sidecar
// since #4166 and no longer belong to the drop class. One exception:
// #6875 carries DSH read_image attachment parts ({type:"image",
// attachment:{attachmentId}}) on TOOL results through the
// rawOpenaiContentParts sidecar, so those are preserved, not dropped.
// This detector scans the RAW body for that surviving drop class so the
// proxy can log a one-time warn instead of staying silent.

function isObj(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null;
}

// #6875: mirror of the codec's isDshAttachmentPart (kernel/src/wire/openai.ts)
// — a {type:"image", attachment:{attachmentId}} part rides the tool-result
// sidecar instead of being dropped, so the detector must not count it.
function isDshAttachmentPart(p: Record<string, unknown>): boolean {
    if (p.type !== "image") return false;
    const attachment = p.attachment;
    if (!isObj(attachment)) return false;
    const id = attachment.attachmentId;
    return typeof id === "string" && id.length > 0;
}

interface DroppedOpenaiPartsReport {
    count: number;
    types: string[];
    firstIndex: number;
}

// Kernel 0.0.85+/0.0.150: assistant/tool roles and the leading system/developer
// run still go through text-only reduction (stringContent), so only text
// survives there (mid system/developer ride the rawOpenaiMessage sidecar, #4166).
const DEFAULT_PRESERVED = new Set(["text"]);

export function droppedOpenaiParts(body: unknown): DroppedOpenaiPartsReport | null {
    if (!isObj(body)) return null;
    const messages = body.messages;
    if (!Array.isArray(messages)) return null;
    let count = 0;
    const types = new Set<string>();
    let firstIndex = -1;
    let pastHead = false;
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!isObj(m)) continue;
        const isSysDev = m.role === "system" || m.role === "developer";
        if (isSysDev && pastHead) continue;
        if (!isSysDev) pastHead = true;
        if (!Array.isArray(m.content)) continue;
        if (m.role === "user") continue;
        for (const p of m.content) {
            if (!isObj(p) || DEFAULT_PRESERVED.has(typeof p.type === "string" ? p.type : "<no-type>")) continue;
            // #6875: a DSH attachment part on a tool result is preserved by
            // the codec (rawOpenaiContentParts sidecar) — not dropped. The
            // codec keeps the shape ONLY on tool results, so the skip is
            // scoped to that role; on any other role the part is still
            // reduced away and must be counted.
            if (m.role === "tool" && isDshAttachmentPart(p)) continue;
            count++;
            types.add(typeof p.type === "string" ? p.type : "<no-type>");
            if (firstIndex < 0) firstIndex = i;
        }
    }
    return count > 0 ? { count, types: [...types].sort(), firstIndex } : null;
}
