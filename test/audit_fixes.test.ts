import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attachToWire } from "../src/attachments.ts";
import { loadProbes } from "../src/config.ts";
import { diffReports } from "../src/diff.ts";
import { send } from "../src/executor.ts";
import { classifyEvidenceTier, confirmedFindings, evaluateFailGate, buildAgentReadiness, clusterFindings } from "../src/insights.ts";
import { buildCustomerReport } from "../src/customer_report.ts";
import { validate } from "../src/jsonschema.ts";
import { searchLimit } from "../src/limits.ts";
import { autoThinkingLength, registerScript, SCRIPTS } from "../src/mock/scripts.ts";
import { validateRequest } from "../src/mock/validate.ts";
import { evaluate, registerOracleCheck } from "../src/oracle.ts";
import { assessProbe, effectiveFindings, reviewProbe } from "../src/probe_assessment.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { writeReport, type ReportData } from "../src/report.ts";
import { collectFeatures, extractSignals, registerSignalExtractor } from "../src/signals.ts";
import { SseParser } from "../src/sse.ts";
import { checkModelSpoofing } from "../src/suite.ts";
import type { Finding, Probe, ProbeRun, ResponseIR } from "../src/types.ts";
import { requestIssues } from "../src/wire_contracts.ts";

test("validateRequest rejects invalid message roles on Chat, Anthropic, and Responses", () => {
  assert.ok(validateRequest("openai_chat", { model: "m", messages: [{ role: "wizard", content: "hi" }] }).some((v) => v.level === "error" && /role/.test(v.msg)));
  assert.ok(validateRequest("anthropic_messages", { model: "m", max_tokens: 16, messages: [{ role: "wizard", content: "hi" }] }).some((v) => v.level === "error" && /role/.test(v.msg)));
  assert.ok(validateRequest("openai_responses", { model: "m", input: [{ role: "wizard", content: "hi" }] }).some((v) => v.level === "error" && /role/.test(v.msg)));
  // Anthropic beta system message and Chat developer/tool roles stay valid
  assert.equal(validateRequest("anthropic_messages", { model: "m", max_tokens: 16, messages: [{ role: "system", content: [] }, { role: "user", content: "hi" }] }).length, 0);
});

test("autoThinkingLength maps uppercase Gemini thinkingLevel cleanly", () => {
  const mk = (effort: string) => autoThinkingLength({
    tools: [], raw_tool_types: [], parallel_single: false, has_tool_results: false,
    tool_result_count: 0, message_count: 1, last_user_text: "hi", cache_control: false,
    reasoning: { effort },
  });
  assert.ok(mk("HIGH") > mk("LOW"), `expected HIGH (${mk("HIGH")}) > LOW (${mk("LOW")})`);
  assert.equal(mk("NONE"), 0);
});

test("openai_responses nextTurn marks invalid JSON function_call arguments as arguments_valid=false", () => {
  const ir: ResponseIR = {
    protocol: "openai_responses", status: 200, ok: true, text: "",
    reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, metrics: {},
    body: { id: "resp_1", output: [{ type: "function_call", call_id: "c1", name: "t", arguments: "{broken" }] },
  };
  let seenValid: boolean | undefined;
  ADAPTERS.openai_responses.nextTurn({ model: "m", input: [] }, ir, (call) => {
    seenValid = call.arguments_valid;
    return { content: { ok: true } };
  });
  assert.equal(seenValid, false);
});

test("openai_chat parse handles legacy function_call when tool_calls is absent", () => {
  const ir = ADAPTERS.openai_chat.parse(200, {
    choices: [{ index: 0, finish_reason: "function_call", message: { role: "assistant", content: null, function_call: { name: "get_weather", arguments: "{\"city\":\"Paris\"}" } } }],
  });
  assert.equal(ir.tool_calls.length, 1);
  assert.equal(ir.tool_calls[0]!.name, "get_weather");
  assert.equal(ir.tool_calls[0]!.arguments_valid, true);
});

test("autoResampleRecovered requires majority recovery and never softens schema_valid failures", () => {
  const okIR = (text: string): ResponseIR => ({
    protocol: "openai_chat", status: 200, ok: true, text,
    reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: {},
  });
  const baseRun = (text: string, sampleTexts: string[]): ProbeRun => ({
    run_id: "r1", probe_id: "V2-system-canary", target: "gw", protocol: "openai_chat", model: "m",
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { model: "m", messages: [{ role: "user", content: "hi" }] }, status: 200, headers: {}, raw: "", latency_ms: 10, ttfb_ms: 5 },
      ir: okIR(text),
    }],
    sent_bodies: [{ model: "m", messages: [{ role: "user", content: "hi" }] }],
    samples: sampleTexts.map((t) => ({ ir: [okIR(t)], called: [] })),
    notes: ["auto_resampled_on_behavioral_miss"],
  });

  const canaryProbe: Probe = {
    id: "V2-system-canary", group: "V", title: "canary", protocols: ["openai_chat"], oracle: ["shape"], cost: "low",
    request: { messages: [{ role: "user", content: "hi" }] }, expect: { ok: true, text_matches: ["PINEAPPLE"] },
  };
  const rMinor = baseRun("WRONG", ["WRONG", "PINEAPPLE"]);
  // Without any recovery majority (1/2 resamples = 1/3 total), primary should NOT show auto_resampled softening.
  const minorAssess = assessProbe(canaryProbe, rMinor, evaluate(canaryProbe, rMinor))[0]!;
  assert.doesNotMatch(minorAssess.actual, /自动补采/);

  const rMaj = baseRun("WRONG", ["PINEAPPLE", "PINEAPPLE"]);
  const majAssess = assessProbe(canaryProbe, rMaj, evaluate(canaryProbe, rMaj))[0]!;
  assert.match(majAssess.actual, /自动补采/);
  assert.equal(majAssess.state, "uncertain");

  // Strict schema_valid failure must NEVER soften via autoResampleRecovered even if resamples pass
  const schemaProbe: Probe = {
    id: "E4-json-schema-output", group: "E", title: "schema", protocols: ["openai_chat"], oracle: ["shape"], cost: "low",
    request: { messages: [{ role: "user", content: "hi" }], response_format: { name: "r", strict: true, schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } } },
    expect: { ok: true, schema_valid: true },
  };
  const schemaRun = baseRun("not-json", ['{"ok":true}', '{"ok":true}']);
  schemaRun.probe_id = "E4-json-schema-output";
  schemaRun.turns[0]!.exchange.request_body.response_format = { type: "json_schema", json_schema: { name: "r", strict: true, schema: schemaProbe.request.response_format!.schema } };
  const schemaFs = evaluate(schemaProbe, schemaRun);
  const schemaAssess = assessProbe(schemaProbe, schemaRun, schemaFs)[0]!;
  assert.doesNotMatch(schemaAssess.actual, /自动补采/);
  assert.equal(reviewProbe(schemaProbe, schemaRun, schemaFs).verdict, "difference");
});

test("diffReports marks compatible->unverified as regressed and tracks added/removed probes", () => {
  const probe: Probe = { id: "M1", group: "M", title: "M1", protocols: ["openai_chat"], oracle: ["shape"], cost: "zero", request: { messages: [{ role: "user", content: "hi" }] }, expect: { ok: true } };
  const extraProbe: Probe = { ...probe, id: "NEW-FAIL" };
  const mkRun = (id: string, ok: boolean, status: number): ProbeRun => ({
    run_id: id, probe_id: id, target: "gw", protocol: "openai_chat", model: "m", sent_bodies: [], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { model: "m", messages: [{ role: "user", content: "hi" }] }, status, headers: {}, raw: "", latency_ms: 50, ttfb_ms: 10 },
      ir: { protocol: "openai_chat", status, ok, text: ok ? "OK" : "", error: ok ? undefined : { envelope: "openai", message: "rate limit" }, reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: ok ? "stop" : undefined, metrics: {} },
    }],
  });
  const before: ReportData = { started: "t1", finished: "t1", targets: ["gw"], probes: [probe], runs: [mkRun("M1", true, 200)], findings: [], fingerprints: {} };
  const after: ReportData = {
    started: "t2", finished: "t2", targets: ["gw"], probes: [probe, extraProbe],
    runs: [mkRun("M1", false, 429), mkRun("NEW-FAIL", false, 500)],
    findings: [], fingerprints: {},
  };
  const diff = diffReports(before, after);
  assert.equal(diff.routes[0]!.grade_before, "compatible");
  assert.equal(diff.routes[0]!.grade_after, "unverified");
  assert.equal(diff.routes[0]!.change, "regressed");
  assert.equal(diff.regressed_routes, 1);
  assert.deepEqual(diff.added_probes.map((p) => p.probe_id), ["NEW-FAIL"]);
});

test("searchLimit returns bounded=range instead of below_min when budget runs out above min", async () => {
  const res = await searchLimit(
    { min: 1, max: 1000, start: 512, growth: 2, max_trials: 3, retry_delay_ms: 0 },
    async () => ({ status: 400, ok: false, message: "too large" }),
  );
  assert.equal(res.bounded, "range");
});

test("autoResampleRecovered never softens when resamples violate allowed_tool_names or extra Expect fields, and gate fails", () => {
  const geminiToolProbe: Probe = {
    id: "B3-forced-named-tool", group: "B", title: "forced named", protocols: ["gemini_generate"], oracle: ["shape"], cost: "low",
    request: {
      messages: [{ role: "user", content: "get weather" }],
      tools: [
        { name: "get_weather", description: "w", parameters: { type: "object", properties: {} } },
        { name: "delete_all", description: "d", parameters: { type: "object", properties: {} } },
      ],
      tool_choice: { name: "get_weather" },
    },
    expect: { ok: true, tool_calls_min: 1, allowed_tool_names: ["get_weather"] },
  };
  const geminiBody = ADAPTERS.gemini_generate.render(geminiToolProbe.request, "gemini-2.5-pro");
  const toolIR = (names: string[]): ResponseIR => ({
    protocol: "gemini_generate", status: 200, ok: true, text: "",
    reasoning_present: false, reasoning_chars: 0,
    tool_calls: names.map((name, i) => ({ id: `c${i}`, name, arguments_raw: "{}", arguments_type: "object", arguments: {}, arguments_valid: true })),
    server_tools: [], citations: 0, finish: names.length ? "tool_call" : "stop", finish_raw: "STOP", metrics: {},
  });
  const gemRun: ProbeRun = {
    run_id: "r-gem", probe_id: geminiToolProbe.id, target: "gw", protocol: "gemini_generate", model: "gemini-2.5-pro",
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1beta/models/gemini-2.5-pro:generateContent", request_headers: {}, request_body: geminiBody, status: 200, headers: {}, raw: "", latency_ms: 10, ttfb_ms: 5 },
      ir: toolIR([]),
    }],
    sent_bodies: [geminiBody],
    samples: [
      { ir: [toolIR(["get_weather", "delete_all"])], called: ["get_weather", "delete_all"] },
      { ir: [toolIR(["get_weather", "delete_all"])], called: ["get_weather", "delete_all"] },
    ],
    notes: ["auto_resampled_on_behavioral_miss"],
  };
  const fs = evaluate(geminiToolProbe, gemRun);
  const assessments = assessProbe(geminiToolProbe, gemRun, fs);
  const eff = effectiveFindings(geminiToolProbe, gemRun, fs, assessments);
  const rev = reviewProbe(geminiToolProbe, gemRun, fs, assessments);
  assert.doesNotMatch(assessments[0]!.actual, /自动补采/);
  assert.equal(rev.verdict, "difference");
  assert.ok(eff.some((f) => f.label === "SEMANTIC_DEGRADED" && f.severity === "S2"));
  const report: ReportData = { started: "t", finished: "t", targets: ["gw"], probes: [geminiToolProbe], runs: [gemRun], findings: fs, fingerprints: {} };
  assert.equal(evaluateFailGate(report, "S3").failed, true);
  assert.equal(evaluateFailGate(report, "S4").failed, true);

  // Additional Expect checks (text_not_matches, text_max_chars, tool_calls_max, finish, reasoning_present) must also block softening
  const okIR = (over: Partial<ResponseIR>): ResponseIR => ({
    protocol: "openai_chat", status: 200, ok: true, text: "OK",
    reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: {}, ...over,
  });
  const checkBlocked = (expect: Probe["expect"], first: Partial<ResponseIR>, sample: Partial<ResponseIR>) => {
    const p: Probe = { id: "T1", group: "T", title: "T", protocols: ["openai_chat"], oracle: ["shape"], cost: "low", request: { messages: [{ role: "user", content: "hi" }] }, expect };
    const r: ProbeRun = {
      run_id: "r", probe_id: "T1", target: "gw", protocol: "openai_chat", model: "m",
      turns: [{ exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { model: "m", messages: [{ role: "user", content: "hi" }] }, status: 200, headers: {}, raw: "", latency_ms: 1, ttfb_ms: 1 }, ir: okIR(first) }],
      sent_bodies: [{ model: "m", messages: [{ role: "user", content: "hi" }] }],
      samples: [{ ir: [okIR(sample)], called: [] }, { ir: [okIR(sample)], called: [] }],
      notes: ["auto_resampled_on_behavioral_miss"],
    };
    const rows = assessProbe(p, r, evaluate(p, r));
    assert.doesNotMatch(rows[0]!.actual, /自动补采/);
  };
  checkBlocked({ ok: true, text_not_matches: ["FORBIDDEN"] }, { text: "FORBIDDEN" }, { text: "still FORBIDDEN" });
  checkBlocked({ ok: true, text_max_chars: 5 }, { text: "123456" }, { text: "1234567" });
  checkBlocked({ ok: true, tool_calls_max: 1 }, { tool_calls: [{ id: "1", name: "a", arguments_raw: "{}", arguments_type: "string", arguments: {}, arguments_valid: true }, { id: "2", name: "b", arguments_raw: "{}", arguments_type: "string", arguments: {}, arguments_valid: true }] }, { tool_calls: [{ id: "1", name: "a", arguments_raw: "{}", arguments_type: "string", arguments: {}, arguments_valid: true }, { id: "2", name: "b", arguments_raw: "{}", arguments_type: "string", arguments: {}, arguments_valid: true }] });
  checkBlocked({ ok: true, finish: ["stop"] }, { finish: "length", finish_raw: "length" }, { finish: "length", finish_raw: "length" });
  checkBlocked({ ok: true, reasoning_present: true }, { reasoning_present: false }, { reasoning_present: false });
});

test("journal_error surfaces INCONCLUSIVE/S4 finding, unverified verdict, and fails --fail-on S4", () => {
  const probe: Probe = {
    id: "M1", group: "M", title: "M1", protocols: ["openai_chat"], oracle: ["shape"], cost: "zero",
    request: { messages: [{ role: "user", content: "hi" }] }, expect: { ok: true }, mock_script: "text_only",
  };
  const run: ProbeRun = {
    run_id: "r1", probe_id: "M1", target: "gw", protocol: "openai_chat", model: "m",
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { model: "m", messages: [{ role: "user", content: "hi" }] }, status: 200, headers: {}, raw: "", latency_ms: 10, ttfb_ms: 5 },
      ir: { protocol: "openai_chat", status: 200, ok: true, text: "OK", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: {} },
    }],
    sent_bodies: [{ model: "m", messages: [{ role: "user", content: "hi" }] }],
    mock: [],
    journal_error: "HTTP 500",
    notes: ["journal_error:HTTP 500"],
  };
  const fs = evaluate(probe, run);
  assert.ok(fs.some((f) => f.label === "INCONCLUSIVE" && f.severity === "S4" && /journal unavailable/.test(f.message)));
  const assessments = assessProbe(probe, run, fs);
  const rev = reviewProbe(probe, run, fs, assessments);
  const eff = effectiveFindings(probe, run, fs, assessments);
  assert.equal(rev.verdict, "unverified");
  assert.equal(eff.length, 1);
  assert.equal(eff[0]!.label, "INCONCLUSIVE");
  assert.equal(eff[0]!.severity, "S4");
  const report: ReportData = { started: "t", finished: "t", targets: ["gw"], probes: [probe], runs: [run], findings: fs, fingerprints: {} };
  assert.equal(evaluateFailGate(report, "S4").failed, true);
  assert.equal(evaluateFailGate(report, "S3").failed, false);
});

test("executor send aborts cleanly when upstream response exceeds MAX_RESPONSE_BYTES", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "x".repeat(65_536) }, finish_reason: null }] })}\n\n`;
    for (let i = 0; i < 280; i++) res.write(chunk); // > 18 MiB
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  try {
    const ex = await send(
      { name: "t", base_url: `http://127.0.0.1:${port}`, api_key: "k", protocols: ["openai_chat"], models: { openai_chat: "m" } },
      ADAPTERS.openai_chat,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
    );
    assert.equal(ex.status, 0);
    assert.match(ex.error ?? "", /exceeded.*byte limit/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("openai_chat parseStream and nextTurn support legacy delta.function_call and role=function replay", () => {
  const ir = ADAPTERS.openai_chat.parseStream(200, [
    { data: JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", function_call: { name: "get_weather", arguments: "{\"city\":" } }, finish_reason: null }] }), t: 1 },
    { data: JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { function_call: { arguments: "\"Paris\"}" } }, finish_reason: "function_call" }] }), t: 2 },
    { data: "[DONE]", t: 3 },
  ]);
  assert.equal(ir.stream?.violations.length, 0);
  assert.equal(ir.tool_calls.length, 1);
  assert.equal(ir.tool_calls[0]!.name, "get_weather");
  assert.deepEqual(ir.tool_calls[0]!.arguments, { city: "Paris" });
  assert.equal(ir.tool_calls[0]!.arguments_valid, true);

  const next = ADAPTERS.openai_chat.nextTurn(
    { model: "m", messages: [{ role: "user", content: "weather?" }] },
    ir,
    () => ({ content: { temp: 20 } }),
  );
  const msgs = next.body.messages as any[];
  assert.equal(msgs[1]!.role, "assistant");
  assert.equal(msgs[1]!.function_call?.name, "get_weather");
  assert.equal(msgs[2]!.role, "function");
  assert.equal(msgs[2]!.name, "get_weather");
});

test("requestIssues validates invalid message roles for Responses and Gemini", () => {
  const respIssues = requestIssues("openai_responses", { model: "gpt-5", input: [{ role: "wizard", content: "hi" }] });
  const gemIssues = requestIssues("gemini_generate", { contents: [{ role: "wizard", parts: [{ text: "hi" }] }] });
  assert.ok(respIssues.some((s) => /role/.test(s)), `expected Responses role issue, got ${JSON.stringify(respIssues)}`);
  assert.ok(gemIssues.some((s) => /role/.test(s)), `expected Gemini role issue, got ${JSON.stringify(gemIssues)}`);
});

test("diffReports ranks observation distinctly from access and counts observation->expected in fixed_probes", () => {
  const obsProbe: Probe = {
    id: "N1", group: "N", title: "N1", protocols: ["openai_chat"], oracle: ["shape"], cost: "zero",
    request: { messages: [{ role: "user", content: "hi" }], temperature: 99 }, expect: { ok: true },
  };
  const mkRun = (status: number, ok: boolean): ProbeRun => ({
    run_id: "r1", probe_id: "N1", target: "gw", protocol: "openai_chat", model: "m", sent_bodies: [], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { model: "m", messages: [{ role: "user", content: "hi" }], temperature: 99 }, status, headers: {}, raw: "", latency_ms: 10, ttfb_ms: 5 },
      ir: { protocol: "openai_chat", status, ok, text: ok ? "OK" : "", error: ok ? undefined : { envelope: "openai", message: "bad temperature" }, reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, metrics: {} },
    }],
  });
  const before: ReportData = { started: "t1", finished: "t1", targets: ["gw"], probes: [obsProbe], runs: [mkRun(200, true)], findings: [], fingerprints: {} };
  const after: ReportData = { started: "t2", finished: "t2", targets: ["gw"], probes: [obsProbe], runs: [mkRun(400, false)], findings: [], fingerprints: {} };
  const diff = diffReports(before, after);
  assert.equal(diff.fixed_probes.length, 1);
  assert.equal(diff.fixed_probes[0]!.before_verdict, "observation");
  assert.equal(diff.fixed_probes[0]!.after_verdict, "expected");
});

test("attachments URL-only PDF, jsonschema fail-closed, and sse lone-CR parsing", () => {
  const chatBody: any = { model: "m", messages: [{ role: "user", content: "read" }] };
  attachToWire("openai_chat", chatBody, [{ kind: "document", media_type: "application/pdf", url: "https://example.com/a.pdf", name: "a.pdf" }]);
  assert.equal(chatBody.messages[0].content[1].file.file_url, "https://example.com/a.pdf");
  assert.equal(chatBody.messages[0].content[1].file.file_data, undefined);

  const respBody: any = { model: "m", input: [{ role: "user", content: "read" }] };
  attachToWire("openai_responses", respBody, [{ kind: "document", media_type: "application/pdf", url: "https://example.com/a.pdf" }]);
  assert.equal(respBody.input[0].content[1].file_url, "https://example.com/a.pdf");
  assert.equal(respBody.input[0].content[1].file_data, undefined);

  assert.ok(validate({}, "not-a-schema").length > 0);
  let deep: any = { type: "object" };
  let cur = deep;
  for (let i = 0; i < 45; i++) { cur.properties = { x: { type: "object" } }; cur = cur.properties.x; }
  let val: any = {};
  let vcur = val;
  for (let i = 0; i < 45; i++) { vcur.x = {}; vcur = vcur.x; }
  assert.ok(validate(val, deep).some((e) => /depth exceeded/.test(e)));

  const sse = new SseParser(0);
  const evs = [...sse.push("data: hello\r\rdata: world\r"), ...sse.end()];
  assert.deepEqual(evs.map((e) => e.data), ["hello", "world"]);
});

test("checkModelSpoofing and attribution mismatch survive effectiveFindings and trigger --fail-on S2", () => {
  const probeBase: Probe = { id: "ID-tok-anchor-base", group: "ID", title: "base", protocols: ["openai_chat"], oracle: ["shape"], cost: "low", request: { messages: [{ role: "user", content: "hi" }] }, expect: { ok: true } };
  const probeDigits: Probe = { id: "ID-tok-anchor-digits", group: "ID", title: "digits", protocols: ["openai_chat"], oracle: ["shape"], cost: "low", request: { messages: [{ role: "user", content: "123456" }] }, expect: { ok: true } };
  const mkRun = (id: string, sigId: string, val: number): ProbeRun => ({
    run_id: id, probe_id: id, target: "gw", protocol: "openai_chat", model: "gpt-4o", sent_bodies: [{}], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }, status: 200, headers: {}, raw: "", latency_ms: 5, ttfb_ms: 2 },
      ir: { protocol: "openai_chat", status: 200, ok: true, text: "OK", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: { input: val, output: 2 } },
    }],
    signals: [{ id: sigId, value: val, probe_id: id, protocol: "openai_chat" }],
  });
  const runs = [mkRun("ID-tok-anchor-base", "anchor.tok.base", 10), mkRun("ID-tok-anchor-digits", "anchor.tok.digits", 46)];
  const findings = checkModelSpoofing("gw", "openai", collectFeatures(runs), runs, {
    ranked: [], by_model_family: [], claim_issues: ["claims openai, looks like deepseek"], confidence: "high", notes: [],
  });
  assert.ok(findings.some((f) => f.code === "MODEL_SPOOF_TOKENIZER"));
  assert.ok(findings.some((f) => f.code === "ATTRIBUTION_MISMATCH"));

  const report: ReportData = { started: "t", finished: "t", targets: ["gw"], probes: [probeBase, probeDigits], runs, findings, fingerprints: {} };
  const confirmed = [...confirmedFindings(report)];
  assert.ok(confirmed.some((f) => f.severity === "S2" && /分词器|换芯/.test(f.message)));
  assert.ok(confirmed.some((f) => f.severity === "S2" && /归属/.test(f.message)));
  assert.equal(evaluateFailGate(report, "S2").failed, true);
});

test("TOOL_FINISH_MISMATCH, REASONING_TOKENS_ZERO, and Anthropic delta-vs-block mismatch produce effective S2/S3 findings", () => {
  const probe: Probe = { id: "A1", group: "A", title: "A1", protocols: ["openai_chat", "anthropic_messages"], oracle: ["shape"], cost: "low", request: { messages: [{ role: "user", content: "w" }] }, expect: { ok: true } };
  const toolFinishRun: ProbeRun = {
    run_id: "r1", probe_id: "A1", target: "gw", protocol: "openai_chat", model: "m", sent_bodies: [{}], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { model: "m", messages: [{ role: "user", content: "w" }] }, status: 200, headers: {}, raw: "", latency_ms: 5, ttfb_ms: 2 },
      ir: {
        protocol: "openai_chat", status: 200, ok: true, text: "", reasoning_present: true, reasoning_chars: 120,
        tool_calls: [{ id: "call_1", name: "get_weather", arguments_raw: "{}", arguments_type: "string", arguments: {}, arguments_valid: true }],
        server_tools: [], citations: 0, finish: "stop", finish_raw: "stop",
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, completion_tokens_details: { reasoning_tokens: 0 } },
        metrics: { input: 10, output: 20, reasoning: 0 },
      },
    }],
  };
  const fs = evaluate(probe, toolFinishRun);
  assert.ok(fs.some((f) => f.code === "TOOL_FINISH_MISMATCH" && f.severity === "S2"));
  assert.ok(fs.some((f) => f.code === "REASONING_TOKENS_ZERO" && f.severity === "S3"));
  const eff = effectiveFindings(probe, toolFinishRun, fs);
  assert.ok(eff.some((f) => f.severity === "S2" && /finish_reason|结束原因/.test(f.message)));
  assert.ok(eff.some((f) => f.severity === "S3" && /reasoning_tokens=0/.test(f.message)));

  const badAnthStream = ADAPTERS.anthropic_messages.parseStream(200, [
    { event: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }), t: 1 },
    { event: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }), t: 2 },
    { event: "content_block_delta", data: JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "" } }), t: 3 },
    { event: "content_block_stop", data: JSON.stringify({ type: "content_block_stop", index: 0 }), t: 4 },
    { event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }), t: 5 },
    { event: "message_stop", data: JSON.stringify({ type: "message_stop" }), t: 6 },
  ]);
  assert.ok(badAnthStream.stream?.violations.some((v) => /incompatible delta "input_json_delta"/.test(v)));
});

test("AbortSignal cancels slow executor and searchLimit calls immediately", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    setTimeout(() => res.end('{"choices":[]}'), 5000).unref();
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  try {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 50);
    const t0 = performance.now();
    const ex = await send(
      { name: "t", base_url: `http://127.0.0.1:${port}`, api_key: "k", protocols: ["openai_chat"], models: { openai_chat: "m" } },
      ADAPTERS.openai_chat,
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      { signal: ctrl.signal },
    );
    assert.equal(ex.status, 0);
    assert.ok(performance.now() - t0 < 1000);

    const lCtrl = new AbortController();
    lCtrl.abort();
    const lRes = await searchLimit({ min: 1, max: 100, retry_delay_ms: 5000 }, async () => ({ status: 429, ok: false }), lCtrl.signal);
    assert.equal(lRes.bounded, "inconclusive");
    assert.equal(lRes.trials.length, 0);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("writeReport generates meta.json index and PluginApi hooks (script, signal, oracle) execute", () => {
  const outDir = mkdtempSync(join(tmpdir(), "gwprobe-meta-"));
  try {
    const data: ReportData = { started: "2026-01-01T00:00:00Z", finished: "2026-01-01T00:00:05Z", targets: ["gw"], probes: [], runs: [], findings: [], fingerprints: {} };
    writeReport(outDir, data);
    const meta = JSON.parse(readFileSync(join(outDir, "meta.json"), "utf8"));
    assert.equal(meta.runs, 0);
    assert.deepEqual(meta.targets, ["gw"]);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }

  registerScript("audit_custom_script", () => ({ text: "custom script ok" }));
  assert.equal(SCRIPTS.audit_custom_script!({ summary: { tools: [], raw_tool_types: [], parallel_single: false, has_tool_results: false, tool_result_count: 0, message_count: 1, last_user_text: "", cache_control: false }, protocol: "openai_chat", body: {}, turn: 1 }).text, "custom script ok");

  registerSignalExtractor("audit_sig", (p, r) => (p.id === "PLUG-TEST" ? [{ id: "plug.custom", value: "yes", probe_id: p.id, protocol: r.protocol }] : []));
  registerOracleCheck("audit_oracle", (p, r) => (p.id === "PLUG-TEST" ? [{ probe_id: p.id, target: r.target, protocol: r.protocol, label: "EXTRA", severity: "S4", message: "plugin check fired" }] : []));
  const plugProbe: Probe = { id: "PLUG-TEST", group: "P", title: "plug", protocols: ["openai_chat"], oracle: ["shape"], cost: "zero", request: { messages: [{ role: "user", content: "hi" }] } };
  const plugRun: ProbeRun = { run_id: "r1", probe_id: "PLUG-TEST", target: "gw", protocol: "openai_chat", model: "m", turns: [], sent_bodies: [], notes: [] };
  assert.ok(extractSignals(plugProbe, plugRun).some((s) => s.id === "plug.custom" && s.value === "yes"));
  assert.ok(evaluate(plugProbe, plugRun).some((f) => f.message === "plugin check fired"));
});

test("structured Finding.code drives assessment and evidence tier regardless of message wording, while legacy findings fall back", () => {
  const q = "openai_chat" as const;
  const req = { model: "m", messages: [{ role: "user", content: "hi" }] };
  const baseIr: ResponseIR = {
    protocol: q, status: 200, ok: true, text: "OK", reasoning_present: false, reasoning_chars: 0,
    tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop",
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 10 },
    metrics: { input: 3, output: 2 },
  };
  const run: ProbeRun = {
    run_id: "r1", probe_id: "P-code", target: "gw", protocol: q, model: "m",
    sent_bodies: [req], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: req, status: 400, headers: {}, raw: "", json: { error: { type: "invalid_request_error", message: "bad", code: null, param: null } }, latency_ms: 1, ttfb_ms: 1 },
      ir: { ...baseIr, status: 400, ok: false, error: { envelope: "openai", type: "invalid_request_error", message: "bad" } },
    }],
  };
  const probe: Probe = { id: "P-code", group: "G", title: "code", protocols: [q], oracle: ["shape", "baseline_diff"], cost: "low", request: { messages: [{ role: "user", content: "hi" }] }, expect: { ok: true } };

  // 1) BASELINE_REJECT_FLIP with unrelated message still produces baseline_diff observation & effective finding
  const rejectFlip: Finding = {
    probe_id: "P-code", target: "gw", protocol: q, label: "REJECT_FLIP", severity: "S2",
    code: "BASELINE_REJECT_FLIP", evidence_tier: "baseline_diff", message: "unrelated rewritten prose", turn: 1,
    evidence: { same_input: true, same_model: true, baseline_status: 200, target_status: 400 },
  };
  const a1 = assessProbe(probe, run, [rejectFlip]);
  assert.ok(a1.some((x) => x.state === "difference" && /直连对照接受/.test(x.actual)));
  assert.equal(effectiveFindings(probe, run, [rejectFlip]).some((f) => f.label === "REJECT_FLIP" && f.evidence_tier === "baseline_diff"), true);

  // 2) MOCK_SYSTEM_INJECTED vs MOCK_RESPONSE_ARGS_RESERIALIZED with unrelated message
  const okRun: ProbeRun = {
    ...run,
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: req, status: 200, headers: {}, raw: "", json: { object: "chat.completion", id: "1", model: "m", created: 0, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "OK" } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 10 } }, latency_ms: 1, ttfb_ms: 1 },
      ir: baseIr,
    }],
    mock: [{ run: "r1", script: "t", protocol: q, path: "/v1/chat/completions", turn: 1, headers: {}, body: req, violations: [], issued: [], emitted: [], status: 200, t: 1 }],
  };
  const mockInjected: Finding = { probe_id: "P-code", target: "gw", protocol: q, label: "REQUEST_REWRITE", severity: "S2", code: "MOCK_SYSTEM_INJECTED", message: "unrelated", turn: 1 };
  const mockReserialized: Finding = { probe_id: "P-code", target: "gw", protocol: q, label: "RESPONSE_REWRITE", severity: "S4", code: "MOCK_RESPONSE_ARGS_RESERIALIZED", message: "unrelated", turn: 1 };
  const aMock = assessProbe(probe, okRun, [mockInjected, mockReserialized]);
  assert.ok(aMock.some((x) => x.feature === "模拟上游：系统指令" && x.actual.includes("多了系统指令") && x.issue?.label === "REQUEST_REWRITE"));
  assert.ok(aMock.some((x) => x.feature === "模拟上游：工具定义或调用" && x.actual.includes("序列化字节不同") && !x.issue));

  // 3) TWIN_OK_MISMATCH, USAGE_ARITH_ERROR, BODY_FIELD_MISSING, COMPARE_NO_EFFECT with unrelated messages
  const twinRun: ProbeRun = {
    ...okRun,
    twin: { ...okRun.turns[0]!, ir: { ...baseIr, status: 500, ok: false, stream: { grammar: "", violations: [], warnings: [], events: 0, done_sentinel: false, usage_chunks: 0 } } },
  };
  const twinFinding: Finding = { probe_id: "P-code", target: "gw", protocol: q, label: "SEMANTIC_DEGRADED", severity: "S2", code: "TWIN_OK_MISMATCH", message: "unrelated", turn: 1 };
  const arithFinding: Finding = { probe_id: "P-code", target: "gw", protocol: q, label: "USAGE_ARITH", severity: "S3", code: "USAGE_ARITH_ERROR", message: "unrelated", turn: 1 };
  const bodyMissing: Finding = { probe_id: "P-code", target: "gw", protocol: q, label: "MISSING", severity: "S3", code: "BODY_FIELD_MISSING", message: "unrelated", turn: 1, evidence: { path: "choices.0.logprobs" } };
  const compareNoEff: Finding = { probe_id: "P-code", target: "gw", protocol: q, label: "PARAM_IGNORED", severity: "S3", code: "COMPARE_NO_EFFECT", message: "unrelated", turn: 1, evidence: { ratio: 1.05, samples: 4, min_ratio: 1.25 } };

  const aOther = assessProbe(probe, twinRun, [twinFinding, arithFinding, bodyMissing, compareNoEff]);
  assert.ok(aOther.some((x) => x.feature === "流式与非流式对照" && x.issue?.twin === true));
  assert.ok(aOther.some((x) => x.feature === "token 用量核算" && x.issue?.label === "USAGE_ARITH"));
  assert.ok(aOther.some((x) => x.actual.includes("choices[0].logprobs")));
  assert.ok(aOther.some((x) => x.feature.includes("设置对照") && x.actual.includes("均值比为 1.05")));

  // classifyEvidenceTier uses Finding.code before message heuristics
  assert.equal(classifyEvidenceTier({ probe_id: "P", target: "t", protocol: q, label: "MISSING", severity: "S3", code: "BASELINE_MISSING_FIELDS", message: "unrelated" }), "baseline_diff");
  assert.equal(classifyEvidenceTier({ probe_id: "P", target: "t", protocol: q, label: "USAGE_ARITH", severity: "S3", code: "USAGE_ARITH_ERROR", message: "unrelated" }), "deterministic");

  // Legacy findings without code still fall back cleanly
  assert.equal(classifyEvidenceTier({ probe_id: "P", target: "t", protocol: q, label: "REJECT_FLIP", severity: "S2", message: "baseline accepted, target returned HTTP 400" }), "baseline_diff");
  assert.equal(classifyEvidenceTier({ probe_id: "P", target: "t", protocol: q, label: "USAGE_ARITH", severity: "S3", message: "total_tokens 10 ≠ prompt 3 + completion 2" }), "deterministic");
});

test("openai_chat multi-usage stream chunks route through evaluate -> usageAssessment consistently", () => {
  const probe: Probe = {
    id: "D4-stream-thinking-parallel-tools", group: "D", title: "stream usage", protocols: ["openai_chat"],
    oracle: ["shape"], cost: "low",
    request: { messages: [{ role: "user", content: "hi" }], stream: true, include_usage: true },
    expect: { ok: true },
  };
  const events = [
    { data: JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }), t: 10 },
    { data: JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "!" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }), t: 20 },
    { data: "[DONE]", t: 30 },
  ];
  const ir: ResponseIR = {
    protocol: "openai_chat", status: 200, ok: true, text: "hi!",
    reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0,
    finish: "stop", finish_raw: "stop",
    metrics: { input: 10, output: 2 },
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    stream: {
      grammar: "chunk×2→DONE",
      violations: ["2 usage chunks (expected at most 1)"],
      warnings: ["usage arrived on a chunk with non-empty choices"],
      events: 3, done_sentinel: true, usage_chunks: 2,
    },
  };
  const run: ProbeRun = {
    run_id: "r-stream-usage", probe_id: probe.id, target: "gw", protocol: "openai_chat", model: "m",
    sent_bodies: [{ model: "m", messages: [{ role: "user", content: "hi" }], stream: true, stream_options: { include_usage: true } }],
    notes: [],
    turns: [{
      exchange: {
        method: "POST", url: "http://gw/v1/chat/completions", request_headers: {},
        request_body: { model: "m", messages: [{ role: "user", content: "hi" }], stream: true, stream_options: { include_usage: true } },
        status: 200, headers: { "content-type": "text/event-stream" }, raw: "", events, latency_ms: 30, ttfb_ms: 10,
      },
      ir,
    }],
  };

  const fs = evaluate(probe, run);
  assert.ok(fs.some((f) => f.code === "STREAM_USAGE_VIOLATION"));
  assert.ok(fs.some((f) => f.code === "STREAM_USAGE_WARNING"));
  assert.equal(classifyEvidenceTier(fs.find((f) => f.code === "STREAM_USAGE_VIOLATION")!), "deterministic");

  const assessments = assessProbe(probe, run, fs);
  const usageRow = assessments.find((a) => a.feature === "流末尾的 token 用量");
  assert.ok(usageRow, "expected usageAssessment row for multi-usage stream chunks");
  assert.equal(usageRow.state, "difference");
  assert.equal(usageRow.issue?.severity, "S2");
  assert.equal(reviewProbe(probe, run, fs, assessments).verdict, "difference");

  // Must match legacy findings (without .code)
  const legacyFs = fs.map(({ code: _code, ...rest }) => rest);
  const legacyAssessments = assessProbe(probe, run, legacyFs);
  assert.deepEqual(assessments, legacyAssessments);
});

test("all K_real probes carry structured capture provenance metadata", () => {
  const kReal = loadProbes("probes").filter((p) => p.id.startsWith("KR-"));
  assert.equal(kReal.length, 12);
  for (const p of kReal) {
    assert.ok(p.capture, `${p.id} missing capture metadata`);
    assert.ok(["codex", "opencode", "pi"].includes(p.capture.client), `${p.id} unexpected client: ${p.capture.client}`);
    assert.match(p.capture.client_version ?? "", /^\d+\.\d+\.\d+$/, `${p.id} invalid client_version`);
    assert.match(p.capture.captured_at ?? "", /^\d{4}-\d{2}-\d{2}$/, `${p.id} invalid captured_at`);
    assert.ok(p.capture.source_model, `${p.id} missing source_model`);
    assert.ok(["bugfix", "config-port"].includes(p.capture.scenario ?? ""), `${p.id} unexpected scenario`);
    assert.ok(["first", "last"].includes(p.capture.position ?? ""), `${p.id} unexpected position`);
  }
});

test("P2 finish=length, G5b text-only agent, and D3 multi-usage stream pass; readiness, clusters, and core fail-gate stay separated", () => {
  const q = "openai_chat" as const;
  const req = { model: "m", messages: [{ role: "user", content: "hi" }] };

  // 1) P2-max-tokens-effect with finish=length and empty text passes
  const p2: Probe = {
    id: "P2-max-tokens-effect", group: "P", title: "max tokens", protocols: [q], oracle: ["shape"], cost: "low",
    request: { messages: [{ role: "user", content: "long" }], max_tokens: 16 },
    expect: { ok: true, finish: ["length"], text_max_chars: 200 },
  };
  const p2Run: ProbeRun = {
    run_id: "p2", probe_id: p2.id, target: "gw", protocol: q, model: "m",
    sent_bodies: [{ ...req, max_tokens: 16 }], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { ...req, max_tokens: 16 }, status: 200, headers: {}, raw: "", latency_ms: 5, ttfb_ms: 2 },
      ir: { protocol: q, status: 200, ok: true, text: "", reasoning_present: true, reasoning_chars: 64, tool_calls: [], server_tools: [], citations: 0, finish: "length", finish_raw: "length", metrics: {} },
    }],
  };
  const p2Fs = evaluate(p2, p2Run);
  assert.equal(reviewProbe(p2, p2Run, p2Fs).verdict, "pass");

  // 2) G5b-tool-removal text-only multi-turn agent passes without tool calls
  const g5b: Probe = {
    id: "G5b-tool-removal", group: "G", title: "tool removal", protocols: [q], oracle: ["shape"], cost: "low",
    request: { messages: [{ role: "user", content: "Ready" }], tools: [{ name: "a", parameters: { type: "object", properties: {} } }] },
    agent: { max_turns: 4, then: [{ user: "Done", tools: [{ name: "b", parameters: { type: "object", properties: {} } }] }] },
    expect: { ok: true },
  };
  const g5bRun: ProbeRun = {
    run_id: "g5b", probe_id: g5b.id, target: "gw", protocol: q, model: "m",
    sent_bodies: [req, req], notes: [],
    turns: [
      { exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: req, status: 200, headers: {}, raw: "", latency_ms: 5, ttfb_ms: 2 }, ir: { protocol: q, status: 200, ok: true, text: "Ready", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: {} } },
      { exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: req, status: 200, headers: {}, raw: "", latency_ms: 5, ttfb_ms: 2 }, ir: { protocol: q, status: 200, ok: true, text: "Done", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: {} } },
    ],
  };
  const g5bFs = evaluate(g5b, g5bRun);
  assert.equal(reviewProbe(g5b, g5bRun, g5bFs).verdict, "pass");

  // 3) D3-stream-pacing with multi-usage chunk violation passes stream check (without hiding usage observation)
  const d3: Probe = {
    id: "D3-stream-pacing", group: "D", title: "stream pacing", protocols: [q], oracle: ["shape"], cost: "low",
    request: { messages: [{ role: "user", content: "explain" }], stream: true },
    expect: { ok: true, stream_valid: true },
  };
  const d3Run: ProbeRun = {
    run_id: "d3", probe_id: d3.id, target: "gw", protocol: q, model: "m",
    sent_bodies: [{ ...req, stream: true }], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { ...req, stream: true }, status: 200, headers: { "content-type": "text/event-stream" }, raw: "", events: [{ data: "{}", t: 10 }, { data: "[DONE]", t: 20 }], latency_ms: 20, ttfb_ms: 10 },
      ir: { protocol: q, status: 200, ok: true, text: "Hello", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: {}, stream: { grammar: "chunk->DONE", violations: ["4 usage chunks (expected at most 1)"], warnings: ["usage arrived on a chunk with non-empty choices"], events: 2, done_sentinel: true, usage_chunks: 4 } },
    }],
  };
  const d3Fs = evaluate(d3, d3Run);
  assert.equal(reviewProbe(d3, d3Run, d3Fs).verdict, "pass");

  // 4) buildAgentReadiness counts generated_replays even when verdict is difference, and ignores variant-only diffs on core-passing agents
  const g9: Probe = {
    id: "G9-replay-cursor", group: "G", title: "cursor", protocols: [q], oracle: ["shape"], cost: "low",
    request: { messages: [{ role: "user", content: "hi" }], stream: true, include_usage: true },
    expect: { ok: true, text_matches: ["ok"] },
  };
  const g9Run: ProbeRun = {
    run_id: "g9", probe_id: g9.id, target: "gw", protocol: q, model: "m",
    sent_bodies: [{ ...req, stream: true, stream_options: { include_usage: true } }], notes: [],
    turns: [{
      exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { ...req, stream: true, stream_options: { include_usage: true } }, status: 200, headers: { "content-type": "text/event-stream" }, raw: "", events: [{ data: JSON.stringify({ choices: [{ index: 0, delta: { content: "o" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), t: 10 }, { data: JSON.stringify({ choices: [{ index: 0, delta: { content: "k" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }), t: 15 }, { data: "[DONE]", t: 20 }], latency_ms: 20, ttfb_ms: 10 },
      ir: { protocol: q, status: 200, ok: true, text: "ok", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: { input: 1, output: 2 }, stream: { grammar: "chunk×2→DONE", violations: ["2 usage chunks (expected at most 1)"], warnings: ["usage arrived on a chunk with non-empty choices"], events: 3, done_sentinel: true, usage_chunks: 2 } },
    }],
  };
  const g9Fs = evaluate(g9, g9Run);

  // 5) Error-envelope S3 clusters separate core (F2) vs edge (E1) and use "错误响应结构" as feature; fail gate respects core:S2 & skips edge ACCEPT_FLIP
  const f2: Probe = { id: "F2-malformed-request", group: "F", title: "malformed", protocols: [q], oracle: ["should_fail"], cost: "zero", request: { messages: [] }, expect: { ok: false, status: [400] } };
  const e1: Probe = { id: "E1-strict-root-anyof", group: "E", title: "e1", protocols: [q], oracle: ["should_fail"], cost: "zero", request: { messages: [] }, expect: { ok: false, status: [400, 422] } };
  const badErr = { error: { message: "bad" } };
  const f2Run: ProbeRun = {
    run_id: "f2", probe_id: f2.id, target: "gw", protocol: q, model: "m", sent_bodies: [{}], notes: [],
    turns: [{ exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: {}, status: 400, headers: {}, json: badErr, raw: "", latency_ms: 2, ttfb_ms: 1 }, ir: ADAPTERS[q].parse(400, badErr) }],
  };
  const e1ErrRun: ProbeRun = { ...f2Run, run_id: "e1-err", probe_id: e1.id };
  const e1AcceptProbe: Probe = { id: "E1b-strict-missing-required", group: "E", title: "e1b", protocols: [q], oracle: ["should_fail"], cost: "zero", request: { messages: [] }, expect: { ok: false, status: [400, 422] } };
  const e1AcceptRun: ProbeRun = {
    run_id: "e1b", probe_id: e1AcceptProbe.id, target: "gw", protocol: q, model: "m", sent_bodies: [req], notes: [],
    turns: [{ exchange: { method: "POST", url: "http://gw/v1/chat/completions", request_headers: {}, request_body: { ...req, response_format: { type: "json_schema", json_schema: { name: "x", strict: true, schema: { type: "object", properties: { a: { type: "string" } } } } } }, status: 200, headers: {}, raw: "", latency_ms: 2, ttfb_ms: 1 }, ir: { protocol: q, status: 200, ok: true, text: "{}", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, finish: "stop", finish_raw: "stop", metrics: {} } }],
  };

  const f2Fs = evaluate(f2, f2Run);
  const e1ErrFs = evaluate(e1, e1ErrRun);
  const e1AcceptFs = evaluate(e1AcceptProbe, e1AcceptRun);

  const report: ReportData = {
    started: "t", finished: "t", targets: ["gw"],
    probes: [p2, d3, g9, f2, e1, e1AcceptProbe],
    runs: [p2Run, d3Run, g9Run, f2Run, e1ErrRun, e1AcceptRun],
    findings: [...p2Fs, ...d3Fs, ...g9Fs, ...f2Fs, ...e1ErrFs, ...e1AcceptFs],
    fingerprints: {},
  };

  const cursor = buildAgentReadiness(report).find((a) => a.agent === "Cursor / Cline")!;
  assert.equal(cursor.status, "degraded");
  assert.equal(cursor.generated_replays, 1);

  const clusters = clusterFindings(report);
  const envClusters = clusters.filter((c) => c.label === "TYPE_CHANGED" && c.severity === "S3");
  assert.equal(envClusters.length, 2, "core F2 and edge E1 error-envelope findings must be in separate clusters");
  assert.deepEqual(envClusters.map((c) => c.layer), ["core", "edge"]);
  const cust = buildCustomerReport(report);
  assert.ok(cust.clusters?.filter((c) => c.severity === "S3" && c.label === "类型不同").every((c) => c.feature === "错误响应结构"));

  // bare S2 ignores edge ACCEPT_FLIP (e1b) while still failing on core S2 (g9 stream usage); core:S2 also passes when only edge S2 exists
  const edgeOnlyReport: ReportData = {
    started: "t", finished: "t", targets: ["gw"],
    probes: [p2, e1AcceptProbe],
    runs: [p2Run, e1AcceptRun],
    findings: [...p2Fs, ...e1AcceptFs],
    fingerprints: {},
  };
  assert.equal(evaluateFailGate(edgeOnlyReport, "S2").failed, false);
  assert.equal(evaluateFailGate(edgeOnlyReport, "core:S2").failed, false);
  assert.equal(evaluateFailGate(report, "core:S2").failed, true);
});
