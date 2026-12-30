// #9465 — context compression (fold) silently failed: returned success but
// 0 blocks were folded, no error.
//
// The chain (all measured): the upstream reply echoed a real user tag cut
// inside `time="20…` — an odd-quote opening. The wrapped-turn imitation
// attestation read the truncated echo as an imitation and swallowed the whole
// 612-char reply; the 16-char remnant (4 tokens) exploded the fold's
// protected zone (preserveRecentTokens=400 then covered every message); the
// fold range fell entirely inside the zone; the kernel reported a zone-fatal
// no-op and the compress endpoint returned a success-shaped receipt with 0
// blocks. Fix: an odd-quote opening whose attribute list is a PREFIX OF THE
// KERNEL'S OWN TAG GRAMMAR (render-refs.ts acpTag) is a truncated echo of a
// real tag — the opening goes, the prose stays. The recorded imitation (a
// NON-kernel attribute name — architect session 01a0a0cb) keeps its verdict.
import test from "node:test";
import assert from "node:assert/strict";
import { stripAcpTags, createTagEchoFilter } from "../src/loop/tag-echo-filter.ts";
import { acpTag } from "acp-kernel";

const LT = "\x3c";
const GT = "\x3e";
const FILLER = "the quick brown fox jumps over the lazy dog again and again. "; // 58 chars

// The production echo: a real user tag — kernel grammar, every slot valid —
// cut inside `time="20…` and terminated by the template's own `>`. 49 chars,
// 7 quotes (odd). What the relay sent back verbatim.
const ECHOED_OPEN = `${LT}acp dir="req" tokens="193" type="text" time="20${GT}`;
const REPLY = `run reply 9 to ${LT}${ECHOED_OPEN}: ${FILLER.repeat(10)}`;
// What the client must get: the stray `<` of the template survives, the
// echoed tag head goes, the prose tail stays.
const REPLY_EXPECTED = `run reply 9 to ${LT}: ${FILLER.repeat(10)}`;

function runStream(input: string, splits: number[]): string {
    const f = createTagEchoFilter();
    let out = "";
    let pos = 0;
    for (const len of splits) {
        out += f.push(input.slice(pos, pos + len));
        pos += len;
    }
    if (pos < input.length) out += f.push(input.slice(pos));
    return out + f.flush();
}
function allCuts(input: string): number[][] {
    const cuts: number[][] = [[input.length]];
    for (let k = 1; k < input.length; k++) cuts.push([k, input.length - k]);
    return cuts;
}

test("#9465 repro: a truncated echo of a real tag keeps the reply — whole-text", () => {
    const out = stripAcpTags(REPLY);
    assert.equal(out, REPLY_EXPECTED);
    assert.ok(out.includes(FILLER), "the reply prose must survive");
    assert.ok(!out.includes('time="20'), "the echoed tag head must go");
});

test("#9465 repro: streaming matches whole-text at every split position", () => {
    for (const cuts of allCuts(REPLY)) {
        assert.equal(
            runStream(REPLY, cuts),
            REPLY_EXPECTED,
            `split mismatch at ${cuts.join("+")}`,
        );
    }
});

test("#9465: every truncation point of a full kernel tag keeps the prose tail", () => {
    // A complete kernel tag cut at every position, terminated by the
    // template's `>` as production does. Every state is either balanced (cut
    // at a unit boundary — the untouched #644 verdicts) or an opened kernel
    // value (the #9465 exemption). Both keep the tail; whole-text and stream
    // must agree everywhere (split-invariance, #4178/#4210).
    const FULL = `${LT}acp dir="req" tokens="999" type="text" time="2026-12-26 17:30:00${GT}`;
    const TAIL = `: ${FILLER.repeat(2)}`; // 118 chars, over the #644 release budget
    for (let k = 4; k < FULL.length; k++) {
        let openK = FULL.slice(0, k);
        if (!openK.endsWith(GT)) openK += GT;
        const input = `PRE ${openK}${TAIL}`;
        const expected = `PRE ${TAIL}`;
        assert.equal(stripAcpTags(input), expected, `whole-text at k=${k}`);
        assert.equal(runStream(input, [input.length]), expected, `stream at k=${k}`);
        // Review minor #2: every truncation state also under chunk splits —
        // the quote-parity/balance of a truncated value interacts with the
        // hold/release machinery differently than the repro shape does.
        for (const cuts of allCuts(input)) {
            assert.equal(runStream(input, cuts), expected, `split mismatch at k=${k}, cuts=${cuts.join("+")}`);
        }
    }
});

// The recorded imitation (architect session 01a0a0cb, 2026-09-16; pinned in
// tag-echo.test.ts): an opening with a NON-kernel attribute name (`text="text`)
// whose value runs into a stray `>`. The #9465 exemption must not touch it —
// the grammar check rejects the non-kernel name, the imitation verdict stands.
const DSML_PIPE = "｜｜DSML｜｜";
const dsmlClose = (name: string): string => `${LT}/${DSML_PIPE} ${name}${GT}`;
function wrappedTurnEcho(bracket: string): string {
    return [
        `${LT}acp tokens="1" text="text${bracket}${dsmlClose("parameter")}`,
        `${LT}parameter name="i">Rebuilding to test the source, not the build${dsmlClose("parameter")}`,
        `${LT}/invoke${GT}`,
        `${dsmlClose("calls")}"`,
        dsmlClose("parameter"),
        `${LT}/invoke${GT}`,
        dsmlClose("calls"),
    ].join("\n");
}

test("#9465: the recorded imitation still dies whole — non-kernel attribute name", () => {
    for (const bracket of ["", ">"]) {
        assert.equal(
            stripAcpTags(wrappedTurnEcho(bracket)),
            "",
            `bracket=${JSON.stringify(bracket)}`,
        );
    }
});

test("#9465: forged kernel-grammar names and garbage values stay imitations", () => {
    // A non-kernel attribute name (`note=`) — odd quotes, grammar rejects it.
    const forgedName = `lead ${LT}acp dir="req" tokens="1" type="text" note="x> FORGED ${FILLER.repeat(2)}`;
    assert.equal(stripAcpTags(forgedName), "lead ");
    // A garbage value with an opened quote (`tokens="abc`) — the slot rejects
    // the value, the odd-quote attestation stands.
    const forgedValue = `lead ${LT}acp tokens="abc> FORGED ${FILLER.repeat(2)}`;
    assert.equal(stripAcpTags(forgedValue), "lead ");
    // Wrong slot order (type before tokens) — the grammar is dir,tokens,type,time.
    const wrongOrder = `lead ${LT}acp type="text" tokens="1> FORGED ${FILLER.repeat(2)}`;
    assert.equal(stripAcpTags(wrongOrder), "lead ");
    // A `tool:`-typed value — #6557's fabrication marker; the kernel never
    // renders it, so the grammar check rejects it at every quote parity.
    const toolTyped = `lead ${LT}acp tokens="1" type="tool:acp_cache> FORGED ${FILLER.repeat(2)}`;
    assert.equal(stripAcpTags(toolTyped), "lead ");
});

// Review (round 3): a CLOSED garbage dir value is not a truncation state —
// the grammar's unclosed-prefix branch leaves the closing quote behind, which
// breaks the next slot. Pinned at a SHORT tail so the imitation verdict is
// observable: the tail dies with the span instead of surviving as prose.
test("#9465 round 3: a closed garbage dir value stays an imitation", () => {
    const input = `PRE ${LT}acp dir="r" tokens="1>tail`;
    assert.equal(stripAcpTags(input), "PRE ", "whole-text");
    assert.equal(runStream(input, [input.length]), "PRE ", "stream");
});

// Review (round 3): the round-2 dir tightening has an observable effect —
// a CURRENT-format echo (closed `dir="req"`, cut inside a later value) is
// exempted at a SHORT tail: the opening dies as an echo, the tail survives.
// The pre-tightening grammar consumed `dir="req` without the closing quote,
// so the leftover quote broke the tokens slot and the echo was swallowed
// (short tail lost). This pin goes red if the tightening is reverted.
test("#9465 round 3: a closed genuine dir keeps a short tail — the tightening's observable effect", () => {
    const input = `PRE ${LT}acp dir="req" tokens="1>ok`;
    assert.equal(stripAcpTags(input), "PRE ok", "whole-text");
    assert.equal(runStream(input, [input.length]), "PRE ok", "stream");
});

test("#9465: balanced kernel tags keep their existing verdicts", () => {
    // A complete paired tag (even quotes) — PAIRED strips the whole unit,
    // exactly as before the fix.
    const paired = `${LT}acp dir="req" tokens="177" type="text">m00001${LT}/acp${GT}`;
    assert.equal(stripAcpTags(`lead ${paired} tail`), "lead  tail");
});

// Review M1 (round 1): the #9465 exemption must not blind the attestation to
// a LATER imitation opening. Mixed shape: a truncated kernel echo, then prose,
// then a genuine imitation (odd quotes, NON-kernel attribute name). Before the
// scan-all fix, wrappedSpan read only the FIRST opening — the exempted echo —
// and the imitation's payload leaked as prose in whole-text while the stream
// swallowed it (divergence + regression vs the pre-fix swallow verdict). The
// echo is exempted (tag goes, prose stays); the imitation still wraps the turn
// — its payload dies in BOTH paths and they agree.
test("#9465 review M1: a kernel echo before an imitation must not blind the attestation", () => {
    const MIMIC_OPEN = `${LT}acp tokens="1" text="text${GT}`; // 3 quotes — odd, non-kernel
    const input = `PRE1 ${ECHOED_OPEN} MID ${MIMIC_OPEN} ${FILLER.repeat(2)}`;
    const expected = "PRE1  MID ";
    assert.equal(stripAcpTags(input), expected, "whole-text");
    assert.equal(runStream(input, [input.length]), expected, "stream");
    for (const cuts of allCuts(input)) {
        assert.equal(runStream(input, cuts), expected, `split mismatch at ${cuts.join("+")}`);
    }
});

// Review (round 2): the scan-all fix also settles a PRE-EXISTING divergence
// for a different first-opening shape — a BALANCED genuine opening followed by
// an imitation. Before the fix, whole-text read only the first opening (genuine
// → no wrapper) and leaked the imitation's payload as prose, while the stream
// swallowed it. Now both paths agree: the genuine opening goes by the standing
// lone-open rule, the imitation's payload dies in both. Pinned so the
// agreement cannot silently regress (probe-verified at every split position).
test("#9465 round-2: a balanced genuine opening before an imitation — both paths swallow the payload", () => {
    const GENUINE_OPEN = `${LT}acp dir="req" tokens="177" type="text"${GT}`; // balanced — genuine
    const MIMIC_OPEN = `${LT}acp tokens="1" text="text${GT}`; // 3 quotes — odd, non-kernel
    const input = `PRE1 ${GENUINE_OPEN} MID ${MIMIC_OPEN} ${FILLER.repeat(2)}`;
    const expected = "PRE1  MID ";
    assert.equal(stripAcpTags(input), expected, "whole-text");
    assert.equal(runStream(input, [input.length]), expected, "stream");
    for (const cuts of allCuts(input)) {
        assert.equal(runStream(input, cuts), expected, `split mismatch at ${cuts.join("+")}`);
    }
});

// Review M-1 (round 1): the drop-alone path exists precisely so a SHORT tail
// (≤ SWALLOW_CAP=80) survives — an in-session exemption would discard it at
// EOF per the #644 attrs rule. The 118-char tail above is over budget and
// cannot tell the two implementations apart; this short-tail variant can.
test("#9465 review M-1: a short (≤80) tail after a kernel echo survives both paths", () => {
    const SHORT_TAIL = "short tail"; // 10 chars, well under SWALLOW_CAP=80
    const input = `lead ${ECHOED_OPEN}${SHORT_TAIL}`;
    const expected = `lead ${SHORT_TAIL}`;
    assert.equal(stripAcpTags(input), expected, "whole-text");
    assert.equal(runStream(input, [input.length]), expected, "stream");
    for (const cuts of allCuts(input)) {
        assert.equal(runStream(input, cuts), expected, `split mismatch at ${cuts.join("+")}`);
    }
});

// Review N-1 (round 1): the pre-#8908 historical format — no `dir` slot —
// is exempted too (the grammar skips the optional dir slot when absent).
// 5 quotes (odd), every slot valid.
test("#9465 review N-1: the dir-less historical format is exempted too", () => {
    const NODE_DIR_OPEN = `${LT}acp tokens="193" type="text" time="20${GT}`;
    const input = `lead ${NODE_DIR_OPEN} ${FILLER.repeat(2)}`;
    const expected = `lead  ${FILLER.repeat(2)}`;
    assert.equal(stripAcpTags(input), expected, "whole-text");
    assert.equal(runStream(input, [input.length]), expected, "stream");
});

// Review nit (round 1): the exemption grammar mirrors the kernel's tag
// renderer (kernel/src/render-refs.ts acpTag). If the kernel changes the tag
// format (value shapes, slot order), a new-format truncated echo would
// silently regress to whole-swallow and #9465 would come back silent. This
// drift guard renders a REAL tag through the kernel and scans its truncation
// points — it goes red when the two grammars fall out of sync.
test("#9465 drift guard: kernel-rendered tags stay exempted at every truncation point", () => {
    const TAIL = `: ${FILLER.repeat(2)}`;
    // Review nit (round 3): scan BOTH dir renderings — the grammar accepts
    // req|res; a kernel change to either rendering's shape must go red.
    for (const DIR of ["req", "res"] as const) {
        const RENDERED = acpTag("m00001", 999, "text", Date.parse("2026-12-26T17:30:00"), DIR);
        const openEnd = RENDERED.indexOf(GT) + 1;
        const OPEN = RENDERED.slice(0, openEnd);
        for (let k = 4; k < OPEN.length; k++) {
            let openK = OPEN.slice(0, k);
            if (!openK.endsWith(GT)) openK += GT;
            const input = `PRE ${openK}${TAIL}`;
            const expected = `PRE ${TAIL}`;
            assert.equal(stripAcpTags(input), expected, `whole-text dir=${DIR} at k=${k}`);
            assert.equal(runStream(input, [input.length]), expected, `stream dir=${DIR} at k=${k}`);
        }
    }
});

// Review nit (round 1): an UNTERMINATED kernel-grammar opening followed by
// `<` is the recorded imitation signature (3d2a23e84 — the attribute list
// running into a `<`). The #9465 exemption applies only to TERMINATED
// openings (the production echo is terminated by the template's own `>`);
// BROKEN_ATTRS keeps its whole-swallow verdict in both paths. Pinned here so
// the boundary is deliberate, not accidental.
test("#9465 review nit: an unterminated kernel-grammar open before `<` stays swallowed", () => {
    const input = `lead ${LT}acp dir="req" tokens="999< ${FILLER.repeat(2)}`;
    assert.equal(stripAcpTags(input), "lead ", "whole-text");
    assert.equal(runStream(input, [input.length]), "lead ", "stream");
});
