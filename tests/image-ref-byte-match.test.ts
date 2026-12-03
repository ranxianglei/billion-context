import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/session.js";
import { refForItemBytes } from "../src/image-rescale.js";
import type { IndexedImage } from "../src/image-restore.js";

const root = mkdtempSync(join(tmpdir(), "image-ref-byte-match-"));
test.after(() => rmSync(root, { recursive: true, force: true }));
let next = 0;
function fixture() {
    const session = createSession(`image-ref-byte-match-${next++}`);
    session.incomingImageIndex = new Map<string, IndexedImage[]>();
    const add = (ref: string, bytes: Buffer, present = true): void => {
        const path = join(root, `${next++}.png`);
        if (present) writeFileSync(path, bytes);
        const entries = session.incomingImageIndex!.get(ref) ?? [];
        entries.push({ mediaType: "image/png", bytes: bytes.length, path });
        session.incomingImageIndex!.set(ref, entries);
    };
    return { session, add };
}

test("a sole same-size candidate must match the actual image bytes", async () => {
    const { session, add } = fixture();
    add("m12345", Buffer.from("other"));
    assert.equal(await refForItemBytes(session, "image/png", Buffer.from("image").toString("base64")), undefined);
});

test("a sole evicted spill does not advertise an unreadable original", async () => {
    const { session, add } = fixture();
    const bytes = Buffer.from("image");
    add("m12345", bytes, false);
    assert.equal(await refForItemBytes(session, "image/png", bytes.toString("base64")), undefined);
});

test("a sole exact match still resolves, with MIME and length prefilters", async () => {
    const { session, add } = fixture();
    const bytes = Buffer.from("image");
    add("m12345", bytes);
    assert.equal(await refForItemBytes(session, "image/png", bytes.toString("base64")), "m12345");
    assert.equal(await refForItemBytes(session, "image/jpeg", bytes.toString("base64")), undefined);
    assert.equal(await refForItemBytes(session, "image/png", Buffer.from("longer").toString("base64")), undefined);
});

test("distinct same-size candidates select only the matching original", async () => {
    const { session, add } = fixture();
    add("m11111", Buffer.from("other"));
    add("m22222", Buffer.from("image"));
    assert.equal(await refForItemBytes(session, "image/png", Buffer.from("image").toString("base64")), "m22222");
});

test("identical bytes under different refs remain ambiguous", async () => {
    const { session, add } = fixture();
    const bytes = Buffer.from("image");
    add("m11111", bytes);
    add("m22222", bytes);
    assert.equal(await refForItemBytes(session, "image/png", bytes.toString("base64")), undefined);
});

test("duplicate entries under one ref are not ambiguous", async () => {
    const { session, add } = fixture();
    const bytes = Buffer.from("image");
    add("m11111", bytes);
    add("m11111", bytes);
    assert.equal(await refForItemBytes(session, "image/png", bytes.toString("base64")), "m11111");
});
