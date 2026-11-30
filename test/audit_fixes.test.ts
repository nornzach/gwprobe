import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attachToWire } from "../src/attachments.ts";
import { diffReports } from "../src/diff.ts";
import { send } from "../src/executor.ts";
import { confirmedFindings, evaluateFailGate } from "../src/insights.ts";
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
import type { Probe, ProbeRun, ResponseIR } from "../src/types.ts";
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
