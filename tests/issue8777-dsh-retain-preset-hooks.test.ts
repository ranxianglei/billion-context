import assert from "node:assert/strict";
import { test } from "node:test";
import { apply } from "../src/agent/dsh-compaction-gate.js";
import { _resetDshCompactionVerdictForTest, declareDshCompactionActive } from "../src/agent/dsh-compaction-disable.js";

test("#8777: selected presets retain their original hooks on both paths", async () => {
    let transform: ((fiber: unknown, next: () => unknown) => unknown) | undefined;
    let received: unknown;
    const registry = { register: async (definition: unknown) => { received = definition; } };
    const plugins = [
        { group: true, config: [
            { name: "@deepseek-ai/dsh-compaction-basic", config: { auto: false } },
            { name: "@deepseek-ai/dsh-command-compact", disabled: true },
        ] },
    ];
    const retained = { id: "custom", plugins };
    const other = { id: "other", plugins };
    declareDshCompactionActive();
    try {
        apply({ on: (_event, listener) => { transform = listener; }, agentPresets: registry }, { retainCompactionHookPresets: ["custom"] });
        assert.ok(transform);
        assert.equal(transform({}, () => retained), retained);
        await registry.register(retained);
        assert.equal(received, retained);
        assert.equal(plugins[0].config[1].disabled, true);
        const expected = [{ group: true, config: [
            { name: "@deepseek-ai/dsh-compaction-basic", config: { auto: false }, disabled: true },
            { name: "@deepseek-ai/dsh-command-compact", disabled: true },
        ] }];
        assert.deepEqual(transform({}, () => other), { ...other, plugins: expected });
        await registry.register(other);
        assert.deepEqual(received, { ...other, plugins: expected });
    } finally {
        _resetDshCompactionVerdictForTest();
    }
});

test("#8777: invalid gate configs fall back and registry config updates both ways", async () => {
    let received: unknown;
    let transform: ((fiber: unknown, next: () => unknown) => unknown) | undefined;
    const registry = { register: async (definition: unknown) => { received = definition; } };
    const host = { on: (_event: string, listener: (fiber: unknown, next: () => unknown) => unknown) => { transform = listener; }, agentPresets: registry };
    const input = { id: "custom", plugins: [{ name: "@deepseek-ai/dsh-compaction-basic" }] };
    declareDshCompactionActive();
    try {
        for (const config of [null, 42, [], new Date()]) {
            apply(host, config);
            assert.ok(transform);
            assert.notEqual(transform({}, () => input), input);
            await registry.register(input);
            assert.notEqual(received, input);
        }
        apply(host, { retainCompactionHookPresets: ["custom"] });
        await registry.register(input);
        assert.equal(received, input);
        apply(host, null);
        await registry.register(input);
        assert.notEqual(received, input);
        apply(host, { retainCompactionHookPresets: ["custom"] });
        await registry.register(input);
        assert.equal(received, input);
    } finally {
        _resetDshCompactionVerdictForTest();
    }
});
