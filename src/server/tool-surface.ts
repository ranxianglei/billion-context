/**
 * Unified Wire Tool Surface Observer (`src/server/tool-surface.ts`).
 *
 * Single recursive walker across ALL wire tool-declaration locations:
 *  - top-level `tools[]` (Anthropic, OpenAI, Google, Responses)
 *  - Responses `input[].type === "additional_tools"` `.tools[]` (#5527)
 *  - Codex `{ type: "namespace", name, tools[] }` nested namespaces (#3522 / #5592)
 *  - OpenAI `{ type: "function", function: { name } }`
 *  - Google `{ functionDeclarations: [{ name }] }`
 *
 * Replaces duplicated walkers across `lane-decisions.ts`, `inject.ts`, and
 * `session-self-heal.ts` so every gate observes the exact same declared tool
 * surface.
 */

const TOOL_WALK_MAX_DEPTH = 8;
const MCP_BILI_NAMESPACE_NAME = "mcp__bili";

interface ObservedToolEntry {
    /** Bare name on the declaration entry itself (e.g. "exec", "compress", "mcp__bili__compress"). */
    readonly name: string;
    /** Namespace-qualified name when inside `{ type: "namespace", name }` (e.g. "functions.exec", "mcp__bili.compress"). */
    readonly qualifiedName: string;
    /** Entry type when present (e.g. "function", "custom", "namespace"). */
    readonly type?: string;
    /** True when declared inside the exact `mcp__bili` namespace or prefixed with `mcp__bili__`. */
    readonly isMcpBili: boolean;
}

interface ToolSurfaceObservation {
    readonly entries: readonly ObservedToolEntry[];
    /** True when `functions.exec` (custom or function) is declared in tools or `input[].additional_tools`. */
    readonly hasCodexExec: boolean;
    /** True when the fixed bili MCP server is declared (`mcp__bili__*` or namespace `mcp__bili`). */
    readonly declaresMcpBili: boolean;
}

function walkToolList(
    list: unknown,
    namespace: string,
    depth: number,
    inMcpBiliNamespace: boolean,
    out: ObservedToolEntry[],
    state: { hasCodexExec: boolean; declaresMcpBili: boolean },
): void {
    if (!Array.isArray(list) || depth > TOOL_WALK_MAX_DEPTH) return;
    for (const raw of list) {
        if (raw === null || typeof raw !== "object") continue;
        const rec = raw as Record<string, unknown>;
        const type = typeof rec["type"] === "string" ? rec["type"] : undefined;
        const name = typeof rec["name"] === "string" ? rec["name"] : "";

        // Codex MCP namespace container: `{ type: "namespace", name: "mcp__bili" | "functions", tools: [...] }`
        if (type === "namespace" && name.length > 0) {
            const qualifiedNs = namespace ? `${namespace}.${name}` : name;
            const isMcpNs = inMcpBiliNamespace || name === MCP_BILI_NAMESPACE_NAME;
            if (isMcpNs) state.declaresMcpBili = true;
            if (Array.isArray(rec["tools"])) {
                walkToolList(rec["tools"], qualifiedNs, depth + 1, isMcpNs, out, state);
            }
            continue;
        }

        // Responses `additional_tools` item container: `{ type: "additional_tools", tools: [...] }`
        if (type === "additional_tools" && Array.isArray(rec["tools"])) {
            walkToolList(rec["tools"], namespace, depth + 1, inMcpBiliNamespace, out, state);
            continue;
        }

        // Direct flat declaration (Anthropic / Responses / Codex custom/function)
        if (name.length > 0) {
            const qualifiedName = namespace ? `${namespace}.${name}` : name;
            const isMcp = inMcpBiliNamespace || name.startsWith("mcp__bili__") || name === MCP_BILI_NAMESPACE_NAME;
            if (isMcp) state.declaresMcpBili = true;
            if ((type === "custom" || type === "function") && qualifiedName === "functions.exec") {
                state.hasCodexExec = true;
            }
            out.push({ name, qualifiedName, type, isMcpBili: isMcp });
        }

        // OpenAI Chat `{ type: "function", function: { name } }`
        const fn = rec["function"];
        if (fn !== null && typeof fn === "object") {
            const fnName = (fn as Record<string, unknown>)["name"];
            if (typeof fnName === "string" && fnName.length > 0) {
                const qualifiedName = namespace ? `${namespace}.${fnName}` : fnName;
                const isMcp = inMcpBiliNamespace || fnName.startsWith("mcp__bili__");
                if (isMcp) state.declaresMcpBili = true;
                out.push({ name: fnName, qualifiedName, type: "function", isMcpBili: isMcp });
            }
        }

        // Google Gemini `{ functionDeclarations: [{ name }] }`
        const decls = rec["functionDeclarations"];
        if (Array.isArray(decls)) {
            for (const d of decls) {
                if (d === null || typeof d !== "object") continue;
                const dName = (d as Record<string, unknown>)["name"];
                if (typeof dName === "string" && dName.length > 0) {
                    const qualifiedName = namespace ? `${namespace}.${dName}` : dName;
                    const isMcp = inMcpBiliNamespace || dName.startsWith("mcp__bili__");
                    if (isMcp) state.declaresMcpBili = true;
                    out.push({ name: dName, qualifiedName, type: "functionDeclaration", isMcpBili: isMcp });
                }
            }
        }

        // Generic nested `.tools` arrays (non-namespace wrappers)
        if (Array.isArray(rec["tools"])) {
            walkToolList(rec["tools"], namespace, depth + 1, inMcpBiliNamespace, out, state);
        }
    }
}

/** Recursively observe every declared tool across top-level `tools[]`,
 *  Responses `input[].additional_tools`, and Codex `namespace` entries. */
export function observeWireTools(parsed: unknown, protocol?: string): ToolSurfaceObservation {
    const entries: ObservedToolEntry[] = [];
    const state = { hasCodexExec: false, declaresMcpBili: false };
    if (parsed === null || typeof parsed !== "object") {
        return { entries, hasCodexExec: false, declaresMcpBili: false };
    }
    const body = parsed as Record<string, unknown>;
    walkToolList(body["tools"], "", 0, false, entries, state);
    if (protocol === undefined || protocol === "responses") {
        const input = body["input"];
        if (Array.isArray(input)) {
            for (const item of input) {
                if (
                    item !== null &&
                    typeof item === "object" &&
                    (item as Record<string, unknown>)["type"] === "additional_tools"
                ) {
                    walkToolList((item as Record<string, unknown>)["tools"], "", 0, false, entries, state);
                }
            }
        }
    }
    return {
        entries,
        hasCodexExec: state.hasCodexExec,
        declaresMcpBili: state.declaresMcpBili,
    };
}

/** Check whether a raw `tools` array (or full parsed Responses body) declares
 *  Codex `functions.exec`. */
export function hasCodexExecTools(toolsOrBody: unknown): boolean {
    if (Array.isArray(toolsOrBody)) {
        const entries: ObservedToolEntry[] = [];
        const state = { hasCodexExec: false, declaresMcpBili: false };
        walkToolList(toolsOrBody, "", 0, false, entries, state);
        return state.hasCodexExec;
    }
    return observeWireTools(toolsOrBody, "responses").hasCodexExec;
}
