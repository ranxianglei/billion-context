import test from "node:test";
import assert from "node:assert/strict";
import { runWebClient, waitFor, type El } from "./web-trajectory-harness.ts";

type Pt = { enabled: boolean; source: "env" | "file" | null };

const configBody = (pt: Pt) => ({
    path: "/tmp/billion-context.json",
    providers: {},
    upstreamProxy: null,
    upstreamProxyMode: "auto",
    compress: null,
    externalSummaryCredentials: {},
    externalSummaryCredentialStatus: {},
    agentProviders: {},
    passthrough: pt,
    raw: pt.enabled ? '{"passthrough":true}\n' : "{}\n",
});

function stubFetch(getPt: () => Pt, puts: unknown[]) {
    return async (url: string, init?: unknown) => {
        const body = init && typeof init === "object" ? (init as { body?: string }).body : undefined;
        if (String(url).endsWith("/config") && body) puts.push(JSON.parse(body));
        let payload: unknown = {};
        if (String(url).endsWith("/config")) payload = configBody(getPt());
        else if (String(url).endsWith("/packs")) payload = { packs: [] };
        else if (String(url).endsWith("/pricing")) payload = { models: [] };
        else if (String(url).endsWith("/resign")) payload = { schemes: {}, pending: {} };
        else if (String(url).endsWith("/upstream")) payload = { mode: "auto", proxy: null };
        else if (String(url).endsWith("/changelog")) payload = { releases: [] };
        return { ok: true, status: 200, json: async () => payload };
    };
}

async function waitConfigLoaded(els: Map<string, El>): Promise<void> {
    await waitFor(() => {
        const state = els.get("pt-state");
        return state !== undefined && state.textContent !== "" && state.textContent !== "—";
    });
}

test("#9811: env-forced passthrough hides the clear button (env wins over file, so clearing is a 409)", async () => {
    const puts: unknown[] = [];
    const h = runWebClient({ hash: "#/config", fetchImpl: stubFetch(() => ({ enabled: true, source: "env" }), puts) });
    await waitConfigLoaded(h.els);
    const clearPt = h.els.get("clear-passthrough")!;
    assert.equal(clearPt.hidden, true, "env-driven passthrough cannot be cleared from the panel");
    assert.match(h.els.get("pt-source")!.textContent, /env/i);
});

test("#9811: file-sourced passthrough shows the clear button and clearing PUTs passthrough:null", async () => {
    const puts: unknown[] = [];
    let pt: Pt = { enabled: true, source: "file" };
    const h = runWebClient({ hash: "#/config", fetchImpl: stubFetch(() => pt, puts) });
    await waitConfigLoaded(h.els);
    const clearPt = h.els.get("clear-passthrough")!;
    assert.equal(clearPt.hidden, false, "file-sourced passthrough is clearable from the panel");
    assert.match(h.els.get("pt-source")!.textContent, /file/i);
    pt = { enabled: false, source: null };
    clearPt.dispatch("click");
    await waitFor(() => puts.length === 1);
    await waitFor(() => h.els.get("pt-source")!.textContent === "");
    assert.deepEqual(puts, [{ passthrough: null }]);
    assert.equal(clearPt.hidden, true, "button hides once the update lands and the source is gone");
});

test("#9811: passthrough off keeps the clear button hidden", async () => {
    const puts: unknown[] = [];
    const h = runWebClient({ hash: "#/config", fetchImpl: stubFetch(() => ({ enabled: false, source: null }), puts) });
    await waitConfigLoaded(h.els);
    assert.equal(h.els.get("clear-passthrough")!.hidden, true);
    assert.equal(h.els.get("pt-source")!.textContent, "");
});
