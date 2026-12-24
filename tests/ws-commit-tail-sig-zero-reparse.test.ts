import assert from "node:assert/strict";
import http from "node:http";
import { Duplex } from "node:stream";
import test from "node:test";
import { responsesToCoreWithToolImages } from "../src/responses-tool-output.ts";
import { identitySig, setWsCommitTailSig, wsCommitTailSig } from "../src/server/snapshot-render.ts";

test("setWsCommitTailSig / wsCommitTailSig stamps non-enumerable exact tail identitySig without mutating enumerable request keys", () => {
    const req = new http.IncomingMessage(new Duplex() as never);
    assert.equal(wsCommitTailSig(req), undefined);

    const { msgs } = responsesToCoreWithToolImages({
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "turn 1" }] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "reply 1" }] },
            { type: "message", role: "user", content: [{ type: "input_text", text: "turn 2 tail" }] },
        ],
    });
    const expectedSig = identitySig(msgs[msgs.length - 1]!);
    setWsCommitTailSig(req, expectedSig);

    assert.equal(wsCommitTailSig(req), expectedSig);
    assert.equal(Object.keys(req).includes("bili.wsCommitTailSig"), false, "symbol property must stay non-enumerable");
});
