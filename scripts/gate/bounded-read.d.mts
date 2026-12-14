export interface BoundedReadOpts {
    chunkBytes?: number;
}

export function readLines(file: string, opts?: BoundedReadOpts): string[];

export function readJsonl<T = unknown>(file: string, opts?: BoundedReadOpts): T[];