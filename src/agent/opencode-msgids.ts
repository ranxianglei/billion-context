// #4491 host wiring (opencode): client msgIds for incremental-lane turns.
//
// Two opencode host seams carry the host's own message ids (msg_ + base62
// tail, zero reuse observed across 378K messages; a streaming-settled
// message re-fires under the SAME id with grown content — edit semantics
// the server-side history reconciles, so each harvester only ever stores
// the LATEST fire per session):
//   • V1 (`opencode` ≤1.x): `experimental.chat.messages.transform` fires
//     per LLM request with `{ info, parts }[]`.
//   • V2 (`opencode` ≥2.0): `ctx.session.hook("context")` fires right
//     before every provider request assembly with the full conversation
//     list `{ id, role, content }[]` (roles user/assistant/tool) plus
//     sessionID — verified live on 2.0.4, anthropic AND openai-compatible
//     providers alike. (The V2 `http.request` seam itself sees only the
//     final wire body; ids reach the planner through this harvest.)
//
// Alignment is proof, not guesswork (宁可降级不可错位): ids ride only when
// every harvested message provably lowers onto the wire 1:1 — same role
// (host `tool` normalizes to wire `user`) and an exactly-equal ordered
// token sequence, where each token fingerprints one semantic part:
//   t␀<text>            text blocks (byte-compared, cache_control ignored)
//   c␀<id>␀<name>       assistant tool call ↔ wire tool_use (anchored by the
//                      provider-unique tool-use id, not input bytes — the
//                      id IS the identity; input lowering fidelity varies)
//   r␀<id>␀<err>        tool result ↔ wire tool_result (same anchor)
//   o:r                 reasoning part ↔ thinking/redacted_thinking block
//   o:m                 media part ↔ image/document block
// Host bookkeeping parts that never reach the wire (step markers,
// snapshots, patches) are skipped on the host side; ANY other unrecognized
// part type, a missing or foreign-shaped id, a count/role/token mismatch,
// or duplicate ids drops the WHOLE field and the turn rides exactly as
// before (content-derived identities). Order-preserving lowering plus
// per-position equality makes the positional pairing safe; a compensating
// merge+split that still byte-matches every position can only swap ids
// between identical-fingerprint content, which the ledger joins as one.

interface HarvestedEntry {
    /** Host message id; "" when unusable (missing/foreign-shaped) — poisons
     *  alignment for any list containing it, never the lane itself. */
    id: string;
    /** Derivable wire shape ({role, ordered part tokens}), or null when
     *  this message cannot be proven to lower 1:1 onto one wire message. */
    shape: { role: "user" | "assistant"; toks: string[] } | null;
}

const MAX_SESSIONS = 256;
const harvests = new Map<string, { at: number; entries: HarvestedEntry[] }>();

/** Host bookkeeping parts that produce no wire block — present in the host
 *  store (and in these events) but rendered client-side only. */
const NOISE_PART_TYPES = new Set(["step-start", "step-finish", "snapshot", "patch"]);

const T = "\u0000"; // token separator — cannot appear in well-formed JSON text

function str(v: unknown): string | undefined {
    return typeof v === "string" ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> | undefined {
    return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

/** Tokenize ONE host part (V1 `{ parts }` and V2 `{ content }` share the
 *  relevant fields). Returns the token, `false` for known-noise parts, or
 *  `null` when the part type cannot be proven to lower onto the wire. */
function hostPartToken(part: unknown, hostRole: string): string | false | null {
    const p = obj(part);
    if (p === undefined) return null;
    const type = str(p.type);
    switch (type) {
        case "text": {
            if (p.ignored === true || p.synthetic === true) return null; // never reaches the model
            const text = str(p.text);
            return text === undefined ? null : `t${T}${text}`;
        }
        case "reasoning":
            return "o:r";
        case "file":
        case "image":
            return "o:m";
        // V2 ai-sdk style tool parts.
        case "tool-call": {
            const id = str(p.id);
            const name = str(p.name);
            if (id === undefined || name === undefined) return null;
            return `c${T}${id}${T}${name}`;
        }
        case "tool-result": {
            const id = str(p.id);
            if (id === undefined) return null;
            const result = obj(p.result);
            const isErr = result?.type === "error";
            return `r${T}${id}${T}${isErr ? "1" : "0"}`;
        }
        // V1 legacy tool part: lives on the assistant (call) or user/tool
        // (settled result) side — anchored by callID either way.
        case "tool": {
            const id = str(p.callID) ?? str(p.id);
            if (id === undefined) return null;
            if (hostRole === "assistant") {
                const name = str(p.tool) ?? "";
                return `c${T}${id}${T}${name}`;
            }
            const state = obj(p.state);
            const isErr = state?.status === "error";
            return `r${T}${id}${T}${isErr ? "1" : "0"}`;
        }
        default:
            return type !== undefined && NOISE_PART_TYPES.has(type) ? false : null;
    }
}

/** Normalize one harvested host message (either seam's element shape) to
 *  { id, shape }. Never throws — unparseable elements poison their own
 *  session's alignment only. */
export function deriveOpencodeEntry(raw: unknown): HarvestedEntry {
    const holder = obj(raw);
    // V1: { info: { id, role }, parts: [...] }; V2 context: { id, role, content: [...] }.
    const info = holder === undefined ? undefined : obj(holder.info);
    const idSrc = holder === undefined ? undefined : str(holder.id) ?? str(info?.id);
    // JUST SEND (owner principle 2026-12-11 / AGENTS.md principle 0): the id
    // rides verbatim — no client-side charset/shape filter. Whether an id is
    // acceptable is the SERVER's call (its light check rejects only empty,
    // reserved-prefix, and whitespace/control ids); a foreign-shaped id the
    // server accepts must not be blanked here, or one odd id would drop the
    // whole turn's envelope (#8552 all-or-nothing, reintroduced through the
    // empty-id bail).
    const id = idSrc ?? "";
    const roleRaw = info?.role ?? holder?.role;
    const parts = holder?.parts ?? holder?.content;
    if (!Array.isArray(parts)) return { id, shape: null };
    // Host `tool` messages lower onto wire `user` tool_result blocks.
    const normRole = roleRaw === "user" || roleRaw === "assistant" ? roleRaw : roleRaw === "tool" ? "user" : undefined;
    if (normRole === undefined) return { id, shape: null };
    const toks: string[] = [];
    for (const part of parts) {
        const tok = hostPartToken(part, String(roleRaw));
        if (tok === null) return { id, shape: null };
        if (tok !== false) toks.push(tok);
    }
    return { id, shape: { role: normRole, toks } };
}

/** Record the latest id-bearing fire for one session (V1 messages.transform
 *  or V2 "context"). The host's outgoing messages are left untouched —
 *  harvesting never mutates. */
export function harvestOpencodeMsgIds(sid: string | undefined, messages: unknown): void {
    if (typeof sid !== "string" || sid.length === 0 || !Array.isArray(messages)) return;
    if (!harvests.has(sid) && harvests.size >= MAX_SESSIONS) {
        let oldestKey: string | undefined;
        let oldestAt = Number.POSITIVE_INFINITY;
        for (const [key, entry] of harvests) {
            if (entry.at < oldestAt) { oldestAt = entry.at; oldestKey = key; }
        }
        if (oldestKey !== undefined) harvests.delete(oldestKey);
    }
    harvests.set(sid, { at: Date.now(), entries: harvestEntries(messages) });
}

/** Whole-tool-group msgid inheritance (owner ruling 2026-12-15, #8696
 *  follow-up): a tool-result message that carries NO host id of its own
 *  (id === "") reuses the id of the assistant message that issued the tool
 *  call it answers — the whole group (assistant + its tool results) then
 *  shares one msgid, and the server's pin accepts that as ONE group
 *  (duplicate-within-group is legal there; a non-group duplicate is a
 *  protocol error). The join key is the call id: an assistant tool-call
 *  part's `id` === the tool-result part's `id` (V2 `tool-result` / V1 legacy
 *  `tool` part's `callID ?? id`). A tool result that ALREADY has its own id
 *  keeps it (never overwritten); an unprovable chain falls back to ""
 *  exactly as before (graceful — the server's pin then degrades that turn).
 *  This is what keeps a tool-result-ending turn from producing the "" envelope
 *  anchor that #8696 had to paper over with a create fallback. */
function harvestEntries(messages: unknown[]): HarvestedEntry[] {
    // Pass 1: call id -> the id of the assistant message owning that call.
    const ownerByCallId = new Map<string, string>();
    for (const raw of messages) {
        const holder = obj(raw);
        if (holder === undefined) continue;
        const info = obj(holder.info);
        if ((info?.role ?? holder.role) !== "assistant") continue;
        const msgId = str(holder.id) ?? str(info?.id);
        if (msgId === undefined || msgId === "") continue;
        const parts = holder.parts ?? holder.content;
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
            const cid = callIdOfPart(part);
            if (cid !== undefined) ownerByCallId.set(cid, msgId);
        }
    }
    // Pass 2: derive entries; an id-less tool-result message inherits its
    // owning assistant's msgid (shape is untouched — only the id changes).
    return messages.map((raw) => {
        const entry = deriveOpencodeEntry(raw);
        if (entry.id !== "") return entry;
        const holder = obj(raw);
        if (holder === undefined) return entry;
        const info = obj(holder.info);
        if ((info?.role ?? holder.role) !== "tool") return entry;
        const parts = holder.parts ?? holder.content;
        if (!Array.isArray(parts)) return entry;
        for (const part of parts) {
            const cid = callIdOfPart(part);
            if (cid === undefined) continue;
            const owner = ownerByCallId.get(cid);
            if (owner !== undefined) return { id: owner, shape: entry.shape };
        }
        return entry;
    });
}

/** The call id a tool part anchors on — mirrors hostPartToken's id
 *  extraction: V2 `tool-call`/`tool-result` use `id`; the V1 legacy `tool`
 *  part uses `callID` (falling back to `id`). */
function callIdOfPart(part: unknown): string | undefined {
    const p = obj(part);
    if (p === undefined) return undefined;
    const type = str(p.type);
    if (type === "tool-call" || type === "tool-result") return str(p.id);
    if (type === "tool") return str(p.callID) ?? str(p.id);
    return undefined;
}

/** Token for one ANTHROPIC-WIRE content block, or null when the block type
 *  cannot be matched against a host part. */
function wireBlockToken(block: unknown): string | null {
    const b = obj(block);
    if (b === undefined) return null;
    switch (b.type) {
        case "text": {
            const text = str(b.text);
            return text === undefined ? null : `t${T}${text}`;
        }
        case "tool_use": {
            const id = str(b.id);
            const name = str(b.name);
            return id === undefined || name === undefined ? null : `c${T}${id}${T}${name}`;
        }
        case "tool_result": {
            const id = str(b.tool_use_id);
            return id === undefined ? null : `r${T}${id}${T}${b.is_error === true ? "1" : "0"}`;
        }
        case "thinking":
        case "redacted_thinking":
            return "o:r";
        case "image":
        case "document":
            return "o:m";
        default:
            // server_tool_use / tool_reference / anything newer: no proven
            // host counterpart — degrade this turn rather than misalign.
            return null;
    }
}

/** Token sequence of one ANTHROPIC-WIRE message, or null on any unmatchable
 *  block. */
function wireContentToks(content: unknown): string[] | null {
    if (typeof content === "string") return [`t${T}${content}`];
    if (!Array.isArray(content)) return null;
    const toks: string[] = [];
    for (const block of content) {
        const tok = wireBlockToken(block);
        if (tok === null) return null;
        toks.push(tok);
    }
    return toks;
}

/** Token sequence of one OPENAI-WIRE message, or null on any unmatchable
 *  field. Mirrors the host token alphabet (t/c/r/o) so the SAME harvest can
 *  be proven against an OpenAI-compatible provider wire — the gate's
 *  opencode lanes run openai-compatible endpoints, and #8xxx (owner
 *  2026-12-09) made every un-stamped turn a hard 400, so a missing openai
 *  prover bricks the lane.
 *
 *  Wire shape differences vs the anthropic wire this must absorb:
 *   - tool results are standalone `role:"tool"` messages keyed by
 *     `tool_call_id` (anthropic nests `tool_result` blocks inside user msgs);
 *   - assistant tool calls live in a sibling `tool_calls` array, not in
 *     `content` (content carries only text/media blocks);
 *   - a leading `system`/`developer` run sits INSIDE `messages` (anthropic
 *     hoists it to a top-level `system` field) — the kernel hoists it out of
 *     the id space, so the aligner skips it (see alignedMsgIdsForOpenAiWire). */
function openAiContentToks(content: unknown): string[] | null {
    if (content === undefined || content === null) return [];
    if (typeof content === "string") return [`t${T}${content}`];
    if (!Array.isArray(content)) return null;
    const toks: string[] = [];
    for (const block of content) {
        const b = obj(block);
        if (b === undefined) return null;
        const type = str(b.type);
        if (type === "text") {
            const text = str(b.text);
            if (text === undefined) return null;
            toks.push(`t${T}${text}`);
        } else if (type === "image_url" || type === "input_image" || type === "file") {
            toks.push("o:m");
        } else {
            // refusal / unknown block: no proven host counterpart.
            return null;
        }
    }
    return toks;
}

function openAiWireToks(msg: Record<string, unknown>): string[] | null {
    const role = str(msg.role);
    if (role === "tool") {
        const id = str(msg.tool_call_id);
        if (id === undefined) return null;
        // The OpenAI wire carries NO error flag on a tool message, so this
        // token omits it; openAiTokMatches compares the call-id anchor.
        return [`r${T}${id}`];
    }
    if (role === "assistant") {
        const toks = openAiContentToks(msg.content);
        if (toks === null) return null;
        const toolCalls = msg.tool_calls;
        if (toolCalls !== undefined && toolCalls !== null) {
            if (!Array.isArray(toolCalls)) return null;
            for (const tc of toolCalls) {
                const tco = obj(tc);
                const id = tco === undefined ? undefined : str(tco.id);
                const fn = tco === undefined ? undefined : obj(tco.function);
                const name = fn === undefined ? undefined : str(fn.name);
                if (id === undefined || name === undefined) return null;
                toks.push(`c${T}${id}${T}${name}`);
            }
        }
        return toks;
    }
    if (role === "user") return openAiContentToks(msg.content);
    return null;
}

/** Compare one openai-wire token against the harvested host token. Tool
 *  results match on the provider-unique call-id anchor ONLY (the wire lacks
 *  the error flag the harvest carries); every other token is byte-equal. */
function openAiTokMatches(wireTok: string, harvestTok: string): boolean {
    if (wireTok === harvestTok) return true;
    const RPFX = `r${T}`;
    if (wireTok.startsWith(RPFX) && harvestTok.startsWith(RPFX)) {
        const wireId = wireTok.slice(RPFX.length);
        const harvestRest = harvestTok.slice(RPFX.length);
        return harvestRest === wireId || harvestRest.startsWith(wireId + T);
    }
    return false;
}

/** Client ids for one OPENAI-WIRE `messages` array (leading system/developer
 *  run skipped — it is hoisted out of the id space). JUST SEND: the harvested
 *  ids go out verbatim — no content/role/duplicate/count proof (owner
 *  principle 2026-12-11: the client never guesses, never proves, never cares
 *  whether the lists line up). The leading run is skipped because the kernel
 *  hoists it out of the id space, so the harvested list pairs with the
 *  conversation slice; correctness is the SERVER's call. */
export function alignedMsgIdsForOpenAiWire(sid: string, wire: unknown): string[] | undefined {
    const stored = harvests.get(sid);
    if (stored === undefined || !Array.isArray(wire)) return undefined;
    // JUST SEND: the harvested list already pairs with the conversation slice
    // (the kernel hoists the leading system run out of the id space), so the
    // ids ride verbatim — no content/role/count proof, no leading-run dance.
    return stored.entries.map((e) => e.id);
}

/** Client ids for one GOOGLE-WIRE `contents` array. JUST SEND: the harvested
 *  ids go out verbatim — no content/role/count proof (owner principle
 *  2026-12-11: the client never guesses, never proves, never cares whether the
 *  lists line up). The google wire differs from the openai wire in WHERE the
 *  system prompt rides: google carries it in the top-level `systemInstruction`
 *  field and NEVER inside `contents`, while the kernel hoists the leading
 *  system run out of the id space — so the harvested list pairs with
 *  `contents` 1:1 with no leading-run skip needed (zipWireEntries does not
 *  skip a lead run for the google wire, and `contents` has none to skip).
 *  Correctness is the SERVER's call. Mirrors alignedMsgIdsForOpenAiWire. */
export function alignedMsgIdsForGoogleWire(sid: string, contents: unknown): string[] | undefined {
    const stored = harvests.get(sid);
    if (stored === undefined || !Array.isArray(contents)) return undefined;
    return stored.entries.map((e) => e.id);
}

/** Token sequence of one RESPONSES-WIRE message item's `content`, or null on
 *  any unmatchable block. Mirrors the host token alphabet (t/o) so the SAME
 *  harvest proves onto the responses wire: input_text/output_text/text → t␀text,
 *  input_image/output_image/input_file/file → o:m. (The Responses API has no
 *  tool-call-in-content form — calls ride in sibling function_call items, so
 *  this never emits c␀/r␀ tokens.) */
function responsesContentToks(content: unknown): string[] | null {
    if (content === undefined || content === null) return [];
    if (typeof content === "string") return [`t${T}${content}`];
    if (!Array.isArray(content)) return null;
    const toks: string[] = [];
    for (const block of content) {
        const b = obj(block);
        if (b === undefined) return null;
        const type = str(b.type);
        if (type === "input_text" || type === "output_text" || type === "text") {
            const text = str(b.text);
            if (text === undefined) return null;
            toks.push(`t${T}${text}`);
        } else if (type === "input_image" || type === "output_image" || type === "input_file" || type === "file") {
            toks.push("o:m");
        } else {
            // reasoning summary / refusal / unknown block: no proven host
            // counterpart in the harvest — degrade rather than misalign.
            return null;
        }
    }
    return toks;
}

/** Client ids for one RESPONSES-WIRE `input` array, or undefined when
 *  alignment cannot be proven. Same all-or-nothing contract as
 *  alignedMsgIdsForWire, with two responses-specific wrinkles:
 *   - ONE assistant host message splits into SEVERAL wire items (a message
 *     item per text block + a function_call item per tool call), so ids are
 *     ELEMENT-aligned (one per wire item) and the call items ride on the
 *     owning assistant's id via an fc budget — mirroring pi's
 *     laneMsgIdsForResponsesWire/walkSlots, but token-proven against the
 *     harvest instead of positionally;
 *   - the leading system/developer run rides the `instructions` field, never
 *     the entries — a system/developer MESSAGE item in `input` has no harvest
 *     counterpart and bails (the kernel's zipWireEntries does not skip a lead
 *     run for the responses wire).
 *  Reasoning items carry no content fingerprint, so they prove nothing — but
 *  each still takes an id slot (riding the current assistant entry's id) so
 *  `ids` stays 1:1 with `input` for zipWireEntries; a reasoning-only assistant
 *  turn (every harvest token o:r) consumes its entry on the reasoning item.
 *  Server-side items (local_shell_call, file_search_call) have no proven host
 *  counterpart → those turns degrade.
 *  opencode2's responses mode is stateless (store=false, no
 *  previous_response_id), so `input` carries the FULL conversation and every
 *  harvest entry must be consumed. */
export function alignedMsgIdsForResponsesWire(sid: string, input: unknown): string[] | undefined {
    const stored = harvests.get(sid);
    if (stored === undefined || !Array.isArray(input) || input.length === 0) return undefined;
    for (const it of input) if (typeof it !== "object" || it === null) return undefined;
    const entries = stored.entries;
    const ids: string[] = [];
    let p = 0; // harvest-entry pointer
    // The host context hook may record the system prompt as a leading
    // system/developer message; deriveOpencodeEntry maps those to shape:null
    // (no wire counterpart — the prompt rides x_bili_system / the server's
    // systemParts hoist, envelope.ts assertLaneWireEntry). Skip those leading
    // shape:null harvest entries so the first user/assistant wire item aligns
    // with the first content-bearing harvest entry. A no-op when the harvest
    // carries no system message.
    while (p < entries.length && entries[p].shape === null) p++;
    let fcBudget = 0; // function_call items still owed by the current assistant
    let fcOwnerId: string | null = null;
    let curCToks: string[] = []; // current assistant entry's c␀ tokens (call proof)
    let curCIdx = 0;
    const cToksOf = (e: HarvestedEntry): string[] => e.shape === null ? [] : e.shape.toks.filter((t) => t.startsWith(`c${T}`));
    for (let i = 0; i < input.length; i++) {
        const it = input[i] as Record<string, unknown>;
        const type = str(it.type);
        if (type === "message") {
            const role = str(it.role);
            if (role === "system" || role === "developer") {
                // opencode2 puts its system prompt at `input[0]` as a
                // developer message. The server rejects system/developer in
                // envelope entries (it rides x_bili_system / the server's own
                // systemParts hoist — envelope.ts assertLaneWireEntry), and the
                // harvest's leading shape:null counterpart (if the host recorded
                // the prompt) was skipped above. Skip it while still in the
                // leading run; a system/developer item mid-conversation is
                // structural drift → degrade.
                if (ids.length === 0) continue;
                return undefined;
            }
            if (role !== "user" && role !== "assistant") return undefined;
            const entry = p < entries.length ? entries[p] : undefined;
            if (entry === undefined || entry.id === "" || entry.shape === null) return undefined;
            const toks = responsesContentToks(it.content);
            if (toks === null) return undefined;
            if (role === "user") {
                // A plain user entry carries t␀/o:m tokens; a tool-result entry
                // (harvest normalizes host `tool` → wire `user`) carries r␀ and
                // is consumed by a function_call_output item instead.
                if (entry.shape.role !== "user") return undefined;
                if (entry.shape.toks.some((t) => t.startsWith(`r${T}`))) return undefined;
                if (toks.length !== entry.shape.toks.length) return undefined;
                for (let j = 0; j < toks.length; j++) if (toks[j] !== entry.shape.toks[j]) return undefined;
            } else {
                if (entry.shape.role !== "assistant") return undefined;
                curCToks = cToksOf(entry);
                curCIdx = 0;
                // The message item proves the entry's text/media tokens; the
                // c␀ tokens ride the sibling function_call items, and o:r
                // (reasoning) is proven by the sibling reasoning item — neither
                // participates here (reasoning carries no content fingerprint).
                const msgToks = entry.shape.toks.filter((t) => !t.startsWith(`c${T}`) && t !== "o:r");
                if (toks.length !== msgToks.length) return undefined;
                for (let j = 0; j < toks.length; j++) if (toks[j] !== msgToks[j]) return undefined;
                fcBudget = curCToks.length;
                fcOwnerId = entry.id;
            }
            ids.push(entry.id);
            p++;
            continue;
        }
        if (type === "function_call" || type === "custom_tool_call") {
            const callId = str(it.call_id);
            const name = str(it.name);
            if (callId === undefined || name === undefined) return undefined;
            const want = `c${T}${callId}${T}${name}`;
            if (fcBudget > 0) {
                // Ride on the current owner; prove call_id+name against its next c␀.
                if (curCToks[curCIdx] !== want) return undefined;
                curCIdx++;
                fcBudget--;
                ids.push(fcOwnerId as string);
            } else if (p < entries.length && entries[p].shape !== null && entries[p].shape!.role === "assistant") {
                // A function_call with no preceding message item starts the
                // assistant turn (tool-call-only assistant): consume the entry.
                const entry = entries[p];
                curCToks = cToksOf(entry);
                curCIdx = 0;
                if (curCToks[curCIdx] !== want) return undefined;
                curCIdx++;
                fcBudget = Math.max(0, curCToks.length - 1);
                fcOwnerId = entry.id;
                ids.push(entry.id);
                p++;
            } else {
                return undefined;
            }
            continue;
        }
        if (type === "function_call_output" || type === "custom_tool_call_output") {
            const entry = p < entries.length ? entries[p] : undefined;
            if (entry === undefined || entry.id === "" || entry.shape === null) return undefined;
            if (entry.shape.role !== "user") return undefined; // tool results normalize to user
            const rToks = entry.shape.toks.filter((t) => t.startsWith(`r${T}`));
            if (rToks.length !== 1) return undefined; // one tool result per entry (merged results bail)
            const callId = str(it.call_id);
            if (callId === undefined) return undefined;
            // The harvest r␀ token carries id+error flag, NOT the output text;
            // the wire function_call_output carries call_id but no error flag —
            // match on the call-id anchor only (same contract as the openai
            // wire's tool message via openAiTokMatches).
            if (!openAiTokMatches(`r${T}${callId}`, rToks[0])) return undefined;
            ids.push(entry.id);
            p++;
            fcBudget = 0;
            continue;
        }
        if (type === "reasoning") {
            // A reasoning item carries no content fingerprint of its own (the
            // harvest's o:r is a bare marker), so it proves nothing — but it
            // MUST still occupy an id slot to keep `ids` 1:1 with the `input`
            // items (the kernel's zipWireEntries rejects a length mismatch, so
            // dropping the slot would bail the whole envelope). A reasoning
            // item belongs to the CURRENT assistant turn (entries[p]):
            //   - reasoning-only assistant turn (every harvest token o:r): no
            //     sibling message/function_call item exists to ride, so the
            //     entry is consumed here;
            //   - reasoning alongside text/calls: it RIDES the assistant
            //     entry's id (peek — the entry is NOT consumed; the sibling
            //     message item, or a leading function_call, consumes it and
            //     pushes the same id). Several reasoning items each take a
            //     slot. The responses wire orders an assistant turn
            //     reasoning-first, so the entry is always still at p here.
            const e = p < entries.length ? entries[p] : undefined;
            if (e === undefined || e.id === "" || e.shape === null || e.shape.role !== "assistant") {
                return undefined; // no assistant entry to ride → structural drift
            }
            ids.push(e.id);
            if (e.shape.toks.length > 0 && e.shape.toks.every((t) => t === "o:r")) p++;
            continue;
        }
        // local_shell_call / file_search_call / item_reference / …:
        // no proven host counterpart in the toks harvest → degrade this turn.
        return undefined;
    }
    // Stateless responses (store=false): `input` is the full conversation, so
    // every harvest entry must be consumed. A leftover entry means structural
    // drift (or a delta wire) → refuse rather than misalign.
    if (p < entries.length) return undefined;
    return ids;
}

/** Format-agnostic entry point for the envelope seam: extract the
 *  conversation from a request body and lower harvested ids onto it. Tries
 *  the responses lowering first (`input`), then anthropic/openai (`messages`),
 *  then google (`contents`). Under JUST SEND (owner principle 2026-12-11) the
 *  openai/anthropic/google lanes send the harvested ids verbatim — pairing and
 *  validity are the SERVER's call; the responses lane remains token-proven.
 *  All four wire shapes now lower, so a google turn rides its ids instead of
 *  degrading at the universal egress gate.
 *
 *  Returns undefined (whole turn degrades) when no harvest exists or the
 *  conversation shape is unhandled. */
export function alignedMsgIdsForWireAuto(sid: string, payload: unknown): string[] | undefined {
    const p = obj(payload);
    if (p === undefined) return undefined;
    if (Array.isArray(p.input)) return alignedMsgIdsForResponsesWire(sid, p.input);
    const messages = p.messages;
    if (Array.isArray(messages)) {
        return alignedMsgIdsForWire(sid, messages) ?? alignedMsgIdsForOpenAiWire(sid, messages);
    }
    if (Array.isArray(p.contents)) return alignedMsgIdsForGoogleWire(sid, p.contents);
    return undefined;
}

/** Client ids for the FULL wire message list of one planned turn.
 *  JUST SEND: the harvested ids go out verbatim — no content/role/duplicate
 *  proof, no all-or-nothing degrade, and NO client-side count proof either
 *  (§14 / owner principle 2026-12-11: the client never guesses, never proves,
 *  never falls back). The positional-pairing structural floor (different-length
 *  arrays are unpairable) is enforced DOWNSTREAM by the SDK zip
 *  (envelope-attach.ts zipWireEntries), and correctness is the SERVER's call. */
export function alignedMsgIdsForWire(sid: string, wire: unknown): string[] | undefined {
    const stored = harvests.get(sid);
    if (stored === undefined || !Array.isArray(wire)) return undefined;
    return stored.entries.map((e) => e.id);
}

/** Test hook: drop all harvested sessions (module state across suites). */
export function __resetOpencodeMsgIdsForTests(): void {
    harvests.clear();
}
