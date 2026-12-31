# Architecture

> One hub for the system's architecture. This page holds the **overall diagram** and the **module ledger**; each module gets its own page (en + `.zh-CN` + `.ja`) in this directory, each with its own diagram.
> 中文: [architecture.zh-CN.md](./architecture.zh-CN.md)
> 日本語: [architecture.ja.md](./architecture.ja.md)
>
> **Live document (owner ruling 2026-11-08).** A PR that changes a module boundary, a depicted data flow, a table, a lane, or a wire path MUST update the affected page(s), diagram(s), and this hub table in the same PR. CI enforces the mechanical parts (`tools/check-architecture-docs.mjs`); the rule text lives in [AGENTS.md](../AGENTS.md) "Documentation Layout".

## Overall architecture (as of 2026-12-31, master, storage schema v12)

![Overall architecture](./architecture/assets/architecture-current.en.svg)
(bitmap fallback: [architecture-current.en.png](./architecture/assets/architecture-current.en.png))

How to read it:

- **Left → right is one model request.** Host lanes (dsh / pi / opencode / codex / bare proxy clients) carry identity already (session id in headers; plugin lanes carry per-element host msgid in the envelope). Ingress adapters (`prepare-*`) normalize the wire and strip the envelope. With the egress plane **ON** (the architecture; the off mode is retired), the main path is the **egress-plane incremental probe** (`src/server/egress-incremental.ts`): it is rid-anchored (the server-issued ACP `rid` tag, never a byte prefix), seeds the prefix from the egress ledger and decodes only the delta tail — the legacy full parse is retired on the plane (#9633). `lane-decisions` (egress-aware) resolves the per-lane compress / nudge / billing decisions; the shared middle `runCorePipeline` (#9174) runs the **acp-kernel** fold judgment (the kernel is never rewritten by host work) and books the turn through the record seam (`recordEgressLaneTurn`: `egress_flow` + `egress_state` + the block tables, one transaction); `serveFromLedger` then serves the outbound from the **materialized state view** — the state table decides what the model sees (owner ruling 2026-12-31), and the kernel input is the state view + the fresh tail (#8312). Egress mapping (`coreTo*`) re-serializes for the four wires and the model endpoint answers. The pre-plane paths (legacy full-resend, the incremental plugin-turn lane, the D-lane snapshot render) survive as the legacy full-parse path (the shapes the probe does not own) and the degrade target; the v5 watermark fastpath is retired (#9435).
- **The indigo band is the single SQLite file** (schema v12): the row-level source of truth. In eg-on mode the legacy message tables (messages / content / blocks / refs / checkpoints / state_fields / …) are skipped at creation (KDD #25) — the egress plane is the record: `egress_flow` (the append-only ledger, `rid` numbering), `egress_state` (the materialized live view), the block ledger (`egress_block_flow` / `egress_block_state`), `egress_usage`, `egress_debug`, alongside the three surviving core tables (sessions / session_ext / kv_store). The kernel's `CompressionState` constants ride `session_ext` (`kstate:constants`) and the per-turn nudge rides `session_ext` (`kstate:nudge`) + the `egress_flow` `nudge` column; the residual is a write-only `kstate_json` sidecar on the block tables (#9151) — `state_fields` / the `sessions.kstate_json` column are legacy-mode only (#6785/#9438). Identity is **stateless** — the op-log IS the identity ledger (#7617); `l1_world` is retained only as a legacy cursor / R3-latch dual-carrier.
- **The three structural pain points the old diagram boxed in red are addressed.** State no longer lives in three places (the egress state view + `session_ext` kstate are the single source); host identity is stateless (the op-log IS the identity ledger, #7617); and the fastpaths no longer patch their own slices (the egress plane unifies outbound serving). The #5643 six-stage chain (raw bytes → protocol translation → rewrite → snapshot-table apply → egress mapping → egress) is **built** — stage-0 identity is the stateless op-log frontiers (#7617) and the egress plane is the snapshot-table apply + materialized state — not a proposal. See [egress-plane](./egress-plane.md) for the outbound backbone in depth.

## Module ledger

| Module | One line | Pages | Status |
|---|---|---|---|
| `storage` | Unified SQLite: table family, kstate, checkpoints, GC | [storage.md](./architecture/storage.md) · [zh](./architecture/storage.zh-CN.md) · [ja](./architecture/storage.ja.md) | ✅ |
| `pipeline` | Request pipeline (handle / prepare-* / relay / inject) | [pipeline.md](./architecture/pipeline.md) · [zh](./architecture/pipeline.zh-CN.md) · [ja](./architecture/pipeline.ja.md) | ✅ |
| `lanes` | Host lanes (dsh / pi / opencode / codex / bare proxy + lane-decisions; Pi Anthropic full-request compatibility) | [lanes.md](./architecture/lanes.md) · [zh](./architecture/lanes.zh-CN.md) · [ja](./architecture/lanes.ja.md) | ✅ |
| `kernel` | Compression engine (acp-kernel: folds, summaries, ref ledger) | [kernel.md](./architecture/kernel.md) · [zh](./architecture/kernel.zh-CN.md) · [ja](./architecture/kernel.ja.md) | ✅ |
| `identity` | Session & message identity (session id, persona fork, msgid channels, egress `rid`) | [identity.md](./architecture/identity.md) · [zh](./architecture/identity.zh-CN.md) · [ja](./architecture/identity.ja.md) | ✅ |
| `fastpaths` | Fastpaths & degrade fallbacks (incremental lane, D-lane snapshot render; v5 watermark retired #9435) | [fastpaths.md](./architecture/fastpaths.md) · [zh](./architecture/fastpaths.zh-CN.md) · [ja](./architecture/fastpaths.ja.md) | ✅ |
| `webui` | Web panel & admin surface | [webui.md](./architecture/webui.md) · [zh](./architecture/webui.zh-CN.md) · [ja](./architecture/webui.ja.md) | ✅ |
| `update` | Self-update, advisory, plugin install | [update.md](./architecture/update.md) · [zh](./architecture/update.zh-CN.md) · [ja](./architecture/update.ja.md) | ✅ |

The hub table above is the single ledger — CI checks that `✅` rows have their page pairs and no extra pages exist.

## How this relates to the other docs

- **File-level map** (which file does what, one line each): [reference/architecture.md](../reference/architecture.md) — CI enforces it covers every `src/` file.
- **Construction procedures** (build / test / release / git mechanics): [reference/](../reference/README.md).
- **Identity doctrine** (the "why" behind identity rules): [egress-identity](./egress-identity.md) (current, eg mode) · [message-identity](./old/message-identity.md) · [session-identity](./old/session-identity.md) · [identity-channels](./old/identity-channels.md).
- **Reader-facing overview** (what the README links): [how-it-works](../how-it-works.en.svg).

## Maintenance rules

- **Same-PR rule** (owner ruling 2026-11-08): structural change ⇒ doc + diagram + ledger row in the same PR. No "docs later".
- **CI lane `architecture-docs`** (`tools/check-architecture-docs.mjs`) enforces the mechanical parts:
  1. `reference/architecture.md` lists every tracked `src/` file (no missing, no ghosts);
  2. every `✅` ledger row has both page files (en + `.zh-CN`), and no orphan pages exist;
  3. every page references its `assets/<module>.{en,zh-CN}.svg` **and** a `.png` fallback, all present;
  4. every SVG is basic-well-formed (balanced tags, no unescaped `&` — the failure mode that once rendered a broken English diagram).
- **Visual freshness** of a diagram is not machine-checkable: it rides on the same-PR rule plus review. Diagrams are vector-first (SVG), PNG shipped as fallback, per the AGENTS.md docs rules.
