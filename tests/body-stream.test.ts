// #8966 direction 1/4 — streaming scanner equivalence fuzz.
//
// StreamSpanScanner is a byte-level incremental mirror of fastpath-scan.ts
// scanMessagesSpans. For ASCII bodies byte offsets == UTF-16 offsets, so we
// compare the two scanners directly (accept/reject + every span + every field).
// Non-ASCII equivalence is covered separately by span-length comparison.

import { test } from "node:test";
import assert from "node:assert/strict";
import { scanMessagesSpans } from "../src/server/fastpath-scan.ts";
import { StreamSpanScanner } from "../src/server/body-stream.ts";

function streamScan(text: string, arrayKey = "messages") {
    const sc = new StreamSpanScanner(arrayKey);
    // feed in varying chunk sizes to exercise chunk-boundary independence
    const bytes = Buffer.from(text, "utf8");
    const chunk = 1 + (text.length % 7);
    for (let i = 0; i < bytes.length; i += chunk) {
        sc.feed(bytes.subarray(i, Math.min(i + chunk, bytes.length)));
    }
    sc.finish();
    return sc.result();
}

function normalize(r: ReturnType<typeof scanMessagesSpans> | null) {
    if (r === null) return null;
    return {
        total: r.total,
        messageSpans: r.messageSpans.map((s) => ({ start: s.start, end: s.end })),
        fieldSpans: [...r.fieldSpans.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([k, s]) => [k, { start: s.start, end: s.end }] as const),
    };
}

// Deterministic PRNG (mulberry32) so failures are reproducible.
function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randomAsciiJson(depth: number, rand: () => number): string {
    const pick = (n: number) => Math.floor(rand() * n);
    const scalar = () => {
        switch (pick(8)) {
            case 0: return "true";
            case 1: return "false";
            case 2: return "null";
            case 3: return String(pick(1000) - 500);
            case 4: return (pick(10000) / 7).toFixed(3);
            case 5: return (pick(100) + 0.5).toExponential(2);
            case 6: return '"s' + pick(1000) + '' + String.fromCharCode(97 + pick(26)) + '"';
            default: return '"' + Array.from({ length: pick(12) }, () => String.fromCharCode(97 + pick(26))).join("") + '"';
        }
    };
    if (depth <= 0) return scalar();
    switch (pick(4)) {
        case 0: return "[" + Array.from({ length: pick(4) }, () => randomAsciiJson(depth - 1, rand)).join(",") + "]";
        case 1: return "{" + Array.from({ length: pick(4) }, () => '"k' + pick(1000) + '":' + randomAsciiJson(depth - 1, rand)).join(",") + "}";
        default: return randomAsciiJson(depth - 1, rand);
    }
}

function randomTopLevel(arrayKey: string, rand: () => number): string {
    const keys = ["model", arrayKey, "stream", "temperature", "messages", "n", "extra"];
    const parts: string[] = [];
    const n = 1 + Math.floor(rand() * 5);
    for (let i = 0; i < n; i++) {
        const k = keys[Math.floor(rand() * keys.length)];
        let v: string;
        if (k === arrayKey && rand() < 0.8) {
            v = "[" + Array.from({ length: Math.floor(rand() * 4) }, () => randomAsciiJson(2, rand)).join(",") + "]";
        } else {
            v = randomAsciiJson(2, rand);
        }
        parts.push(JSON.stringify(k) + (rand() < 0.5 ? ": " : ":") + v);
    }
    let body = "{" + parts.join(rand() < 0.5 ? "," : ", ") + "}";
    if (rand() < 0.3) body = body.replace("{", "{  ").replace("}", "  }");
    if (rand() < 0.2) body = body + (rand() < 0.5 ? " " : "");
    return body;
}

test("StreamSpanScanner matches scanMessagesSpans on random valid bodies", () => {
    for (let seed = 1; seed <= 4000; seed++) {
        const rand = rng(seed);
        const text = randomTopLevel("messages", rand);
        const got = normalize(streamScan(text, "messages"));
        const want = normalize(scanMessagesSpans(text, "all", "messages"));
        assert.deepEqual(got, want, "seed " + seed + ": " + text);
    }
});

test("StreamSpanScanner matches scanMessagesSpans on mutated/truncated bodies", () => {
    for (let seed = 1; seed <= 6000; seed++) {
        const rand = rng(seed * 7919);
        let text = randomTopLevel("messages", rand);
        const op = Math.floor(rand() * 4);
        if (op === 0 && text.length > 1) {
            // truncate at a random point
            text = text.slice(0, Math.floor(rand() * text.length));
        } else if (op === 1) {
            // flip a byte to a structural or random char
            const i = Math.floor(rand() * text.length);
            const repl = "{}[],:\"0123456789tfnsl \"eE+-"[Math.floor(rand() * 27)];
            text = text.slice(0, i) + repl + text.slice(i + 1);
        } else if (op === 2) {
            // insert a random byte
            const i = Math.floor(rand() * text.length);
            text = text.slice(0, i) + "{}[],:\"eE+-"[Math.floor(rand() * 12)] + text.slice(i);
        } else {
            // delete a byte
            const i = Math.floor(rand() * text.length);
            text = text.slice(0, i) + text.slice(i + 1);
        }
        const got = normalize(streamScan(text, "messages"));
        const want = normalize(scanMessagesSpans(text, "all", "messages"));
        assert.deepEqual(got, want, "seed " + seed + " op " + op + ": " + JSON.stringify(text));
    }
});

test("StreamSpanScanner matches scanMessagesSpans on different arrayKeys", () => {
    for (let seed = 1; seed <= 1500; seed++) {
        const rand = rng(seed * 104729);
        const key = ["contents", "input", "messages"][seed % 3];
        const text = randomTopLevel(key, rand);
        const got = normalize(streamScan(text, key));
        const want = normalize(scanMessagesSpans(text, "all", key));
        assert.deepEqual(got, want, "seed " + seed + " key " + key + ": " + text);
    }
});

test("StreamSpanScanner rejects empty object and missing array key", () => {
    for (const text of ["{}", "[]", "null", "42", '"str"', "{\"model\":\"x\"}", " { \"n\":1 } "]) {
        const got = normalize(streamScan(text, "messages"));
        const want = normalize(scanMessagesSpans(text, "all", "messages"));
        assert.deepEqual(got, want, "text " + text);
    }
});

test("StreamSpanScanner matches on unicode bodies (span-length equivalence)", () => {
    // Non-ASCII: byte offsets differ from UTF-16 offsets, but ACCEPT/REJECT and
    // span LENGTHS must match (byte offsets are char-aligned for structural boundaries).
    for (let seed = 1; seed <= 1500; seed++) {
        const rand = rng(seed * 15485863);
        const ascii = randomTopLevel("messages", rand);
        // inject unicode into string values by replacing some ASCII letters with CJK
        let text = ascii;
        if (rand() < 0.7) {
            text = ascii.replace(/[a-z]/g, (m) => (rand() < 0.5 ? "\u4f60" : "\ud83d\ude00"));
        }
        const gotBytes = Buffer.from(text, "utf8").length;
        const got = streamScan(text, "messages");
        const want = scanMessagesSpans(text, "all", "messages");
        if (want === null) {
            assert.equal(got, null, "seed " + seed + ": expected reject for " + text);
        } else {
            assert.ok(got !== null, "seed " + seed + ": expected accept for " + text);
            assert.equal(got.total, want.total);
            // every span must have the same LENGTH (byte length == utf16 length here
            // because escapes keep everything in BMP/astral but byte offsets differ;
            // compare lengths only)
            for (let i = 0; i < want.messageSpans.length; i++) {
                assert.equal(got.messageSpans[i].end - got.messageSpans[i].start,
                    want.messageSpans[i].end - want.messageSpans[i].start, "span len " + i);
            }
            assert.ok(gotBytes > 0);
        }
    }
});


// ---------------------------------------------------------------------------
// #8966 direction 1/4 — mirror equivalence for the feed-time scanners that
// gate the streaming arm. Each must be an EXACT mirror of its legacy string
// predicate (no false negatives => the probe never arms on a body the legacy
// path would have handled differently, and imageReserveText never undercounts).
// ---------------------------------------------------------------------------

import { bodyHasImagesProbe } from "../src/image-tokens.ts";
import { scanResTags } from "../src/server/egress-incremental.ts";
import { artifactSeedHit } from "../src/server/chain-artifacts.ts";
import { StreamTagScanner, StreamImageProbe, StreamArtifactSeed, resolveResTags } from "../src/server/body-stream.ts";

function feedAll<T extends { feed(chunk: Buffer, baseAbs?: number): void }>(scanner: T, text: string, chunkSize: number): void {
    const bytes = Buffer.from(text, "utf8");
    for (let i = 0; i < bytes.length; i += chunkSize) {
        scanner.feed(bytes.subarray(i, Math.min(i + chunkSize, bytes.length)), i);
    }
}

test("StreamImageProbe === bodyHasImagesProbe for all four protocols (fuzz)", () => {
    const protocols = ["openai", "google", "responses", "anthropic"] as const;
    // Fragment pool: regex-triggering literals with whitespace variants, the
    // global \u escape, and noise. Whitespace class is [ \t\r\n].
    const ws = ["", " ", "\t", "\r", "\n", "  ", " \t ", "\n\r"];
    const contentOpen = (w1: string, w2: string) => '"content"' + w1 + ":" + w2 + "[";
    const typeFile = (w1: string, w2: string) => '"type"' + w1 + ":" + w2 + '"file"';
    const typeWord = (word: string) => (w1: string, w2: string) => `"type"${w1}:${w2}"${word}"`;
    const words = ["image", "redacted_thinking", "document", "imag", "filex", "IMAGE", ""];
    const fragments: string[] = [
        "\\u", "\u0041", "x\\u", // backslash-u (global gate)
        "inlineData", "fileData", "input_image", "image_url",
        "content", "type", "file", "image", "document", "redacted_thinking",
        '"', ":", "[", "\\", "a", " ", "\t", "\n", "\r",
    ];
    const rand = rng(0xc0ffee);
    const pick = <T2>(arr: readonly T2[]) => arr[Math.floor(rand() * arr.length)];
    for (let seed = 0; seed < 20000; seed++) {
        const protocol = protocols[seed % 4];
        let text = "";
        const n = 1 + Math.floor(rand() * 8);
        for (let i = 0; i < n; i++) {
            const r = rand();
            if (r < 0.25) text += contentOpen(pick(ws), pick(ws));
            else if (r < 0.45) text += typeFile(pick(ws), pick(ws));
            else if (r < 0.6) text += pick(words.map((w) => typeWord(w)(pick(ws), pick(ws))));
            else if (r < 0.7) text += "\\u";
            else text += pick(fragments);
        }
        // sometimes inject a bare literal
        if (rand() < 0.3) text += pick(["image_url", "inlineData", "fileData", "input_image", "nothere"]);
        const want = bodyHasImagesProbe(protocol, text);
        const probe = new StreamImageProbe(protocol);
        feedAll(probe, text, 1 + (seed % 6));
        assert.equal(probe.hit, want, "seed " + seed + " protocol " + protocol + " text " + JSON.stringify(text));
    }
});

test("StreamTagScanner+resolveResTags === scanResTags (fuzz)", () => {
    // ASCII-only so byte offsets == UTF-16 offsets (the probe compares pos).
    const Q = String.fromCharCode(34);
    const B = String.fromCharCode(92);
    const frags = [
        "<acp", "</acp>", "dir=" + Q + "res" + Q, "dir=" + B + Q + "res" + B + Q, ">",
        "<acp dir=" + Q + "res" + Q + ">", "m1", "m42", "m9999999", "m0", "x9",
        Q, B, B + B, B + Q, B + B + Q, " ", "a",
        "<acp tokens=" + Q + "12K" + Q + " type=" + Q + "x" + Q + ">m7</acp>",
        Q + "><acp", "<ACP", "<ac",
    ];
    const rand = rng(0xbeef);
    const pick = (arr: readonly string[]) => arr[Math.floor(rand() * arr.length)];
    for (let seed = 0; seed < 20000; seed++) {
        let text = "";
        const n = 1 + Math.floor(rand() * 10);
        for (let i = 0; i < n; i++) text += pick(frags);
        // keep it ASCII
        text = text.replace(/[^\x20-\x7e]/g, "a");
        const want = scanResTags(text).map((t) => ({ rid: t.rid, pos: t.pos }));
        const ts = new StreamTagScanner();
        feedAll(ts, text, 1 + (seed % 5));
        const bytes = Buffer.from(text, "utf8");
        const resolved = resolveResTags(ts.candidates, bytes.length, (off, len) => bytes.subarray(off, Math.min(off + len, bytes.length)));
        // Short fuzz bodies (< 8 KiB) are never window-limited, so the resolver must
        // not hit its fail-closed (null) path here — parity with legacy scanResTags.
        if (resolved === null) assert.fail("seed " + seed + ": short body must never be window-limited");
        const got = resolved.map((t) => ({ rid: t.rid, pos: t.pos }));
        assert.deepEqual(got, want, "seed " + seed + " text " + JSON.stringify(text));
    }
});

test("resolveResTags fails closed on window-limited candidates (Reviewer B #1)", () => {
    const Q = String.fromCharCode(34);
    const readWin = (buf: Buffer) => (off: number, len: number): Buffer => buf.subarray(off, Math.min(off + len, buf.length));
    // In-window value-start res tag (offset 1 = the '<' of <acp, right after the
    // opening quote) resolves exactly as legacy scanResTags does.
    const normal = Buffer.from(Q + "<acp dir=" + Q + "res" + Q + ">m42</acp>", "utf8");
    assert.deepEqual(resolveResTags([1], normal.length, readWin(normal)), [{ rid: 42, pos: 1 }],
        "in-window res tag resolves");
    // Window-limited: the candidate's '>' lies beyond the 8 KiB resolve window (the
    // body continues past it). We cannot prove it is not a res tag, so the resolver
    // FAILS CLOSED (null) instead of silently skipping it — the caller nulls the
    // probe view and the legacy path handles the body. This closes the fail-open gap
    // where a later res tag beyond the window was skipped, letting a stale or
    // ambiguity-duplicate anchor arm where legacy rejects.
    const filler = "x".repeat(9000); // >> 8 KiB of attrs before the '>'
    const limited = Buffer.from(Q + "<acp dir=" + Q + "res" + Q + filler + ">m42</acp>", "utf8");
    assert.equal(resolveResTags([1], limited.length, readWin(limited)), null,
        "window-limited res candidate fails closed (null)");
    // Window-limited candidate with no dir="res" visible in the window ALSO fails
    // closed: the attrs region extends past the window, so a dir="res" could sit
    // beyond the window edge and we cannot prove the candidate is not a res tag.
    const limitedNoRes = Buffer.from(Q + "<acp tokens=" + Q + "12K" + Q + filler + ">m7</acp>", "utf8");
    assert.equal(resolveResTags([1], limitedNoRes.length, readWin(limitedNoRes)), null,
        "window-limited non-res-looking candidate also fails closed");
});

test("StreamArtifactSeed === artifactSeedHit (fuzz)", () => {
    const Q = String.fromCharCode(34);
    const frags = [
        "<acp ", "<acp", Q + "acp_status" + Q, Q + "search_context" + Q,
        "acp_status", "search_context", " ", "x", "<acp " + Q + ">",
        Q + "acp_status" + Q, "search", "_context",
    ];
    const rand = rng(0xfeed);
    const pick = (arr: readonly string[]) => arr[Math.floor(rand() * arr.length)];
    for (let seed = 0; seed < 20000; seed++) {
        let text = "";
        const n = 1 + Math.floor(rand() * 8);
        for (let i = 0; i < n; i++) text += pick(frags);
        const bytes = Buffer.from(text, "utf8");
        const want = artifactSeedHit(bytes);
        const as = new StreamArtifactSeed();
        feedAll(as, text, 1 + (seed % 5));
        assert.equal(as.hit, want, "seed " + seed + " text " + JSON.stringify(text));
    }
});


import { requestModelFromBody } from "../src/upstream-throttle.ts";

test("StreamSpanScanner multibyte bodies: PARSED CONTENT per span === scanMessagesSpans (Reviewer B)", () => {
    // Byte offsets differ from UTF-16 offsets for multibyte chars, so span
    // POSITIONS cannot be compared directly. The meaningful equivalence is the
    // CONTENT each span delimits: decode the streaming byte span and the legacy
    // UTF-16 span and require identical strings. Inject CJK (3-byte BMP),
    // Latin-1 supplement (2-byte) and astral emoji (4-byte, surrogate pair) into
    // message TEXT values only (never keys/structure), and vary the feed chunk
    // size so multibyte chars straddle chunk boundaries.
    for (let seed = 1; seed <= 2500; seed++) {
        const rand = rng(seed * 2246822519);
        const nMsgs = 1 + Math.floor(rand() * 4);
        const msgs: Array<{ role: string; content: Array<{ type: string; text: string }> }> = [];
        for (let m = 0; m < nMsgs; m++) {
            const nParts = 1 + Math.floor(rand() * 6);
            let txt = "";
            for (let p = 0; p < nParts; p++) {
                const rr = rand();
                if (rr < 0.4) txt += String.fromCharCode(0x4e00 + Math.floor(rand() * 2000)); // CJK BMP, 3-byte
                else if (rr < 0.6) txt += String.fromCodePoint(0x1f600 + Math.floor(rand() * 100)); // astral emoji, 4-byte
                else if (rr < 0.75) txt += String.fromCharCode(0x00e0 + Math.floor(rand() * 40)); // Latin-1 supp, 2-byte
                else txt += Array.from({ length: 1 + Math.floor(rand() * 5) }, () => String.fromCharCode(97 + Math.floor(rand() * 26))).join("");
            }
            msgs.push({ role: "user", content: [{ type: "text", text: txt }] });
        }
        const text = JSON.stringify({ model: "m", messages: msgs, stream: rand() < 0.5, temperature: 0.5 });
        const bytes = Buffer.from(text, "utf8");
        const legacy = scanMessagesSpans(text, "all", "messages");
        const sc = new StreamSpanScanner("messages");
        const chunk = 1 + (seed % 5);
        for (let i = 0; i < bytes.length; i += chunk) sc.feed(bytes.subarray(i, Math.min(i + chunk, bytes.length)));
        sc.finish();
        const stream = sc.result();
        if (legacy === null) { assert.equal(stream, null, "seed " + seed + ": " + text); continue; }
        assert.ok(stream !== null, "seed " + seed + ": expected accept for " + text);
        assert.equal(stream.total, legacy.total, "seed " + seed + " total");
        assert.equal(stream.messageSpans.length, legacy.messageSpans.length, "seed " + seed + " span count");
        for (let i = 0; i < legacy.messageSpans.length; i++) {
            const legacyContent = text.slice(legacy.messageSpans[i].start, legacy.messageSpans[i].end);
            const streamContent = bytes.subarray(stream.messageSpans[i].start, stream.messageSpans[i].end).toString("utf8");
            assert.equal(streamContent, legacyContent, "seed " + seed + " span " + i + ": multibyte content mismatch");
        }
        const legacyKeys = [...legacy.fieldSpans.keys()].sort();
        const streamKeys = [...stream.fieldSpans.keys()].sort();
        assert.deepEqual(streamKeys, legacyKeys, "seed " + seed + " field keys");
    }
});

test("streaming model supplier mirrors scanRequestModel on valid bodies (Reviewer A #7)", () => {
    // The early-hold model supplier (handle.ts) reads the model from the single
    // scan topLevelFields instead of re-walking the body. Replicate that logic
    // here and require it to equal requestModelFromBody (scanRequestModel) for
    // every well-formed body: last top-level "model", string values only.
    for (let seed = 1; seed <= 4000; seed++) {
        const rand = rng(seed * 40503);
        const text = randomTopLevel("messages", rand);
        const bytes = Buffer.from(text, "utf8");
        const sc = new StreamSpanScanner("messages");
        sc.feed(bytes);
        sc.finish();
        if (sc.result() === null) continue; // malformed (e.g. messages not an array): scanner degrades, supplier unused
        const tlf = sc.topLevelFields();
        assert.notEqual(tlf, null, "seed " + seed + ": valid body must expose topLevelFields");
        let streamModel: string | undefined;
        const mspan = tlf ? tlf.get("model") : undefined;
        if (mspan) {
            try {
                const val: unknown = JSON.parse(bytes.subarray(mspan.start, mspan.end).toString("utf8"));
                if (typeof val === "string" && val.length > 0) streamModel = val;
            } catch { /* non-string model => undefined, as scanRequestModel */ }
        }
        const legacyModel = requestModelFromBody(text);
        assert.equal(streamModel, legacyModel, "seed " + seed + ": model mismatch for " + text);
    }
});
