// #5825 identity-channel wiring — Antigravity (agy) harvest source.
//
// INCREMENTAL-ONLY by design (owner ruling 2026-12-07): the agy wire (CloudCode
// v1internal / CCPA) carries NO per-message id and NO session header — the
// session UUID rides in the request BODY (systemInstruction `<user_information>`
// block, extracted as v1ConvId), and message identity has to come from the
// client's own append-only transcript. There is no "full resend with ids" mode
// to fall back to; this lane is the only message-id source for agy.
//
// Transcript (forensics 2026-12-07, agy 1.5.25 + third-party studio parser):
//   <ANTIGRAVITY_APP_DATA_DIR|~/.gemini/antigravity{,-ide,-cli}>/brain/
//     <conversation-id>/.system_generated/logs/transcript.jsonl
//   one JSON object per line, append-only, keyed by `step_index` (int, unique
//   within the transcript); `type` is an UPPER_SNAKE step tag (USER_INPUT,
//   CHECKPOINT, PLANNER_RESPONSE, ...); `truncated_fields` truncates CONTENT
//   only — step_index/type always survive, so identity is truncation-proof.
//   A CHECKPOINT step is the client's own compaction boundary.
//
// Alignment contract (whole-turn or nothing, same as every other source):
//   the outbound request is a full resend, so its contents tail MUST equal the
//   transcript's last N conversation rows. We project steps to rows
//   (USER_INPUT → user; CHECKPOINT/SYSTEM_MESSAGE skipped; everything else →
//   model) and require count parity on the TAIL plus the role spot-check where
//   both sides expose roles. STEP TYPES ARE A BEST-GUESS MAPPING: agy's model
//   output spans many step tags and the transcript/tool-step split is not yet
//   measured against a live wire — any doubt degrades the WHOLE turn (null),
//   which only costs this turn's pinning. Re-validate the mapping after one
//   logged-in measurement run (docs/identity-channels.md §2 antigravity row).
//
// Loopback + trust boundaries are enforced by the registry (identity-harvest).
// There is NO agy-specific header to join on, so the match gate is the session
// UUID shape itself (the brain dir name IS the conversation id); a non-UUID
// sessionId (content-fingerprint fallback lanes) never probes disk.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { alignTailIds, readJsonlTail, registerIdentitySource, type IdentityHarvestCtx } from "./identity-harvest.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** App-data dir resolution, mirroring the studio's default_app_data_dir():
 *  $ANTIGRAVITY_APP_DATA_DIR wins; else the first existing of
 *  ~/.gemini/{antigravity,antigravity-ide,antigravity-cli}; else the default. */
function agyAppDataDirs(env: NodeJS.ProcessEnv = process.env): string[] {
    const override = env.ANTIGRAVITY_APP_DATA_DIR;
    if (typeof override === "string" && override.trim().length > 0) return [override.trim()];
    const gemini = path.join(os.homedir(), ".gemini");
    const candidates = ["antigravity", "antigravity-ide", "antigravity-cli"].map((d) => path.join(gemini, d));
    for (const c of candidates) {
        try {
            if (fs.existsSync(c)) return [c];
        } catch {
            // unreadable home → fall through to the default candidate
        }
    }
    return [candidates[0]];
}

/** Transcript path for a conversation id, or null when no app-data dir has it. */
function agyTranscriptPath(appDataDirs: readonly string[], conversationId: string): string | null {
    for (const dir of appDataDirs) {
        const file = path.join(dir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
        try {
            if (fs.existsSync(file)) return file;
        } catch {
            // keep probing the remaining dirs
        }
    }
    return null;
}

/** Conversation-row projection: steps mapped to wire roles. USER_INPUT → user;
 *  CHECKPOINT (compaction boundary) and SYSTEM_MESSAGE (injected, not a turn)
 *  are skipped; every other step tag rides as model (best guess — see header).
 *  Rows without a numeric step_index are skipped (no stable identity). */
export function agyVisibleRows(lines: readonly string[]): Array<{ id: string; role?: string }> {
    const out: Array<{ id: string; role?: string }> = [];
    for (const line of lines) {
        let obj: unknown;
        try {
            obj = JSON.parse(line);
        } catch {
            continue;
        }
        const o = obj as { step_index?: unknown; type?: unknown } | null;
        if (typeof o?.step_index !== "number" || !Number.isInteger(o.step_index)) continue;
        const t = typeof o.type === "string" ? o.type : "";
        if (t === "CHECKPOINT" || t === "SYSTEM_MESSAGE") continue;
        const role = t === "USER_INPUT" ? "user" : "model";
        out.push({ id: `agy-step-${o.step_index}`, role });
    }
    return out;
}

export function registerAntigravityIdentitySource(): void {
    registerIdentitySource({
        id: "antigravity",
        matches(ctx: IdentityHarvestCtx): boolean {
            // No wire header exists for agy; the session UUID (body-extracted
            // v1ConvId, which is also the brain dir name) IS the join gate.
            return UUID_RE.test(ctx.sessionId);
        },
        snapshot(ctx: IdentityHarvestCtx): string[] | null {
            const file = agyTranscriptPath(agyAppDataDirs(), ctx.sessionId);
            if (file === null) return null;
            return alignTailIds(ctx, agyVisibleRows(readJsonlTail(file)));
        },
    });
}