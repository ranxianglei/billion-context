# Envelope client spec (discussions/7978)

> **Status: normative, v1 (2026-11-30, owner ruling).** The single id protocol:
> one conversation, one id space, one protocol — no parallel id channels, no
> silent degrade. Server side: `docs/egress-plane.md` §envelope +
> `src/server/envelope.ts`. This page is the CONTRACT for client integrators.

The envelope turns "who am I / what did you already store from me" from a
per-channel best-effort into a two-command protocol: the client declares its
branch (create) or declares its anchor + the new tail (append); the server
aligns against its egress ledger, either confirms with `x-bili-ack` or hard-
refuses with `400`. There is exactly one recovery path: send `create` again.

## 1. What a client must provide (two seams only)

An integration is a fill-in-the-blanks job. A host needs to supply:

1. **Branch extraction** — the canonical conversation as core entries with
   stable source ids: `[{ id, msg }]`, where
   - `id` is a stable string for that entry: unchanged across retries of the
     same entry, unique within the session, never re-issued. It is the
     client's own memory of "what I sent"; the server never hands ids out.
   - `msg` is the entry's canonical **core** message (the same bytes that
     ride `messages` on the wire for that position — the server aligns
     envelope entries against the wire by position; a byte drift is a
     misalignment, not a guess).
2. **Response hook** — for every model request it sent, observe
   `(status, headers)` and hand them to the SDK.

That is the whole integration. No storage, no state of the server, no
fallback logic — the SDK holds all of it.

## 2. Wire contract (host-agnostic)

Outbound request — the **minimal body** (owner ruling 2026-11-30: envelope
sessions ship ONLY our fields — no vendor `messages`):

```jsonc
{
  "model": "…",              // kept: the upstream call needs it
  "stream": true,            // kept: generation scalars, as usual
  // …other generation scalars (temperature, top_p, …) as usual…
  "x_bili_system": "…",      // optional: the leading system block (string)
  "x_bili_env": {
    "v": 1,
    "cmd": "create" | "append",
    "anchorId": "<entry id, append only>",
    "entries": [ { "id": "<entry id>", "msg": { "role": "user", "content": "…" } } ]
  }
}
```

- The vendor `messages` array is **absent**. The conversation lives in
  `x_bili_env.entries` (create) or in the server's own ledger (append).
  Sending both is malformed — `entries.length` must equal the number of
  conversation rows, and the body carries no rows of its own.
- `create`: `entries` = the full branch, in wire order. The server records
  it in the egress ledger.
- `append`: `entries` = ONLY the entries after `anchorId`. The anchor row's
  bytes stay in the server's ledger and are never re-sent. `anchorId` is an
  **id, not a re-sent row** — the server looks it up in its own live ledger
  and rebuilds the wire from its own rows up to the anchor (byte-exact;
  not byte-exact → `envelope_reanchor` → the client re-creates, which
  converges in one turn). `entries.length > messages.length` is a
  malformed 400.
- `x_bili_system`: the leading system/developer block as plain text.
  System content is host runtime state the ledger never stores (the ledger
  is conversation rows only), so it rides its own field — never as an
  `entries` row (system entries are a malformed 400).
- **Text entries only (v1 scope).** Each `msg.content` is a string or a
  single-text-part array. Part arrays carrying non-text parts (image, tool)
  are a malformed 400: one entry id owns exactly one ledger row, but the
  wire codecs split a multi-part message into part rows with their own ids —
  such an entry could never be rebuilt from its own id. Hosts whose branches
  contain non-text entries must not attach the envelope (stay on the legacy
  path); the pi reference integration does exactly that.

Headers:

| Direction | Header | Meaning |
|---|---|---|
| req | `x-bili-plugin: <host>` | plugin identity marker (trust boundary) |
| resp | `x-bili-ack: <seq>,<count>` | server acked the tail (seq = ledger op seq, log-only; count = branch rows) |
| resp | `x-bili-env-fault: <code>` | hard 400 reason |

400 codes: `envelope_reanchor` (the anchor is not in the server's live
ledger — it was retired by a fold, the client restarted into a stale branch,
or it never landed), `envelope_malformed` (shape violations above).

## 3. State machine invariants (MUST — do not reinvent)

The reference implementation is `src/agent/envelope-client.ts`
(`EnvelopeClientState`), exported from the package. A client integration
**must not** reimplement this machine; it must import it. The invariants,
for reviewers:

1. **First request, no ack yet, or the acked anchor is not in the branch →
   `create`** with the full branch. This is the ONLY recovery path: a
   create re-aligns the ledger idempotently, so every failure mode
   (400, 5xx, network drop, fold-retired anchor, client restart) is healed
   by simply going back to create.
2. **Append only when all three hold**: the last response was
   `200` + a well-formed `x-bili-ack`; the acked id is still present in the
   branch; its index is `> 0` (an anchor at index 0 proves nothing about the
   prefix) and `< length-1` (there is a non-empty tail). Then send
   `cmd: append` with `anchorId` + the tail only.
3. **Any response that is not 200 + well-formed ack → forget the anchor.**
   The next request is `create`. (Keeping a stale anchor after a 400 would
   re-append into the same `envelope_reanchor` and loop forever — this was
   a real bug, fixed 2026-11-30, now pinned by `tests/envelope-client.test.ts`.)
4. **Ids are memory, not proof.** The envelope is a transport, never the
   only identity. A host whose ids are unstable or missing simply keeps the
   session on the legacy path — the proxy must never silently degrade a
   stamped session (no content-hash fallback for stamped sessions).
5. **The client never echoes the server's seq** and never treats a missing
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
// entries: [{ id: <stable host msg id>, msg: <core message> }] in wire order.
function myBranchEntries(): { id: string; msg: unknown }[] { /* … */ }

// --- outbound: attach before sending (the minimal body REPLACES the
// payload — the envelope owns the conversation, vendor messages go away) ---
function buildRequest() {
    const entries = myBranchEntries();
    const scalars = pickScalars(basePayload); // model, stream, temperature, …
    const xBiliEnv = env.shape(mySessionId, entries);
    if (xBiliEnv === undefined) return basePayload; // legacy path: full body
    const body: Record<string, unknown> = { ...scalars };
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
`src/agent/pi.ts` — `attachEnvelope` (outbound, inside the pi plugin's
`before_provider_request`) and `noteEnvelopeResponse` (inbound, in the
`before_provider_response` handler).

## 5. Conformance

An integration is "on" when:

- `tests/envelope-client.test.ts` passes unmodified (it tests the SDK, which
  every host shares — passing it means the state machine is untouched);
- the host's branch extraction yields stable ids (retries of the same entry
  carry the same id; new entries get fresh ids);
- the gate lane E (`scripts/release-gate-local.mjs --envelope`) passes for a
  scripted client speaking the same wire: create → append per turn, server
  restart + client restart → create re-converges over the folded ledger,
  rid numbering strictly advances, no content-hash ids ever land for a
  stamped session, state/flow twin stays exact.

## 6. What deliberately is NOT here

- **Per-host attach code** (dsh-native, opencode, …): each host fills the
  two seams above against its own request/response pipeline. The protocol is
  host-agnostic; the seams are the only per-host surface.
- **Server-side changes**: alignment, ledger writes, ack/400 emission live
  in `src/server/envelope.ts` + `prepare-openai.ts` and are covered by
  `tests/envelope-e2e.test.ts` / `tests/envelope-unit.test.ts`.
- **A proof walker / all-or-nothing stamps**: retired by design — missing or
  unstable ids degrade to the legacy path, they never poison the branch.
