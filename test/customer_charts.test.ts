import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCustomerReport } from "../src/customer_report.ts";
import { customerMarkdown, customerPage } from "../src/customer_render.ts";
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
