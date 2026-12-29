interface BoundedReadOpts {
    chunkBytes?: number;
}

interface LogLineOpts {
    chunkBytes?: number;
    startByte?: number;
}

export function readLines(file: string, opts?: BoundedReadOpts): string[];

export function readJsonl<T = unknown>(file: string, opts?: BoundedReadOpts): T[];

export function logSize(file: string): number;

export function readLogFrom(file: string, startByte: number, opts?: BoundedReadOpts): string;

export function eachLine(file: string, opts?: LogLineOpts): Generator<string, void, unknown>;

export function logMatches(file: string, re: RegExp): Generator<RegExpExecArray, void, unknown>;

export function logFirstMatch(file: string, re: RegExp, startByte?: number): RegExpExecArray | null;

export function logLastMatch(file: string, re: RegExp, startByte?: number): RegExpExecArray | null;

export function logHas(file: string, re: RegExp, startByte?: number): boolean;

export function logUnknownTools(file: string, limit: number): string[];

export function readTailLines(file: string, n: number): string[];