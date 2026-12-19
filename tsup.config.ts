import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

export default [
defineConfig({
    entry: ["src/index.ts", "src/mcp.ts", "src/claude-mcp-entry.ts", "src/claude-native-bootstrap.ts", "src/claude-subagent-hook.ts", "src/agent/pi.ts", "src/agent/pi-native.ts", "src/agent/envelope-client.ts", "src/agent/omp.ts", "src/agent/opencode.ts", "src/agent/opencode-native.ts", "src/agent/dsh-acp.ts", "src/agent/dsh-native.ts", "src/agent/dsh-compaction-gate.ts", "src/kimi/native-mcp.ts", "src/kimi/bootstrap-hook.ts", "src/zcode/mcp-entry.ts", "src/zcode/bootstrap-hook.ts", "src/inline-engine.ts"],
    format: ["esm"],
    target: "node20",
    platform: "node",
    // Non-minified esbuild output KEEPS JSDoc comments attached to class
    // members (verified empirically against esbuild bundled with tsup 8.x):
    // undici ships class-body JSDoc like `@param {import('./client.js')}` and
    // those annotations survive into dist verbatim. Node's ESM loader ignores
    // them, but opencode's plugin loader resolves them as REAL files and dies
    // with ENOENT → the whole plugin fails to load (silent dead lane; see the
    // issue filed from #1234). minifyWhitespace makes esbuild drop all
    // non-legal comments while keeping code structure intact (no identifier
    // mangling, no syntax rewriting); legal/license footers stay via the
    // default legalComments. scripts/check-dist-import-annotations.mjs fails
    // the build if any relative import()/require() text ever reappears.
    esbuildOptions(options) {
        options.minifyWhitespace = true;
        // Shared code lands in dist/chunks/ with content-hashed names: stable
        // across builds for identical input, unique per content change.
        options.chunkNames = "chunks/bili-[hash]";
        // #2186: billion-context-pi-subagents is inlined via noExternal, and
        // its ONLY runtime host import is a namespace import of
        // @earendil-works/pi-coding-agent (config-dir reads CONFIG_DIR_NAME,
        // falling back to ".pi" when absent — the package's documented
        // degradation for aliased hosts). Alias it to a minimal stub so the
        // bundle keeps bili's zero-runtime-dependency contract; no bili entry
        // ever imports the real package.
        options.alias = { "@earendil-works/pi-coding-agent": resolve(dirname(fileURLToPath(import.meta.url)), "src/agent/pi-host-stub.ts") };
    },
    outDir: "dist",
    clean: true,
    // #3777: maps used to ship in the npm tarball (~109 MiB) with no runtime
    // consumer; keep off — local debugging only, do not commit.
    sourcemap: false,
    // Layout contract (#8074 follow-up to #3425/#3516/#4008/#1234):
    //   - entries share their module graph through esbuild CODE CHUNKS under
    //     dist/chunks/ (static relative imports; Node resolves them at load
    //     time). Every consumer lane ships the WHOLE package (npm install,
    //     in-place tarball copy in src/update.ts, dsh profile bundle), so
    //     sibling chunk files are always present. Nothing may copy a single
    //     dist file in isolation — that was the old single-file contract and
    //     it is what forced every 6.5+ MB duplication per entry.
    //   - src/inline-engine.ts stays the one deliberately SEPARATE ENTRY:
    //     host entries must never import it STATICALLY (a static import pulls
    //     the whole server graph into the entry's own chunk at load time —
    //     that is what made cold starts ~0.8s, #8074). They load it at first
    //     use via src/agent/inline-engine-ref.ts (opaque runtime specifier),
    //     so spawn-mode hosts never parse it at all.
    //   - scripts/check-dist-import-annotations.mjs still fails the build if
    //     relative import()/require() CALL text appears (real static
    //     chunk imports are plain `import ... from "./chunks/..."` and pass).
    splitting: true,
    shims: false,
    // acp-kernel is a BUILD-TIME dependency: tsup inlines it into dist so the
    // published artifact is self-contained (zero runtime deps). Without
    // noExternal, esbuild keeps `import ... from "acp-kernel"` in dist, and
    // npm then installs acp-kernel as a runtime dep — breaking the
    // "dist/index.js is self-contained" contract (AGENTS.md §2.1). Same for
    // billion-context-pi-subagents (#2384): vendored under pi-subagents/,
    // consumed via file:, and its own build already inlines its typebox peer,
    // so its dist is self-contained too.
    // jimp (#3400/#3516): deliberately NOT inlined — its transitive dep zod
    // would otherwise be statically linked into dist/index.js & pi-native.js,
    // and installs without a node_modules tree (dsh profile bundles) die at
    // startup with ERR_MODULE_NOT_FOUND while traffic silently bypasses
    // compression. image-rescale.ts loads it lazily at first use and degrades
    // to pass-through when absent (the sharp optionalDependencies precedent).
    // Explicit external: tsup only auto-externalizes dependencies/peerDeps —
    // an optionalDependency would otherwise still be bundled.
    // Defense in depth: scripts/check-dist-external.mjs (wired into
    // `npm run build`) fails the build if ANY external bare import appears
    // in dist outside its allowlist — static forms of allowlisted lazy deps
    // included (#3511 zod, #3516 jimp, #4008 mysql2).
    external: ["jimp"],
    noExternal: ["acp-kernel", "billion-context-pi-subagents", "fzstd", "node-forge", "semver", "tar", "undici", "jsonc-parser", "ws"],
    banner: {
        // node-forge is a CommonJS dependency that calls require("crypto") etc.
        // inlined into our ESM output, esbuild's __require shim throws in an
        // ESM context where `require` is undefined. Provide a real require
        // (via createRequire) so the shim can load node built-ins. Only node
        // built-ins ever reach this path — node-forge is otherwise bundled.
        js: "import { createRequire as __biliCreateRequire } from 'node:module';\nconst require = __biliCreateRequire(import.meta.url);",
    },
}),
// Slim dedicated build for OMP native extension (#omp-speed-opt): decouples
// from pi-inline (server/mysql2/web), pi-subagents, and @earendil-works/pi-tui
// (which OMP rejects at load via PiTuiImportError) so dist/agent/omp-native.js
// stays < 300 KB and self-contained. Runs after the main config (clean: false).
defineConfig({
    entry: { "agent/omp-native": "src/agent/omp-native.ts" },
    format: ["esm"],
    target: "node20",
    platform: "node",
    outDir: "dist",
    clean: false,
    sourcemap: false,
    splitting: false,
    shims: false,
    external: ["jimp"],
    noExternal: ["acp-kernel", "jsonc-parser"],
    esbuildOptions(options) {
        options.minifyWhitespace = true;
        options.alias = {
            "@earendil-works/pi-coding-agent": resolve(dirname(fileURLToPath(import.meta.url)), "src/agent/pi-host-stub.ts"),
        };
    },
    esbuildPlugins: [
        {
            name: "omp-native-slim",
            setup(build) {
                build.onResolve({ filter: /^\.\/config(?:\.js)?$/ }, (args) => args.importer.endsWith("rollout.ts") || args.importer.endsWith("egress-plane-gate.ts") || args.importer.endsWith("instance.ts") ? { path: resolve(dirname(fileURLToPath(import.meta.url)), "src/agent/client-config-lite.ts") } : undefined);
                build.onResolve({ filter: /^\.\/persist(?:\.js)?$/ }, (args) => args.importer.endsWith("rollout.ts") ? { path: "persist-stub", namespace: "omp-slim-stub" } : undefined);
                build.onResolve({ filter: /^@earendil-works\/pi-tui$/ }, () => ({
                    path: "pi-tui-stub",
                    namespace: "omp-slim-stub",
                }));
                build.onResolve({ filter: /^\.\/pi-inline(?:\.js)?$/ }, (args) => {
                    if (args.importer.endsWith("native-intercept.ts")) {
                        return { path: "pi-inline-stub", namespace: "omp-slim-stub" };
                    }
                    return undefined;
                });
                build.onResolve({ filter: /^\.\/pi-subagents(?:\.js)?$/ }, (args) => {
                    if (args.importer.endsWith("pi.ts")) {
                        return { path: "pi-subagents-stub", namespace: "omp-slim-stub" };
                    }
                    return undefined;
                });
                build.onResolve({ filter: /^\.\.\/preflight(?:\.js)?$/ }, (args) => {
                    if (args.importer.endsWith("prompt-mass.ts")) {
                        return { path: "preflight-stub", namespace: "omp-slim-stub" };
                    }
                    return undefined;
                });
                build.onResolve({ filter: /^\.\.\/acp-panel(?:\.js)?$/ }, (args) => {
                    if (args.importer.endsWith("pi.ts")) {
                        return { path: "acp-panel-stub", namespace: "omp-slim-stub" };
                    }
                    return undefined;
                });
                build.onResolve({ filter: /^\.\.\/codex-compact(?:\.js)?$/ }, (args) => {
                    if (args.importer.endsWith("tag-echo-filter.ts")) {
                        return { path: "codex-compact-stub", namespace: "omp-slim-stub" };
                    }
                    return undefined;
                });
                build.onResolve({ filter: /^acp-kernel$/ }, (args) => {
                    if (args.importer.endsWith("responses-tool-output.ts")) {
                        return { path: "acp-kernel-stub", namespace: "omp-slim-stub" };
                    }
                    return undefined;
                });
                build.onLoad({ filter: /.*/, namespace: "omp-slim-stub" }, (args) => {
                    if (args.path === "persist-stub") {
                        return { contents: "export function kvStore() { return null; }", loader: "js" };
                    }
                    if (args.path === "pi-tui-stub") {
                        return { contents: "export class Box {} export class Markdown {} export class Spacer {} export class Text {}", loader: "js" };
                    }
                    if (args.path === "pi-inline-stub") {
                        return { contents: "export async function serveInlineOrigin() { return undefined; }", loader: "js" };
                    }
                    if (args.path === "pi-subagents-stub") {
                        return { contents: "export function wirePiSubagents() {}", loader: "js" };
                    }
                    if (args.path === "preflight-stub") {
                        return {
                            contents: [
                                'const NON_TEXT = new Set(["data","url","b64_json","file_data","image_url","signature","thoughtSignature","thought_signature"]);',
                                'const NON_MODEL = new Set(["dsh_session_log","dsh_plugin_packages"]);',
                                'function defaultCountTokens(t) { if (!t) return 0; const c = t.match(/[\\u4e00-\\u9fff\\u3040-\\u30ff\\uac00-\\ud7af]/g); const n = c ? c.length : 0; return n + Math.ceil((t.length - n) / 4); }',
                                'export function estimateRawBodyTokens(parsed) {',
                                '  let tokens = 0; const pending = [];',
                                '  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {',
                                '    for (const [k, v] of Object.entries(parsed)) { if (NON_MODEL.has(k) || k.startsWith("dsh_")) continue; pending.push([v, k]); }',
                                '  } else pending.push([parsed, undefined]);',
                                '  while (pending.length > 0) {',
                                '    const [v, k] = pending.pop();',
                                '    if (typeof v === "string") { if (!k || !NON_TEXT.has(k)) tokens += defaultCountTokens(v); }',
                                '    else if (Array.isArray(v)) { for (const x of v) pending.push([x, k]); }',
                                '    else if (v && typeof v === "object") { for (const [ck, cv] of Object.entries(v)) pending.push([cv, ck]); }',
                                '  }',
                                '  return tokens;',
                                '}',
                            ].join("\n"),
                            loader: "js",
                        };
                    }
                    if (args.path === "acp-panel-stub") {
                        return {
                            contents: 'export function wrapCacheReport(r) { return `[acp-cache]\\n${r}\\n[/acp-cache]`; } export function wrapRuleReport(r) { return `[acp-rule]\\n${r}\\n[/acp-rule]`; }',
                            loader: "js",
                        };
                    }
                    if (args.path === "codex-compact-stub") {
                        return {
                            contents: 'export const CODEX_FORGED_HANDOFF_HEADER = "[bili] context summary after compaction:"; export const FORGED_SUMMARY_HEADER = "[Compressed conversation section]";',
                            loader: "js",
                        };
                    }
                    if (args.path === "acp-kernel-stub") {
                        return {
                            contents: 'export function isRenderedSummaryMessage(m) { return typeof m?.id === "string" && m.id.startsWith("acp_summary_") && m.role === "system" && m.contentType === "text"; }',
                            loader: "js",
                        };
                    }
                    return undefined;
                });
            },
        },
    ],
}),
// #1590: dsh web-profile settings entry (dsh.client browser half). Built as a
// classic script: CJS body wrapped in window.__ModuleLoader__.load({id,
// factory}) — the banner/footer locals shadow module/exports so esbuild's CJS
// output lands inside the factory closure, whose `require` parameter resolves
// externals through dsh's module system (react stays external; nothing else
// may be required). No clean here: this runs after the main config above.
defineConfig({
    entry: { "agent/dsh-native-client": "src/agent/dsh-native-client.ts" },
    format: ["cjs"],
    target: "es2020",
    platform: "browser",
    external: ["react"],
    outDir: "dist",
    clean: false,
    splitting: false,
    shims: false,
    // Keep the .js name (not tsup's default .cjs): this is a browser classic
    // script, not a node CJS artifact, and package.json points at it as-is.
    outExtension: () => ({ js: ".js" }),
    banner: {
        // Trailing balance: `load({ id, factory: (require) => {` opens call +
        // object + arrow-body, so the footer closes all three.
        js: "window.__ModuleLoader__.load({ id: \"billion-context\", factory: (require) => {\nvar module = { exports: {} };\nvar exports = module.exports;\n",
    },
    footer: {
        js: "\nreturn module.exports;\n}});",
    },
}),
];
