// #766 — Strict Responses backends (DeepSeek) reject a request whose
// function_call_output does not directly follow its call group: a message/reasoning
// item wedged between a call and its output yields "No tool output found for tool
// call <id>" even though both items exist. Enforced at the wire boundary: any such
// trapped item is hoisted just before the earliest call it sits between. No-op on
// healthy input, so well-formed sessions stay byte-stable for the prefix cache.

interface ToolPairItem {
    type?: string;
    call_id?: string;
}

const CALL_TYPES = new Set(["function_call", "custom_tool_call"]);
const OUTPUT_TYPES = new Set(["function_call_output", "custom_tool_call_output"]);

function isCall(type: string | undefined): boolean {
    return type !== undefined && CALL_TYPES.has(type);
}

function isOutput(type: string | undefined): boolean {
    return type !== undefined && OUTPUT_TYPES.has(type);
}

// A call_id is reusable once its output arrives. Index by call position so
// both the separator pass and wire hoist see each completed exchange once.
export function responsesToolPairEnds<T>(
    items: readonly T[], asTool: (item: T) => ToolPairItem | undefined,
): Map<number, number> {
    const pending = new Map<string, { start: number; remaining: number; outputType: string }>();
    const ends = new Map<number, number>();
    for (const [position, item] of items.entries()) {
        const tool = asTool(item);
        if (!tool || typeof tool.call_id !== "string" || !tool.call_id) continue;
        const id = tool.call_id;
        const open = pending.get(id);
        if (isCall(tool.type)) {
            if (open) {
                // Concurrent calls with the same id have no unique owner.
                // Drain their outputs before accepting a new occurrence.
                open.start = -1;
                open.remaining++;
            } else {
                pending.set(id, { start: position, remaining: 1, outputType: tool.type + "_output" });
            }
        } else if (open && isOutput(tool.type)) {
            open.remaining--;
            if (open.remaining > 0) continue;
            pending.delete(id);
            if (open.start >= 0 && tool.type === open.outputType) ends.set(open.start, position);
        }
    }
    return ends;
}

export function hoistTrappedToolItems<T extends ToolPairItem>(items: T[]): T[] {
    const n = items.length;
    if (n < 3) return items;

    const ends = responsesToolPairEnds(items, item => item);
    if (!ends.size) return items;

    // Merge in call order even when parallel outputs arrive in reverse.
    const groups: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < n; start++) {
        const end = ends.get(start);
        if (end === undefined) continue;
        const previous = groups.at(-1);
        if (previous && start < previous.end) previous.end = Math.max(previous.end, end);
        else groups.push({ start, end });
    }

    // Overlapping pairs form one group: hoisting into an earlier pair would create a new trap.
    const hoistBefore = new Array<number | null>(n).fill(null);
    let anyTrapped = false;
    let groupIndex = 0;
    for (let p = 0; p < n; p++) {
        const t = items[p].type;
        if (isCall(t) || isOutput(t)) continue;
        while (groupIndex < groups.length && groups[groupIndex].end <= p) groupIndex++;
        const group = groups[groupIndex];
        if (group && group.start < p) {
            hoistBefore[p] = group.start;
            anyTrapped = true;
        }
    }
    if (!anyTrapped) return items;

    const pendingByTarget = new Map<number, T[]>();
    for (let p = 0; p < n; p++) {
        const target = hoistBefore[p];
        if (target === null) continue;
        const batch = pendingByTarget.get(target);
        if (batch) batch.push(items[p]);
        else pendingByTarget.set(target, [items[p]]);
    }

    const result: T[] = [];
    for (let p = 0; p < n; p++) {
        if (hoistBefore[p] !== null) continue;
        const batch = pendingByTarget.get(p);
        if (batch) for (const item of batch) result.push(item);
        result.push(items[p]);
    }
    return result;
}
