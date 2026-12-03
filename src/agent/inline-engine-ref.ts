// Lazy runtime reference to the standalone inline-engine bundle.
//
// The engine (src/inline-engine.ts) bundles the ENTIRE bili server graph
// (~14 MB of source: server, kernel, undici, node-forge, fzstd, ...). Every
// host entry that can serve inline-origin traffic goes through this module
// instead of importing ../inline-engine.js directly: any statically
// resolvable import — even a dynamic one with a string literal — is resolved
// at BUNDLE time and pulls the engine's chunk graph into the entry's
// load-time imports (code splitting does not help: the chunks are still
// imported statically at entry load). That is what made pi's cold start
// spend ~0.8 s of its ~1.5 s on read+compile before the first model request
// (#8074).
//
// Instead, the engine is built as its own file (dist/inline-engine.js, see
// tsup.config.ts) and loaded here at first use via an OPAQUE specifier:
//   - built from parts at runtime, so the bundler cannot resolve it — the
//     engine's chunk graph stays out of every entry's static import set;
//   - no relative import('...') LITERAL survives into dist, which keeps
//     scripts/check-dist-import-annotations.mjs green (opencode's plugin
//     loader resolves such annotations as real files and dies with ENOENT —
//     the #1234 class of failure);
//   - relative to the importing file, so it resolves to dist/inline-engine.js
//     from any built entry in dist/agent/, and to src/inline-engine.ts under
//     tsx in tests (the usual .js -> .ts mapping).
//
// The first load reads + compiles ~6 MB; it happens in the background at arm
// time (callers already single-flight the engine), never on the first model
// request of a spawned-proxy session, and a spawned-proxy session never loads
// the engine at all.

import type { InlineEngine } from "../inline-engine.js";

const ENGINE_SPECIFIER = ["..", "inline-engine.js"].join("/");

let engineModule: Promise<typeof import("../inline-engine.js")> | undefined;

function loadEngineModule(): Promise<typeof import("../inline-engine.js")> {
    engineModule ??= import(ENGINE_SPECIFIER);
    return engineModule;
}

/** In-process compression engine (same pipeline as `dist/index.js start`),
 *  loaded from the standalone dist/inline-engine.js on first call. */
export function getInlineEngine(): Promise<InlineEngine> {
    return loadEngineModule().then((m) => m.getInlineEngine());
}
