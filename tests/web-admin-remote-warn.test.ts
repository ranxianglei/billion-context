import test from "node:test";
import assert from "node:assert/strict";
import { WEB_CLIENT, adminRemoteActiveInDraft } from "../src/web/client.ts";
import { MESSAGES, LOCALES } from "../src/web/i18n.ts";
import { renderPage } from "../src/web/page.ts";

// #8545 owner follow-up, mirroring the #3816 relay warning: while the user
// SETS security.adminRemote in the panel's config editor, a warning must be
// visible. The gate is strict on purpose — opening the management surface to
// the network exposes the FULL admin panel (config edits, credential writes),
// so truthy typos must not trip it.
test("#8545: adminRemoteActiveInDraft — strict === true only", () => {
    assert.equal(adminRemoteActiveInDraft('{"security":{"adminRemote":true}}'), true);
    assert.equal(adminRemoteActiveInDraft('{ "security" : { "adminRemote" : true , "other": 1 } }'), true);
    assert.equal(adminRemoteActiveInDraft('{"security":{"adminRemote":false}}'), false);
    assert.equal(adminRemoteActiveInDraft('{"security":{"adminRemote":"true"}}'), false);
    assert.equal(adminRemoteActiveInDraft('{"security":{"adminRemote":1}}'), false);
    assert.equal(adminRemoteActiveInDraft('{"security":{}}'), false);
    assert.equal(adminRemoteActiveInDraft('{"security":{"adminRelay":true}}'), false);
    assert.equal(adminRemoteActiveInDraft('{"security":true}'), false);
    assert.equal(adminRemoteActiveInDraft("{}"), false);
    assert.equal(adminRemoteActiveInDraft("[]"), false);
    assert.equal(adminRemoteActiveInDraft('"str"'), false);
    assert.equal(adminRemoteActiveInDraft("null"), false);
    assert.equal(adminRemoteActiveInDraft(""), false);
    assert.equal(adminRemoteActiveInDraft("{"), false);
    assert.equal(adminRemoteActiveInDraft('{"a": '), false);
});

test("#8545: JSONC-tolerant drafts still detect the enabled knob", () => {
    const draft = "// enable remote admin\n{\n  \"security\": {\n    \"adminRemote\": true,\n  }\n}\n";
    assert.equal(adminRemoteActiveInDraft(draft), true);
});

test("#8545: the config page warns while the draft enables remote admin", () => {
    assert.ok(WEB_CLIENT.includes("const adminRemoteActiveInDraft = "), "the IIFE embeds the remote-admin gate");
    assert.ok(WEB_CLIENT.includes('$("cfg-remote-warn")'), "the client targets the warning slot");
    assert.ok(WEB_CLIENT.includes('t("cfg.remote_warn")'), "the warning text is localized");
    const dirty = WEB_CLIENT.indexOf("function refreshDirtyFlag()");
    assert.ok(dirty >= 0, "refreshDirtyFlag present");
    const body = WEB_CLIENT.slice(dirty, dirty + 900);
    assert.ok(body.includes("refreshRemoteWarn();"), "every editor change re-evaluates the remote-admin warning");
    const ui = renderPage("http://127.0.0.1:1", "0.0.0-test");
    assert.match(ui, /id="cfg-remote-warn" class="banner warn"/);
    for (const locale of LOCALES) {
        assert.ok(
            typeof MESSAGES[locale]["cfg.remote_warn"] === "string" && MESSAGES[locale]["cfg.remote_warn"].length > 0,
            `cfg.remote_warn missing in ${locale}`,
        );
    }
    assert.ok(!/\p{Script=Han}/u.test(MESSAGES.en["cfg.remote_warn"]), "en value has no Chinese residue");
    assert.ok(/adminRemote/.test(MESSAGES["zh-CN"]["cfg.remote_warn"]), "zh names the knob");
});
