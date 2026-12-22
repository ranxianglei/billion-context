// Build gate: fail if any relative-specifier import()/require() call in dist
// points at a file that DOES NOT EXIST.
//
// Static chunk imports (`import ... from "./chunks/bili-<hash>.js"`) are
// plain ESM and expected — esbuild code splitting shares the module graph
// across entries (see tsup.config.ts). Dynamic relative imports are emitted
// by esbuild for source-level lazy imports (`await import("./mysql.js")` →
// `import("./bili-<hash>.js")`); those are fine TOO, provided the target
// file actually exists — Node resolves it, and host loaders do as well.
//
// What is NOT fine is the original defect this gate pins: a relative
// specifier with no target file — either an unresolved dynamic import
// (broken under every host) or a JSDoc `{import('...')}` type annotation
// that leaked out of the bundler. The second class kills the opencode plugin
// lane: opencode's plugin loader resolves those annotations as real files
// and dies with ENOENT before the plugin loads (Node ignores them, which is
// why the defect shipped silently). See the issue filed from #1234.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Captures the call text AND its quoted relative specifier.
const RELATIVE_CALL = /(?:import|require)\(\s*['"](\.{1,2}\/[^'"]*)['"][^)]*\)/g;

export function findRelativeImportRefs(text) {
    const hits = [];
    let m;
    RELATIVE_CALL.lastIndex = 0;
    while ((m = RELATIVE_CALL.exec(text)) !== null) {
        hits.push({ call: m[0], spec: m[1] });
    }
    return hits;
}

export function checkDistImportAnnotations(distDir) {
    const violations = [];
    const walk = (dir) => {
        for (const name of readdirSync(dir)) {
            const full = path.join(dir, name);
            const st = statSync(full);
            if (st.isDirectory()) { walk(full); continue; }
            if (!name.endsWith(".js")) continue;
            const text = readFileSync(full, "utf8");
            const refs = findRelativeImportRefs(text).filter((r) => {
                // A relative dynamic reference is OK when its target exists on
                // disk next to the importing file (real chunk reference). The
                // ENOENT class — target missing — is the violation.
                return !existsSync(path.resolve(path.dirname(full), r.spec));
            });
            if (refs.length > 0) violations.push({ file: full, refs });
        }
    };
    walk(distDir);
    return violations;
}

const invoked = process.argv[1];
// Realpath both sides: Node resolves entry-point symlinks, so argv[1] can differ from import.meta.url
const isMain = !!invoked && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(invoked);
if (isMain) {
    const distDir = process.argv[2] ?? "dist";
    const violations = checkDistImportAnnotations(distDir);
    if (violations.length > 0) {
        for (const v of violations) {
            console.error(`dist-import-annotations: ${v.file}: ${v.refs.slice(0, 5).map((r) => r.call).join("  ")}${v.refs.length > 5 ? ` … (+${v.refs.length - 5})` : ""}`);
        }
        console.error(`dist-import-annotations: FAIL — ${violations.reduce((n, v) => n + v.refs.length, 0)} relative import()/require() ref(s) with MISSING target file(s) across ${violations.length} file(s). These break host loaders that resolve import() refs as files (opencode, ENOENT) and indicate unresolved bundling.`);
        process.exit(1);
    }
    console.log("dist-import-annotations: OK");
}
