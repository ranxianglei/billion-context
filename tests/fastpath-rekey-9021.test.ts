/**
 * #9021 (C2) — rekeyWindowCores must leave ID-LESS rows id-less. Minting a
 * positional "_N" suffix for an empty-id row leaks a host-local placeholder
 * past ingress (withServerRowId only rewrites "", h_ and acp_flow ids), so
 * "_1" survives into the kernel where assignRefs keys the ref map BY ID and
 * REUSES one ref for every later "_1" across turns — two different tool
 * results then bind the SAME ledger row and the armed U-gate faults.
 * Non-empty bases (content-hash clusters) keep the _N disambiguation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rekeyWindowCores } from "../src/server/fastpath.ts";
import type { CoreMessage } from "acp-kernel";

function core(id: string, text: string): CoreMessage {
    return { id, role: "user", contentType: "text", text } as CoreMessage;
}

test("#9021 C2: id-less rows stay id-less (no \"_N\" placeholder leak)", () => {
    const cores = [core("", "a"), core("", "b")];
    const out = rekeyWindowCores(cores, 1, []);
    assert.equal(out[0].id, "", "first id-less row stays id-less");
    assert.equal(out[1].id, "", "second id-less row stays id-less (old code minted \"_1\")");
});

test("#9021 C2: non-empty bases keep the _N disambiguation", () => {
    const cores = [core("u1", "a"), core("u1", "b")];
    const out = rekeyWindowCores(cores, 1, []);
    assert.equal(out[0].id, "u1", "first occurrence keeps the base");
    assert.equal(out[1].id, "u1_1", "second occurrence disambiguates with _N");
});

test("#9021 C2: prefix counts feed the _N sequence for non-empty bases", () => {
    const prefix = [core("u1", "p")];
    const cores = [core("u1", "a")];
    const out = rekeyWindowCores(cores, 1, prefix);
    // prefix already holds one "u1", so this occurrence is n=1 -> "u1_1".
    assert.equal(out[0].id, "u1_1");
});

test("#9021 C2: h_ content-hash bases collapse to the 18-char root then disambiguate", () => {
    const h = "h_0123456789abcdef";
    const cores = [core(h, "a"), core(h, "b")];
    const out = rekeyWindowCores(cores, 1, []);
    assert.equal(out[0].id, h, "first h_ row keeps its 18-char root");
    assert.equal(out[1].id, `${h}_1`, "second h_ row disambiguates off the root");
});
