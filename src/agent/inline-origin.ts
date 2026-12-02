// Single definition of the pseudo-origin the in-process inline engine serves
// (#3278). Anything that only needs the MARKER (URL classification, rewrite
// prefixes) imports from here — NOT from ../inline-engine.js, which bundles
// the entire server graph (server, kernel, undici, node-forge) and must stay
// out of every host entry's static import graph (dist stays one file per
// entry; the engine ships as the separate dist/inline-engine.js loaded at
// first use — see inline-engine-ref.ts).
export const INLINE_ORIGIN = "http://billion-context.inline";

export const INLINE_HOSTNAME = new URL(INLINE_ORIGIN).hostname;
