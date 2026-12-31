# Module: session & message identity

> Part of the [architecture hub](../architecture.md) · 中文: [identity.zh-CN.md](./identity.zh-CN.md) · as of 2026-12-31, master

![Session & message identity module](./assets/identity.en.svg)
(bitmap fallback: [identity.en.png](./assets/identity.en.png))

## Responsibility

Decide which session a request belongs to, which of its messages are new versus already stored, and render the outbound history from the surviving identity — so that re-sends, id re-mints, and model switches never corrupt what a summary refers to.

## Principles

- **Rung: msgid > order > hash (owner rule #11).** A valid host msgid decides identity (survives cross-model re-encoding); without it, order is the primary carrier and the content hash is a hard per-cell gate with NO global veto.
- **Never fuzzy similarity.** Mis-attribution is the most expensive failure (MESSAGE-IDENTITY.md): a wrong join silently misroutes every later `decompress` of a stale ref.
- **Degradation, not guessing.** Any desync — chain broken, storage unreadable, switch mid-turn — falls back to the legacy path for the whole turn, re-stamps truth, and converges in one round.

## How it works

**Session identity.** The client's session id is used verbatim (native stable ids preferred, #280 — never build identity from derived hashes that drift). Anonymous traffic resolves to `pfa-*` prefix-affinity ids (simhash chain, first-writer provenance #2879/#2265). Persona forking: `subagentNamespace(id, systemText)` forks a host-proven persona onto `|sub:<fp>` — an evidence permitlist (dsh today, #1104/#2156), the first system seen under an id anchors the raw key, side requests never claim it.

**Message identity.** Plugin lanes carry per-element host msgids in bili's envelope (`msgIds` on `POST /__bili/plugin/turn`) — stripped at ingest, never on the model wire (#4491/#4834/#5842). The ledger key is the triple `(session_id, msg_id, content_hash)`: msgid decides, hash is the safety belt against mis-binding. Legacy full-resend sessions run the order-centric reconcile ladder: positional claims with per-cell fingerprint gates, id/content as auxiliary evidence, each rung failing soft, resync at runs of same-index agreements (MIN_RESYNC_RUN); escalation to "substrate destroyed" only after every pass, or the total-unfold doom loop (#2821).

**Server-side render (D-lane, #3756).** For sessions bound to a readable unified store, the outbound PREFIX is rendered from the server transcript — row `seq` IS the message identity, signatures/hash are chain back-trace only; the tail stays client-verbatim for prefix-cache stability. Observing (`reconcileFoldCoverage`) and rendering are deliberately separate.

**Egress-plane identity (default-on, 2026-12-09).** For egress-on sessions the message identity is the server-issued `rid` from the `egress_flow` ledger (`MAX(rid)+1`, append-only) — the host msgid is retired from the binding (#9013); the binding is rid-only. The anonymous / stage-0 identity ledger is `l1_world` (sess_raw → ledger_id, #5874/#7064). And the outbound view the model sees is the materialized `egress_state` — the state table decides what the model knows and does not know (owner ruling 2026-12-31); the flow is the append-only ledger behind it (history, rid numbering, rebuild source), so "the flow still has it" never means "the model can still see it."

## Key entries

`src/session-id.ts` (session key + persona fork) · `src/prefix-affinity.ts` (anonymous resolution) · `src/server/snapshot-render.ts` (D-lane) · `src/fold-reconcile.ts` (reconcile ladder) · `src/agent/incremental-client.ts` (msgid envelope)

## Related

[egress-identity](../egress-identity.md) (current, eg mode) · [MESSAGE-IDENTITY](../old/message-identity.md) · [SESSION-IDENTITY](../old/session-identity.md) · [identity-channels](../old/identity-channels.md) · [msgid-infrastructure](../old/msgid-infrastructure.md) · [session-identity-resolution](../old/session-identity-resolution.md) · [storage](./storage.md)
