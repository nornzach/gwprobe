import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCustomerReport } from "../src/customer_report.ts";
import { customerMarkdown, customerPage, customerSummaryMarkdown } from "../src/customer_render.ts";
import { buildTargetStats } from "../src/insights.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import type { ReportData } from "../src/report.ts";
import type { Obj, Probe, ProbeRun, Turn } from "../src/types.ts";

const privatePrompt = "private-customer-instruction-DO-NOT-PUBLISH";
const base: Probe = {
  id: "E4-json-schema-output", title: "结构化输出", group: "test", cost: "low", oracle: ["shape"], protocols: ["openai_chat", "openai_responses"],
  request: { messages: [{ role: "user", content: privatePrompt }] }, expect: { ok: true, schema_valid: true },
};
const envelope = (message: Obj, finish_reason = "stop") => ({ object: "chat.completion", id: "chatcmpl-fixture", model: "demo", created: 1, choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason }] });
function turn(status: number, latency_ms: number, ttfb_ms: number, json: Obj = status === 200 ? envelope({ content: '{"ok":true}' }) : { error: { type: "invalid_request_error", message: privatePrompt, code: null, param: null } }, request?: Obj, protocol: "openai_chat" | "openai_responses" = "openai_chat"): Turn {
  const body = request ?? { model: "demo", messages: base.request.messages, response_format: { type: "json_schema", json_schema: { name: "result", strict: true, schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } }, additionalProperties: false } } } };
  const url = `https://example.test/v1/${protocol === "openai_chat" ? "chat/completions" : "responses"}`;
  return { ir: ADAPTERS[protocol].parse(status, json), exchange: { status, latency_ms, ttfb_ms, url, headers: { "content-type": "application/json" }, request_headers: { "content-type": "application/json", authorization: "***" }, request_body: body, json, raw: JSON.stringify(json) } };
}
function run(id: string, turns: Turn[], extra: Partial<ProbeRun> = {}): ProbeRun {
  return { run_id: id, probe_id: id, target: "fixture", protocol: "openai_chat", model: "demo", turns, notes: [], sent_bodies: turns.map(t => t.exchange.request_body), ...extra };
}
function data(probes: Probe[], runs: ProbeRun[]): ReportData {
  return { started: "2026-11-28T10:00:00Z", finished: "2026-11-28T10:01:00Z", targets: ["fixture"], probes, runs, findings: [], fingerprints: {} };
}

test("charts count shared requests once and measure successful exchanges independently of errors and missing timings", () => {
  const invalid: Probe = { ...base, id: "invalid-key", auth: "invalid", expect: { ok: false, status: [401] }, oracle: ["should_fail"] };
  const batch = { id: "common-batch", size: 2 };
  const probes = [base, invalid, ...["batch-a", "batch-b", "unavailable", "skipped"].map(id => ({ ...base, id }))];
  const shared = turn(200, 180, 60, envelope({ content: '{"k0":true,"k1":false}' }), {
    model: "demo", messages: base.request.messages,
    response_format: { type: "json_schema", json_schema: { name: "batch_result", strict: true, schema: {
      type: "object", properties: { k0: { type: "boolean" }, k1: { type: "boolean" } }, required: ["k0", "k1"], additionalProperties: false,
    } } },
  });
  const report = data(probes, [
    run(base.id, [turn(200, 40, 0), turn(200, 80, 20)], { twin: turn(200, 120, 15), samples: [{ ir: [turn(200, 0, 0).ir], called: [] }] }),
    run("batch-a", [shared], { batch, run_id: "common_m0" }), run("batch-b", [shared], { batch, run_id: "common_m1" }),
    run(invalid.id, [turn(401, 1, 1)]), run("unavailable", [turn(404, 3000, 2000)]), run("skipped", [], { skipped: "model unavailable" }),
  ]);
  const [stats] = buildTargetStats(report);
  assert.equal(stats.executed, 5);
  assert.equal(stats.skipped, 1);
  assert.equal(stats.generated, 3);
  assert.deepEqual(stats.http_statuses, { 200: 5, 401: 1, 404: 1 });
  assert.equal(stats.latency_samples, 4);
  assert.equal(stats.ttfb_samples, 3);
  assert.deepEqual([stats.p50_ttfb_ms, stats.p50_ms, stats.p95_ms], [20, 80, 180]);
  const payload = buildCustomerReport(report, [stats]);
  const sample = payload.routes.find(r => r.protocol === "openai_chat")!;
  assert.deepEqual(Object.fromEntries(payload.casebook.map(c => [c.id, c.verdict])), { [base.id]: "pass", "batch-a": "pass", "batch-b": "pass", "invalid-key": "expected", unavailable: "access", skipped: "skipped" });
  assert.equal(sample.cases[base.id].state, "verified");
  assert.equal(sample.cases[base.id].turn, 2);
  const untested = payload.routes.find(r => r.protocol === "openai_responses")!;
  assert.equal(untested.cases[base.id].state, "untested");
  assert.equal(untested.metrics, undefined);
  assert.equal(payload.routes.find(r => r.protocol === "gemini_generate")!.cases[base.id].state, "outside");
  const md = customerMarkdown(payload);
  const timingRow = md.split("\n").find(line => line.includes("[20](customer.html#review?target=fixture&protocol=openai_chat&timing=ttfb)"));
  assert.ok(timingRow);
  assert.deepEqual([...timingRow.matchAll(/\[(\d+)\]\(customer\.html#review\?[^)]+\)/g)].map(m => +m[1]!), [4, 3, 20, 80, 180]);
  assert.match(md, /\[4\]\(customer\.html#review\?[^)]+&verdict=pass%2Cexpected%2Cdifference\) \| \[100\.0%\]\([^)]+\) \| \[51\.0%–100\.0%\]/);
  assert.match(md, /\[HTTP 200 ×5\]\(customer\.html#review\?target=fixture&protocol=openai_chat&http=200\)/);
  assert.match(md, /\[HTTP 401 ×1\]\(customer\.html#review\?target=fixture&protocol=openai_chat&http=401\)/);
  assert.ok(md.includes("data:image/svg+xml;base64,"));
  assert.doesNotMatch(md, /private-customer-instruction|NaN|Infinity/);
  const page = customerPage(payload);
  assert.match(page, /<svg\b[^>]*role="group"[^>]*aria-label="HTTP 状态分布"[\s\S]*?<a href="#review\?target=fixture&amp;protocol=openai_chat&amp;http=4xx" tabindex="0" aria-label="OpenAI Chat Completions · 4xx · 2 次状态观测">/);
  assert.match(page, /class="case-explorer"/);
  assert.doesNotMatch(page, /private-customer-instruction|NaN|Infinity/);
});

test("404-only and skipped-only reports retain missing evidence without a pass interval or a response-time sample", () => {
  const refused = run(base.id, [turn(404, 4, 2)]);
  const result = buildCustomerReport(data([base], [refused]));
  const route = result.routes.find(r => r.protocol === "openai_chat")!;
  assert.equal(route.metrics?.latencySamples, 0);
  assert.equal(result.casebook[0]!.verdict, "access");
  assert.equal(route.access, "接入失败");
  assert.match(customerPage(result), /data-access="failed"><strong>接入失败<\/strong>/);
  const md = customerMarkdown(result);
  assert.match(md, /\[1\]\(customer\.html#review\?target=fixture&protocol=openai_chat&verdict=access\) \| 0 \| 0 \| — \| — \|/);
  assert.match(md, /\[HTTP 404 ×1\]\(customer\.html#review\?target=fixture&protocol=openai_chat&http=404\)/);
  assert.match(md, /这一路由记录的响应全部为 HTTP 404/);
  assert.doesNotMatch(md, /\[[\d.]+%\]/);
  assert.doesNotMatch(md, /private-customer-instruction/);
  const skipped = buildCustomerReport(data([base], [{ ...refused, skipped: "disabled", turns: [] }]));
  assert.ok(customerPage(skipped).includes("本目标没有已执行用例"));
});

test("a missing previous response returns the expected 404 without marking the route unavailable", () => {
  const protocol = "openai_responses";
  const probe: Probe = { ...base, id: "missing-previous-response", protocols: [protocol], oracle: ["should_fail"], expect: { ok: false, status: [404] } };
  const request = { model: "demo", input: "ok", previous_response_id: "resp_does_not_exist" };
  const error = { error: { type: "invalid_request_error", code: "previous_response_not_found", message: "response not found", param: "previous_response_id" } };
  const result = buildCustomerReport(data([probe], [run(probe.id, [turn(404, 2, 1, error, request, protocol)], { protocol })]));
  assert.equal(result.casebook[0]!.verdict, "expected");
  const page = customerPage(result);
  assert.match(page, /data-access="unknown"><strong>生成未验证<\/strong>/);
  assert.doesNotMatch(page, /<p class="customer-access" data-access="failed"/);
  for (const output of [page, customerMarkdown(result)]) {
    assert.match(output, /HTTP 404 ×1/);
    assert.doesNotMatch(output, /这一路由记录的响应全部为 HTTP 404/);
  }
});

test("opaque IDs keep a successful round trip in pass and all grouped or per-turn evidence is linked", () => {
  const call = { id: "opaque_fixture_123", type: "function", function: { name: "lookup", arguments: "{}" } };
  const request = { model: "demo", messages: base.request.messages, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } } }] };
  const returned = { ...request, messages: [...request.messages, { role: "assistant", tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content: "{}" }] };
  const probes: Probe[] = ["A1-single-tool-roundtrip", "tool-a", "tool-b", "tool-c"].map(id => ({
    ...base, id, request: { messages: base.request.messages }, expect_first: { ok: true, tool_calls_min: 1 }, followup: { tool_results: { lookup: {} } }, expect: { ok: true, tool_calls_max: 0 },
  }));
  const first = turn(200, 4, 2, envelope({ content: null, tool_calls: [call] }, "tool_calls"), request);
  const next = turn(200, 5, 2, envelope({ content: "OK" }), returned);
  const twin = turn(200, 6, 2, { ...envelope({ content: "OK" }), object: "response" }, request);
  const invalid = { ...base, id: "ID-oai-err-bad-role", capability: "identity.error_wording" };
  const invalidTurn = turn(400, 1, 1, { error: { type: "invalid_request_error", message: privatePrompt } }, { model: "demo", messages: [{ role: "wizard", content: privatePrompt }] });
  const report = data([...probes, invalid], [...probes.map((p, i) => run(p.id, [first, next], i === 0 ? { twin } : {})), run(invalid.id, [invalidTurn])]);
  report.findings.push({ probe_id: probes[0]!.id, target: "fixture", protocol: "openai_chat", label: "ID_SHAPE", severity: "S4", message: "tool call ID prefix differs from convention", turn: 1 });
  const payload = buildCustomerReport(report);
  const a1 = payload.casebook.find(c => c.id === probes[0]!.id);
  assert.ok(a1);
  assert.equal(a1.verdict, "pass");
  assert.ok(a1.notes.some(note => note.includes("前缀") || note.includes("开头")));
  assert.ok(!a1.findings.some(f => f.label === "ID_SHAPE"));
  const negative = payload.casebook.find(c => c.id === invalid.id);
  assert.equal(negative?.verdict, "expected");
  assert.ok(negative?.findings.some(f => f.tier === "deterministic" && f.severity === "S3"));

  const page = customerPage(payload);
  assert.match(page, /<svg\b[^>]*aria-label="发现的依据与影响等级"[\s\S]*?<a href="#review\?tier=deterministic&amp;sev=S3" tabindex="0" aria-label="协议与链路规则 · S3 结构 · 1 条证据">/);
  const scope = "#review?target=fixture&amp;protocol=openai_chat";
  assert.ok(page.includes(`href="${scope}&amp;probe=${probes[0]!.id}"`));
  const group = /href="#review\?target=fixture&amp;protocol=openai_chat&amp;capability=(\d+)">查看全部 4 个相关用例</.exec(page);
  assert.ok(group);
  assert.equal(payload.casebook.filter(c => c.capabilities.includes(Number(group[1]))).length, 4);
  assert.ok(page.includes(`href="${scope}&amp;wireStatus=mixed"`));
  assert.ok(page.includes(`id="case-rules-${encodeURIComponent(JSON.stringify(["fixture", "openai_chat", "mixed"]))}"`));
  assert.match(page, /href="#review\?target=fixture&amp;protocol=openai_chat&amp;rule=\d+&amp;wire=fail&amp;probe=A1-single-tool-roundtrip&amp;turn=1&amp;twin=1"/);
  assert.match(page, /href="#review\?target=fixture&amp;protocol=openai_chat&amp;rule=\d+&amp;wire=match"/);
  assert.ok(page.includes(`id="case-rules-${encodeURIComponent(JSON.stringify(["fixture", "openai_chat", "unassessed"]))}" tabindex="-1"><summary>未取得样本`));
  assert.doesNotMatch(page, /opaque_fixture_123|private-customer-instruction/);
});

test("1P platform probes and AUTO probes are separated from core compatibility pass rate and summary.md has no base64 SVG", () => {
  const coreProbe: Probe = { ...base, id: "A1-single-tool-roundtrip", expect: { ok: true, text_matches: ["ok"] } };
  const computerUse: Probe = {
    id: "CAP-ant-computer-use", title: "computer_20251124", group: "CAP", cost: "low", scope: "platform",
    oracle: ["shape", "baseline_diff"], protocols: ["anthropic_messages"],
    request: { messages: [{ role: "user", content: privatePrompt }] }, expect: { ok: true },
  };
  const webSearch: Probe = {
    id: "T1-web-search-sync", title: "web search", group: "T", cost: "low", scope: "platform",
    oracle: ["shape", "baseline_diff"], protocols: ["openai_chat"],
    request: { messages: [{ role: "user", content: privatePrompt }] }, expect: { ok: true, server_tool: true },
  };
  const autoProbe: Probe = {
    id: "AUTO-oai-chat-sample", title: "auto sample", group: "auto", pack: "auto", cost: "low",
    oracle: ["shape"], protocols: ["openai_chat"],
    request: { messages: [{ role: "user", content: privatePrompt }] },
  };
  const antReq = { model: "demo", max_tokens: 128, messages: [{ role: "user", content: privatePrompt }], tools: [{ type: "computer_20251124", name: "computer", display_width_px: 1024, display_height_px: 768 }] };
  const antTurn = {
    ir: ADAPTERS.anthropic_messages.parse(400, { type: "error", error: { type: "invalid_request_error", message: privatePrompt } }),
    exchange: { url: "https://example.test/v1/messages", request_headers: {}, request_body: antReq, status: 400, headers: { "content-type": "application/json" }, json: { type: "error", error: { type: "invalid_request_error", message: privatePrompt } }, raw: "", latency_ms: 5, ttfb_ms: 2 },
  };
  const coreBadRun = run("E4-json-schema-output", [turn(200, 10, 5, envelope({ content: "not-json" }))]);
  const platformChatRun = run("T1-web-search-sync", [turn(400, 5, 2, { error: { type: "invalid_request_error", message: privatePrompt, code: null, param: null } })]);
  const platformAntRun = { ...run("CAP-ant-computer-use", [antTurn]), protocol: "anthropic_messages" as const };
  const autoRun = run("AUTO-oai-chat-sample", [turn(400, 5, 2, { error: { type: "invalid_request_error", message: privatePrompt, code: null, param: null } })]);
  const coreOkRun = run("A1-single-tool-roundtrip", [turn(200, 10, 5, envelope({ content: "ok" }), { model: "demo", messages: base.request.messages })]);
  const report = data([coreProbe, base, computerUse, webSearch, autoProbe], [
    coreOkRun, coreBadRun, platformChatRun, platformAntRun, autoRun,
  ]);
  report.findings.push(
    { probe_id: "CAP-ant-computer-use", target: "fixture", protocol: "anthropic_messages", label: "REJECT_FLIP", severity: "S2", evidence_tier: "baseline_diff", message: "baseline accepted, target returned HTTP 400", turn: 1, evidence: { same_input: true, same_model: true, baseline_status: 200, target_status: 400 } },
    { probe_id: "T1-web-search-sync", target: "fixture", protocol: "openai_chat", label: "REJECT_FLIP", severity: "S2", evidence_tier: "baseline_diff", message: "baseline accepted, target returned HTTP 400", turn: 1, evidence: { same_input: true, same_model: true, baseline_status: 200, target_status: 400 } },
    { probe_id: "E4-json-schema-output", target: "fixture", protocol: "openai_chat", label: "SEMANTIC_DEGRADED", severity: "S2", evidence_tier: "behavioral", message: "not json", turn: 1 },
  );
  const stats = buildTargetStats(report);
  const chatStats = stats.find((s) => s.protocol === "openai_chat")!;
  assert.deepEqual(chatStats.layer_counts, { core: 2, edge: 0, platform: 1, auto: 1 });
  assert.equal(chatStats.core_scored_runs, 2);
  assert.equal(chatStats.core_pass_rate, 0.5);

  const brief = buildCustomerReport(report, stats);
  assert.equal(brief.casebook.find((c) => c.id === "CAP-ant-computer-use")?.verdict, "optional");
  assert.equal(brief.casebook.find((c) => c.id === "CAP-ant-computer-use")?.layer, "platform");
  assert.equal(brief.casebook.find((c) => c.id === "T1-web-search-sync")?.verdict, "optional");
  assert.equal(brief.casebook.find((c) => c.id === "AUTO-oai-chat-sample")?.layer, "auto");
  assert.equal(brief.clusters?.length, 1);
  assert.equal(brief.clusters?.[0]?.probes[0], "E4-json-schema-output");

  const html = customerPage(brief);
  assert.match(html, /核心协议兼容分布/);
  assert.match(html, /附加探测分布（1P 平台特性与自动字段探测，不计入兼容率）/);
  assert.match(html, /已证实差异的根因聚合/);
  assert.match(html, /customer-scorecard/);
  assert.match(html, /协议总览/);
  assert.match(html, /未测协议/);
  assert.match(html, /本次运行未包含编码 Agent/);
  assert.match(html, /正向通过/);
  assert.match(html, /完成度/);
  assert.match(html, /必过门禁未过：E4-json-schema-output/);
  assert.ok(!html.includes('<article class="customer-agent">'));
  assert.ok(html.indexOf("id=\"协议接入与兼容性\"") < html.indexOf("class=\"case-explorer\""));
  assert.doesNotMatch(html, /private-customer-instruction/);

  const summary = customerSummaryMarkdown(brief);
  assert.match(summary, /核心协议兼容性汇总/);
  assert.match(summary, /综合评级/);
  assert.match(summary, /正向通过率/);
  assert.match(summary, /核心完成度/);
  assert.match(summary, /核心功能实测矩阵/);
  assert.match(summary, /已证实差异的根因聚合/);
  assert.match(summary, /\|\n\| --- \|.*\n\| /);
  assert.match(summary, /10 ms/);
  assert.doesNotMatch(summary, /0\.00s/);
  assert.doesNotMatch(summary, /data:image\/svg\+xml;base64,/);
  assert.doesNotMatch(summary, /private-customer-instruction/);
});

test("customerHtml renders KPI strip, P0/P1/P2 issue tiers, status pills, and hides untested routes from SVG charts", () => {
  const coreOk = run("A1-single-tool-roundtrip", [turn(200, 120, 40, envelope({ content: "ok" }), { model: "demo", messages: base.request.messages })]);
  const coreS2 = run("E4-json-schema-output", [turn(200, 180, 60, envelope({ content: "not-json" }))]);
  const edgeProbe: Probe = { ...base, id: "X1-edge-strict", scope: "edge", expect: { ok: true, schema_valid: true } };
  const edgeRun = run("X1-edge-strict", [turn(200, 50, 10, envelope({ content: "not-json" }))]);
  const report = data([
    { ...base, id: "A1-single-tool-roundtrip", expect: { ok: true, text_matches: ["ok"] } },
    base,
    edgeProbe,
  ], [coreOk, coreS2, edgeRun]);
  report.findings.push(
    { probe_id: "E4-json-schema-output", target: "fixture", protocol: "openai_chat", label: "SEMANTIC_DEGRADED", severity: "S2", evidence_tier: "behavioral", message: "schema failed", turn: 1 },
    { probe_id: "X1-edge-strict", target: "fixture", protocol: "openai_chat", label: "MISSING", severity: "S3", evidence_tier: "deterministic", message: "edge optional field missing", turn: 1 },
  );
  const brief = buildCustomerReport(report);
  const html = customerPage(brief);
  assert.match(html, /class="cr-kpis"/);
  assert.match(html, /P0 高优/);
  assert.match(html, /class="cr-tier cr-tier-p2"/);
  assert.match(html, /class="cc-pill" data-v="pass"/);
  assert.match(html, /class="cc-pill" data-v="difference"/);
  // 已有执行路由时，未执行的 Gemini 不再占用柱状图行
  const outcomeSvg = html.match(/<svg[^>]*aria-label="核心协议兼容分布"[\s\S]*?<\/svg>/)![0]!;
  assert.match(outcomeSvg, /OpenAI Chat Completions/);
  assert.doesNotMatch(outcomeSvg, /Gemini GenerateContent/);

  // 结论报告与技术报告双视图分离，且默认结论报告不直接暴露底层术语或原始探针 ID 文本
  assert.match(html, /data-report-tab="executive" aria-selected="true" tabindex="0"/);
  assert.match(html, /data-report-tab="technical" aria-selected="false" tabindex="-1"/);
  const execStart = html.indexOf('id="cr-pane-executive"');
  const techStart = html.indexOf('id="cr-pane-technical"');
  assert.ok(execStart > 0 && techStart > execStart);
  const execPane = html.slice(execStart, techStart);
  const execVisibleText = execPane.replace(/<[^>]+>/g, " ");
  assert.match(execPane, /常见能力支持一览/);
  assert.match(execPane, /主要问题摘要/);
  assert.match(execPane, /href="#review\?/);
  assert.doesNotMatch(execVisibleText, /\bS1\b|\bS2\b|Wilson|SEMANTIC_DEGRADED|E4-json-schema-output/);
});
