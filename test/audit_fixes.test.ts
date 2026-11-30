import assert from "node:assert/strict";
import { test } from "node:test";
import { diffReports } from "../src/diff.ts";
import { searchLimit } from "../src/limits.ts";
import { autoThinkingLength } from "../src/mock/scripts.ts";
import { validateRequest } from "../src/mock/validate.ts";
import { evaluate } from "../src/oracle.ts";
import { assessProbe, reviewProbe } from "../src/probe_assessment.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import type { ReportData } from "../src/report.ts";
import type { Probe, ProbeRun, ResponseIR } from "../src/types.ts";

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
