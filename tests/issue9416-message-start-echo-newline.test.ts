// #9416: a model that echoes the rendered ref tag at the very start of its
// reply (`<acp tokens="1" type="text">m00001</acp>\n`) used to keep the
// renderer's trailing newline after the echo was stripped. The saved turn then
// began with one more blank line each round until the 200-newline runaway
// guard tripped. The whole-text strip and the streaming filter must both
// consume the `\r`/`\n` run right after a message-start echo — and only there.
import test from "node:test";
import assert from "node:assert/strict";
import {
    composeStreamFilters,
    createBiliArtifactFilter,
    createMarkerLineFilter,
    createTagEchoFilter,
    stripAcpTags,
} from "../src/loop/tag-echo-filter.ts";

const AT = (ref: string) => `<acp tokens="1" type="text">${ref}</acp>`;
const BARE = (ref: string) => `<acp tokens="1" type="text">${ref}</acp>\n`;

function runStream(input: string, chunkSize: number): { out: string; leftover: string } {
    const f = createTagEchoFilter();
    let out = "";
    for (let i = 0; i < input.length; i += chunkSize) {
        out += f.push(input.slice(i, i + chunkSize));
    }
    out += f.flush();
    return { out, leftover: "" };
}

test("#9416 multi-round echo accumulation leaves no leading newlines (whole-text)", () => {
    let saved = "";
    for (let n = 1; n <= 10; n++) {
        const rendered = BARE(`m0000${n}`) + saved;
        saved = stripAcpTags(rendered);
    }
    assert.equal(saved.match(/^\n*/)![0].length, 0, "ten echoed rounds must not ratchet newlines");
    assert.equal(saved, "");
});

test("#9416 multi-round echo accumulation leaves no leading newlines (streaming, every chunking)", () => {
    for (const chunk of [1, 2, 3, 5, 8, 13, 80]) {
        let saved = "";
        for (let n = 1; n <= 10; n++) {
            const f = createTagEchoFilter();
            const rendered = BARE(`m0000${n}`) + saved;
            let out = "";
            for (let i = 0; i < rendered.length; i += chunk) out += f.push(rendered.slice(i, i + chunk));
            out += f.flush();
            saved = out;
        }
        assert.equal(saved.match(/^\n*/)![0].length, 0, `chunk=${chunk}`);
    }
});

test("#9416 streaming pushes echo and newline as separate chunks (pending stays true)", () => {
    const f = createTagEchoFilter();
    assert.equal(f.push(`<acp tokens="1" type="text">m00001</acp>`), "");
    assert.equal(f.pending(), true, "the trailing newline run is still owed");
    assert.equal(f.push("\n"), "");
    assert.equal(f.pending(), true, "an all-newline chunk keeps the run open");
    assert.equal(f.push("\n"), "");
    assert.equal(f.push("hello"), "hello");
    assert.equal(f.pending(), false);
    assert.equal(f.flush(), "");
});

test("#9416 a prose newline later in the field is not consumed", () => {
    const s = "first line\nsecond line";
    assert.equal(stripAcpTags(s), s);
    const echoed = AT("m00001") + "\nfirst line\nsecond line";
    assert.equal(stripAcpTags(echoed), "first line\nsecond line");
    const { out } = runStream(echoed, 1);
    assert.equal(out, "first line\nsecond line");
});

test("#9416 only message-start echoes eat their newline; a mid-text echo keeps it", () => {
    // `prev` proves bytes were emitted before the echo.
    assert.equal(stripAcpTags(`prev ${AT("m00001")}\nafter`), "prev \nafter");
    const { out } = runStream(`prev ${AT("m00001")}\nafter`, 3);
    assert.equal(out, "prev \nafter");
});

test("#9416 chained message-start echoes each consume their own newline run", () => {
    const input = AT("m00001") + "\n" + AT("m00002") + "\nhello";
    assert.equal(stripAcpTags(input), "hello");
    for (const chunk of [1, 2, 4, 9, 64]) {
        const { out } = runStream(input, chunk);
        assert.equal(out, "hello", `chunk=${chunk}`);
    }
});

test("#9416 lone close / orphan ref at message start keep their newline", () => {
    // Only the complete message-start echo forms (paired / self-closing /
    // degenerate / mangled-open) may consume the trailing newline run.
    // An orphan ref is not a dropped tag at all → verbatim.
    assert.equal(stripAcpTags("m00001\nhello"), "m00001\nhello");
    assert.equal(runStream("m00001\nhello", 1).out, "m00001\nhello");
    // A lone close is dropped by its own pass, but the newline after it stays:
    // only a COMPLETE echo consumes the renderer's newline.
    assert.equal(stripAcpTags("</acp>\nhello"), "\nhello");
    assert.equal(runStream("</acp>\nhello", 1).out, "\nhello");
});

test("#9416 flush clears a pending post-tag newline state (tool-call-only turn)", () => {
    const f = createTagEchoFilter();
    assert.equal(f.push(AT("m00001")), "");
    assert.equal(f.pending(), true);
    assert.equal(f.flush(), "");
    assert.equal(f.pending(), false, "flush must not strand the awaiting state");
});

test("#9416 composed stream filters (tag + marker + artifact) keep the newline contract", () => {
    const tag = createTagEchoFilter();
    const f = composeStreamFilters(composeStreamFilters(tag, createMarkerLineFilter()), createBiliArtifactFilter());
    let out = "";
    const input = AT("m00001") + "\nbody";
    for (const ch of input) out += f.push(ch);
    out += f.flush();
    assert.equal(out, "body");
});
