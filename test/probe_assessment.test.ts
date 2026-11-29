import assert from "node:assert/strict";
import { test } from "node:test";
import { assessProbe, effectiveFindings, reviewProbe } from "../src/probe_assessment.ts";
import { evaluate } from "../src/oracle.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import type { Finding, Obj, Probe, ProbeRun, Protocol, Turn } from "../src/types.ts";

const privateText = "private-prompt-and-sk-test-secret-DO-NOT-PRINT";
const chat = { model: "test", messages: [{ role: "user", content: privateText }] };
const ant = { ...chat, max_tokens: 256 };
const res = { model: "test", input: [{ role: "user", content: privateText }] };
const error = (message: string, type = "input_invalid") => ({ error: { type, message } });
const completion = (text: string) => ({ object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
const page = (output: Obj[]) => ({ object: "response", status: "completed", output });
function turn(q: Protocol, request_body: Obj, status: number, json: Obj): Turn {
  const path = { openai_chat: "/v1/chat/completions", openai_responses: "/v1/responses", anthropic_messages: "/v1/messages", gemini_generate: "/v1beta/models/test:generateContent" }[q];
  return { exchange: { url: `https://example.test${path}`, request_headers: { authorization: privateText }, request_body, status, headers: { "content-type": "application/json" }, raw: "", json, latency_ms: 1, ttfb_ms: 1 }, ir: ADAPTERS[q].parse(status, json) };
}
function run(q: Protocol, id: string, ...turns: Turn[]): ProbeRun { return { protocol: q, probe_id: id, model: "test", target: "demo", run_id: "r", turns, sent_bodies: turns.map(t => t.exchange.request_body), notes: [] }; }
function probe(id: string, patch: Partial<Probe> = {}): Probe { return { id, title: privateText, group: "suite", protocols: ["openai_chat"], cost: "low", oracle: ["shape"], request: { messages: [] }, ...patch }; }
function finding(r: ProbeRun, label: Finding["label"], message: string, patch: Partial<Finding> = {}): Finding { return { probe_id: r.probe_id, protocol: r.protocol, target: r.target, severity: "S2", label, message, ...patch }; }

test("logprobs: a generic 400 is not proof of a bad parameter; a generated specimen missing its dependency is", () => {
  const q = "openai_chat", id = "CAP-oai-logprobs", b = { ...chat, logprobs: true, top_logprobs: 3 }, p = probe(id, { expect: { ok: true, body_has: ["choices.0.logprobs.content"] } });
  const r = run(q, id, turn(q, b, 400, error(`The input you provided is invalid ${privateText}`)));
  const a = assessProbe(p, r, [finding(r, "REJECT_FLIP", `expected success, got HTTP 400: ${privateText}`)])[0];
  assert.equal(a.state, "rejected"); assert.match(a.actual, /logprobs=true、top_logprobs=3/); assert.match(a.actual, /input_invalid/); assert.match(a.actual, /没有指出/); assert.match(a.expected, /choices\[\]\.logprobs\.content/);
  assert.ok(!JSON.stringify(a).includes(privateText));
  const badId = "AUTO-oai-chat-CreateChatCompletionRequest-top-logprobs";
  const invalid = assessProbe(probe(badId), run(q, badId, turn(q, { ...chat, top_logprobs: 1 }, 400, error("The 'top_logprobs' parameter requires 'logprobs' to be set to true"))), [])[0];
  assert.equal(invalid.state, "setup"); assert.match(invalid.actual, /top_logprobs.*logprobs=true/);
  const rr = run(q, id, turn(q, b, 200, completion(privateText)), turn(q, { ...chat, messages: "invalid" }, 400, error("invalid request")));
  const [second] = assessProbe(p, rr, []); assert.equal(second.turn, 2); assert.equal(second.state, "setup"); assert.match(second.actual, /messages/);
});

test("a generic refusal, an explicitly unsupported tool and a completed custom-tool round trip are distinct", () => {
  const id = "T3-custom-tool", p = probe(id, { agent: { max_turns: 4 }, expect: { ok: true, agent_done: true } });
  const b = { ...chat, tools: [{ type: "custom", custom: { name: "edit", format: { type: "text" } } }] };
  for (const [msg, named] of [["invalid input", false], ["Toolcall params are invalid, detail:invalid tool type custom", true]] as const) {
    const [a] = assessProbe(p, run("openai_chat", id, turn("openai_chat", b, 400, error(msg))), []);
    assert.equal(a.state, "rejected"); assert.equal(a.actual.includes("明确不接受工具类型 custom"), named); assert.match(a.expected, /tools\[\]\.custom/);
  }
  const q = "openai_responses", request = { ...res, tools: [{ type: "custom", name: "edit" }] };
  const call1 = { type: "custom_tool_call", id: "opaque1", call_id: "opaque2", name: "edit", input: privateText };
  const call2 = { ...call1, id: "opaque3", call_id: "opaque4" };
  const out1 = { type: "custom_tool_call_output", call_id: call1.call_id, output: privateText };
  const first = turn(q, request, 200, page([call1]));
  const middle = turn(q, { ...request, input: [...request.input, call1, out1] }, 200, page([call2]));
  const last = turn(q, { ...request, input: [...middle.exchange.request_body.input, call2, { ...out1, call_id: call2.call_id }] }, 200, page([{ type: "message", content: [{ type: "output_text", text: privateText }] }]));
  const r = run(q, id, first, middle, last);
  const rows = assessProbe(p, r, [finding(r, "ID_SHAPE", "tool call ids lack the official call_ prefix", { turn: 1 })]);
  assert.equal(rows[0].state, "verified"); assert.match(rows[0].actual, /回填/); assert.match(rows[0].impact, /没有实际运行/);
  assert.match(rows[1].requirement, /惯例/); assert.equal(rows[1].turn, 1); assert.ok(!JSON.stringify(rows).includes(privateText));
  last.exchange.request_body.input.pop(); // The first result is still in history; the second call has no result.
  const [gap] = assessProbe(p, r, []);
  assert.equal(gap.state, "uncertain"); assert.equal(gap.turn, 3); assert.match(gap.actual, /第 2 轮.*第 3 轮.*0 个/);
});

test("versioned Claude features and named beta mismatch are not ordinary invalid message structures", () => {
  const q = "anthropic_messages";
  for (const [id, b, name] of [
    ["CAP-ant-citations", { ...ant, messages: [{ role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: privateText }, citations: { enabled: true } }] }] }, "文档引用"],
    ["CAP-ant-skills", { ...ant, tools: [{ type: "code_execution_20250825", name: "code_execution" }], container: { skills: [{ type: "anthropic", skill_id: "xlsx" }] } }, "Agent Skills"],
    ["CAP-ant-web-fetch", { ...ant, tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }, "网页抓取"],
    ["T4-anthropic-builtin-client-tool", { ...ant, tools: [{ type: "bash_20250124", name: "bash" }] }, "Bash"],
  ] as const) {
    const r = run(q, id, turn(q, b, 400, error("The input you provided is invalid")));
    const rows = assessProbe(probe(id), r, [finding(r, "TYPE_CHANGED", 'error envelope looks like "openai", anthropic_messages clients expect "anthropic"')]);
    assert.equal(rows[0].state, "rejected"); assert.ok(rows[0].feature.includes(name)); assert.ok(rows[0].source?.startsWith("https://platform.claude.com/"));
    assert.equal(rows[1].state, "difference"); assert.match(rows[1].expected, /顶层 type="error"/); assert.match(rows[1].actual, /type/);
  }
  const id = "K-CC5-per-turn-effort-marker", b = { ...ant, messages: [...chat.messages, ...chat.messages, ...chat.messages, { role: "system", content: [], output_config: { effort: "low" } }] };
  const [a] = assessProbe(probe(id), run(q, id, turn(q, b, 400, error("messages[3].content cannot be empty"))), []);
  assert.equal(a.state, "rejected"); assert.match(a.actual, /messages\[3\]\.content.*空数组/); assert.match(a.requirement, /beta/);
});

test("encrypted Codex history is replay evidence; generic nonstandard thinking errors do not prove an object-only constraint", () => {
  const q = "openai_responses", id = "KR-codex-bugfix-last";
  const req = { ...res, input: [...res.input, { type: "reasoning", encrypted_content: privateText, summary: [] }] };
  const p = probe(id, { raw: { protocol: q, body: req }, expect: { ok: true } });
  const [a] = assessProbe(p, run(q, id, turn(q, req, 400, error('external API returned status 400: {"message":"Encrypted content is not supported."}'))), []);
  assert.equal(a.state, "rejected"); assert.match(a.actual, /明确.*encrypted_content/); assert.match(a.next, /当前端点.*旧抓包/); assert.match(a.impact, /未运行真实客户端/); assert.ok(!JSON.stringify(a).includes(privateText));
  const dialect = "K-PI2-format-string-thinking-none", req2 = { ...chat, thinking: "none" };
  const [generic] = assessProbe(probe(dialect), run("openai_chat", dialect, turn("openai_chat", req2, 400, error("invalid request format", "request_params_invalid"))), []);
  assert.match(generic.requirement, /第三方/); assert.match(generic.actual, /没有指出/); assert.doesNotMatch(generic.actual, /明确.*需为对象/);
  const [named] = assessProbe(probe(dialect), run("openai_chat", dialect, turn("openai_chat", req2, 400, error("thinking must be an object"))), []);
  assert.match(named.actual, /thinking 需为对象/);
});

test("search not selected and optional or repeated stream usage are independent claims", () => {
  const q = "openai_chat", id = "T1-web-search-stream";
  const t = turn(q, { ...chat, stream: true, web_search_options: {} }, 200, completion(privateText));
  t.ir.stream = { grammar: "", violations: [], warnings: [], events: 25, done_sentinel: true, usage_chunks: 24 };
  t.exchange.events = [...Array.from({ length: 24 }, () => ({ data: '{"choices":[{"delta":{}}],"usage":{"total_tokens":20}}', t: 0 })), { data: "[DONE]", t: 1 }];
  const r = run(q, id, t), p = probe(id, { expect: { ok: true, server_tool: true, web_citations: true } });
  const fs = [finding(r, "PARAM_IGNORED", "server-side tool was not executed although it was requested"), finding(r, "STREAM_GRAMMAR", "24 usage chunks (expected at most 1)")];
  const rows = assessProbe(p, r, fs);
  assert.equal(rows[0].state, "uncertain"); assert.match(rows[0].actual, /没有可定位的来源引用/); assert.equal(rows.find(x => x.feature.includes("用量"))?.state, "uncertain");
  t.exchange.request_body.stream_options = { include_usage: true };
  const u = assessProbe(p, r, fs).find(x => x.feature.includes("用量"))!; assert.equal(u.state, "difference"); assert.match(u.actual, /24 个/); assert.match(u.expected, /choices=\[\]/);
  const d2 = "D2-stream-include-usage";
  t.exchange.events = [{ data: '{"choices":[{"delta":{}}],"usage":null}', t: 1 }, { data: '{"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}', t: 2 }, { data: "[DONE]", t: 3 }];
  assert.equal(assessProbe(probe(d2), run(q, d2, t), [])[0].state, "verified");
  t.exchange.raw = t.exchange.events.map(ev => `data: ${ev.data}\n\n`).join("").trimEnd();
  assert.equal(reviewProbe(probe(d2), run(q, d2, t), []).verdict, "unverified", "EOF does not dispatch a pending [DONE] frame");
});

test("positive proof requires actual structure, not just 2xx or the absence of an old finding", () => {
  const q = "openai_chat", id = "E4-json-schema-output", p = probe(id, { expect: { ok: true, schema_valid: true } });
  const req = { ...chat, response_format: { type: "json_schema", json_schema: { name: "a", strict: true, schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false } } } };
  for (const [value, state] of [["{\"n\":1}", "verified"], ["{}", "difference"], ["plain text", "difference"]]) {
    assert.equal(assessProbe(p, run(q, id, turn(q, req, 200, completion(value))), [])[0].state, state);
  }
  assert.equal(assessProbe(undefined, run(q, "legacy", turn(q, chat, 200, {})), [])[0].state, "accepted");
  const rp = run(q, "AUTO-oai-chat-field-foo", turn(q, chat, 200, completion(privateText)));
  assert.equal(assessProbe(undefined, rp, [])[0].state, "accepted");
  const sparse = { protocol: q, probe_id: "legacy", status: 400 } as unknown as ProbeRun;
  const legacy = assessProbe(undefined, sparse, [])[0]; assert.equal(legacy.state, "uncertain"); assert.match(legacy.actual, /HTTP 400/);
  assert.equal(assessProbe(undefined, { ...rp, skipped: privateText }, [])[0].state, "untested");
  const empty = run(q, "ID-oai-err-bad-role", turn(q, { messages: [] }, 400, error("invalid")));
  assert.equal(assessProbe(probe(empty.probe_id), empty, [])[0].state, "expected");
});

test("negative cases and auxiliary endpoints do not run the positive generation validator; transient errors don't indict inputs", () => {
  const q = "anthropic_messages", id = "F2-malformed-request", p = probe(id, { oracle: ["should_fail"], expect: { ok: false, status: [400] } });
  for (const [status, state] of [[400, "expected"], [200, "difference"], [429, "uncertain"], [503, "uncertain"]] as const) {
    const [a] = assessProbe(p, run(q, id, turn(q, {}, status, status === 200 ? { type: "message", content: [{ type: "text", text: privateText }] } : error("bad"))), []);
    assert.equal(a.state, state); assert.ok(!JSON.stringify(a).includes(privateText));
  }
  const aux = probe("meta", { http: { path: "/v1/models" } });
  assert.equal(assessProbe(aux, run(q, aux.id, turn(q, {}, 400, error("bad"))), [])[0].state, "rejected");
  const count = probe("P11-count-tokens", { path: { anthropic_messages: "+/count_tokens" } });
  const counting = turn(q, chat, 400, error("bad")); counting.exchange.url += "/count_tokens";
  assert.equal(assessProbe(count, run(q, count.id, counting), [])[0].state, "rejected");
  const r = run(q, "LIM-images", turn(q, {}, 429, error("rate limited"))); r.limit = { bounded: "inconclusive", var: "n", trials: [{ n: 5, status: 429, verdict: "inconclusive" }] };
  assert.equal(assessProbe(probe(r.probe_id), r, [])[0].state, "uncertain");
});

test("causal claims require comparators or same-turn journals; heuristic accounting is not proof of an injected prompt", () => {
  const q = "openai_chat", id = "H1-hidden-prompt-overhead", p = probe(id, { expect: { input_tokens_max: 40 } });
  const r = run(q, id, turn(q, chat, 200, { ...completion(privateText), usage: { prompt_tokens: 90, completion_tokens: 1, total_tokens: 91 } }));
  const f = finding(r, "REQUEST_REWRITE", `hidden content suspected: ${privateText}`, { evidence: { input_tokens: 90, max: 40 } });
  const rows = assessProbe(p, r, [f]); const h = rows.find(a => a.feature.includes("阈值"))!;
  assert.match(h.actual, /90/); assert.match(h.expected, /40/); assert.match(h.impact, /不能证明注入/);
  const rw = finding(r, "REQUEST_REWRITE", `gateway injected a system prompt: ${privateText}`, { turn: 1 });
  assert.equal(assessProbe(p, r, [rw]).at(-1)?.state, "uncertain");
  r.mock = [{ turn: 1, run: "r", protocol: q, script: "t", path: "/v1/chat/completions", headers: {}, body: { ...chat, messages: [{ role: "system", content: privateText }, ...chat.messages] }, violations: [], issued: [], emitted: [], status: 200, t: 1 }];
  const j = assessProbe(p, r, [rw]).at(-1)!; assert.equal(j.state, "difference"); assert.match(j.basis, /模拟上游日志/); assert.ok(!JSON.stringify(j).includes(privateText));
  const denied = run(q, id, turn(q, chat, 400, error("invalid")));
  const ab = finding(denied, "REJECT_FLIP", "baseline accepted, target returned HTTP 400", { evidence_tier: "baseline_diff" });
  assert.ok(assessProbe(p, denied, [ab]).some(x => x.state === "difference" && /直连对照接受/.test(x.actual)));
});

test("intentional bad roles and missing native error fields are independent, including obsolete REJECT_FLIP", () => {
  const q = "openai_chat", p = probe("renamed-fingerprint", { capability: "identity.error_wording", expect: { ok: true } });
  const sent = { ...chat, messages: [{ role: "wizard", content: privateText }] };
  const r = run(q, p.id, turn(q, sent, 400, error("bad role"))), old = [finding(r, "REJECT_FLIP", "expected success, got HTTP 400", { severity: "S1" })];
  const review = reviewProbe(p, r, old);
  assert.equal(review.verdict, "expected"); assert.match(review.summary.expected, /wizard/);
  assert.ok(review.observations.some(a => a.feature === "错误响应结构" && a.actual.includes("error.param")));
  assert.deepEqual(effectiveFindings(p, r, old).map(f => f.label), ["TYPE_CHANGED"]);
  assert.equal(evaluate(p, r).some(f => f.label === "REJECT_FLIP"), false);
  const complete = run(q, p.id, turn(q, sent, 400, { error: { message: "invalid role", type: "invalid_request_error", code: null, param: "messages" } }));
  assert.deepEqual(effectiveFindings(p, complete, old), []);
  const route = run(q, p.id, turn(q, sent, 404, {}));
  assert.equal(reviewProbe(p, route, old).verdict, "access"); assert.deepEqual(effectiveFindings(p, route, old), []);
});

test("strict subset comes from the actual schema, not filenames or a reference verdict", () => {
  const id = "SM-minimum", p = probe(id, { classify: "schema", reference: { openai_chat: "enforced", anthropic_messages: "enforced" } });
  function request(q: Protocol, sub: Obj): Obj {
    const format = { type: "json_schema", name: "r", strict: true, schema: { type: "object", properties: { n: sub }, required: ["n"], additionalProperties: false } };
    return q === "anthropic_messages" ? { ...ant, output_config: { format } } : { ...chat, response_format: { type: "json_schema", json_schema: format } };
  }
  const min = { type: "integer", minimum: 10 }, allOf = { allOf: [{ type: "integer" }] };
  for (const [q, sub, status, verdict] of [["openai_chat", allOf, 400, "expected"], ["anthropic_messages", min, 400, "expected"], ["openai_chat", min, 400, "optional"], ["openai_chat", min, 200, "difference"], ["openai_chat", { type: "array", uniqueItems: true }, 200, "observation"]] as const) {
    const r = run(q, id, turn(q, request(q, sub), status, status === 200 ? completion('{"n":1}') : error("bad")));
    const a = reviewProbe(p, r, []);
    assert.equal(a.verdict, verdict); assert.ok(a.summary.source?.includes("structured-outputs"));
    assert.equal(effectiveFindings(p, r, []).some(f => f.label === "SEMANTIC_DEGRADED"), verdict === "difference");
  }
  const actual = { ...chat, messages: [{ role: "user", content: privateText }], response_format: { type: "json_schema", json_schema: { name: "r", strict: true, schema: { type: "object", properties: { n: min }, required: ["n"], additionalProperties: false } } } };
  const r = run("openai_chat", id, turn("openai_chat", actual, 200, completion('{"n":11}')));
  r.outcome = "violated"; assert.equal(reviewProbe(p, r, [finding(r, "SEMANTIC_DEGRADED", "output violates an obsolete schema")]).verdict, "pass");
});

test("opaque IDs pass A1, but a missing or colliding native return key is still an issue", () => {
  const q = "openai_chat", id = "A1-single-tool-roundtrip", p = probe(id, { followup: { tool_results: { weather: {} } }, expect: { ok: true, tool_calls_max: 0 } });
  const request = { ...chat, tools: [{ type: "function", function: { name: "weather", parameters: { type: "object", properties: {} } } }] };
  const long = "opaque".repeat(20), call = { type: "function", id: long, function: { name: "weather", arguments: "{}" } };
  const first = { choices: [{ message: { role: "assistant", tool_calls: [call] }, finish_reason: "tool_calls" }] };
  const after = { ...chat, messages: [...chat.messages, first.choices[0].message, { role: "tool", tool_call_id: long, content: "OK" }] };
  const r = run(q, id, turn(q, request, 200, first), turn(q, after, 200, completion("OK")));
  const old = [finding(r, "ID_SHAPE", "tool call id length 120 exceeds 64-char limit", { turn: 1 })];
  const a = reviewProbe(p, r, old); assert.equal(a.verdict, "pass"); assert.match(a.summary.actual, /2 轮.*回填/);
  assert.ok(a.observations.some(o => o.actual.includes("call_") && !o.issue)); assert.deepEqual(effectiveFindings(p, r, old), []);
  assert.equal(evaluate(p, r).some(f => f.label === "ID_SHAPE"), false);
  call.function.name = "not_declared";
  assert.equal(reviewProbe(p, r, []).verdict, "difference");
  assert.ok(effectiveFindings(p, r, []).some(f => f.message.includes("调用名与实发工具不匹配")));
  call.function.name = "weather";
  first.choices[0].message.tool_calls.push(call);
  assert.equal(reviewProbe(p, r, []).verdict, "difference"); assert.deepEqual(effectiveFindings(p, r, []).map(f => f.label), ["ID_SHAPE"]);
  first.choices[0].message.tool_calls.pop(); call.id = "";
  assert.deepEqual(effectiveFindings(p, r, []).map(f => f.label), ["MISSING"]);
});

test("only an actual missing-resource error can satisfy a missing-resource 404", () => {
  const q = "openai_responses", p = probe("missing-response", { oracle: ["should_fail"], expect: { ok: false } }), b = { ...res, previous_response_id: "resp_does_not_exist" };
  const route = run(q, p.id, turn(q, b, 404, {}));
  assert.equal(reviewProbe(p, route, []).verdict, "access");
  assert.deepEqual(effectiveFindings(p, route, evaluate(p, route)), []);
  const resource = run(q, p.id, turn(q, b, 404, { error: { code: "previous_response_not_found", message: "response not found" } }));
  const findings = evaluate(p, resource), review = reviewProbe(p, resource, findings);
  assert.equal(review.verdict, "expected");
  assert.deepEqual(findings.map(f => f.label), ["TYPE_CHANGED"]);
  assert.deepEqual(effectiveFindings(p, resource, findings).map(f => f.label), ["TYPE_CHANGED"]);
  const envelope = review.observations.find(a => a.feature === "错误响应结构");
  assert.match(envelope?.actual ?? "", /error\.type/); assert.match(envelope?.actual ?? "", /error\.param/);
  resource.turns[0] = turn(q, b, 404, { error: { code: "previous_response_not_found", message: "not found", type: "invalid_request_error", param: "previous_response_id" } });
  assert.equal(reviewProbe(p, resource, findings).verdict, "expected");
  assert.deepEqual(effectiveFindings(p, resource, findings), []);
});

test("alternative candidates have separate tool result keys, including IR-only records", () => {
  for (const q of ["openai_chat", "gemini_generate"] as const) {
    const id = "multi", p = probe(id, { expect: { candidates: 2 } });
    const native = (index: number, ids: string[]) => q === "openai_chat" ? { index, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: ids.map(id => ({ id, type: "function", function: { name: "f", arguments: "{}" } })) } } : { index, finishReason: "STOP", content: { role: "model", parts: ids.map(id => ({ functionCall: { id, name: "f", args: {} } })) } };
    for (const duplicate of [false, true]) for (const irOnly of [false, true]) {
      const key = q === "openai_chat" ? "choices" : "candidates", b = q === "openai_chat" ? chat : { contents: [{ role: "user", parts: [{ text: "hi" }] }] };
      const t = turn(q, b, 200, { [key]: [native(0, ["same"]), native(1, duplicate ? ["same", "same"] : ["same"])] });
      const r = run(q, id, t), saved = evaluate(p, r);
      if (irOnly) { t.exchange.json = undefined; t.ir.body = undefined; }
      const issues = effectiveFindings(p, r, saved).filter(f => f.label === "ID_SHAPE");
      assert.equal(issues.length, duplicate ? 1 : 0, `${q} duplicate=${duplicate} irOnly=${irOnly}`);
      if (duplicate) { assert.match(issues[0].message, /候选索引 1/); assert.equal(reviewProbe(p, r, saved).verdict, "difference"); }
    }
  }
});

test("imported pseudo-array lengths cannot leak into candidate counts", () => {
  const r = run("openai_chat", "legacy", turn("openai_chat", chat, 200, completion("OK")));
  r.turns[0].ir.candidates = { length: privateText } as unknown as NonNullable<Turn["ir"]["candidates"]>;
  r.samples = { length: privateText } as unknown as NonNullable<ProbeRun["samples"]>;
  const review = reviewProbe(undefined, r, [finding(r, "MISSING", "expected 2 candidates, got 1"), finding(r, "USAGE_ARITH", "cache stability")]);
  assert.ok(!JSON.stringify(review).includes(privateText));
});
