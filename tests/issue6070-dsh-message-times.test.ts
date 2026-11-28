import assert from "node:assert/strict";
import test from "node:test";
import type { CoreMessage } from "acp-kernel";
import { applyDshEventTimes } from "../src/plugin.ts";
import { createSession } from "../src/session.ts";
import { renderCoreId } from "../src/msgid-pin.ts";

test("a legacy ref without a saved timestamp stays untouched when a new DSH message has an event time", () => {
    const session = createSession("dsh-session");
    session.state.messageRefs.byRaw["old-id"] = "m00001";
    session.state.messageRefs.byRef["m00001"] = "old-id";
    delete session.state.tsStamps;
    const pinned: CoreMessage[] = [
        { id: "old-id", role: "user", contentType: "text", text: "old" },
        { id: "new-id", role: "assistant", contentType: "text", text: "new" },
    ];
    applyDshEventTimes(pinned, session, {
        "x-bili-plugin": "dsh",
        "x-bili-plugin-conversation": session.id,
        "x-bili-plugin-purpose": "conversation",
        "x-bili-dsh-message-times": encodeURIComponent(JSON.stringify([["old-id", 1700000000000], ["new-id", 1700000000001]])),
    });
    assert.equal(pinned[0]!.ts, undefined, "already rendered ref retains its original unstamped form");
    assert.equal(pinned[1]!.ts, 1700000000001);
});

test("only a matching DSH conversation can time pinned elements and their split parts", () => {
    const session = createSession("one-session");
    const base = { "x-bili-plugin": "dsh", "x-bili-plugin-conversation": session.id, "x-bili-plugin-purpose": "conversation" };
    const id = "assistant#tool";
    const stamp = 1700000000123;
    const pair = [id, stamp];
    const packed = encodeURIComponent(JSON.stringify([pair, ["unrelated", 1700000000999]]));
    const project = (headers: Record<string, string>, raw: string) => {
        const cores: CoreMessage[] = [0, 1].map((n) => ({ id: renderCoreId(id, n), role: "assistant", contentType: "text" }));
        cores.push({ id: "other", role: "user", contentType: "text" });
        applyDshEventTimes(cores, session, { ...headers, "x-bili-dsh-message-times": raw });
        return cores.map((c) => c.ts);
    };
    assert.deepEqual(project(base, packed), [stamp, stamp, undefined]);
    for (const headers of [{ ...base, "x-bili-plugin": "pi" }, { ...base, "x-bili-plugin-conversation": "other-session" },
        { ...base, "x-bili-plugin-purpose": "title" }]) {
        assert.deepEqual(project(headers, packed), [undefined, undefined, undefined]);
    }
    for (const raw of ["%", encodeURIComponent(JSON.stringify([pair, pair])), "v".repeat(2049)]) {
        assert.deepEqual(project(base, raw), [undefined, undefined, undefined]);
    }
});
