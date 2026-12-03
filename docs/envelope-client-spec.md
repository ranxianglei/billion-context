# Envelope client spec (discussions/7978)

> **Status: normative, v5 (2026-11-30, owner ruling).** The single id protocol:
> one conversation, one id space, one protocol — no parallel id channels, no
> silent degrade. Server side: `docs/egress-plane.md` §envelope +
> `src/server/envelope.ts`. This page is the CONTRACT for client integrators.
>
> **v5 change (2026-11-30):** entries are **OpenAI wire messages** (element-
> granular ids), not core messages. This lets the envelope carry agentic
> conversations — reasoning + tool_calls + tool-results + image parts — which
> v4's core entries could not (a wire element splits into several cores; one
> entry id must map to exactly one ledger element). Version skew is explicit:
> v4 core-shaped entries are a hard `400 envelope_malformed`, and the client
> then disables the session and falls back to the legacy full-resend lane.

The envelope turns "who am I / what did you already store from me" from a
per-channel best-effort into a two-command protocol: the client declares its
branch (create) or declares its anchor + the new tail (append); the server
aligns against its egress ledger, either confirms with `x-bili-ack` or hard-
refuses with `400`. There is exactly one recovery path inside the protocol:
send `create` again. There is exactly one escape outside it: a `400
envelope_malformed` disables the session on the client (legacy lane).

## 1. What a client must provide (two seams only)

An integration is a fill-in-the-blanks job. A host needs to supply:

1. **Branch extraction** — the conversation as **wire elements** with stable
   element ids: `[{ id, msg }]`, where
   - `id` is a stable string for that **wire element**: unchanged across
     retries of the same element, unique within the session, never re-issued.
     It is the client's own memory of "what I sent"; the server never hands
     ids out. One id per WIRE element (a `messages` entry) — NOT per kernel
     core: the server splits one wire element into several cores (reasoning /
     text / tool-call), and the ledger's derived sibling rows (`<id>#p1`,
     …) are server-owned.
   - `msg` is the element's **OpenAI wire message** — the same bytes that
     ride `messages` at that position ({role, content: string|parts,
     tool_calls?, tool_call_id?, reasoning_content?}). The server
     canonicalizes with the kernel codec; it does not store client bytes.
   - The leading system/developer run is NOT an entry — it rides
     `x_bili_system` (see §2).
   - In the reference integration (pi) the element ids come from the lane
     walker (`laneMsgIdsForOpenAiWire` + `coreAlignEnvelopeIds` — the same
     machinery the legacy full-resend stamp uses): the proof is positional
     and all-or-nothing; if it fails, the session stays on the legacy path
     for that turn.
2. **Response hook** — for every model request it sent, observe
   `(status, headers)` and hand them to the SDK.

That is the whole integration. No storage, no state of the server, no
fallback logic — the SDK holds all of it.

## 2. Wire contract (host-agnostic)

**Scope: the OpenAI lane only.** `x_bili_env` is accepted on
`/chat/completions` (the openai wire format). On any other lane the field is
stripped and the request hard-fails `400 envelope_malformed` ("only accepted
on the OpenAI lane") — a message-less minimal body relayed verbatim upstream
would be an undiagnosable 400 from the model, never from the proxy. A client
that only stamps openai-wire requests (the gate in the reference
integration) never sees this.

Outbound request — the **minimal body** (owner ruling 2026-11-30: envelope
sessions ship ONLY our fields — no vendor `messages`):

```jsonc
{
  "model": "…",              // kept: the upstream call needs it
  "stream": true,            // kept: generation scalars, as usual
  // …other generation scalars (temperature, top_p, …) as usual…
  "tools": [ … ],            // kept (v5): the model's capability surface —
  "tool_choice": "…",        // host state, like x_bili_system; agentic
  "parallel_tool_calls": true// turns cannot emit tool calls without it
  "x_bili_system": "…",      // optional: the leading system block (string)
  "x_bili_env": {
    "v": 1,
    "cmd": "create" | "append",
    "anchorId": "<element id, append only>",
    "entries": [
      { "id": "u1", "msg": { "role": "user", "content": "…" } },
      { "id": "a1", "msg": { "role": "assistant", "content": "…", "tool_calls": [ … ] } }
    ]
  }
}
```

- The vendor `messages` array is **absent**. The conversation lives in
  `x_bili_env.entries` (create) or in the server's own ledger (append).
  Sending both is malformed.
- `create`: `entries` = the full branch, in wire order. The server records
  it in the egress ledger (one element id per wire element; split elements
  get server-derived `#pN` core rows under the same element id).
- `append`: `entries` = ONLY the elements after `anchorId`. The anchor
  element's bytes stay in the server's ledger and are never re-sent.
  `anchorId` is an **id, not a re-sent row** — the server looks it up in its
  own live ledger (last occurrence — a multi-core element spans consecutive
  rows sharing the element id) and rebuilds the wire from its own rows up to
  the anchor (byte-exact; not byte-exact → `envelope_reanchor` → the client
  re-creates, which converges in one turn). The tail length must match the
  wire elements actually produced (an entry that canonicalizes to nothing is
  a `400 envelope_malformed`).
- `x_bili_system`: the leading system/developer block as plain text.
  System content is host runtime state the ledger never stores (the ledger
  is conversation rows only), so it rides its own field — never as an
  `entries` row (system entries are a malformed 400).
- Entries must be openai-wire shaped: role ∈ user/assistant/tool, with a
  `content` string/parts (or `tool_calls` for assistant). A **core-shaped**
  entry (`{text}` without `content`) is a `400 envelope_malformed` — that
  shape is a v4 client, and the version skew is loud by design.

Headers:

| Direction | Header | Meaning |
|---|---|---|
| req | `x-bili-plugin: <host>` | plugin identity marker (trust boundary) |
| resp | `x-bili-ack: <seq>,<count>` | server acked the tail (seq = ledger op seq, log-only; count = branch **elements**) |
| resp | `x-bili-env-fault: <code>` | hard 400 reason |

400 codes: `envelope_reanchor` (the anchor is not in the server's live
ledger, or the whole tail already landed — it was retired by a fold, the
client restarted into a stale branch, or it never landed),
`envelope_malformed` (shape violations above, gate-off drift, non-openai
lane, version skew).

## 3. State machine invariants (MUST — do not reinvent)

The reference implementation is `src/agent/envelope-client.ts`
(`EnvelopeClientState`), exported from the package. A client integration
**must not** reimplement this machine; it must import it. The invariants,
for reviewers:

1. **First request, no ack yet, or the acked anchor is not in the branch →
   `create`** with the full branch. This is the ONLY recovery path *inside*
   the protocol: a create re-aligns the ledger idempotently, so every
   recoverable failure mode (reanchor 400, 5xx, network drop, fold-retired
   anchor, client restart) is healed by simply going back to create.
2. **Append only when all three hold**: the last response was
   `200` + a well-formed `x-bili-ack`; the acked id is still present in the
   branch; its index is `> 0` (an anchor at index 0 proves nothing about the
   prefix) and `< length-1` (there is a non-empty tail). Then send
   `cmd: append` with `anchorId` + the tail only.
3. **Any response that is not 200 + well-formed ack → forget the anchor.**
   The next request is `create`. (Keeping a stale anchor after a 400 would
   re-append into the same `envelope_reanchor` and loop forever — this was
   a real bug, fixed 2026-11-30, now pinned by `tests/envelope-client.test.ts`.)
4. **A `400 envelope_malformed` disables the session (the one escape).**
   `noteResponse` records the sid in a bounded `disabled` set: the shape
   cannot be fixed by retrying (version skew, a shape the envelope cannot
   carry), so the session permanently falls back to the legacy full-resend
   lane — one degraded session, never a 400→create→400 livelock.
   `envelope_reanchor` does NOT disable: it is a position problem, and the
   next create heals it.
5. **Ids are memory, not proof.** The envelope is a transport, never the
   only identity. A host whose ids are unstable or missing simply keeps the
   session on the legacy path — the proxy must never silently degrade a
   stamped session (no content-hash fallback for stamped sessions).
6. **The client never echoes the server's seq** and never treats a missing
   ack as an error (gate off / record skipped → just stay in create mode).

## 4. SDK

`EnvelopeClientState` ships in the published package
(`dist/agent/envelope-client.js`; TypeScript source at
`src/agent/envelope-client.ts`). One instance per process, shared by all
sessions (the ack table is bounded, oldest-evicted, cap 4096).

```ts
import { EnvelopeClientState } from "billion-context/envelope-client";

const env = new EnvelopeClientState(); // process-wide, once

// --- SEAM 1: branch extraction (host-specific, the only host code) ---
// entries: [{ id: <stable element id>, msg: <openai WIRE message> }] in wire
// order, leading system run excluded (it rides x_bili_system).
function myBranchEntries(): { id: string; msg: unknown }[] { /* … */ }

// --- outbound: attach before sending (the minimal body REPLACES the
// payload — the envelope owns the conversation, vendor messages go away) ---
function buildRequest() {
    const entries = myBranchEntries();
    const scalars = pickScalars(basePayload); // model, stream, temperature, …
    const xBiliEnv = env.shape(mySessionId, entries);
    if (xBiliEnv === undefined) return basePayload; // legacy path: full body
    const body: Record<string, unknown> = { ...scalars };
    for (const k of ["tools", "tool_choice", "parallel_tool_calls"])
        if (basePayload[k] !== undefined) body[k] = basePayload[k]; // capability surface
    const sys = extractSystem(basePayload);          // leading system block
    if (sys !== undefined) body["x_bili_system"] = sys;
    body["x_bili_env"] = xBiliEnv;
    return body;                                      // NO vendor `messages`
}

// --- SEAM 2: response hook (host-specific, one line) ---
function onResponse(status: number, headers: Record<string, string>) {
    env.noteResponse(mySessionId, status, headers);
}
```

Reference integration (request builder + response hook placement):
`src/agent/pi.ts` — `attachEnvelope` + `envelopeWireEntriesOf` (outbound,
inside the pi plugin's `before_provider_request`; ids come from the lane
walker `resolveEnvelopeIdsForFullResend`) and `noteEnvelopeResponse`
(inbound, in the `before_provider_response` handler).

## 5. Conformance

An integration is "on" when:

- `tests/envelope-client.test.ts` passes unmodified (it tests the SDK, which
  every host shares — passing it means the state machine is untouched,
  including the malformed-disable escape);
- `tests/envelope-wire-roundtrip.test.ts` passes (the kernel codec round
  trip `openaiToCore → coreToOpenai` is a stable point for every wire shape
  the envelope carries — the byte-exact ledger contract);
- the host's branch extraction yields stable element ids (retries of the
  same element carry the same id; new elements get fresh ids; ids are never
  re-issued);
- the gate lane E (`scripts/release-gate-local.mjs --envelope`) passes for a
  scripted client speaking the same wire: create → append per turn,
  per-request ledger alignment (element ids exact, one-not-more one-not-less,
  after EVERY request), zero U ops on append, no content-hash ids ever land
  for a stamped session, server + client restart → create re-converges over
  the folded ledger, rid numbering strictly advances, state/flow twin stays
  exact.

## 6. What deliberately is NOT here

- **Per-host attach code** (dsh-native, opencode, …): each host fills the
  two seams above against its own request/response pipeline. The protocol is
  host-agnostic; the seams are the only per-host surface.
- **Non-openai lanes**: the envelope is openai-lane v1. Other lanes keep the
  legacy full-resend stamps; sending `x_bili_env` there is a loud 400.
- **Server-side changes**: alignment, ledger writes, ack/400 emission live
  in `src/server/envelope.ts` + `prepare-openai.ts` and are covered by
  `tests/envelope-e2e.test.ts` / `tests/envelope-unit.test.ts`.
- **A proof walker / all-or-nothing stamps**: retired by design — missing or
  unstable ids degrade to the legacy path, they never poison the branch.
