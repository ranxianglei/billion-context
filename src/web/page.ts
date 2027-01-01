import { existsSync } from "node:fs";
import { rootCaPath } from "../ca.js";
import { WEB_CLIENT } from "./client.js";
import { WEB_STYLES } from "./styles.js";
import { translate } from "./i18n.js";

const zh = (key: string) => translate("zh-CN", key);

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) =>
        char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : char === '"' ? "&quot;" : "&#39;");
}

// #2559: theme pins the face's palette explicitly for embedding hosts (?theme=
// light|dark → <html data-theme=…>); see the #2559 note in styles.ts.
export function renderPage(origin: string, version: string, embed = false, theme?: "light" | "dark"): string {
    const o = escapeHtml(origin);
    const caPath = rootCaPath();
    const caPathEsc = escapeHtml(caPath);
    const caReady = existsSync(caPath);
    // #3536/#4830: declare the bundled icon explicitly so browsers (dsh
    // desktop's Electron frame included) fetch it from /favicon.ico — served
    // locally by admin.ts — instead of falling back to a bare origin probe
    // that used to miss every admin route and get relayed onto the configured
    // upstream (a wasted request + timeout noise in the log).
    return `<!doctype html><html lang="zh-CN"${theme ? ` data-theme="${theme}"` : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/x-icon" href="/favicon.ico"><title>billion-context</title><style>${WEB_STYLES}</style></head><body${embed ? ' class="embed"' : ""}>
<header class="topbar"><div class="brand"><span class="logo">∞</span>billion-context<span class="ver">v${version}</span></div><nav class="nav"><a href="#/overview" data-nav="overview" class="active" data-i18n="nav.overview">${zh("nav.overview")}</a><a href="#/sessions" data-nav="sessions" data-i18n="nav.sessions">${zh("nav.sessions")}</a><a href="#/config" data-nav="config" data-i18n="nav.config">${zh("nav.config")}</a><a href="#/connect" data-nav="connect" data-i18n="nav.connect">${zh("nav.connect")}</a><a href="#/logs" data-nav="logs" data-i18n="nav.logs">${zh("nav.logs")}</a><a href="#/updates" data-nav="updates" data-i18n="nav.updates">${zh("nav.updates")}</a><a href="#/blog" data-nav="blog" data-i18n="nav.blog">${zh("nav.blog")}</a></nav><div class="actions"><a class="fork-link" href="https://github.com/ranxianglei/billion-context" target="_blank" rel="noopener" data-i18n="fork.label">${zh("fork.label")}</a><button id="language-toggle" class="lang-btn">English</button></div></header>
<div id="passthrough-banner" class="banner warn" hidden></div>
<div id="update-banner" class="banner warn" hidden></div>
<div id="stale-banner" class="banner warn" hidden></div>
<div id="attribution-banner" class="banner warn" hidden></div>
<div id="storage-degraded-banner" class="banner warn" hidden></div>
<div id="snapshot-shadow-banner" class="banner warn" hidden></div>
<div id="storage-second-process-banner" class="banner warn" hidden></div>
<div id="split-brain-banner" class="banner err" hidden></div>
<div id="conflicts-banner" class="banner warn" hidden></div>
<div id="advisory-banner" class="banner warn" hidden></div>
<div id="resolver-wedge-banner" class="banner warn" hidden></div>
<div id="update-policy-banner" class="banner warn" hidden></div>
<div id="plugin-advisory-banner" class="banner warn" hidden></div>
<div id="pck-banner" class="banner warn" hidden></div>
<div id="host-plugin-banner" class="banner warn" hidden></div>
<div id="notices-banner-region"></div>
<div id="alerts-banner" class="banner err" hidden></div>
<main>
<section id="page-overview" class="page">
<div class="page-head"><div><h1 data-i18n="ov.title">${zh("ov.title")}</h1><div class="sub" data-i18n="ov.sub">${zh("ov.sub")}</div></div></div>
<div class="grid cols-4">
<div class="stat"><div class="k" data-i18n="ov.total_sessions">${zh("ov.total_sessions")}</div><div class="v" id="st-sessions">—</div><div class="s" id="st-sessions-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.total_requests">${zh("ov.total_requests")}</div><div class="v" id="st-reqs">—</div></div>
<div class="stat good"><div class="k" data-i18n="ov.gross_saved">${zh("ov.gross_saved")}</div><div class="v" id="st-gross">—</div><div class="s" id="st-gross-sub" data-i18n="common.none">${zh("common.none")}</div></div>
<div class="stat good"><div class="k" data-i18n="ov.net_saved">${zh("ov.net_saved")}</div><div class="v" id="st-netsaved">—</div><div class="s" id="st-net-sub"></div></div>
<div class="stat" id="st-payback-card"><div class="k" data-i18n="ov.payback">${zh("ov.payback")}</div><div class="v" id="st-payback">—</div><div class="s" id="st-payback-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.global_hitpct">${zh("ov.global_hitpct")}</div><div class="v" id="st-hitpct">—</div><div class="s" id="st-hit-split" data-i18n="common.none">${zh("common.none")}</div></div>
<div class="stat"><div class="k" data-i18n="ov.input_tokens">${zh("ov.input_tokens")}</div><div class="v" id="st-input">—</div><div class="s" id="st-input-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.cached_tokens">${zh("ov.cached_tokens")}</div><div class="v" id="st-cached">—</div><div class="s" id="st-cached-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.output_tokens">${zh("ov.output_tokens")}</div><div class="v" id="st-output">—</div><div class="s" id="st-output-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.spend">${zh("ov.spend")}</div><div class="v" id="st-spend">—</div><div class="s" id="st-spend-sub"></div></div>
</div>
<div class="dim small" style="margin-top:8px" data-i18n="common.price_est_note">${zh("common.price_est_note")}</div>
<div style="margin-top:16px">
<div class="card"><div class="card-h"><span data-i18n="ov.by_protocol">${zh("ov.by_protocol")}</span></div><div class="card-b flush"><div class="twrap tproc"><table class="data"><thead><tr><th data-i18n="common.protocol">${zh("common.protocol")}</th><th class="num" data-i18n="common.sessions">${zh("common.sessions")}</th><th class="num" data-i18n="ses.th_reqs">${zh("ses.th_reqs")}</th><th class="num" data-i18n="ov.input_tokens">${zh("ov.input_tokens")}</th><th class="num" data-i18n="ov.cached_tokens">${zh("ov.cached_tokens")}</th><th class="num" data-i18n="ses.th_hit">${zh("ses.th_hit")}</th><th class="num" data-i18n="ses.th_saved">${zh("ses.th_saved")}</th><th class="num" data-i18n="ses.th_folds">${zh("ses.th_folds")}</th></tr></thead><tbody id="protocol-body"></tbody></table></div></div></div>
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="sys.title">${zh("sys.title")}</span></div><div class="card-b"><dl class="kv">
<div class="k" data-i18n="sys.version">${zh("sys.version")}</div><div class="v mono" id="sys-version"></div>
<div class="k" data-i18n="sys.disk_version">${zh("sys.disk_version")}</div><div class="v mono" id="sys-disk-version"></div>
<div class="k" data-i18n="sys.lane">${zh("sys.lane")}</div><div class="v mono" id="sys-lane"></div>
<div class="k" data-i18n="sys.inflight">${zh("sys.inflight")}</div><div class="v mono" id="sys-inflight">0</div>
<div class="k" data-i18n="sys.blind_tunnels">${zh("sys.blind_tunnels")}</div><div class="v mono" id="sys-blind">0</div>
</dl></div></div>
</div>
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="ov.recent">${zh("ov.recent")}</span><a class="btn sm" href="#/sessions" data-i18n="ov.view_all">${zh("ov.view_all")}</a></div><div class="card-b flush"><div class="twrap twide"><table class="data"><colgroup><col><col style="width:52px"><col style="width:84px"><col style="width:104px"><col style="width:48px"><col style="width:62px"><col style="width:62px"><col style="width:62px"><col style="width:190px"><col style="width:72px"><col style="width:48px"><col style="width:48px"><col style="width:56px"></colgroup><thead><tr>
<th data-i18n="ses.th_title">${zh("ses.th_title")}</th><th data-i18n="ses.th_client">${zh("ses.th_client")}</th><th data-i18n="ses.th_proto">${zh("ses.th_proto")}</th><th data-i18n="ses.th_upstream">${zh("ses.th_upstream")}</th><th class="num" data-i18n="ses.th_reqs">${zh("ses.th_reqs")}</th><th class="num" data-i18n="ses.th_ctx">${zh("ses.th_ctx")}</th><th class="num" data-i18n="ses.th_input">${zh("ses.th_input")}</th><th class="num" data-i18n="ses.th_saved">${zh("ses.th_saved")}</th><th class="num" data-i18n="ses.th_hit">${zh("ses.th_hit")}</th><th class="num" title="${zh("ses.th_switches_tip")}" data-i18n-title="ses.th_switches_tip" data-i18n="ses.th_switches">${zh("ses.th_switches")}</th><th class="num" data-i18n="ses.th_folds">${zh("ses.th_folds")}</th><th class="num" data-i18n="ses.th_blocks">${zh("ses.th_blocks")}</th><th data-i18n="ses.th_seen">${zh("ses.th_seen")}</th>
</tr></thead><tbody id="recent-body"></tbody></table></div></div></div>
</section>
<section id="page-sessions" class="page" hidden>
<div id="sessions-list-view">
<div class="page-head"><div><h1 data-i18n="ses.title">${zh("ses.title")}</h1><div class="sub" data-i18n="ses.sub">${zh("ses.sub")}</div></div>
<div class="ses-toolbar"><input id="ses-search" type="search" class="search" placeholder="${zh("ses.search_ph")}" data-i18n-ph="ses.search_ph"><select id="ses-protocol" class="ses-filter" data-i18n-title="ses.filter_protocol_tip" title="${zh("ses.filter_protocol_tip")}"></select><select id="ses-client" class="ses-filter" data-i18n-title="ses.filter_client_tip" title="${zh("ses.filter_client_tip")}"></select><select id="ses-state" class="ses-filter" data-i18n-title="ses.filter_state_tip" title="${zh("ses.filter_state_tip")}"><option value="" data-i18n="ses.filter_state_all">${zh("ses.filter_state_all")}</option><option value="live" data-i18n="ses.filter_state_live">${zh("ses.filter_state_live")}</option><option value="history" data-i18n="ses.filter_state_history">${zh("ses.filter_state_history")}</option></select><select id="ses-kind" class="ses-filter" data-i18n-title="ses.filter_kind_tip" title="${zh("ses.filter_kind_tip")}"><option value="" data-i18n="ses.filter_kind_all">${zh("ses.filter_kind_all")}</option><option value="top" data-i18n="ses.filter_kind_top">${zh("ses.filter_kind_top")}</option><option value="child" data-i18n="ses.filter_kind_child">${zh("ses.filter_kind_child")}</option></select><button id="ses-reset-filters" class="btn sm" data-i18n="ses.reset_filters">${zh("ses.reset_filters")}</button><button id="ses-refresh" class="btn sm"><span data-i18n="ses.refresh">${zh("ses.refresh")}</span></button></div></div>
<div class="ses-meta"><span id="ses-count" class="dim small"></span><span id="ses-empty-hint" class="dim small" hidden></span></div>
<div class="card"><div class="card-b flush"><div class="twrap twide"><table class="data"><colgroup><col><col style="width:52px"><col style="width:84px"><col style="width:104px"><col style="width:48px"><col style="width:62px"><col style="width:62px"><col style="width:62px"><col style="width:190px"><col style="width:72px"><col style="width:48px"><col style="width:48px"><col style="width:56px"></colgroup><thead><tr>
<th data-i18n="ses.th_title">${zh("ses.th_title")}</th><th data-i18n="ses.th_client">${zh("ses.th_client")}</th><th data-i18n="ses.th_proto">${zh("ses.th_proto")}</th><th data-i18n="ses.th_upstream">${zh("ses.th_upstream")}</th><th class="num" data-i18n="ses.th_reqs">${zh("ses.th_reqs")}</th><th class="num" data-i18n="ses.th_ctx">${zh("ses.th_ctx")}</th><th class="num" data-i18n="ses.th_input">${zh("ses.th_input")}</th><th class="num" data-i18n="ses.th_saved">${zh("ses.th_saved")}</th><th class="num" data-i18n="ses.th_hit">${zh("ses.th_hit")}</th><th class="num" title="${zh("ses.th_switches_tip")}" data-i18n-title="ses.th_switches_tip" data-i18n="ses.th_switches">${zh("ses.th_switches")}</th><th class="num" data-i18n="ses.th_folds">${zh("ses.th_folds")}</th><th class="num" data-i18n="ses.th_blocks">${zh("ses.th_blocks")}</th><th data-i18n="ses.th_seen">${zh("ses.th_seen")}</th>
</tr></thead><tbody id="sessions-body"></tbody></table></div></div></div>
<div class="ses-pager"><button id="ses-prev" class="btn sm" data-i18n="ses.prev_page">${zh("ses.prev_page")}</button><span id="ses-page-label" class="dim small"></span><button id="ses-next" class="btn sm" data-i18n="ses.next_page">${zh("ses.next_page")}</button></div>
</div>
<section id="session-detail-view" hidden></section>
</section>
<section id="page-config" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="cfg.title">${zh("cfg.title")}</h1><div class="sub" data-i18n="cfg.sub">${zh("cfg.sub")}</div></div></div>
<div id="cfg-parse-error" class="banner err" hidden></div>
<div class="card" id="card-quick"><div class="card-h"><span data-i18n="cfg.quick">${zh("cfg.quick")}</span></div><div class="card-b">
<p class="dim small" style="margin:0 0 12px" data-i18n="cfg.quick_desc">${zh("cfg.quick_desc")}</p>
<div id="quick-fields" style="display:flex;flex-direction:column;gap:12px"></div>
<div class="cfg-dirty-note small" style="margin-top:10px;color:#9a6700" hidden><span data-i18n="cfg.unsaved">${zh("cfg.unsaved")}</span></div>
<div style="margin-top:14px"><button id="save-quick" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button></div>
</div></div>
<div class="card" id="summary-settings"><div class="card-h"><span data-i18n="summary.title">${zh("summary.title")}</span></div><div class="card-b">
<div id="summary-fields"></div>
<div class="cfg-dirty-note small" hidden><span data-i18n="cfg.unsaved">${zh("cfg.unsaved")}</span></div>
<button id="save-summary" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button>
</div></div>
<div class="card" id="card-pricing"><div class="card-h"><span data-i18n="cfg.pricing">${zh("cfg.pricing")}</span></div><div class="card-b">
<p class="dim small" style="margin:0 0 12px" data-i18n="cfg.pricing_desc">${zh("cfg.pricing_desc")}</p>
<div id="pricing-fields" style="display:flex;flex-direction:column;gap:12px"><span class="dim small" data-i18n="common.loading">${zh("common.loading")}</span></div>
<div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
<input id="pricing-add-model" class="field-input mono" style="flex:1;min-width:220px" placeholder="${zh("cfg.pricing_add_ph")}">
<button id="pricing-add-btn" class="btn sm" data-i18n="cfg.pricing_add">${zh("cfg.pricing_add")}</button>
</div>
<div class="cfg-dirty-note small" style="margin-top:10px;color:#9a6700" hidden><span data-i18n="cfg.unsaved">${zh("cfg.unsaved")}</span></div>
<div style="margin-top:10px"><button id="save-pricing" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button></div>
</div></div>
<div class="card" id="card-file"><div class="card-h"><span data-i18n="cfg.file">${zh("cfg.file")}</span></div><div class="card-b">
<p class="dim small" style="margin:0 0 8px" data-i18n="cfg.file_desc">${zh("cfg.file_desc")}</p>
<dl class="kv"><div class="k" data-i18n="dt.config_file">${zh("dt.config_file")}</div><div class="v" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span id="cfg-path" class="mono dim small"></span><button id="copy-cfg-file" class="btn sm copy-btn" data-copy=""><span data-i18n="common.copy">${zh("common.copy")}</span></button></div></dl>
<textarea id="cfg-file-edit" class="editor mono codebox" spellcheck="false"></textarea>
<div id="cfg-relay-warn" class="banner warn" style="margin-top:10px" hidden></div>
<div class="cfg-dirty-note small" style="margin-top:10px;color:#9a6700" hidden><span data-i18n="cfg.unsaved">${zh("cfg.unsaved")}</span></div>
<div style="margin-top:10px"><button id="save-file" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button></div>
</div></div>
<div class="grid cols-2" style="margin-top:16px">
<div class="card"><div class="card-h"><span data-i18n="cfg.upstream_net">${zh("cfg.upstream_net")}</span></div><div class="card-b">
<div class="modes">
<label><input type="radio" name="proxy-mode" value="auto" checked><span data-i18n="cfg.up_auto">${zh("cfg.up_auto")}</span></label>
<label><input type="radio" name="proxy-mode" value="manual"><span data-i18n="cfg.up_manual">${zh("cfg.up_manual")}</span></label>
<label><input type="radio" name="proxy-mode" value="direct"><span data-i18n="cfg.up_direct">${zh("cfg.up_direct")}</span></label>
</div>
<input id="proxy-url" class="field-input mono" type="text" placeholder="http://127.0.0.1:7897" spellcheck="false">
<dl class="kv" style="margin-top:12px">
<div class="k" data-i18n="cfg.state">${zh("cfg.state")}</div><div class="v" id="up-state">—</div>
</dl>
<div style="margin-top:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button id="save-upstream" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button><button id="test-upstream" class="btn"><span data-i18n="cfg.test_btn">${zh("cfg.test_btn")}</span></button><span class="dim small" data-i18n="cfg.test_hint">${zh("cfg.test_hint")}</span></div>
</div></div>
</div>
<div class="grid cols-2" style="margin-top:16px">
<div class="card"><div class="card-h"><span data-i18n="cfg.passthrough">${zh("cfg.passthrough")}</span></div><div class="card-b"><p class="dim small" style="margin:0 0 10px" data-i18n="cfg.passthrough_desc">${zh("cfg.passthrough_desc")}</p><div class="pt-row"><span id="pt-state" class="badge disk">—</span><span id="pt-source" class="dim small"></span></div><div style="margin-top:10px"><button id="clear-passthrough" class="btn sm" hidden><span data-i18n="cfg.pt_clear">${zh("cfg.pt_clear")}</span></button></div></div></div>
<div class="card"><div class="card-h"><span data-i18n="cfg.resign">${zh("cfg.resign")}</span></div><div class="card-b"><p class="dim small" style="margin:0 0 10px" data-i18n="cfg.resign_desc">${zh("cfg.resign_desc")}</p><div id="resign-body" style="display:flex;flex-direction:column;gap:10px"><span class="dim small" data-i18n="cfg.resign_loading">${zh("cfg.resign_loading")}</span></div></div></div>
</div>
</section>
<section id="page-logs" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="logs.title">${zh("logs.title")}</h1><div class="sub" data-i18n="logs.sub">${zh("logs.sub")}</div></div></div>
<div class="card"><div class="card-b">
<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
<input id="log-search" type="search" class="search" placeholder="${zh("logs.filter_ph")}" data-i18n-ph="logs.filter_ph">
<select id="log-lines" style="border:1px solid var(--border);border-radius:8px;padding:6px 8px;font-size:13px;background:var(--bg-muted)"><option value="200">200</option><option value="500" selected>500</option><option value="1000">1000</option><option value="2000">2000</option></select>
<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="log-ctx" checked style="accent-color:#4a9eff"><span data-i18n="logs.ctx">${zh("logs.ctx")}</span></label>
<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="log-win" style="accent-color:#4a9eff"><span data-i18n="logs.win">${zh("logs.win")}</span></label>
<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="log-err-only" style="accent-color:#f85149"><span data-i18n="logs.err_only">${zh("logs.err_only")}</span></label>
<span id="log-count" class="dim small"></span>
<button id="log-dl" class="btn sm" data-i18n="logs.dl">${zh("logs.dl")}</button>
<button id="log-dl-all" class="btn sm" data-i18n="logs.dl_all">${zh("logs.dl_all")}</button>
</div>
<dl class="kv"><div class="k" data-i18n="logs.path">${zh("logs.path")}</div><div class="v" style="display:flex;gap:8px;align-items:center"><span id="log-path" class="mono dim small"></span><button id="copy-log-path" class="btn sm copy-btn" data-copy="" data-i18n="common.copy">${zh("common.copy")}</button></div></dl>
</div></div>
<div class="card" style="margin-top:16px"><div class="card-b flush"><pre id="log-body" class="logbox"></pre></div></div>
</section>
<section id="page-updates" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="up.title">${zh("up.title")}</h1><div class="sub" data-i18n="up.sub">${zh("up.sub")}</div></div></div>
<div class="card"><div class="card-h"><span data-i18n="up.version">${zh("up.version")}</span><button id="up-check" class="btn sm"><span data-i18n="up.check_now">${zh("up.check_now")}</span></button></div><div class="card-b">
<dl class="kv">
<div class="k" data-i18n="up.running">${zh("up.running")}</div><div class="v mono" id="up-running">—</div>
<div class="k" data-i18n="up.disk">${zh("up.disk")}</div><div class="v mono" id="up-disk">—</div>
<div class="k" data-i18n="up.latest_known">${zh("up.latest_known")}</div><div class="v mono" id="up-latest">—</div>
<div class="k" data-i18n="up.last_check">${zh("up.last_check")}</div><div class="v mono" id="up-last-check">—</div>
</dl>
<p id="up-pending-hint" class="small" style="margin-top:10px;color:var(--amber)" hidden data-i18n="up.pending_hint">${zh("up.pending_hint")}</p>
</div></div>
<!-- #6804 follow-up: the notices list is long — collapsible card, OPEN by
default (user request); only #up-notices is re-rendered on refresh, so the
user's expand/collapse choice survives after the first toggle. -->
<details class="card cl-card" open style="margin-top:16px"><summary class="cl-summary" data-i18n="up.notices">${zh("up.notices")}</summary><div class="card-b"><div id="up-notices" class="dim small">—</div></div></details>
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="up.install">${zh("up.install")}</span></div><div class="card-b">
<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
<button id="up-upgrade-now" class="btn"><span id="up-upgrade-now-label" data-i18n="up.upgrade_none">${zh("up.upgrade_none")}</span></button>
<select id="up-select" class="ses-filter"></select>
<button id="up-install" class="btn" disabled><span data-i18n="up.install_selected">${zh("up.install_selected")}</span></button>
</div>
<!-- #6804: free-text install — any published version (master temp builds
included); the dropdown above stays as the quick path. -->
<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
<input id="up-version-input" class="field-input mono" type="text" placeholder="0.1.215 · 0.1.215-pr.202.1" spellcheck="false" style="min-width:240px">
<button id="up-install-input" class="btn"><span data-i18n="up.install_input">${zh("up.install_input")}</span></button>
</div>
<p id="up-result" class="small" style="margin:0" hidden></p>
</div></div>
<!-- #6804: local version pin — hold the installed version; the auto-updater
keeps checking + reporting but never installs. Temp builds are check-only
even without a pin (the state line says so). -->
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="up.pin">${zh("up.pin")}</span></div><div class="card-b">
<div id="up-pin-state" class="small dim">—</div>
<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px">
<select id="up-pin-duration" class="ses-filter"></select>
<button id="up-pin" class="btn"><span data-i18n="up.pin_now">${zh("up.pin_now")}</span></button>
<button id="up-unpin" class="btn"><span data-i18n="up.unpin">${zh("up.unpin")}</span></button>
</div>
<p id="up-pin-result" class="small" style="margin:0" hidden></p>
</div></div>
<!-- #3719 phase 2: changelog card moved here from the overview page — same
rendering/linkify in client.js into #changelog-body (collapsed by default). -->
<details class="card cl-card" open style="margin-top:16px"><summary class="cl-summary" data-i18n="sys.changelog">${zh("sys.changelog")}</summary><div id="changelog-body" class="card-b dim small"></div></details>
</section>
<section id="page-connect" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="con.title">${zh("con.title")}</h1><div class="sub" data-i18n="con.sub">${zh("con.sub")}</div></div></div>
<div class="section-label" data-i18n="con.method_plugin">${zh("con.method_plugin")}</div>
<p class="small dim" data-i18n="con.method_plugin_hint">${zh("con.method_plugin_hint")}</p>
<div class="card"><div class="card-b"><div class="chips">
<span class="chip mono copy-btn" data-copy="bili plugin install pi">bili plugin install pi</span><span class="chip mono copy-btn" data-copy="bili plugin install omp">bili plugin install omp</span><span class="chip mono copy-btn" data-copy="bili plugin install claude">bili plugin install claude</span><span class="chip mono copy-btn" data-copy="bili plugin install codex">bili plugin install codex</span><span class="chip mono copy-btn" data-copy="bili plugin install opencode">bili plugin install opencode</span><span class="chip mono copy-btn" data-copy="bili plugin install dsh">bili plugin install dsh</span><span class="chip mono copy-btn" data-copy="bili plugin install kimi">bili plugin install kimi</span><span class="chip mono copy-btn" data-copy="bili plugin install hermes">bili plugin install hermes</span><span class="chip mono copy-btn" data-copy="bili plugin install zcode">bili plugin install zcode</span>
<span class="chip mono copy-btn" data-copy="bili plugin list">bili plugin list</span><span class="chip mono copy-btn" data-copy="bili plugin update">bili plugin update</span>
</div><p class="small dim" style="margin:10px 0 0"><span data-i18n="con.plugin_note">${zh("con.plugin_note")}</span></p></div></div>
<div class="section-label" data-i18n="con.method_launcher">${zh("con.method_launcher")}</div>
<p class="small dim" data-i18n="con.method_launcher_hint">${zh("con.method_launcher_hint")}</p>
<div class="card"><div class="card-b"><div class="chips">
<span class="chip mono copy-btn" data-copy="bili pi" data-launcher="pi">bili pi</span><span class="chip mono copy-btn" data-copy="bili codex" data-launcher="codex">bili codex</span><span class="chip mono copy-btn" data-copy="bili claude" data-launcher="claude">bili claude</span><span class="chip mono copy-btn" data-copy="bili omp" data-launcher="omp">bili omp</span><span class="chip mono copy-btn" data-copy="bili opencode" data-launcher="opencode">bili opencode</span><span class="chip mono copy-btn" data-copy="bili hermes" data-launcher="hermes">bili hermes</span><span class="chip mono copy-btn" data-copy="bili dsh" data-launcher="dsh">bili dsh</span><span class="chip mono copy-btn" data-copy="bili codebuddy" data-launcher="codebuddy">bili codebuddy</span><span class="chip mono copy-btn" data-copy="bili qoder" data-launcher="qoder">bili qoder</span><span class="chip mono copy-btn" data-copy="bili trae" data-launcher="trae">bili trae</span><span class="chip mono copy-btn" data-copy="bili jcode" data-launcher="jcode">bili jcode</span><span class="chip mono copy-btn" data-copy="bili kimi" data-launcher="kimi">bili kimi</span><span class="chip mono copy-btn" data-copy="bili gemini" data-launcher="gemini">bili gemini</span><span class="chip mono copy-btn" data-copy="bili iflow" data-launcher="iflow">bili iflow</span><span class="chip mono copy-btn" data-copy="bili qwen" data-launcher="qwen">bili qwen</span><span class="chip mono copy-btn" data-copy="bili antigravity" data-launcher="antigravity">bili antigravity</span><span class="chip mono copy-btn" data-copy="bili mcode" data-launcher="mcode">bili mcode</span><span class="chip mono copy-btn" data-copy="bili aider" data-launcher="aider">bili aider</span><span class="chip mono copy-btn" data-copy="bili copilot" data-launcher="copilot">bili copilot</span><span class="chip mono copy-btn" data-copy="bili amp" data-launcher="amp">bili amp</span><span class="chip mono copy-btn" data-copy="bili crush" data-launcher="crush">bili crush</span><span class="chip mono copy-btn" data-copy="bili zed" data-launcher="zed">bili zed</span><span class="chip mono copy-btn" data-copy="bili goose" data-launcher="goose">bili goose</span>
</div><p class="small dim" style="margin:10px 0 0"><span data-i18n="con.launcher_help_pre">${zh("con.launcher_help_pre")}</span> <span class="mono">bili --help</span></p><p class="small dim" style="margin:6px 0 0"><span data-i18n="con.launcher_mitm">${zh("con.launcher_mitm")}</span></p></div></div>
<div class="section-label" data-i18n="con.method_a">${zh("con.method_a")}</div>
<p class="small dim"><span data-i18n="con.method_a_hint">${zh("con.method_a_hint")}</span> <span class="mono">${o}/bili/</span></p>
<div class="card"><div class="card-h"><span data-i18n="con.origin">${zh("con.origin")}</span></div><div class="card-b"><div class="copy-row"><pre class="codebox">${o}</pre><button class="btn sm copy-btn" data-copy="${o}"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div></div></div>
<div class="grid cols-2">
<div class="card"><div class="card-h"><span data-i18n="card.opencode">${zh("card.opencode")}</span></div><div class="card-b">
<dl class="kv">
<div class="k" data-i18n="dt.config_file">${zh("dt.config_file")}</div><div class="v mono">~/.config/opencode/opencode.json</div>
<div class="k" data-i18n="dt.setting">${zh("dt.setting")}</div><div class="v mono">baseURL</div>
</dl>
<div class="copy-row" style="margin-top:10px"><pre class="codebox">${o}/bili/https://open.bigmodel.cn/api/coding/paas/v4</pre><button class="btn sm copy-btn" data-copy="${o}/bili/https://open.bigmodel.cn/api/coding/paas/v4"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
</div></div>
<div class="card"><div class="card-h"><span data-i18n="card.codex_key">${zh("card.codex_key")}</span></div><div class="card-b">
<dl class="kv">
<div class="k" data-i18n="dt.config_file">${zh("dt.config_file")}</div><div class="v mono">~/.codex/config.toml</div>
<div class="k" data-i18n="dt.setting">${zh("dt.setting")}</div><div class="v mono">base_url</div>
</dl>
<div class="copy-row" style="margin-top:10px"><pre class="codebox">${o}/bili/https://api.openai.com/v1</pre><button class="btn sm copy-btn" data-copy="${o}/bili/https://api.openai.com/v1"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
</div></div>
<div class="card"><div class="card-h"><span data-i18n="card.codex_login">${zh("card.codex_login")}</span><span class="dim small" data-i18n="routing.codex_auth_note">${zh("routing.codex_auth_note")}</span></div><div class="card-b">
<dl class="kv">
<div class="k" data-i18n="dt.setting">${zh("dt.setting")}</div><div class="v mono">openai_base_url</div>
<div class="k" data-i18n="dt.auth">${zh("dt.auth")}</div><div class="v">codex login</div>
</dl>
<div class="copy-row" style="margin-top:10px"><pre class="codebox">${o}/bili/https://chatgpt.com/backend-api/codex</pre><button class="btn sm copy-btn" data-copy="${o}/bili/https://chatgpt.com/backend-api/codex"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
<p class="small dim" style="margin-top:10px"><span data-i18n="routing.codex_note_a">${zh("routing.codex_note_a")}</span> <span class="mono">model_provider</span> <span data-i18n="routing.codex_note_b">${zh("routing.codex_note_b")}</span> <span class="mono">model_provider = "openai"</span> <span data-i18n="routing.codex_note_c">${zh("routing.codex_note_c")}</span> <span class="mono">NO_PROXY=localhost,127.0.0.1</span> <span data-i18n="routing.codex_note_d">${zh("routing.codex_note_d")}</span> <span class="mono">localhost</span> <span data-i18n="routing.codex_note_e">${zh("routing.codex_note_e")}</span></p>
</div></div>
<div class="card"><div class="card-h"><span data-i18n="card.claude_key">${zh("card.claude_key")}</span></div><div class="card-b">
<dl class="kv">
<div class="k" data-i18n="dt.env">${zh("dt.env")}</div><div class="v mono">ANTHROPIC_BASE_URL</div>
</dl>
<div class="copy-row" style="margin-top:10px"><pre class="codebox">export ANTHROPIC_BASE_URL=${o}/bili/https://api.anthropic.com</pre><button class="btn sm copy-btn" data-copy="export ANTHROPIC_BASE_URL=${o}/bili/https://api.anthropic.com"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
</div></div>
<div class="card"><div class="card-h"><span data-i18n="card.pi">${zh("card.pi")}</span></div><div class="card-b">
<dl class="kv">
<div class="k" data-i18n="dt.config_file">${zh("dt.config_file")}</div><div class="v mono">~/.pi/agent/models.json</div>
<div class="k" data-i18n="dt.setting">${zh("dt.setting")}</div><div class="v mono">baseUrl</div>
</dl>
<div class="copy-row" style="margin-top:10px"><pre class="codebox">${o}/bili/https://api.anthropic.com</pre><button class="btn sm copy-btn" data-copy="${o}/bili/https://api.anthropic.com"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
</div></div>
<div class="card"><div class="card-h"><span data-i18n="card.other">${zh("card.other")}</span></div><div class="card-b">
<p class="small" style="margin:0 0 6px"><span data-i18n="other.rule">${zh("other.rule")}</span> <span class="mono">${o}/bili/</span></p>
<p class="small dim" style="margin:0 0 8px"><span data-i18n="dt.example">${zh("dt.example")}</span> <span class="mono">https://api.openai.com/v1 → ${o}/bili/https://api.openai.com/v1</span></p>
<div class="copy-row"><pre class="codebox">${o}/bili/</pre><button class="btn sm copy-btn" data-copy="${o}/bili/"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
</div></div>
</div>
<div class="section-label" data-i18n="con.method_b">${zh("con.method_b")}</div>
<p class="small dim" data-i18n="con.method_b_hint">${zh("con.method_b_hint")}</p>
<div class="card"><div class="card-h"><span data-i18n="zcode.title">${zh("zcode.title")}</span><span class="hint" data-i18n="zcode.method">${zh("zcode.method")}</span></div><div class="card-b">
<dl class="kv">
<div class="k" data-i18n="dt.setting">${zh("dt.setting")}</div><div class="v mono">Settings → Network → HTTP Proxy</div>
<div class="k" data-i18n="dt.ca_cert">${zh("dt.ca_cert")}</div><div class="v mono">${caPathEsc}${caReady ? "" : `<span class="dim" data-i18n="ca.not_ready">${zh("ca.not_ready")}</span>`}</div>
</dl>
<div class="copy-row" style="margin-top:10px"><pre class="codebox">${o}</pre><button class="btn sm copy-btn" data-copy="${o}"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
<div class="copy-row" style="margin-top:8px"><pre class="codebox">${caPathEsc}</pre><button class="btn sm copy-btn" data-copy="${caPath}"><span data-i18n="copy.ca">${zh("copy.ca")}</span></button></div>
<p class="small dim" style="margin-top:10px"><span data-i18n="zcode.hint_a">${zh("zcode.hint_a")}</span> <span class="mono">~</span> <span data-i18n="zcode.hint_b">${zh("zcode.hint_b")}</span> <span class="mono">~/...</span> <span data-i18n="zcode.hint_c">${zh("zcode.hint_c")}</span></p>
</div></div>
</section>
<section id="page-blog" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="bl.title">${zh("bl.title")}</h1><div class="sub" data-i18n="bl.sub">${zh("bl.sub")}</div></div></div>
<div id="bl-list"><div class="card"><div class="card-b" data-i18n="common.loading">${zh("common.loading")}</div></div></div>
</section>
</main>
<div id="toast-host" class="toast-host"></div>
<script>${WEB_CLIENT}</script>
</body></html>`;
}
