import assert from "node:assert/strict";
import test from "node:test";
import { estimateJsonBytes, ResponsesWsHistory, WS_PRE_PARSED_BODY_PROP } from "../src/responses-ws.ts";

test("estimateJsonBytes approximates UTF-8 JSON byte length without stringifying", () => {
    const obj = {
        type: "response.create",
        model: "gpt-5.2",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "你好世界".repeat(1000) }] },
        ],
    };
    const exact = Buffer.byteLength(JSON.stringify(obj), "utf8");
    const est = estimateJsonBytes(obj);
    assert.ok(est >= exact * 0.9 && est <= exact * 1.15, `expected estimate ${est} near exact ${exact}`);
});

test("ResponsesWsHistory caps retained checkpoints at BILI_WS_CHECKPOINT_BYTES (default 128 MiB)", () => {
    const prevEnv = process.env.BILI_WS_CHECKPOINT_BYTES;
    try {
        delete process.env.BILI_WS_CHECKPOINT_BYTES;
        const defaultHist = new ResponsesWsHistory(512 * 1024 * 1024);
        assert.equal(defaultHist.maxCheckpointBytes(), 128 * 1024 * 1024);

        process.env.BILI_WS_CHECKPOINT_BYTES = String(64 * 1024); // 64 KiB cap for test
        const hist = new ResponsesWsHistory(10 * 1024 * 1024);
        assert.equal(hist.maxCheckpointBytes(), 64 * 1024);

        const smallReq = {
            model: "gpt-5.2",
            input: [{ type: "message", role: "user", content: "hello" }],
        };
        hist.commit(smallReq, { id: "resp_small", status: "completed", output: [] });
        assert.equal(hist.current()?.id, "resp_small", "normal request must checkpoint");

        const bigReq = {
            model: "gpt-5.2",
            input: [{ type: "message", role: "user", content: "X".repeat(80 * 1024) }],
        };
        hist.commit(bigReq, { id: "resp_big", status: "completed", output: [] });
        assert.equal(hist.current(), undefined, "oversize request must clear and never pin checkpoint");
    } finally {
        if (prevEnv === undefined) delete process.env.BILI_WS_CHECKPOINT_BYTES;
        else process.env.BILI_WS_CHECKPOINT_BYTES = prevEnv;
    }
});

test("WS_PRE_PARSED_BODY_PROP is a stable global Symbol", () => {
    assert.equal(WS_PRE_PARSED_BODY_PROP, Symbol.for("bili.wsPreParsedBody"));
});
