/** Structural host contracts: this optional entry does not bundle or import DSH. */
export interface HostBlock {
    type: string;
    text?: string;
    id?: string;
    name?: string;
    arguments?: string;
    offloaded?: boolean;
    attachment?: { bytes?: number };
}

export interface HostMessage {
    id?: string;
    role: string;
    source?: { kind: string; compactionId?: string; sourceCommandId?: string };
    content: HostBlock[];
    toolCallId?: string;
    isError?: boolean;
}

export interface HostEvent {
    seq: number;
    type: string;
    data: {
        message?: HostMessage;
        interrupted?: boolean;
        error?: unknown;
    };
}

export type HostBatch = Array<[string, unknown, unknown?]>;

export interface HostSession {
    id: string;
    seq: number;
    header: { version: number };
    surface: { nodes: readonly number[] };
    readEvents(start: number, end: number): Promise<readonly HostEvent[]>;
    deriveEventMessage(event: HostEvent): HostMessage | undefined;
    append(batch: HostBatch): unknown;
}

interface HostMeasurement {
    totalTokens: number;
    nodes: Array<{ seq: number; tokens: number; heuristicTokens: number }>;
}

export interface HostTokenMeter {
    measure(session: HostSession): HostMeasurement;
    estimateMessage(message: HostMessage): number;
}

export interface CompressInvocation {
    commandId: string;
    agent: {
        id: string;
        session: HostSession;
        runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
    };
    rawInput: string;
    attachments?: readonly unknown[];
    signal: AbortSignal;
}

export interface CompressOutcome {
    kind: "success" | "error";
    text: string;
}

export interface CompressContext {
    commands: {
        register(definition: {
            definitionId: string;
            name: string;
            description: string;
            recordInput: boolean;
            handler: (invocation: CompressInvocation) => Promise<CompressOutcome>;
        }): () => void;
    };
    sessions: { flush(session: HostSession): Promise<boolean> };
    tokenMeter: HostTokenMeter;
    effect(factory: () => Generator<() => void | Promise<void>>, label: string): void;
}

export interface HistoryRow {
    event: HostEvent;
    price: HostMeasurement["nodes"][number];
    message: HostMessage | undefined;
}

export interface Checkpoint {
    rows: HistoryRow[];
    summary: Array<{ type: "text"; text: string }>;
    lifecycle: { compactionId: string; sourceCommandId: string; turn: null };
    message: HostMessage;
}

export interface CompressPlan {
    before: HostMeasurement;
    rows: HistoryRow[];
    batch: HostBatch;
    replacements: Map<number, { count: number; seq: number; message: HostMessage }>;
    images: Map<number, number[]>;
    folded: number;
    offloaded: number;
    imageBytes: number;
}
