# Envelope client spec (discussions/7978)

> **Status: normative, v5 (2026-11-30, owner ruling).** The single id protocol:
> one conversation, one id space, one protocol — no parallel id channels, no
> silent degrade. Server side: `docs/egress-plane.md` §envelope +
> `src/server/envelope.ts`. This page is the CONTRACT for client integrators.
>
> **v5 change (2026-11-30):** entries are **wire messages** (element-
> granular ids), not core messages. This lets the envelope carry agentic
> conversations — reasoning + tool_calls + tool-results + image parts — which
> v4's core entries could not (a wire element splits into several cores; one
> entry id must map to exactly one ledger element). Version skew is explicit:
> v4 core-shaped entries are a hard `400 envelope_malformed`. (The client
> disabling the session on that 400 was the v5-era behavior; the disable was
> retired 2026-12-04 — the fault is surfaced via `lastError`, see §3.)
>
> **4-lane extension (2026-12-04, owner ruling 四个协议都接入, #8225):** the
> envelope rides ALL FOUR wire lanes (openai / anthropic / google /
> responses), not only the OpenAI lane. §2 carries the per-lane entry shapes;
> §6 carries the per-host wiring status (scan 2026-12-05).
>
> **rid anchor (2026-12-15, #8716 / #8718; tail boundary #8915 / #8923):** the ack's
> anchor field is the SERVER-ISSUED message number (`rid`) of the last
> recorded element, not the ledger op seq; an append anchors on that rid
> (universal — a client with no msgid of its own can still anchor). The TAIL
> boundary is read off the branch itself: every response the server recorded
> carries its acp tag (#8856), and since #8923 that tag rides back on the
> response wire, so the host stores it and replays it — the client cuts its
> tail AFTER the last message carrying an acp tag that is ALSO a response
> (assistant / model); a request-side message that merely starts with
> tag-shaped text (a tool result echoing history, a user quoting a tag) is
> not a boundary (Review B F1, #8916). The tag is part of the stored message,
> so a host compaction cannot move it the way a branch length or a
> client-remembered host id could. When NO branch message carries a tag
> (compaction folded the recorded response into a summary), the client reads
> the boundary off the branch BY ROLE: it cuts after the last assistant/model
> response — or the branch's last entry when no response is present — and
> ships everything after it as an ordinary append. The tag is a server-side
> positioning artifact: the client reads the rid off it but NEVER ships it
> back — it strips the LEADING acp tag from every entry it sends, because the
> host stores and replays the tagged response as returned and an un-stripped
> client would re-ship a stale tag (pointing at the response's rid) into the
> ledger as if it had authored it. The boundary scan runs on the ORIGINAL
> branch and the entry ids are preserved, so neither the cut nor the
> base-handshake id-match is affected. Entry shapes are unchanged
> (still v5 wire messages). See §2 `x_bili_env` and §3 invariants.

The envelope turns "who am I / what did you already store from me" from a
per-channel best-effort into a two-command protocol: the client hands over
its whole branch (base — the server resolves the continuation point) or
declares its anchor + the new tail (append); the server aligns against its
egress ledger, either confirms with `x-bili-ack` or hard-refuses with
`400`. Since #8753 the client NEVER mints `create` itself: a client with no
ack (a fresh process after a restart, or a brand-new attach) sends its whole
branch as `cmd: "base"` and the server resolves it in that same request —
empty ledger → it IS the session's create; non-empty → the branch must start
with the recorded prefix up to the SERVER-STORED base (`sessions.egress_base_rid`,
written on every ack) and the remainder is appended. The base lives on the
SERVER, so a restarted client needs NO host-side persistence to survive.
`create` remains on the wire for compatibility (pre-upgrade clients) but is
the FIRST-MESSAGE bootstrap only (owner ruling 2026-12-15, "封死"): the
server refuses a create on a non-empty ledger with
`400 envelope_create_not_first` — there is no in-protocol recovery path
anymore, and no fault disables the session into a legacy lane (the
malformed-disable escape was retired 2026-12-04). A session whose ledger
already holds turns is spent: the fault recurs every turn (visible via
`lastError`) and the only way forward is a new sid.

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
   - `msg` is the element's **lane wire message** — the same bytes that
     ride the lane's conversation field at that position (openai: `messages`,
     anthropic: `messages`, google: `contents`, responses: `input`) in that
     lane's shape (openai: {role, content: string|parts, tool_calls?,
     tool_call_id?, reasoning_content?}; the other lanes per §2). The server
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

### Assistant reply anchor (#8932)

For a captured reply with eligible assistant prose, the first prose carries the ledger's leading
ACP citation tag inline. Read the reference in that tag as the reply's `rid`.
On SSE the first prose arrives with the tag before the upstream finishes; its
`tokens` value describes the text at mint time. Responses also carries the
same prefix in replacement snapshots of that text, for SDKs that replace
accumulated deltas with a done or completed event. A missing tag gives no rid.

Keep the tagged text in the SDK message/history used to build the next
envelope. The **host's renderer** should hide the leading tag on a display
copy, including during streaming. A transport hook or history sanitizer
must not remove it. Bili's upstream echo filter runs before insertion of the
new tag; it does not implement the host's display behavior.

Host display audit: Pi exposes an assistant-only Markdown transformer;
OMP exposes an assistant text renderer (subject to its extension renderer
setting). dsh owns the assistant Markdown rendering in its chat UI. OpenCode
does not expose a general assistant-prose renderer in its documented plugin
API. Hosts without a display hook must do this in their own UI; the transport
must keep returning the tag. These hooks identify where to implement the
display contract, not which releases already hide the tag.

| Relay path | JSON | Streaming |
| --- | --- | --- |
| Plugin/envelope, and prepared proxy without injected tools | `pipePluginJson`, including Google's streaming JSON array | `pipePluginChatWithStrip` (OpenAI, Anthropic, Google); `pipePluginResponsesWithStrip` (Responses) |
| Prepared proxy with injected tools | `prependAcpTagToWire` after reply capture | `emitTextFrameLive` and the protocol adapters |
| Prepared Responses proxy with reasoning guard active | Not applicable | Separate guard output path; currently no captured prose citation |
| Raw bypass, side requests without capture, non-success bodies, Command Code JSONL | No captured prose citation | No captured prose citation |

These paths do not tag reasoning or tool arguments. Gemini parts with a
thought signature are opaque and must not be modified to carry a citation. A reply
with only signed prose may therefore have a ledger row and no inline citation.

中文：有账本记录的回复，客户端从首段正文的 ACP 标签读取 `rid`，并在构造下一封信封所用的消息历史中保留标签。流式首段不等上游结束；Responses 的完成事件若携带该段全文，也带同一个标签。**宿主渲染层只在显示副本隐藏标签**，网络层、SDK 消息和持久历史不要删。没有标签就没有从这份响应读到 rid。推理、执行参数和 Gemini 签名内容不用于承载标签。

**Scope: all four wire lanes** (2026-12-04 owner ruling 四个协议都接入,
#8225 — 接入就是接入: a gate-on session never falls back to the legacy
stamp, no per-turn protocol mixing). `x_bili_env` is accepted on
`/chat/completions` (openai wire), `/v1/messages` (anthropic wire), the
Google `:generateContent` / `:streamGenerateContent` lanes (contents wire)
and `/v1/responses` (Responses wire); each lane validates entries against
ITS wire (`assertLaneWireEntry`). The field is stripped from the body on
EVERY lane unconditionally (upstream never sees the bili key, even on
passthrough), and a PRESENT field with the envelope gate off is a hard
`400 envelope_malformed` drift fault on every lane — a message-less minimal
body relayed verbatim upstream would be an undiagnosable 400 from the model,
never from the proxy.

Per-lane entry shapes:

| Lane | Conversation field | Entry shape |
|---|---|---|
| openai | `messages` | v5 rules: role user/assistant/tool; content string or parts, assistant `tool_calls` |
| anthropic | `messages` | role user/assistant; content string or content-block array (tool_use / thinking ride inside content) |
| google | `contents` | role user/model; `parts` array required |
| responses | `input` | role message (user/assistant, content string/null/block-array) or type-tagged item (`function_call` needs a string `name`, `function_call_output` a string `call_id`; other typed items lenient — the element-COUNT check is the drop guard) |

System/developer content rides `x_bili_system` on EVERY lane — a
system/developer ENTRY is a malformed 400 on all four. The client extracts
it per wire: openai/responses → the leading system/developer run, the
Responses `instructions` string, the Anthropic top-level `system` text, the
Google `systemInstruction` text.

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
    "cmd": "base" | "append" | "create",
    "anchorRid": 12,                         // append only (PREFERRED anchor, #8716): the SERVER-ISSUED message number (rid) of the last-acked element, echoed from x-bili-ack
    "anchorId": "<element id, append only>", // append only (LEGACY anchor): the client msgid of the last-acked element, or "" — rides ONLY for the stage-0 incremental-pin handoff (msgid-anchored); fallback key for a not-yet-upgraded server
    "base": 12,                              // append only (#8753 ②): the client ECHOES the base rid it saved from the last x-bili-ack — the server compares it against sessions.egress_base_rid and 400s envelope_base_mismatch on divergence (a restarted/forked client reusing a spent session)
    "entries": [
      { "id": "u1", "msg": { "role": "user", "content": "…" } },
      { "id": "a1", "msg": { "role": "assistant", "content": "…", "tool_calls": [ … ] } }
    ]
  }
}
```

- The vendor `messages` array is **absent**. The conversation lives in
  `x_bili_env.entries` (base / legacy create) or in the server's own ledger
  (append). Sending both is malformed.
- `base` (#8753 ③): `entries` = the client's ENTIRE branch, in wire order —
  sent whenever the client has no ack (a fresh process after a restart, or a
  brand-new attach; the client never needs to know whether it restarted).
  The server resolves the continuation point IN THE SAME REQUEST (no second
  round-trip): an EMPTY ledger → it IS the session's create (recorded,
  acked); a non-empty ledger → the branch is aligned against the recorded
  prefix up to the server-stored base by RID-ANCHORED RUN ALIGNMENT (#8796,
  superseding the old per-entry positional msgid scan): the recorded prefix
  is grouped into ELEMENTS (head rows; part rows fold into their element),
  the client branch is split into RUNS of equal element ids (`runsOfIds`),
  and runs align to elements one-for-one — each run consumes
  `min(run length, element row count)` entries, so an id run SHORTER than
  its element with a single entry rides the multi-block split (1 entry → M
  rows, every lane's contract), while a run LONGER than its element rides
  into the tail ONLY on the LAST element — a late-arriving tail item (a
  tool output that lands after its call ack, the #8732 extension form);
  the same over-length on a MIDDLE element is a 400. A recorded `""`
  element matches any client id (wildcard). The `400
  envelope_base_mismatch` fences (session spent): run ids diverge from a
  recorded non-`""` element; FEWER runs than elements (a branch shorter
  than the prefix — the client restarted or forked); a run shorter than
  its element with more than one entry (dropped items inside the element);
  a MIDDLE element whose run is longer than its recorded rows (items
  dropped or the branch tampered with). The remainder past the
  cut is appended (an all-recorded branch resolves to an empty-tail append
  — the idempotent retry path when the client never saw its ack). The
  prefix is the RAW element history: fold-retired elements STAY (the
  client's branch never folds, so those slots still hold their positions)
  and the fold's `acp_summary_*` carrier is EXCLUDED (server-minted — a
  client can never hold that id), so the alignment is fold-safe by
  construction (review F1; pinned by tests/issue8753-fold-handshake.test.ts
  and tests/issue8796-base-handshake-granularity.test.ts).
- `create`: `entries` = the full branch, in wire order. The server records
  it in the egress ledger (one element id per wire element; split elements
  get server-derived `#pN` core rows under the same element id). `create` is
  the FIRST-MESSAGE bootstrap only (owner ruling 2026-12-15 "封死"): it is
  accepted while the session ledger is EMPTY and refused with
  `400 envelope_create_not_first` on a non-empty ledger — there is no
  re-seed of a live ledger, the session is spent. Since #8753 the reference
  client never emits `create` (the `base` handshake covers the bootstrap on
  an empty ledger); the command stays on the wire for pre-upgrade clients.
- `append`: `entries` = ONLY the elements after the anchor. The anchor
  element's bytes stay in the server's ledger and are never re-sent. The
  anchor is **`anchorRid` — the SERVER-ISSUED message number (rid) of the
  last-acked element** (#8716), echoed from `x-bili-ack`; it is the
  authoritative key. The server looks the rid up in its own ledger (a live
  row carries the rid; a fold-retired rid is recovered from the append-only
  flow log to its block's summary carrier) and rebuilds the wire from its
  own rows up to the anchor (byte-exact; not byte-exact → `envelope_reanchor`
  — under the 2026-12-15 fence there is NO create recovery left, a
  reanchor mid-session spends the session; a new sid is the only way
  forward). The legacy
  `anchorId` (a client msgid, `""` when the client has none) rides along ONLY
  for the stage-0 incremental-pin handoff, which is msgid-anchored; it is
  the fallback anchor for a not-yet-upgraded server. The tail is cut at the
  last message carrying an acp tag (#8915 / #8923): every response the server
  recorded carries its tag (#8856), and since #8923 the tag rides back on the
  response wire so the host stores and replays it. The client scans the branch
  from the tail for the first message whose leading text carries an acp tag
  AND is a response (assistant / model), and ships everything AFTER it — a
  request-side message that merely starts with tag-shaped text (a tool result
  echoing history, a user quoting a tag) is not a boundary (Review B F1,
  #8916). A tag is part of the stored message, so a host compaction that
  reorders or shortens the branch cannot move this boundary the way a branch
  length or a client-remembered host id could. When
  NO branch message carries a tag (compaction folded the recorded response
  into a summary and restructured the branch), the client reads the boundary
  off the branch BY ROLE instead: it cuts after the last assistant/model
  message — the last recorded response — and ships everything after it, so a
  multi-entry tail (parallel tool results) does not drop its siblings. When no
  response message is present at all, the branch's LAST entry ships as an
  ordinary new append instead of the base handshake (#8915). The tail
  length must match the wire elements actually produced (an entry that
  canonicalizes to nothing is a `400 envelope_malformed`).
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
| resp | `x-bili-ack: <base_rid>` | server acked the tail: `base_rid` = the SERVER-ISSUED message number (rid) of the last non-system ledger element **in view order** (the next append's `anchorRid`; dense, one-shot, never re-issued — NOT the max rid, a fold carrier can hold the max while sitting at the view's front). Since #8753 ① the server also PERSISTS `base_rid` on `sessions.egress_base_rid` on every ack — the stored value is the single source of truth for the next handshake and the base-echo fence (explicit storage, not derived, so a future retract can re-point it). #8753 ④ REMOVED the `count` field (it was a server view observation the client only format-checked, never consumed; #8756's rid-tag rendering supersedes element counting) — the ack is the bare base rid; the client's tail boundary is read off the branch itself — the last message carrying an acp tag that is ALSO a response (#8915 / #8923; the tag rides back on the response wire, so the host stores and replays it) — so a host compaction that restructures the branch cannot move it. Since #8821 the server emits this ack for **proxy (non-plugin) turns too** — a proxy full resend is split server-side into the same create+append record shape, so the ack (and the `sessions.egress_base_rid` it persists) keeps the base current for every mode; the proxy client just ignores the header |
| resp | `x-bili-env-fault: <code>` | hard 400 reason |

400 codes: `envelope_reanchor` (the anchor is not in the server's live
ledger, or the whole tail already landed — it was retired by a fold, the
client restarted into a stale branch, or it never landed),
`envelope_create_not_first` (owner ruling 2026-12-15 "封死" — a `create`
on a NON-EMPTY ledger: the session's first message already recorded turns;
the ledger is untouched, the session is spent, a new sid is the only way
forward),
`envelope_base_mismatch` (#8753 ②③ — the client's ledger view diverged
from the server's: an echoed `base` that does not match `sessions.egress_base_rid`
(a STALE ack — the server records BEFORE dispatching upstream, so an
upstream failure can leave the stored base ahead of the client's), or a
`base` handshake whose branch does not start with the recorded prefix up to
the stored base. The ledger is untouched and the 400 is always visible —
never silently re-converged. A client holding a stale ack DROPS it on this
fault: its next turn rides a fresh `base` handshake and the prefix scan
re-adjudicates — a healthy desync re-aligns and continues; a genuine
fork/restart divergence 400s again, and THAT is spent: a new sid is the
only way forward),
`envelope_malformed` (shape violations above, gate-off drift, non-openai
lane, version skew, a non-integer/negative `base`),
`envelope_required` (#8552, owner ruling 2026-12-14 — the CLEAR form of an
egress identity fault: a recordable plugin-mode turn reached the egress record
with NO client id channel (neither an `x_bili_env` envelope nor the legacy
`biliMsgIds` carrier), so the host id seam bailed and the kernel would fall
back to a content hash; the turn is refused with this code instead of the
generic `egress_identity` so the client knows the recovery is "attach an id
channel". Exemption key is "has ANY id channel", so incremental-lane re-entry
(server self-stamped `biliMsgIds`) and envelope-bail fallback turns keep
recording — they never 400 here. Proxy-mode clients (no `x-bili-plugin`) and
gate-off deployments are exempt. A turn that DID offer a channel but still
faults keeps `egress_identity` (the harder root-cause case). The fault itself does not spend the session — the
turn is refused, the ledger is untouched — but recovery is NOT an unconditional
heal: it depends on the ack class. An acked session appends on the next request
and heals; a never-acked session sends the `base` handshake, which the
server resolves against the stored base — on a ledger that already has rows
the handshake either continues the recorded prefix or 400s
`envelope_base_mismatch` (a diverged branch); new sid required).

## 3. State machine invariants (MUST — do not reinvent)

The reference implementation is `src/agent/envelope-client.ts`
(`EnvelopeClientState`), exported from the package. A client integration
**must not** reimplement this machine; it must import it. The invariants,
for reviewers:

1. **No ack yet → the `base` handshake — the client NEVER mints `create`.**
   Concretely: with an ack (`ack.base > 0`) the client ships `append` — the
   tail is cut at the LAST message carrying an acp tag that is ALSO a response
   (#8915 / #8923): the client scans the branch from the tail for the first
   message whose leading text carries an acp tag AND a response role (the last
   recorded response; the tag is part of the stored message, so a host
   compaction that reorders or shortens the branch cannot move it the way a
   branch length or a remembered host id could — and a request-side message
   that merely starts with tag-shaped text, a tool result echoing history or a
   user quoting a tag, is NOT a boundary, Review B F1 #8916) → everything
   after it; when NO branch message carries a tag
   (compaction folded the recorded response into a summary) → read the
   boundary BY ROLE: everything after the last assistant/model message (the
   last recorded response), so a multi-entry tail does not drop its siblings;
   with no response message at all → the branch's LAST entry as an ordinary
   new append (the anchor rid is still alive in the append-only ledger; the
   server appends and re-acks — the session survives instead of riding a base
   handshake that 400s every turn). ONLY
   with no ack (a fresh process after a restart) does the whole
   branch ship as `cmd: "base"` (#8753 ③). The server resolves it in
   that one request: empty ledger → the session's create; non-empty → the
   branch must start with the recorded prefix up to the server-stored base
   (`sessions.egress_base_rid`) and the remainder is appended; divergence →
   `400 envelope_base_mismatch` (a stale echo re-handshakes; a genuine
   fork is spent — new sid). Because the base
   lives on the SERVER, a client that lost its ack (crash, restart) needs NO
   host-side persistence: the restarted process re-sends its branch and the
   handshake continues it. A non-200 keeps the boundary (#8738) — with ONE
   deliberate exception: `400 envelope_base_mismatch` DROPS the ack, because
   the stored base only ever moves forward (the server records BEFORE
   dispatching upstream), so keeping a stale echo 400s forever (review F2);
   the next turn rides a fresh `base` handshake and the prefix scan decides —
   a healthy desync re-aligns, a genuine fork diverges and 400s again,
   visibly (the fence itself is unchanged). The pre-#8753 "restarted client
   MUST persist and restore its acked boundary (dsh's `dsh-envelope-acks/`
   store)" rule is DEAD — the store and the SDK `persist` hook were removed
   (#8753 ⑤); the pre-2026-12-15 "go back to create, it re-aligns
   idempotently" contract is equally dead.
2. **Append only when all hold**: the last response was `200` + a
   well-formed `x-bili-ack` (the bare `<base_rid>` with `base_rid > 0`), and
   the tail is locatable — it is read off the branch itself: everything after
   the LAST message carrying an acp tag that is ALSO a response (#8915 /
   #8923, scanned from the tail; the tag is part of the stored message; a
   tag-shaped text on a tool result / user message is not a boundary — Review
   B F1 #8916), or, when no branch message carries a tag, everything after the
   last assistant/model message (the role boundary), or with no response
   message at all, the branch's LAST entry.
   Then send `cmd: append` with
   `anchorRid` (= the acked `base_rid`), `base` (= the same rid echoed for
   the divergence fence), and the tail only.
   - **Empty tail (zero NEW elements — the last tagged message IS the
     branch's last element)**: still `append` with `entries: []` — never
     `create`. The server has a dedicated empty-tail exemption (`envelope.ts`
     `checkAppendReplay`: `known === env.ids.length` is refused ONLY for a
     non-empty replay; an empty tail is a no-op the acked boundary absorbs).
     This is the path a stalled branch takes (dsh re-dispatches the same tail
     on a retry step): a `create` here would be fenced on the live ledger and
     spend the session, so the client MUST NOT fall through to create.
   - **No tagged message (host compaction folded the recorded response into a
     summary, #8915)**: the boundary is read BY ROLE — the tail is everything
     after the last assistant/model message (the last recorded response), so a
     multi-entry tail (parallel tool results) does not drop its siblings; with
     no response message at all, the tail is the branch's LAST entry. Shipped
     as an ordinary new append — the anchor rid is still alive in the
     append-only ledger. When the tail is one the server has never recorded (a
     compaction summary, a new user/assistant message), the server appends it
     and re-acks: the model keeps the full ledger and the session lives.
     RESIDUAL (pinned against the real server in
     `tests/envelope-compaction-e2e.test.ts`): a tail whose every id the
     ledger already holds with no new part rows is a true replay and stays
     fenced `400 envelope_reanchor` — including a pure idless `""` tail, which
     `checkAppendReplay` cannot tell from an already-recorded one (`""` is a
     class, not an identity) while the ledger holds any `""` row. The fault is
     visible through `lastError` (never a silent re-seed) and heals the moment
     the branch ends in a never-recorded entry again; it is never worse than
     the pre-#8915 answer, which was a `base` handshake 400 that spent the
     session. The fence's blind spot runs the other way too (pre-existing
     since the #8804 msgid deprecation, not introduced here): every ledger row
     records `msgid=""`, so a re-sent tail of REAL ids never matches `live`
     and the "partial drift" early-return lets it through — a duplicate is
     double-recorded rather than 400'd. Durable dedup needs a content/rid key
     the deprecated `msgid` column no longer provides. The `base` handshake is
     NO LONGER the shrunk-branch answer: its prefix scan cannot match a
     restructured branch against the ledger and 400s `envelope_base_mismatch`
     on every turn, spending the session — that was #8915's failure mode.
3. **Any response that is not 200 + well-formed ack → KEEP the acked
   boundary and surface the fault (#8738).** The pre-#8738 "forget the
   anchor → next request is a `create`" self-heal was REMOVED on purpose:
   a non-200 keeps the acked boundary and records the fault through
   `lastError`, so a stuck session stays visible (the fault recurs every
   turn) instead of being papered over by a silent create-resend. A `200`
   WITHOUT a well-formed ack — gate off, record skipped (#8718 swallowed
   write), or a concurrent/duplicate aux response sharing the conversation
   id — ALSO keeps the boundary and does NOT consume it: the next request
   re-ships the same tail as an append, the only convergence path left.
   Since 2026-12-15 a create is fenced on a live ledger
   (`400 envelope_create_not_first`), so forgetting the anchor is never an
   option: it would only trade `envelope_reanchor` for a spent session. A
   genuinely stale anchor after a hard 400 therefore makes
   `envelope_reanchor` recur visibly through `lastError` — by design: the
   session is spent and a new sid is the only way forward, never a silent
   re-seed. Pinned by `tests/envelope-client.test.ts` +
   `tests/envelope-attach-sdk.test.ts`.
4. **No fault disables the session — there is no escape hatch anymore.**
   The bounded `disabled` set + legacy-lane fallback was retired
   2026-12-04 (owner ruling: the envelope is the only id protocol); a
   `400 envelope_malformed` is surfaced via `lastError` and the session
   keeps retrying the envelope. Since 2026-12-15 there is also no
   `envelope_reanchor → create` healing: a reanchor mid-session is
   terminal (the create it used to trigger is fenced). Both fault classes
   end the same way — the session is spent; a new sid is the only way
   forward.
5. **Ids are memory, not proof.** The envelope is a transport, never the
   only identity. A host whose ids are unstable or missing simply keeps the
   session on the legacy path — the proxy must never silently degrade a
   stamped session (no content-hash fallback for stamped sessions).
6. **The client echoes the server's rid back** as the next append's
   `anchorRid` (the ack's first field, `base_rid`) AND as the append's
   `base` (#8753 ② — the server compares the echo against
   `sessions.egress_base_rid` and 400s `envelope_base_mismatch` on
   divergence: a restarted/forked client reusing a spent session). The ack
   is the bare rid (#8753 ④ removed the count field) — the client's tail
   boundary is read off the branch itself: the LAST message carrying an acp
   tag (#8915 / #8923; the tag rides back on the response wire, so the host
   stores and replays it); a host compaction that restructures the
   branch cannot move it. A missing ack is never an error: the client keeps the
   previous acked boundary and the next append converges; a client that lost
   the boundary entirely rides the `base` handshake instead (invariant 1).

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

Reference integrations (outbound attach + inbound ack):

- `src/agent/pi.ts` — `attachEnvelope` + `envelopeWireEntriesOf` (outbound,
  inside the pi plugin's `before_provider_request`; ids come from the lane
  walker `resolveEnvelopeIdsForFullResend`) and `noteEnvelopeResponse`
  (inbound, in the `after_provider_response` handler). omp inherits this
  wholesale: `src/agent/omp-native.ts` re-exports `createBiliPlugin("omp")`
  — the omp extension IS the pi plugin, so both host ids and the ack seam
  are the same code.
- `src/agent/dsh-native.ts` — `maybeStampEnvelopeMsgIds` in the
  fetch-intercept `beforeSend` chain, AFTER the incremental divert (a
  diverted marker body never re-enters); the envelope attach runs first and
  the legacy `x-bili-msg-ids` stamp happens only when the attach bailed.
  Ack: `onResponse` feeds `noteResponse`. Declared-purpose (auxiliary)
  dispatches never attach — they ride the server's SIDE LANE (passthrough,
  no splice, #6880), where a minimal body would 400 upstream and leak the
  bili-only fields (egressplane gate finding 2026-12-05); the server strips
  the field on the side lane as defense in depth.
- `src/agent/opencode-native.ts` (V1) — `opencodeV1EnvelopeBeforeSend` in
  the fetch-intercept `beforeSend`: anthropic-wire turns whose harvested ids
  align 1:1 with the wire (`alignedMsgIdsForWire`) swap to the minimal body;
  every other turn keeps the legacy stamp lane. The pre-swap body is stashed
  under a turn id so a dead-proxy direct send restores the original
  (#3304 `prepareDirectSend`).
- `src/agent/opencode-v2.ts` (V2) — `maybeAttachEnvelope` LAST in the
  `http.request` hook (after the incremental divert): the body's wire is
  detected with `detectWireFormat`, ids come from the structured
  `e.messages` (`opencodeV2MsgIdList`), and the swapped request goes out
  through `replaceRequestPayload` — all four lanes covered per mode. Ack:
  the unconditionally-registered `http.response` seam feeds
  `noteResponse` (a host without the seam records no ack, so EVERY turn
  re-sends the whole branch as the `base` handshake — correct, but the
  incremental tail is lost and every turn pays the full-prefix rebuild;
  since #8753 a seam-less host is no longer SPENT on turn 2, the handshake
  keeps it alive — the seam is an efficiency requirement, and still
  mandatory for incremental appends).

## 5. Conformance

An integration is "on" when:

- `tests/envelope-client.test.ts` passes unmodified (it tests the SDK, which
  every host shares — passing it means the state machine is untouched,
  including the base handshake and the create fence for legacy clients);
- `tests/envelope-wire-roundtrip.test.ts` passes (the kernel codec round
  trip `openaiToCore → coreToOpenai` is a stable point for every wire shape
  the envelope carries — the byte-exact ledger contract);
- the host's branch extraction yields stable element ids (retries of the
  same element carry the same id; new elements get fresh ids; ids are never
  re-issued);
- the gate lane E (`scripts/release-gate-local.mjs --envelope`) passes for a
  scripted client speaking the same wire: the base handshake bootstraps the
  FIRST message (empty ledger → the session's create), appends per turn,
  per-request ledger alignment (element ids exact, one-not-more one-not-less,
  after EVERY request), zero U ops on append, no content-hash ids ever land
  for a stamped session, server + client restart → the restarted client's
  whole-branch handshake appends over the folded ledger (a DIVERGED branch
  is fenced `envelope_base_mismatch` — new sid), rid numbering strictly
  advances, state/flow twin stays exact, `sessions.egress_base_rid` tracks
  the last ack.
- the **egressplane gate** verifies the EVIDENCE, not just the wire
  (owner ruling 2026-12-05: the database must record what went out).
  `scripts/gate/ledger/selftest-envelope-gate.mjs` opens the instance's
  `sessions/index.db` after each accepted leg and asserts the `egress_debug`
  row's `ids` carries `body.x_bili_env` and `resp.x-bili-ack` (plus the
  negative leg: an envelope rejected at prepare leaves NO such row); Lane P
  (`scripts/gate/plugin-lanes.mjs`, `GATE_SNAPBASE` — the envelope rides on
  by default with the plane, `GATE_ENVELOPE=0/1` to override) asserts the
  same per native agent lane, with `x-bili-plugin-conversation` present in
  the row's `inc_headers`; prefix lanes assert row presence only (their
  bodies are stamped by the proxy itself, not by an in-process host client).

## 6. What deliberately is NOT here

- **Per-host attach code** (dsh-native, opencode, …): each host fills the
  two seams above against its own request/response pipeline. The protocol is
  host-agnostic; the seams are the only per-host surface.
- **Per-host wiring status** (scan 2026-12-05, this branch):

  | Host | Status | Why |
  |---|---|---|
  | dsh / pi / omp | wired | in-process JS seam (fetch intercept / pi extension hooks; omp re-exports the pi plugin) |
  | opencode V1 | wired | fetch-intercept `beforeSend`; the anthropic-wire turns whose ids align 1:1 swap to the minimal body, other turns keep the legacy `x-bili-msg-ids` lane |
  | opencode V2 | wired (id-seam build-dependent) | `http.request` hook; all four lanes via `detectWireFormat`; ack via the `http.response` seam. The host id seam itself varies by build: @opencode/cli 2.4.4 carries no ids in the event OR the wire `input`, so BOTH the envelope and the legacy stamp degrade (full resend, correct) — a build that exposes per-message ids gets full coverage without code changes |
  | hermes | follow-up | the seam EXISTS (the `llm_request` middleware receives the full provider kwargs incl. the message list, and internal messages carry stable `MESSAGE_UID`s) but the envelope client is TypeScript: wiring needs a Python port of the §3 state machine, a two-seam uid↔wire-message alignment walker (merge witnesses make one wire message composite), and its own gate lane — owner-level identity design (KDD #18), not silently skipped |

  **Restart survival is SERVER-SIDE since #8753 — host persistence is GONE.**
  The base (the rid of the last acked element) is stored on
  `sessions.egress_base_rid` on every ack (#8753 ①), and a client with no
  ack rides the `base` handshake (#8753 ③): the server resolves the
  continuation point against the stored base in the same request. A restart
  therefore needs NO host-side state — dsh's `<stateDir>/dsh-envelope-acks/`
  store and the SDK `persist` hook (`EnvelopePersist`,
  `createEnvelopeAttach(persist)`, `EnvelopeClientState.hydrate/boundary`)
  were REMOVED (#8753 ⑤): all four hosts (dsh / pi / omp / opencode V1 /
  opencode V2) share the same stateless-restart behavior. The stored base is
  an EXPLICIT column, not derived from `egress_state`, so a future retract
  can re-point the base at an earlier message without touching the ledger
  derivation.
  **Known limitation (#8915 scope)**: the boundary (tag-cut, or role-cut when no branch message carries a tag) is in-memory per
  client state machine. In-process hosts (dsh / pi / omp / opencode V1) keep
  the ack across turns and are fully covered. opencode 2.x runs a FRESH CLI
  process per turn (`opencode run -s ses_*`, #8753 ⑤), so it has no ack to
  cut at: every turn rides the `base` handshake, which cannot match a
  restructured (compacted) branch against the ledger prefix (runs < elements
  → `400 envelope_base_mismatch`, every turn — the session still dies on
  compaction). Covering it would need cross-process boundary persistence
  (reverting #8753 ⑤) or a server-side tolerance for a short compacted
  branch — both outside #8915's client-only, zero-server-change scope.
  | kimi / zcode | n/a | config-seam lanes (config.toml / provider-store rewrite) — no in-process body access, headers only; the full body reaches bili anyway and the egress ledger is built server-side |
  | claude / codex / MITM + launcher lanes | n/a | no in-process JS body seam (native binaries, or bili itself sits on the path); same server-side ledger coverage |
- **Server-side changes**: alignment, ledger writes, ack/400 emission live
  in `src/server/envelope.ts` + `prepare-openai.ts` and are covered by
  `tests/envelope-e2e.test.ts` / `tests/envelope-unit.test.ts`.
- **A proof walker / all-or-nothing stamps**: retired by design — missing or
  unstable ids degrade to the legacy path, they never poison the branch.
