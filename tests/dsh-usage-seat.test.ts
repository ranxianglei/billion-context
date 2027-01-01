import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

// #9967: the composer usage seat's mount logic must stay idempotent (repeated
// moves never duplicate the <dt>/<dd> pair), the MutationObserver must not
// feed on its own appends, and closing the host dialog must remove the
// controls the seat wrote into it.

type FakeMutationRecord = {
    type: "childList" | "attributes";
    target: FakeElement;
    addedNodes?: FakeElement[];
    removedNodes?: FakeElement[];
    attributeName?: string;
};
type ObserverOptions = { subtree?: boolean; childList?: boolean; attributes?: boolean; attributeFilter?: string[] };
type ObserverLike = {
    queue: FakeMutationRecord[];
    calls: number;
    active: boolean;
    deliver(records: readonly FakeMutationRecord[]): void;
};

function matchesSingle(el: FakeElement, raw: string): boolean {
    const part = raw.trim();
    if (part.length === 0 || part.includes(":has(")) return false;
    const tag = /^([a-zA-Z][\w-]*)/.exec(part);
    if (tag !== null && el.tagName.toLowerCase() !== tag[1].toLowerCase()) return false;
    const attrRe = /\[([^\]="]+)(?:="([^"]*)")?\]/g;
    let sawAttr = false;
    let match: RegExpExecArray | null;
    while ((match = attrRe.exec(part)) !== null) {
        sawAttr = true;
        const name = match[1];
        const expected = match[2];
        if (!el.attrs.has(name)) return false;
        if (expected !== undefined && el.attrs.get(name) !== expected) return false;
    }
    return tag !== null || sawAttr;
}

class FakeElement {
    readonly tagName: string;
    readonly ownerDocument: FakeDocument;
    readonly attrs = new Map<string, string>();
    readonly children: FakeElement[] = [];
    readonly style: Record<string, unknown> = {};
    parentElement: FakeElement | null = null;
    textContent = "";
    type = "";
    checked = false;
    disabled = false;
    private readonly listeners = new Map<string, Array<() => void>>();

    constructor(tag: string, doc: FakeDocument) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = doc;
    }

    matches(selector: string): boolean {
        return selector.split(",").some((part) => matchesSingle(this, part));
    }

    getAttribute(name: string): string | null {
        const value = this.attrs.get(name);
        return value === undefined ? null : value;
    }

    setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
        this.ownerDocument.notify({ type: "attributes", target: this, attributeName: name });
    }

    appendChild(child: FakeElement): FakeElement {
        if (child.parentElement !== null) child.parentElement.removeChild(child);
        child.parentElement = this;
        this.children.push(child);
        this.ownerDocument.notify({ type: "childList", target: this, addedNodes: [child], removedNodes: [] });
        return child;
    }

    removeChild(child: FakeElement): FakeElement {
        const index = this.children.indexOf(child);
        if (index >= 0) {
            this.children.splice(index, 1);
            child.parentElement = null;
            this.ownerDocument.notify({ type: "childList", target: this, addedNodes: [], removedNodes: [child] });
        }
        return child;
    }

    addEventListener(type: string, listener: () => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
    }

    click(): void {
        for (const listener of this.listeners.get("click") ?? []) listener();
    }

    querySelector(selector: string): FakeElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    querySelectorAll(selector: string): FakeElement[] {
        const out: FakeElement[] = [];
        const walk = (node: FakeElement): void => {
            for (const child of node.children) {
                if (child.matches(selector)) out.push(child);
                walk(child);
            }
        };
        walk(this);
        return out;
    }
}

class FakeDocument {
    readonly head: FakeElement;
    readonly body: FakeElement;
    readonly observers: ObserverLike[] = [];

    constructor() {
        this.head = new FakeElement("head", this);
        this.body = new FakeElement("body", this);
    }

    createElement(tag: string): FakeElement {
        return new FakeElement(tag, this);
    }

    querySelector(selector: string): FakeElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    querySelectorAll(selector: string): FakeElement[] {
        const out: FakeElement[] = [];
        for (const root of [this.head, this.body]) {
            if (root.matches(selector)) out.push(root);
            out.push(...root.querySelectorAll(selector));
        }
        return out;
    }

    notify(record: FakeMutationRecord): void {
        for (const observer of this.observers) {
            if (!observer.active) continue;
            const target = (observer as { target?: FakeElement | null }).target;
            const options = (observer as { options?: ObserverOptions }).options;
            if (target !== undefined && target !== null && options !== undefined && covers(target, options, record)) {
                observer.queue.push(record);
            }
        }
    }
}

function covers(target: FakeElement, options: ObserverOptions, record: FakeMutationRecord): boolean {
    if (record.type === "childList" && options.childList !== true) return false;
    if (record.type === "attributes") {
        if (options.attributes !== true) return false;
        if (options.attributeFilter !== undefined && (record.attributeName === undefined || !options.attributeFilter.includes(record.attributeName))) {
            return false;
        }
    }
    if (options.subtree === true) {
        let cur: FakeElement | null = record.target;
        while (cur !== null) {
            if (cur === target) return true;
            cur = cur.parentElement;
        }
        return false;
    }
    return record.target === target;
}

// One esbuild pass per test file — the same shipped wrapper shape the settings
// suite mounts (banner/footer/externals sourced from tsup.config.ts).
let clientCodePromise: Promise<string> | undefined;
async function clientCode(): Promise<string> {
    clientCodePromise ??= (async () => {
        const { build } = await import("esbuild");
        const configs = ((await import("../tsup.config.ts")).default) as unknown as Array<{
            entry: Record<string, string>;
            platform: string;
            target: string;
            external?: string[];
            banner?: { js?: string };
            footer?: { js?: string };
        }>;
        const cfg = configs.find((c) => c.entry["agent/dsh-native-client"] !== undefined);
        assert.ok(cfg !== undefined, "tsup config must keep the dsh client entry");
        const result = await build({
            entryPoints: [cfg.entry["agent/dsh-native-client"]],
            bundle: true,
            format: "cjs",
            platform: cfg.platform as Parameters<typeof build>[0]["platform"],
            target: cfg.target,
            external: cfg.external,
            banner: cfg.banner,
            footer: cfg.footer,
            write: false,
        });
        assert.equal(result.outputFiles!.length, 1);
        return result.outputFiles![0].text;
    })();
    return clientCodePromise;
}

const tick = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

type Registration = { id: string; factory: (require: (spec: string) => unknown) => Face };
type Face = { inject?: unknown; apply: (ctx: unknown) => void };

type Harness = {
    doc: FakeDocument;
    dock: FakeElement;
    trigger: FakeElement;
    dialog: FakeElement;
    host: FakeElement;
    row: FakeElement;
    render: () => FakeElement;
    flush: (limit?: number) => { calls: number; exceeded: boolean };
    unmount: () => void;
    countHost: (tag: string) => number;
};

async function mountUsageSeat(initialEnabled: boolean): Promise<Harness> {
    const code = await clientCode();
    const doc = new FakeDocument();
    const dock = doc.createElement("div");
    dock.setAttribute("data-composer-dock", "");
    const trigger = doc.createElement("button");
    trigger.setAttribute("data-composer-stat", "usage");
    trigger.setAttribute("aria-expanded", "true");
    dock.appendChild(trigger);
    doc.body.appendChild(dock);
    const dialog = doc.createElement("div");
    dialog.setAttribute("role", "dialog");
    const host = doc.createElement("div");
    const row = doc.createElement("div");
    row.setAttribute("data-session-stats-usage", "");
    host.appendChild(row);
    dialog.appendChild(host);
    doc.body.appendChild(dialog);

    let enabled = initialEnabled;
    const fakeFetch = async (input: string, init?: { method?: string; body?: string }): Promise<unknown> => {
        const url = String(input);
        if (url.startsWith("/bili/session-gate")) {
            if (init?.method === "POST" && typeof init.body === "string") {
                const body = JSON.parse(init.body) as { sessionId: string; enabled: boolean };
                enabled = body.enabled;
                return { ok: true, json: async () => ({ ok: true, sessionId: body.sessionId, enabled }) };
            }
            return { ok: true, json: async () => ({ ok: true, sessionId: "[REDACTED]", enabled }) };
        }
        if (url === "/bili/origin") return { ok: true, json: async () => ({ origin: "http://127.0.0.1:8787" }) };
        if (url.includes("/__bili/plugin/status")) {
            return { ok: true, json: async () => ({ conversationId: "s-9967", contextTokens: 123, contextLimit: 1000 }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };

    class FakeMutationObserver {
        readonly queue: FakeMutationRecord[] = [];
        calls = 0;
        active = false;
        target: FakeElement | null = null;
        options: ObserverOptions = {};
        private readonly cb: (records: readonly FakeMutationRecord[]) => void;
        constructor(cb: (records: readonly FakeMutationRecord[]) => void) {
            this.cb = cb;
        }
        observe(target: FakeElement, options: ObserverOptions): void {
            this.target = target;
            this.options = options;
            this.active = true;
            doc.observers.push(this);
        }
        disconnect(): void {
            this.active = false;
            this.queue.length = 0;
            const index = doc.observers.indexOf(this);
            if (index >= 0) doc.observers.splice(index, 1);
        }
        deliver(records: readonly FakeMutationRecord[]): void {
            this.cb(records);
        }
    }

    const registrations: Registration[] = [];
    const sandbox: Record<string, unknown> = {
        document: doc,
        MutationObserver: FakeMutationObserver,
        fetch: fakeFetch,
        AbortController,
        setTimeout,
        clearTimeout,
        __BILI__: { origin: "http://127.0.0.1:8787" },
    };
    sandbox.window = { __ModuleLoader__: { load: (reg: Registration) => registrations.push(reg) } };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: "dsh-native-client.bundle.js" });
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].id, "billion-context");

    type EffectSlot = { deps: readonly unknown[] | undefined; cleanup: (() => void) | undefined };
    let hookStates: unknown[] = [];
    let hookIndex = 0;
    let effectSlots: EffectSlot[] = [];
    let pendingEffects: Array<() => void> = [];
    const runEffect = (fn: () => unknown, deps?: readonly unknown[]): void => {
        const i = hookIndex++;
        const prev = effectSlots[i];
        const prevDeps = prev?.deps;
        const unchanged = prevDeps !== undefined && deps !== undefined &&
            deps.length === prevDeps.length && deps.every((d, j) => Object.is(d, prevDeps[j]));
        if (unchanged) return;
        pendingEffects.push(() => {
            prev?.cleanup?.();
            const result = fn();
            effectSlots[i] = { deps, cleanup: typeof result === "function" ? (result as () => void) : undefined };
        });
    };
    const createElement = (type: string, props: Record<string, unknown> | null, ...children: unknown[]): FakeElement => {
        const node = doc.createElement(type);
        if (props !== null) {
            for (const [key, value] of Object.entries(props)) {
                if (key === "ref" || key === "children") continue;
                if (key === "style" && typeof value === "object" && value !== null) {
                    Object.assign(node.style, value as Record<string, unknown>);
                } else if (key === "textContent") {
                    node.textContent = String(value);
                } else if (key === "type") {
                    node.type = String(value);
                } else if (key === "checked") {
                    node.checked = Boolean(value);
                } else if (key === "disabled") {
                    node.disabled = Boolean(value);
                } else if (key === "onClick" && typeof value === "function") {
                    node.addEventListener("click", value as () => void);
                } else if (value !== undefined && value !== null) {
                    node.setAttribute(key, String(value));
                }
            }
            const ref = props.ref;
            if (typeof ref === "function") (ref as (node: unknown) => void)(node);
            else if (typeof ref === "object" && ref !== null) (ref as { current: unknown }).current = node;
        }
        for (const child of children) {
            if (child instanceof FakeElement) node.appendChild(child);
        }
        return node;
    };
    const reactStub = {
        createElement,
        useState: (init: unknown): [unknown, (value: unknown) => void] => {
            const i = hookIndex++;
            if (!(i in hookStates)) hookStates[i] = typeof init === "function" ? (init as () => unknown)() : init;
            return [hookStates[i], (value: unknown) => {
                hookStates[i] = typeof value === "function" ? (value as (prev: unknown) => unknown)(hookStates[i]) : value;
            }];
        },
        useEffect: runEffect,
        useLayoutEffect: runEffect,
        useRef: (init: unknown): { current: unknown } => {
            const i = hookIndex++;
            if (!(i in hookStates)) hookStates[i] = { current: init ?? null };
            return hookStates[i] as { current: unknown };
        },
        useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown): unknown => {
            hookIndex++;
            return getSnapshot();
        },
    };
    const requireStub = (spec: string): unknown => {
        if (spec === "react") return reactStub;
        throw new Error(`unexpected external require: ${spec}`);
    };
    const face = registrations[0].factory(requireStub);
    const dicts: Record<string, { zh: Record<string, string>; en: Record<string, string> }> = {};
    const components = new Map<string, (props?: Record<string, unknown>) => unknown>();
    let current: string | undefined;
    face.apply({
        effect: (fn: () => void) => fn(),
        locale: {
            register: (ns: string, dict: { zh: Record<string, string>; en: Record<string, string> }) => {
                dicts[ns] = dict;
            },
            bind: (ns: string) => (key: string) => dicts[ns]?.zh?.[key] ?? key,
        },
        slots: {
            inject: (name: string, provider: () => void) => {
                current = name;
                provider();
            },
            register: (options: Record<string, unknown>, comp: (props?: Record<string, unknown>) => unknown) => {
                components.set(current ?? String(options.name), comp);
            },
        },
    });
    const bound = components.get("conversation.composer.dock");
    assert.ok(bound !== undefined, "usage seat registers the composer dock slot");

    let seatNode: FakeElement | null = null;
    const render = (): FakeElement => {
        hookIndex = 0;
        pendingEffects = [];
        const tree = bound({ biliUsageSessionId: "s-9967" }) as FakeElement;
        if (tree !== seatNode) {
            if (seatNode !== null && seatNode.parentElement === dock) dock.removeChild(seatNode);
            seatNode = tree;
            dock.appendChild(tree);
        }
        const queued = pendingEffects;
        pendingEffects = [];
        for (const run of queued) run();
        return tree;
    };
    const flush = (limit = 100): { calls: number; exceeded: boolean } => {
        let calls = 0;
        for (;;) {
            const pending = doc.observers.filter((o) => o.queue.length > 0);
            if (pending.length === 0) return { calls, exceeded: false };
            if (calls >= limit) return { calls, exceeded: true };
            for (const observer of pending) {
                const records = observer.queue.splice(0);
                observer.calls++;
                calls++;
                observer.deliver(records);
            }
        }
    };
    const unmount = (): void => {
        for (const slot of effectSlots.splice(0)) slot?.cleanup?.();
        effectSlots = [];
        if (seatNode !== null && seatNode.parentElement === dock) dock.removeChild(seatNode);
    };
    return {
        doc,
        dock,
        trigger,
        dialog,
        host,
        row,
        render,
        flush,
        unmount,
        countHost: (tag: string) => host.children.filter((child) => child.tagName === tag.toUpperCase()).length,
    };
}

test("#9967: repeated moves do not duplicate the dialog's <dt>/<dd> pair", async () => {
    const h = await mountUsageSeat(true);
    try {
        h.render();
        await tick();
        h.render();
        assert.deepEqual(h.flush(), { calls: 1, exceeded: false });
        assert.equal(h.countHost("dt"), 1, "one <dt> after the state-driven rebuild");
        assert.equal(h.countHost("dd"), 1, "one <dd> after the state-driven rebuild");
        // Another state-driven rebuild (usage read lands) keeps the pair unique.
        await tick();
        h.render();
        assert.deepEqual(h.flush(), { calls: 1, exceeded: false });
        assert.equal(h.countHost("dt"), 1, "usage update replaces the mounted <dt>");
        assert.equal(h.countHost("dd"), 1, "usage update replaces the mounted <dd>");
        // External DOM churn while the dialog is open re-runs move() but stays idempotent.
        for (let i = 0; i < 5; i++) {
            const extra = h.doc.createElement("div");
            h.host.appendChild(extra);
            h.host.removeChild(extra);
            h.flush();
        }
        assert.equal(h.countHost("dt"), 1, "repeated move() calls never stack <dt>");
        assert.equal(h.countHost("dd"), 1, "repeated move() calls never stack <dd>");
    } finally {
        h.unmount();
    }
});

test("#9967: the usage-seat MutationObserver does not feed on its own appends", async () => {
    const h = await mountUsageSeat(true);
    try {
        h.render();
        const result = h.flush(50);
        assert.equal(result.exceeded, false, "observer callbacks terminate instead of looping");
        assert.equal(result.calls, 1, "one observer callback after the initial mount");
        assert.equal(h.host.children.length, 3, "the dialog host holds its own row plus exactly the mounted <dt>/<dd> pair");
        assert.equal(h.countHost("dt"), 1);
        assert.equal(h.countHost("dd"), 1);
        assert.equal(h.doc.observers.reduce((sum, o) => sum + o.queue.length, 0), 0, "no mutation records left behind");
    } finally {
        h.unmount();
    }
});

test("#9967: closing the usage popup removes the seat-owned nodes from the dialog", async () => {
    const h = await mountUsageSeat(true);
    try {
        h.render();
        await tick();
        h.render();
        h.flush();
        assert.equal(h.countHost("dt"), 1);
        assert.equal(h.countHost("dd"), 1);
        h.trigger.setAttribute("aria-expanded", "false");
        h.flush();
        assert.equal(h.countHost("dt"), 0, "closing removes the mounted <dt>");
        assert.equal(h.countHost("dd"), 0, "closing removes the mounted <dd>");
        assert.deepEqual(h.host.children, [h.row], "the host keeps only its own row");
    } finally {
        h.unmount();
    }
});
