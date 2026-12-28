# Module: fastpaths (incremental lane / v5 watermark / D-lane / legacy)

> Part of the [architecture hub](../architecture.md) · 中文: [fastpaths.zh-CN.md](./fastpaths.zh-CN.md) · as of 2026-11-08, master

![Fastpaths module](./assets/fastpaths.en.svg)
(bitmap fallback: [fastpaths.en.png](./assets/fastpaths.en.png))

## Responsibility

Plugin hosts (dsh threads, pi, opencode, …) re-send the FULL history every turn. This module is the family of mechanisms that skip re-doing the wire work on those turns — parsing, canonical conversion, snapshot pinning — while staying byte-identical to doing it for real. One request always takes exactly one path; the paths are mutually exclusive by construction (shape gate + sticky binding).

## Principles

- **Hit or full legacy — nothing in between.** Any doubt (bad/stale stamp, shape mismatch, desync, breaker) sends the WHOLE turn down the untouched legacy path, which re-stamps truth so the client converges in one turn.
- **Degrade, never guess.** A missed verification is a cost, not a license to trust the fast result (availability over performance, #3128).
- **The fast lane is an optimization of one request, not a new protocol.** pf-*/envelope headers are protocol headers: stripped before upstream (`UPSTREAM_HOP_HEADERS`), never visible to the model endpoint.

## How it works

**The turn shape.** Plugin-turn turns carry the `x-bili-plugin-turn` envelope (#3248). The shape gate picks the lane: anthropic wire → incremental divert; openai shapes → full-resend parse (the v5 watermark fastpath that used to serve them was retired in #9435 — the `x-bili-pf-seq` / `x-bili-pf-count` / `x-bili-pf-tail-ids` handshake went with it; `fastpath-scan.ts` survives as the egress-incremental probe's structural scanner).

**① Incremental plugin-turn lane** (`threads-lane.ts`, #3248): diff + ack + resync over the host msgids; only the delta is parsed. Serves the anthropic-wire divert turns.

**② v5 watermark fastpath — RETIRED (#9435).** The engine (verified-hit tail-window parsing riding the `x-bili-pf-*` handshake stamps) was deleted: its callers vanished with #9174 and the rollout keys sat at zero. `fastpath.ts` survives with `rekeyWindowCores` only (the egress-incremental probe's window re-key helper); the client `pf-channel.ts` state machine is inert residue. Historical shape: on a verified hit the pipeline input became "previous turn's canonical cores (module-level WeakMap) + fresh parse of the tail window [K..T) only" — the full parse, full conversion, and the `lastMessages` pin were skipped (the #5403 OOM producer).

**③ D-lane snapshot render** (`snapshot-render.ts`, #3756): the outbound prefix is rendered from the server transcript rows (row seq = message identity); the tail stays client-verbatim. Any desync → whole turn legacy.

**Legacy full-resend.** The untouched full-parse path — default for every shape, the fallback safety net for the remaining fast lanes. It re-stamps truth headers on the response, so a missed turn self-heals in one round.

## What a hit skips / honest boundaries

Skips: delta-only parsing (incremental); prefix re-render from rows (D-lane). Honest boundaries: byte-rewrites that KEEP the element count are undetectable (that trust-model change is human-review tier, KDD §7.4 — the lane that carried this trade-off was retired in #9435). The retired v5 lane's other boundaries died with it: multimodal-tail degradation (KDD #15 ②) and seed-ledger marker-strip inheritance.

## Key entries

`src/server/fastpath.ts` (rekey helper only) · `src/server/fastpath-scan.ts` (structural scanner, egress probe) · `src/server/threads-lane.ts` (incremental) · `src/server/snapshot-render.ts` (D-lane) · `src/agent/pf-channel.ts` (client state machine, inert residue) · `src/agent/incremental-client.ts` · `src/server/lane-decisions.ts` (routing)

## Related

[lanes](./lanes.md) · [pipeline](./pipeline.md) · [identity](./identity.md) · [#5643 evolution: all four converge onto the snapshot-table foundation](https://github.com/ranxianglei/billion-context/issues/5643) · [#9435 watermark fastpath retirement](https://github.com/ranxianglei/billion-context/issues/9435)
