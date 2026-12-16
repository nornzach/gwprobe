//  redesign 回归门禁：静态资源可达性、离线页主题/打印、图表可读性与令牌一致性。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildCustomerReport } from "../src/customer_report.ts";
import { customerCss, customerPage } from "../src/customer_render.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { renderHtml, type ReportData } from "../src/report.ts";
import type { Obj, Probe, ProbeRun, Turn } from "../src/types.ts";
import { startUi } from "../src/ui/server.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const uiDir = fileURLToPath(new URL("../src/ui", import.meta.url));

const probe: Probe = {
  id: "A1-single-tool-roundtrip", title: "单工具调用往返", group: "test", cost: "low", oracle: ["shape"], protocols: ["openai_chat"],
  request: { messages: [{ role: "user", content: "hi" }] }, expect: { ok: true },
};
function turn(status: number): Turn {
  const json: Obj = { object: "chat.completion", id: "c1", model: "demo", created: 1, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
  return {
    ir: ADAPTERS.openai_chat.parse(status, json),
    exchange: { status, latency_ms: 10, ttfb_ms: 4, url: "https://example.test/v1/chat/completions", headers: {}, request_headers: {}, request_body: { model: "demo" }, json, raw: JSON.stringify(json) },
  };
}
const run: ProbeRun = { run_id: "r1", probe_id: probe.id, target: "fixture", protocol: "openai_chat", model: "demo", turns: [turn(200)], notes: [], sent_bodies: [{ model: "demo" }] };
const data: ReportData = { started: "2026-12-01T00:00:00Z", finished: "2026-12-01T00:00:01Z", targets: ["fixture"], probes: [probe], runs: [run], findings: [], fingerprints: {} };

test("every src/ui asset is served with correct MIME, nosniff and no-store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gwprobe-theme-"));
  const webDistDir = fileURLToPath(new URL("../dist/ui-web", import.meta.url));
  const hasWebDist = existsSync(join(webDistDir, "index.html"));
  const ui = await startUi({ port: 0, host: "127.0.0.1", targetsFile: join(dir, "targets.yaml"), probesDir: fileURLToPath(new URL("../probes", import.meta.url)), outDir: join(dir, "out"), baselinesDir: join(dir, "baselines"), envFile: join(dir, ".env"), evalDir: fileURLToPath(new URL("../eval", import.meta.url)) });
  try {
    const rootRes = await fetch(`${ui.url}/`);
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(rootRes.headers.get("cache-control"), "no-store");
    assert.equal(
      await rootRes.text(),
      readFileSync(hasWebDist ? join(webDistDir, "index.html") : join(uiDir, "index.html"), "utf8"),
      "/ body drift",
    );
    if (hasWebDist && existsSync(join(webDistDir, "assets"))) {
      for (const asset of readdirSync(join(webDistDir, "assets"))) {
        const ar = await fetch(`${ui.url}/assets/${asset}`);
        assert.equal(ar.status, 200, `/assets/${asset} not served`);
        assert.equal(ar.headers.get("x-content-type-options"), "nosniff");
      }
    }
    for (const file of readdirSync(uiDir).filter((f) => !f.endsWith(".ts"))) {
      const path = file === "index.html" ? "/legacy" : `/${file}`;
      const r = await fetch(`${ui.url}${path}`);
      assert.equal(r.status, 200, `${path} not served`);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", `${path} missing nosniff`);
      assert.equal(r.headers.get("cache-control"), "no-store", `${path} missing no-store`);
      const ct = r.headers.get("content-type") ?? "";
      const want = file.endsWith(".css") ? "text/css" : file.endsWith(".js") ? "javascript" : "text/html";
      assert.ok(ct.includes(want), `${path} content-type ${ct}`);
      assert.equal(await r.text(), readFileSync(join(uiDir, file), "utf8"), `${path} body drift`);
    }
    const css = await fetch(`${ui.url}/customer.css`);
    assert.equal(css.headers.get("x-content-type-options"), "nosniff");
    assert.equal(css.headers.get("cache-control"), "no-store");
  } finally {
    await ui.close();
  }
});

test("both offline pages carry tokens, theme persistence, print entry and print-time evidence expansion", () => {
  const brief = buildCustomerReport(data);
  for (const page of [customerPage(brief), renderHtml(data, brief)]) {
    assert.match(page, /--proto-gemini/);
    assert.match(page, /:root\[data-theme="dark"\]/);
    assert.match(page, /data-theme-choice="dark"/);
    assert.match(page, /data-print/);
    assert.match(page, /gwprobe:theme/);
    assert.match(page, /beforeprint/);
    assert.match(page, /--sticky-top/);
    assert.match(page, /data-theme-switching/);
  }
});

test("chart text never scales below 12px and series colors follow theme tokens", () => {
  const page = customerPage(buildCustomerReport(data));
  for (const m of page.matchAll(/font-size="([\d.]+)"/g)) assert.ok(Number(m[1]) >= 12, `svg font-size ${m[1]} below 12`);
  assert.match(page, /class="cc-plot"/);
  assert.match(customerCss, /\.cc-plot\{[^}]*overflow-x:auto/);
  assert.match(page, /width:620px/);
  assert.doesNotMatch(page, /fill="#(15803d|0f766e|b91c1c|475569|1d4ed8|b45309|6d28d9|991b1b|64748b|7f1d1d)"/);
  assert.match(page, /fill="var\(--ok-fg/);
});

test("severity badges and print pane rules live in the shared report stylesheet", () => {
  assert.match(customerCss, /\.sev\.S1\{background:var\(--bad-tint/);
  assert.match(customerCss, /\.sev\.S4\{/);
  assert.doesNotMatch(customerCss, /\.cr-pane\[hidden\]\{display:block!important\}/);
  assert.match(customerCss, /table\.cr-issue-table tr\.cr-row-p0 td/);
  assert.doesNotMatch(customerCss, /\.cr-cost-bar/);
});

test("desktop build copies every ui asset and modal/target keyboard guards stay in place", () => {
  const build = readFileSync(fileURLToPath(new URL("../scripts/build-desktop.mjs", import.meta.url)), "utf8");
  assert.match(build, /readdirSync\(join\("src", "ui"\)\)/);
  const utils = readFileSync(join(uiDir, "ui_utils.js"), "utf8");
  assert.match(utils, /role: "dialog", "aria-modal": "true"/);
  assert.match(utils, /e\.key === "Escape"/);
  assert.match(utils, /wrap\.children\.length > 4/);
  const targets = readFileSync(join(uiDir, "ui_targets.js"), "utf8");
  assert.match(targets, /onkeydown: \(e\) => \{ if \(e\.target !== e\.currentTarget\) return;/);
  const explorer = readFileSync(join(uiDir, "case_explorer.js"), "utf8");
  assert.doesNotMatch(explorer, /encodeURIComponent\(id\)/);
  const app = readFileSync(join(uiDir, "app.js"), "utf8");
  assert.match(app, /agent_eval\?\.target/);
  assert.match(app, /if \(navTab !== S\.tab\)/);
});
test("round2: finding labels stay unified across console, explorer and report", () => {
  const grab = (src: string) => {
    const out: Record<string, string> = {};
    for (const m of src.matchAll(/([A-Z_]{3,}):\s*"([^"]+)"/g)) out[m[1]!] = m[2]!;
    return out;
  };
  const app = grab(readFileSync(join(uiDir, "app.js"), "utf8"));
  const explorer = grab(readFileSync(join(uiDir, "case_explorer.js"), "utf8"));
  const report = grab(readFileSync(fileURLToPath(new URL("../src/customer_report.ts", import.meta.url)), "utf8"));
  for (const key of Object.keys(report)) {
    if (key in app) assert.equal(app[key], report[key], `app.js ${key}`);
    if (key in explorer) assert.equal(explorer[key], report[key], `case_explorer.js ${key}`);
  }
  assert.equal(report.SIGNATURE_FORGED, "签名被改写");
});

test("round2: latency hero label states its max-of-P50 basis and tiny token counts stay readable", async () => {
  const { formatMTokens } = await import("../src/cost.ts");
  assert.equal(formatMTokens(12), "12 tokens");
  assert.equal(formatMTokens(0), "0 M tokens");
  const page = customerPage(buildCustomerReport(data));
  assert.match(page, /最慢接口响应 P50/);
  assert.match(page, /各接口 P50 中的最大值/);
  assert.doesNotMatch(page, /典型响应耗时|一般问答与工具响应中位数/);
});

test("round2: baseline save replaces the snapshot exactly and history/cancel guards stay in place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gwprobe-r2-"));
  const reportDir = join(dir, "out", "r1");
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, "results.json"), JSON.stringify(data));
  const ui = await startUi({ port: 0, host: "127.0.0.1", targetsFile: join(dir, "targets.yaml"), probesDir: fileURLToPath(new URL("../probes", import.meta.url)), outDir: join(dir, "out"), baselinesDir: join(dir, "baselines"), envFile: join(dir, ".env"), evalDir: fileURLToPath(new URL("../eval", import.meta.url)) });
  try {
    const post = () => fetch(`${ui.url}/api/reports/r1/baseline`, { method: "POST", headers: { "content-type": "application/json", "x-gwprobe": "1" }, body: JSON.stringify({ target: "fixture", name: "snap" }) });
    assert.equal((await post()).status, 200);
    const snap = join(dir, "baselines", "snap");
    writeFileSync(join(snap, "STALE.openai_chat.json"), "{}");
    assert.equal((await post()).status, 200);
    assert.ok(!existsSync(join(snap, "STALE.openai_chat.json")));
    const files = readdirSync(snap).filter((f) => f.endsWith(".json") && f !== "index.json");
    assert.equal(files.length, JSON.parse(readFileSync(join(snap, "index.json"), "utf8")).runs);
  } finally {
    await ui.close();
  }
  const app = readFileSync(join(uiDir, "app.js"), "utf8");
  assert.match(app, /historyError/);
  assert.match(app, /读不到本机运行记录/);
  const run = readFileSync(join(uiDir, "ui_run.js"), "utf8");
  assert.match(run, /取消这次测试？/);
  assert.match(run, /已完成的用例会保留并生成报告/);
  assert.match(run, /r\.step === 0 && selectedProbes\(ctx\)\.length === 0/);
  const utils = readFileSync(join(uiDir, "ui_utils.js"), "utf8");
  assert.match(utils, /role: err \? "alert" : "status"/);
  assert.match(utils, /"Failed to fetch": "连不上控制台服务。"/);
});

test("round3: keyboard and screen-reader affordances stay wired", () => {
  const utils = readFileSync(join(uiDir, "ui_utils.js"), "utf8");
  assert.match(utils, /class: "json", html, tabindex: "0", role: "region"/);
  const run = readFileSync(join(uiDir, "ui_run.js"), "utf8");
  assert.match(run, /role: "progressbar"/);
  assert.match(run, /"data-jp": "feed", tabindex: "0", role: "log"/);
  assert.match(run, /newStatus\.replaceWith\(prevStatus\)/);
  assert.match(run, /run-choice\[aria-pressed="true"\]'\)\?\.focus/);
  const app = readFileSync(join(uiDir, "app.js"), "utf8");
  assert.match(app, /pillWrap\.querySelector\("\.pill"\)\?\.focus/);
  assert.match(app, /class: "target-item", role: "button", tabindex: "0", onclick: \(\) => openReport\(name, ctx\)/);
  assert.match(app, /h\("h2", \{\}, title,/);
  const explorer = readFileSync(join(uiDir, "case_explorer.js"), "utf8");
  assert.match(explorer, /ArrowRight", "ArrowLeft", "Home", "End/);
  assert.match(explorer, /btn\.tabIndex = on \? 0 : -1/);
  const render = readFileSync(fileURLToPath(new URL("../src/customer_render.ts", import.meta.url)), "utf8");
  assert.match(render, /role="tabpanel" aria-labelledby="cr-tab-executive"/);
  assert.match(render, /aria-controls="cr-pane-technical"/);
  assert.match(render, /min-width:28px;min-height:21px;padding:2px 7px/);
  assert.match(render, /class="skip-link" href="#report-main"/);
  const charts = readFileSync(fileURLToPath(new URL("../src/customer_charts.ts", import.meta.url)), "utf8");
  assert.match(charts, /height="24" fill="transparent"/);
  assert.match(charts, /const rowHeight = stacked \? 46 : 92/);
  const html = readFileSync(join(uiDir, "index.html"), "utf8");
  assert.match(html, /class="skip-link" href="#main"/);
  const drawer = readFileSync(join(uiDir, "ui_drawer.js"), "utf8");
  assert.match(drawer, /role: "img", "aria-label": `SSE 事件到达时间轴/);
  assert.match(drawer, /runTable\(\["试验", "取值", "HTTP", "判定", "说明"\]/);
});

test("round4: progress matrix syncs incrementally and panel repaints are throttled", () => {
  const run = readFileSync(join(uiDir, "ui_run.js"), "utf8");
  // 矩阵必须按已消费 feed 长度增量同步，而不是每条事件全量重建 rows×cols。
  assert.match(run, /function syncMatrix\(wrap, j, ctx\)/);
  assert.match(run, /st\.feedLen = j\.feed\.length/);
  assert.match(run, /for \(let i = start; i < j\.feed\.length; i\+\+\)/);
  assert.doesNotMatch(run, /const targetEvents = j\.feed\.filter/);
  // 结构签名不变时走热路径，只更新文本/条形/矩阵/feed；重排合并到 ~12.5 次/秒。
  assert.match(run, /el\._sig !== sig/);
  assert.match(run, /jpCooling/);
  assert.match(run, /setTimeout\(\(\) => \{\s*jpCooling = false;/);
  // done 事件回填真实进度并区分取消；取消确认框给出"继续运行"退路。
  assert.match(run, /if \(e\.final\)/);
  assert.match(run, /已取消，仅保留已完成用例/);
  assert.match(run, /"继续运行"/);
});

test("round4: modal traps Escape on document, tab history uses pushState/popstate, openReport guards the previous name", () => {
  const utils = readFileSync(join(uiDir, "ui_utils.js"), "utf8");
  assert.match(utils, /document\.addEventListener\("keydown", onKey\)/);
  assert.match(utils, /export function closeModal/);
  assert.match(utils, /\$\("#main"\)\.inert = true/);
  const app = readFileSync(join(uiDir, "app.js"), "utf8");
  assert.match(app, /history\.pushState\(\{ gwprobeTab: tab \}/);
  assert.match(app, /window\.addEventListener\("popstate"/);
  assert.match(app, /Promise\.allSettled/);
  const results = readFileSync(join(uiDir, "ui_results.js"), "utf8");
  assert.match(results, /const prev = S\.reportName/);
});

test("round5: target form guards overwrite/validation/focus and history degrades per-source", () => {
  const targets = readFileSync(join(uiDir, "ui_targets.js"), "utf8");
  assert.match(targets, /覆盖同名目标/);
  assert.match(targets, /至少勾选一个要测试的协议/);
  assert.match(targets, /的 Model ID/);
  assert.match(targets, /单价需为 0–100000 之间的数字/);
  assert.match(targets, /if \(S\.edit && !S\.edit\.isNew && S\.edit\.name === name\) S\.edit = null/);
  assert.match(targets, /focusTargetRow\(name\)/);
  assert.match(targets, /切换预设？/);
  assert.match(targets, /class: "name-text"/);
  const app = readFileSync(join(uiDir, "app.js"), "utf8");
  assert.match(app, /const \[rep, base\] = await Promise\.allSettled/);
  assert.match(app, /const cliRows = sortRows\(docker\.filter\(matches\)\)/);
  const css = readFileSync(join(uiDir, "app.css"), "utf8");
  assert.match(css, /\.target-item \.name-text \{ min-width: 0; overflow-wrap: anywhere; \}/);
  assert.match(css, /\.target-item \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.doesNotMatch(css, /\.proto-card\[data-on="false"\] \{ opacity/);
});

test("round5: CLI gemini generation detection, grade-aware route copy and skipped pill", () => {
  const results = readFileSync(join(uiDir, "ui_results.js"), "utf8");
  assert.match(results, /streamGenerateContent\|generateContent/);
  assert.ok(results.includes('"[^/]+"'), "gemini {model} placeholder must become a wildcard segment");
  const render = readFileSync(fileURLToPath(new URL("../src/customer_render.ts", import.meta.url)), "utf8");
  assert.match(render, /skipped: \{ v: "skipped", text: "— 未执行" \}/);
  assert.match(render, /gradeKey === "compatible"/);
  assert.match(render, /gradeKey === "degraded"/);
  assert.match(render, /核心能力覆盖或通过率不足/);
  assert.doesNotMatch(render, /能力表现，/);
  assert.doesNotMatch(render, /<div class="cr-muted"><\/div>/);
});

test("round5: skipped probes render 未执行 (not 证据不足) in the executive capability matrix", () => {
  const skippedProbe: Probe = { ...probe, id: "D3-stream-pacing" };
  const skippedRun: ProbeRun = { ...run, run_id: "r-skip", probe_id: skippedProbe.id, skipped: "no model configured" };
  const brief = buildCustomerReport({ ...data, probes: [probe, skippedProbe], runs: [run, skippedRun] });
  const page = customerPage(brief);
  assert.match(page, /— 未执行/);
});
