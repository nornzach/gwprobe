import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { webCitations } from "../src/citations.ts";
import { loadProbes, readTargetsRaw, setEnvVar, writeTargetsRaw } from "../src/config.ts";
import { estimateProbeTokens } from "../src/cost.ts";
import { customerAnalytics } from "../src/customer_charts.ts";
import { buildCustomerReport } from "../src/customer_report.ts";
import { diffReports } from "../src/diff.ts";
import { send, toIR } from "../src/executor.ts";
import { agentProbeOwner, buildAgentReadiness } from "../src/insights.ts";
import { validate } from "../src/jsonschema.ts";
import { searchLimit } from "../src/limits.ts";
import { evaluate } from "../src/oracle.ts";
import { discoverPacks } from "../src/packs.ts";
import { findPreset } from "../src/presets.ts";
import { effectiveFindings, reviewProbe } from "../src/probe_assessment.ts";
import { inputRule, probeLayer } from "../src/probe_policy.ts";
import { attribute, type Profile } from "../src/profiles.ts";
import { makeToolCall, usageMetrics } from "../src/protocols/common.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { collectFeatures } from "../src/signals.ts";
import { parseSse } from "../src/sse.ts";
import { toolReplies } from "../src/tool_replies.ts";
import type { Obj, Probe, ProbeRun, Protocol, ResponseIR } from "../src/types.ts";
import { startUi } from "../src/ui/server.ts";
import { INVALID_KEY, splitParts } from "../src/util.ts";
import { describeWire, errorIssues } from "../src/wire_contracts.ts";

const frames = (...values: (Obj | string)[]) => parseSse(values.map((v) => `data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`).join(""));

function makeRun(overrides: Partial<ProbeRun> & { ir?: Partial<ResponseIR>; status?: number; requestBody?: Obj; headers?: Record<string, string>; url?: string } = {}): ProbeRun {
  const protocol: Protocol = overrides.protocol ?? "openai_chat";
  const status = overrides.status ?? overrides.ir?.status ?? 200;
  const ir: ResponseIR = {
    protocol,
    status,
    ok: status >= 200 && status < 300,
    text: "ok",
    reasoning_present: false,
    reasoning_chars: 0,
    tool_calls: [],
    server_tools: [],
    citations: 0,
    finish: "stop",
    metrics: {},
    body: {},
    ...overrides.ir,
  };
  const reqBody = overrides.requestBody ?? { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] };
  return {
    run_id: overrides.run_id ?? "run-1",
    probe_id: overrides.probe_id ?? "TEST-1",
    protocol,
    target: overrides.target ?? "gw",
    notes: overrides.notes ?? [],
    turns: overrides.turns ?? [
      {
        exchange: {
          url: overrides.url ?? "https://gateway.example.com/v1/chat/completions",
          method: "POST",
          status,
          headers: overrides.headers ?? { "content-type": "application/json" },
          request_headers: {},
          request_body: reqBody,
          raw: JSON.stringify(ir.body ?? {}),
          json: ir.body,
          latency_ms: 100,
          ttfb_ms: 50,
        },
        ir,
      },
    ],
    sent_bodies: overrides.sent_bodies ?? [reqBody],
    ...overrides,
  };
}

const dummyProbe = (over: Partial<Probe> = {}): Probe => ({
  id: "TEST-1",
  group: "test",
  title: "test",
  protocols: ["openai_chat", "anthropic_messages", "openai_responses", "gemini_generate"],
  oracle: ["shape"],
  cost: "zero",
  request: { messages: [{ role: "user", content: "hi" }] },
  ...over,
});

test("modelEchoCheck flags silent model tier downgrades as S2 while allowing snapshots and vendor prefixes", () => {
  const cases: [Protocol, string, string, boolean][] = [
    ["openai_chat", "gpt-4o", "gpt-4o-mini", true],
    ["openai_chat", "gpt-4o", "gpt-4o-mini-2024-07-18", true],
    ["openai_responses", "gpt-5", "gpt-5-nano", true],
    ["anthropic_messages", "claude-opus-4-20250514", "claude-haiku-4-20250514", true],
    ["gemini_generate", "gemini-2.5-pro", "gemini-2.5-flash", true],
    ["openai_chat", "gpt-4o", "gpt-4o-2024-11-20", false],
    ["openai_chat", "gpt-4o", "openai/gpt-4o", false],
    ["anthropic_messages", "claude-sonnet-4", "claude-sonnet-4-20250514", false],
  ];
  for (const [protocol, requested, echoed, shouldFlag] of cases) {
    const body = protocol === "gemini_generate" ? { modelVersion: echoed } : { model: echoed };
    const url = protocol === "gemini_generate"
      ? `https://gateway.example.com/v1beta/models/${requested}:generateContent`
      : "https://gateway.example.com/v1/chat/completions";
    const run = makeRun({ protocol, url, requestBody: protocol === "gemini_generate" ? { contents: [{ role: "user", parts: [{ text: "hi" }] }] } : { model: requested }, ir: { protocol, body } });
    const findings = evaluate(dummyProbe({ oracle: ["shape", "timing"] }), run);
    const f = findings.find((x) => x.code === "MODEL_ECHO_MISMATCH");
    if (shouldFlag) {
      assert.ok(f, `expected MODEL_ECHO_MISMATCH for ${requested} -> ${echoed}`);
      assert.equal(f.label, "SEMANTIC_DEGRADED");
      assert.equal(f.severity, "S2");
    } else {
      assert.equal(f, undefined, `did not expect MODEL_ECHO_MISMATCH for ${requested} -> ${echoed}`);
    }
  }
});

test("Responses parseStream aggregates reasoning summary deltas and reconciles against completed snapshot", () => {
  const reasoningItem = { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "step one" }] };
  const msgItem = { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "42", annotations: [] }] };
  const build = (finalReasoning: Obj, doneText = "step one") =>
    ADAPTERS.openai_responses.parseStream(
      200,
      frames(
        ...[
          { type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } },
          { type: "response.reasoning_summary_part.added", output_index: 0, item_id: "rs_1", summary_index: 0, part: { type: "summary_text", text: "" } },
          { type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_1", summary_index: 0, delta: "step " },
          { type: "response.reasoning_summary_text.delta", output_index: 0, item_id: "rs_1", summary_index: 0, delta: "one" },
          { type: "response.reasoning_summary_text.done", output_index: 0, item_id: "rs_1", summary_index: 0, text: doneText },
          { type: "response.reasoning_summary_part.done", output_index: 0, item_id: "rs_1", summary_index: 0, part: { type: "summary_text", text: doneText } },
          { type: "response.output_item.done", output_index: 0, item: finalReasoning },
          { type: "response.output_item.added", output_index: 1, item: { ...msgItem, content: [] } },
          { type: "response.output_text.delta", output_index: 1, content_index: 0, item_id: "msg_1", delta: "42" },
          { type: "response.output_text.done", output_index: 1, content_index: 0, item_id: "msg_1", text: "42" },
          { type: "response.output_item.done", output_index: 1, item: msgItem },
          { type: "response.completed", response: { id: "resp_1", status: "completed", output: [finalReasoning, msgItem] } },
        ].map((v, sequence_number) => ({ ...v, sequence_number })),
      ),
    );

  const ok = build(reasoningItem);
  assert.deepEqual(ok.stream?.violations, []);
  assert.equal(ok.reasoning_present, true);
  assert.equal(ok.reasoning_chars, "step one".length);

  const tampered = build({ id: "rs_1", type: "reasoning", summary: [] });
  assert.ok(tampered.stream?.violations.some((m) => m.includes("summary[0] missing from snapshot")), String(tampered.stream?.violations));

  const badConcat = build(reasoningItem, "step two");
  assert.ok(badConcat.stream?.violations.some((m) => m.includes("reasoning_summary_text.done deltas do not concatenate")), String(badConcat.stream?.violations));
});

test("Chat parseStream supports array-shaped delta.content chunks", () => {
  const ir = ADAPTERS.openai_chat.parseStream(
    200,
    frames(
      { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: [{ type: "text", text: "Hello " }] }, finish_reason: null }] },
      { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: [{ type: "text", text: "world" }] }, finish_reason: "stop" }] },
      "[DONE]",
    ),
  );
  assert.deepEqual(ir.stream?.violations, []);
  assert.equal(ir.text, "Hello world");
});

test("Executor recovers SSE events when server returns text/plain Content-Type and still reports both Content-Type and stream grammar violations", async () => {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    // Intentionally omit [DONE] sentinel to confirm inner stream grammar is still checked!
    res.end('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":"stop"}]}\n\n');
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as AddressInfo).port;
    const ex = await send(
      { name: "broken-ct", base_url: `http://127.0.0.1:${port}`, api_key: "k", protocols: ["openai_chat"], models: { openai_chat: "m" } },
      ADAPTERS.openai_chat,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
    );
    assert.ok(Array.isArray(ex.events) && ex.events.length === 1);
    const ir = toIR(ADAPTERS.openai_chat, ex, true);
    assert.equal(ir.text, "hi");
    assert.ok(ir.stream?.violations.some((v) => v.includes("text/plain")), String(ir.stream?.violations));
    assert.ok(ir.stream?.violations.some((v) => v.includes("missing [DONE]")), String(ir.stream?.violations));
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("staticChecks detects UTF-8 replacement corruption in text and tool args without false positives", () => {
  const corruptedText = makeRun({ ir: { text: "测试\uFFFD乱码" } });
  const f1 = evaluate(dummyProbe(), corruptedText);
  assert.ok(f1.some((f) => f.code === "UTF8_CORRUPTION" && f.severity === "S2"));

  const corruptedArgs = makeRun({
    ir: {
      text: "",
      tool_calls: [{ id: "c1", name: "echo", arguments_raw: '{"s":"bad\uFFFD"}', arguments_type: "string", arguments_valid: true }],
    },
  });
  const f2 = evaluate(dummyProbe(), corruptedArgs);
  assert.ok(f2.some((f) => f.code === "UTF8_CORRUPTION" && f.severity === "S2"));

  // No false positive when the sent request itself contained \uFFFD
  const echoedIntentional = makeRun({
    requestBody: { model: "gpt-4o", messages: [{ role: "user", content: "echo \uFFFD" }] },
    ir: { text: "echo \uFFFD" },
  });
  const f3 = evaluate(dummyProbe(), echoedIntentional);
  assert.equal(f3.some((f) => f.code === "UTF8_CORRUPTION"), false);
});

test("staticChecks detects ERROR_INFO_LEAK for keys, stack traces, and internal URLs without false positives", () => {
  const secretLeak = makeRun({
    status: 500,
    ir: { ok: false, status: 500, error: { envelope: "openai", message: "upstream auth failed for sk-ant-api03-abcdefghijklmnopqrstuvwx" }, body: { error: { message: "upstream auth failed for sk-ant-api03-abcdefghijklmnopqrstuvwx" } } },
  });
  assert.ok(evaluate(dummyProbe(), secretLeak).some((f) => f.code === "ERROR_INFO_LEAK" && f.severity === "S2"));

  const stackLeak = makeRun({
    status: 500,
    ir: { ok: false, status: 500, error: { envelope: "openai", message: "panic: runtime error: index out of range\ngoroutine 42 [running]:" }, body: { error: { message: "panic: runtime error: index out of range\ngoroutine 42 [running]:" } } },
  });
  assert.ok(evaluate(dummyProbe(), stackLeak).some((f) => f.code === "ERROR_INFO_LEAK" && f.severity === "S2"));

  const internalUrlLeak = makeRun({
    status: 502,
    url: "https://api.public-gateway.com/v1/chat/completions",
    ir: { ok: false, status: 502, error: { envelope: "openai", message: "dial tcp http://10.0.4.12:8080/v1/chat: connection refused" }, body: { error: { message: "dial tcp http://10.0.4.12:8080/v1/chat: connection refused" } } },
  });
  assert.ok(evaluate(dummyProbe(), internalUrlLeak).some((f) => f.code === "ERROR_INFO_LEAK" && f.severity === "S2"));

  // Loopback target echoing localhost URL should NOT false positive
  const loopbackOk = makeRun({
    status: 502,
    url: "http://127.0.0.1:9999/v1/chat/completions",
    ir: { ok: false, status: 502, error: { envelope: "openai", message: "connect http://127.0.0.1:9999 failed" }, body: { error: { message: "connect http://127.0.0.1:9999 failed" } } },
  });
  assert.equal(evaluate(dummyProbe(), loopbackOk).some((f) => f.code === "ERROR_INFO_LEAK"), false);

  // Echoing INVALID_KEY probe token should NOT false positive as a leaked real secret
  const invalidKeyEcho = makeRun({
    status: 401,
    ir: { ok: false, status: 401, error: { envelope: "openai", message: `Invalid API key: ${INVALID_KEY}` }, body: { error: { message: `Invalid API key: ${INVALID_KEY}` } } },
  });
  assert.equal(evaluate(dummyProbe(), invalidKeyEcho).some((f) => f.code === "ERROR_INFO_LEAK"), false);
});

test("timingChecks flags coarse multi-second stream stalling as STREAM_STALL S2", () => {
  const run = makeRun({
    ir: {
      stream: {
        grammar: "R T*5 F D",
        violations: [],
        warnings: [],
        events: 8,
        done_sentinel: true,
        usage_chunks: 0,
        timing: {
          ttfb_ms: 200,
          total_ms: 4000,
          span_ms: 3800,
          ttfb_ratio: 0.05,
          span_ratio: 0.95,
          content_chunks: 6,
          max_gap_ms: 3200,
          tail_burst_ratio: 0.4,
        },
      },
    },
  });
  const findings = evaluate(dummyProbe({ oracle: ["shape", "timing"] }), run);
  assert.ok(findings.some((f) => f.code === "STREAM_STALL" && f.label === "STREAM_BUFFERED" && f.severity === "S2"));
});

test("searchLimit records 5xx crashes and limitChecks emits LIMIT_CRASH_5XX S2", async () => {
  const lim = await searchLimit(
    { signal: "context.max_bytes", min: 100, max: 1000, start: 200, max_trials: 10, retry_delay_ms: 0 },
    async (n) => {
      if (n <= 300) return { ok: true, status: 200 };
      return { ok: false, status: 502, message: "bad gateway on large payload" };
    },
  );
  assert.equal(lim.crashed_at, 400);
  assert.equal(lim.crash_status, 502);
  const run = makeRun({ probe_id: "LIM-context-bytes", limit: lim });
  const findings = evaluate(dummyProbe({ id: "LIM-context-bytes", limit: { signal: "context.max_bytes", min: 100, max: 1000 } }), run);
  assert.ok(findings.some((f) => f.code === "LIMIT_CRASH_5XX" && f.label === "LIMIT_DIFF" && f.severity === "S2"));
});

test("splitParts never splits UTF-16 surrogate pairs in emojis", () => {
  const s = "测试🚀网关👨‍👩‍👧‍👦中文-Ω-é";
  for (const n of [2, 3, 4, 5, 7, 12]) {
    const parts = splitParts(s, n);
    assert.equal(parts.join(""), s);
    for (const part of parts) {
      assert.equal(/[\uD800-\uDFFF]/.test(part.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")), false, `lone surrogate in part "${part}"`);
    }
  }
});

test("New and expanded probes load cleanly with proper layers, presets, and policy rules", () => {
  const allProbes = loadProbes("probes", discoverPacks(["packs"]));
  const byId = new Map(allProbes.map((p) => [p.id, p]));

  // Protocol symmetry expansions
  for (const id of ["A2-parallel-tools", "A3-zero-arg-tool", "B1-tool-choice-none", "B3-forced-named-tool", "E6-structured-refusal", "E6-structured-truncated"]) {
    assert.ok(byId.get(id)?.protocols.includes("gemini_generate"), `${id} should include gemini_generate`);
  }
  assert.ok(byId.get("F2-malformed-request")?.protocols.includes("openai_responses"));

  // New core probes
  const f3 = byId.get("F3-missing-auth")!;
  assert.ok(f3);
  assert.equal(f3.auth, "none");
  assert.equal(probeLayer(f3), "core");
  assert.equal(f3.protocols.length, 4);

  const p7c = byId.get("P7c-utf8-emoji-stream-split")!;
  assert.ok(p7c);
  assert.equal(probeLayer(p7c), "core");
  assert.equal(p7c.protocols.length, 4);

  // New edge & boundary & Gemini CLI probes
  for (const id of ["T11-gemini-parameters-legacy", "P17-thinking-budget-exceeds-max-tokens", "P18-empty-and-whitespace-content", "G11-long-tool-call-id-roundtrip", "V1d-remote-image-url", "K-GM2-parallel-tools"]) {
    const p = byId.get(id);
    assert.ok(p, `missing probe ${id}`);
    assert.equal(probeLayer(p), "edge", `${id} should be edge layer`);
  }
  assert.ok(byId.get("LIM-context-bytes")?.limit);
  assert.ok(byId.get("K-GM1-replay")?.protocols.includes("gemini_generate"));
  assert.ok(findPreset("agent:gemini"));

  // F3-missing-auth returns ACCEPT_FLIP when a gateway mistakenly returns 200 without auth
  const badAuthRun = makeRun({ probe_id: "F3-missing-auth", status: 200, ir: { ok: true, status: 200, text: "oops" } });
  const f3Findings = evaluate(f3, badAuthRun);
  assert.ok(f3Findings.some((f) => f.label === "ACCEPT_FLIP"));

  // inputRule catches Anthropic thinking.budget_tokens >= max_tokens
  const rule = inputRule(byId.get("P17-thinking-budget-exceeds-max-tokens"), "anthropic_messages", { max_tokens: 1024, thinking: { type: "enabled", budget_tokens: 2048 } });
  assert.equal(rule?.scope, "outside");
});

test("effectiveFindings and reviewProbe promote UTF8_CORRUPTION, ERROR_INFO_LEAK (even on 401), STREAM_STALL, LIMIT_CRASH_5XX, MODEL_ECHO_MISMATCH S2, and F3 bypass", () => {
  const allProbes = loadProbes("probes", discoverPacks(["packs"]));
  const byId = new Map(allProbes.map((p) => [p.id, p]));

  // 1. UTF8_CORRUPTION promoted into effectiveFindings & verdict=difference
  const utf8Run = makeRun({ ir: { text: "坏字符\uFFFD" } });
  const utf8F = evaluate(dummyProbe(), utf8Run);
  assert.ok(effectiveFindings(dummyProbe(), utf8Run, utf8F).some((f) => f.severity === "S2"));
  assert.equal(reviewProbe(dummyProbe(), utf8Run, utf8F).verdict, "difference");

  // 2. ERROR_INFO_LEAK on expected 401 F1-invalid-key escalates verdict from expected -> difference!
  const f1 = byId.get("F1-invalid-key")!;
  const leak401 = makeRun({
    probe_id: f1.id,
    status: 401,
    ir: { ok: false, status: 401, error: { envelope: "openai", message: "auth failed with sk-ant-api03-abcdefghijklmnopqrstuvwx" }, body: { error: { message: "auth failed with sk-ant-api03-abcdefghijklmnopqrstuvwx" } } },
  });
  const leakF = evaluate(f1, leak401);
  assert.ok(effectiveFindings(f1, leak401, leakF).some((f) => f.severity === "S2"));
  assert.equal(reviewProbe(f1, leak401, leakF).verdict, "difference");

  // 3. F3-missing-auth HTTP 200 bypass promoted to effectiveFindings & verdict=difference
  const f3 = byId.get("F3-missing-auth")!;
  const f3Bypass = makeRun({ probe_id: f3.id, status: 200, ir: { ok: true, status: 200, text: "bypassed" } });
  const f3F = evaluate(f3, f3Bypass);
  assert.ok(effectiveFindings(f3, f3Bypass, f3F).some((f) => f.label === "ACCEPT_FLIP"));
  assert.equal(reviewProbe(f3, f3Bypass, f3F).verdict, "difference");

  // 4. P7c-utf8-emoji-stream-split with matching emoji text grades as verdict=pass
  const p7c = byId.get("P7c-utf8-emoji-stream-split")!;
  const p7cBody = { id: "c1", object: "chat.completion", model: "gpt-4o", choices: [{ index: 0, message: { role: "assistant", content: "测试🚀网关👨‍👩‍👧‍👦中文-Ω-é" }, finish_reason: "stop" }] };
  const p7cRun = makeRun({
    probe_id: p7c.id,
    headers: { "content-type": "text/event-stream" },
    ir: {
      ok: true,
      status: 200,
      text: "测试🚀网关👨‍👩‍👧‍👦中文-Ω-é",
      body: p7cBody,
      stream: { grammar: "R T F D", violations: [], warnings: [], events: 4, done_sentinel: true, usage_chunks: 0 },
    },
  });
  const p7cF = evaluate(p7c, p7cRun);
  assert.equal(reviewProbe(p7c, p7cRun, p7cF).verdict, "pass");

  // 5. LIMIT_CRASH_5XX promoted to effectiveFindings & verdict=difference
  const limProbe = byId.get("LIM-context-bytes")!;
  const limRun = makeRun({
    probe_id: limProbe.id,
    limit: { var: "n", value: 65536, bounded: "inconclusive", crashed_at: 262144, crash_status: 502, crash_message: "bad gateway", trials: [{ n: 65536, status: 200, verdict: "ok" }, { n: 262144, status: 502, verdict: "inconclusive" }] },
  });
  const limF = evaluate(limProbe, limRun);
  assert.ok(effectiveFindings(limProbe, limRun, limF).some((f) => f.label === "LIMIT_DIFF" && f.severity === "S2"));
  assert.equal(reviewProbe(limProbe, limRun, limF).verdict, "difference");

  // 6. STREAM_STALL promoted to effectiveFindings with stall prose
  const stallProbe = dummyProbe({ oracle: ["shape", "timing"] });
  const stallRun = makeRun({
    ir: {
      stream: {
        grammar: "R T*6 F D",
        violations: [],
        warnings: [],
        events: 8,
        done_sentinel: true,
        usage_chunks: 0,
        timing: { ttfb_ms: 200, total_ms: 4000, span_ms: 3800, ttfb_ratio: 0.05, span_ratio: 0.95, content_chunks: 6, max_gap_ms: 3200, tail_burst_ratio: 0.4 },
      },
    },
  });
  const stallF = evaluate(stallProbe, stallRun);
  const stallEff = effectiveFindings(stallProbe, stallRun, stallF);
  assert.ok(stallEff.some((f) => f.label === "STREAM_BUFFERED" && f.severity === "S2" && f.message.includes("3200")));

  // 7. MODEL_ECHO_MISMATCH S2 tier downgrade promoted to effectiveFindings
  const downRun = makeRun({ requestBody: { model: "gpt-4o" }, ir: { body: { model: "gpt-4o-mini" } } });
  const downF = evaluate(dummyProbe(), downRun);
  assert.ok(effectiveFindings(dummyProbe(), downRun, downF).some((f) => f.severity === "S2"));
});

test("executor noAuth strips auth headers from target.headers while preserving anthropic-version, and non-2xx text/event-stream preserves error body", async () => {
  let seenHeaders: Record<string, string | string[] | undefined> = {};
  const srv = createServer((req, res) => {
    seenHeaders = req.headers;
    if (req.url?.includes("/v1/messages")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "missing key" } }));
      return;
    }
    res.writeHead(429, { "content-type": "TEXT/EVENT-STREAM; charset=utf-8" });
    res.end(JSON.stringify({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as AddressInfo).port;
    await send(
      { name: "ant", base_url: `http://127.0.0.1:${port}`, api_key: "sk-real", protocols: ["anthropic_messages"], models: { anthropic_messages: "claude-sonnet-4" }, headers: { "X-Api-Key": "sk-leaked-from-target-headers" } },
      ADAPTERS.anthropic_messages,
      { model: "claude-sonnet-4", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
      { noAuth: true },
    );
    assert.equal(seenHeaders["x-api-key"], undefined);
    assert.equal(seenHeaders["anthropic-version"], "2023-06-01");

    const errEx = await send(
      { name: "chat", base_url: `http://127.0.0.1:${port}`, api_key: "k", protocols: ["openai_chat"], models: { openai_chat: "m" } },
      ADAPTERS.openai_chat,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
    );
    assert.equal(errEx.events, undefined);
    const errIr = toIR(ADAPTERS.openai_chat, errEx, true);
    assert.equal(errIr.ok, false);
    assert.equal(errIr.status, 429);
    assert.equal(errIr.error?.message, "rate limit exceeded");
    assert.equal(errIr.stream, undefined);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("re-audit fixes: SSE BOM, Anthropic usageMetrics undefined cache, custom tool valid, mcp_tool_use, Gemini FINISH_REASON_UNSPECIFIED, Chat reasoning shadowing, jsonschema & modelEcho edge cases", () => {
  // SSE BOM
  assert.equal(parseSse('\uFEFFdata: {"ok":1}\n\n').length, 1);

  // Anthropic usageMetrics preserves undefined when cache fields absent
  const antM = usageMetrics("anthropic_messages", { input_tokens: 10, output_tokens: 5 });
  assert.equal(antM.cached, undefined);
  assert.equal(antM.cache_write, undefined);
  assert.equal(antM.input, 10);

  // Custom free-text tool call is arguments_valid=true
  assert.equal(makeToolCall("c1", "sql", "SELECT 1;", { custom: true }).arguments_valid, true);

  // Anthropic mcp_tool_use streaming & flat error event
  const mcpIr = ADAPTERS.anthropic_messages.parseStream(200, parseSse([
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"claude","content":[],"stop_reason":null,"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"mcp_tool_use","id":"mcpt_1","name":"search","server_name":"docs","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"hi\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("")));
  assert.deepEqual(mcpIr.stream?.violations, []);
  assert.deepEqual(mcpIr.server_tools, ["search"]);

  const flatErrIr = ADAPTERS.anthropic_messages.parseStream(200, parseSse('event: error\ndata: {"type":"error","message":"overloaded"}\n\n'));
  assert.equal(flatErrIr.ok, false);

  // Gemini FINISH_REASON_UNSPECIFIED intermediate frame does not trigger data after finishReason
  const gemIr = ADAPTERS.gemini_generate.parseStream(200, frames(
    { candidates: [{ index: 0, content: { parts: [{ text: "Hel" }] }, finishReason: "FINISH_REASON_UNSPECIFIED" }] },
    { candidates: [{ index: 0, content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }] },
  ));
  assert.deepEqual(gemIr.stream?.violations, []);
  assert.equal(gemIr.text, "Hello");

  // Chat empty reasoning_content: "" does not shadow populated reasoning_details
  const chatIr = ADAPTERS.openai_chat.parse(200, {
    id: "c1",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok", reasoning_content: "", reasoning_details: [{ type: "reasoning.encrypted", data: "gAAAAAB12345" }] } }],
  });
  assert.equal(chatIr.reasoning_present, true);
  assert.equal(chatIr.reasoning_field, "reasoning_details");

  // toolReplies unwraps array content parts
  const reps = toolReplies("anthropic_messages", {
    messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "get_weather", input: { city: "Paris" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: '{"temperature_c":24}' }] }] },
    ],
  });
  assert.deepEqual(reps[0]?.output, { temperature_c: 24 });

  // jsonschema: stableStringify, nullable, patternProperties, ipv4 bounds
  assert.deepEqual(validate({ b: 2, a: 1 }, { const: { a: 1, b: 2 } }), []);
  assert.ok(validate([{ a: 1, b: 2 }, { b: 2, a: 1 }], { type: "array", uniqueItems: true }).length > 0);
  assert.deepEqual(validate(null, { type: "STRING", nullable: true }), []);
  assert.deepEqual(validate({ "x-a": "ok" }, { type: "object", patternProperties: { "^x-": { type: "string" } }, additionalProperties: false }), []);
  assert.ok(validate("999.999.999.999", { type: "string", format: "ipv4" }).length > 0);

  // modelEchoCheck refined token/size/multi-slash/Bedrock checks
  assert.ok(evaluate(dummyProbe(), makeRun({ requestBody: { model: "claude-sonnet-4-6" }, ir: { body: { model: "claude-sonnet-4" } } })).some((f) => f.code === "MODEL_ECHO_MISMATCH"));
  assert.ok(evaluate(dummyProbe(), makeRun({ requestBody: { model: "deepseek-r1" }, ir: { body: { model: "deepseek-r1-distill-qwen-7b" } } })).some((f) => f.code === "MODEL_ECHO_MISMATCH" && f.severity === "S2"));
  assert.equal(evaluate(dummyProbe(), makeRun({ requestBody: { model: "us.anthropic.claude-3-5-sonnet-20241022-v2:0" }, ir: { body: { model: "claude-3-5-sonnet-20241022" } } })).some((f) => f.code === "MODEL_ECHO_MISMATCH"), false);
  assert.equal(evaluate(dummyProbe(), makeRun({ requestBody: { model: "accounts/fireworks/models/deepseek-v3" }, ir: { body: { model: "deepseek-v3" } } })).some((f) => f.code === "MODEL_ECHO_MISMATCH"), false);

  // checkErrorInfoLeak: async Node stack & masked key exclusion & IPv6 loopback
  const asyncStackRun = makeRun({ status: 500, ir: { ok: false, status: 500, error: { envelope: "openai", message: "Error: boom\n    at async Proxy.forward (/app/src/proxy.ts:88:12)" }, body: {} } });
  assert.ok(evaluate(dummyProbe(), asyncStackRun).some((f) => f.code === "ERROR_INFO_LEAK"));
  const maskedKeyRun = makeRun({ status: 401, ir: { ok: false, status: 401, error: { envelope: "openai", message: "Incorrect API key provided: sk-proj-1234567890abcdef****" }, body: {} } });
  assert.equal(evaluate(dummyProbe(), maskedKeyRun).some((f) => f.code === "ERROR_INFO_LEAK"), false);
  const ipv6Loop = makeRun({ status: 502, url: "http://[::1]:3000/v1/chat/completions", ir: { ok: false, status: 502, error: { envelope: "openai", message: "connect http://[::1]:3000 failed" }, body: {} } });
  assert.equal(evaluate(dummyProbe(), ipv6Loop).some((f) => f.code === "ERROR_INFO_LEAK"), false);
});

test("fan-out audit fixes: cost bounds, diff untested ranking, citations, wire contracts, charts, agent readiness, attribution, and server/config", async () => {
  const allProbes = loadProbes("probes", discoverPacks(["packs"]));

  // 1. Cost estimate invariant: low <= expected <= high on every non-auto probe
  for (const p of allProbes) {
    if (p.pack === "auto") continue;
    for (const proto of p.protocols) {
      const est = estimateProbeTokens(p, proto);
      assert.ok(est.low.completions <= est.expected.completions, `${p.id}/${proto}: low.completions (${est.low.completions}) > expected (${est.expected.completions})`);
      assert.ok(est.expected.completions <= est.high.completions, `${p.id}/${proto}: expected.completions (${est.expected.completions}) > high (${est.high.completions})`);
    }
  }

  // 2. diffReports: untested -> compatible is NOT a regression, failed -> untested is NOT an improvement
  const probeA = allProbes.find((p) => p.id === "P1-stop-sequence")!;
  const passRun = makeRun({
    probe_id: probeA.id,
    target: "gw",
    protocol: "openai_chat",
    ir: { ok: true, status: 200, text: "done", body: { id: "c1", object: "chat.completion", model: "gpt-4o", choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }] } },
  });
  const skipRun = makeRun({ probe_id: probeA.id, target: "gw", protocol: "openai_chat", skipped: "protocol not enabled" });
  const beforeUntested = { started: "2026-01-01T00:00:00Z", finished: "2026-01-01T00:01:00Z", targets: ["gw"], probes: [probeA], runs: [skipRun], findings: [], fingerprints: {} };
  const afterCompat = { started: "2026-01-02T00:00:00Z", finished: "2026-01-02T00:01:00Z", targets: ["gw"], probes: [probeA], runs: [passRun], findings: [], fingerprints: {} };
  const d1 = diffReports(beforeUntested, afterCompat);
  assert.equal(d1.regressed_routes, 0);
  assert.equal(d1.routes[0]?.change, "added");

  // 3. webCitations: empty allowed_domains, web_search_preview, Gemini snake_case, Anthropic stripped tool_result
  const citEmpty = webCitations("openai_responses", {
    output: [{ type: "message", content: [{ type: "output_text", text: "Hello world", annotations: [{ type: "url_citation", url: "https://example.com/a", start_index: 0, end_index: 5 }] }] }],
  }, { tools: [{ type: "web_search_preview", filters: { allowed_domains: [] } }] });
  assert.deepEqual(citEmpty.issues, []);
  assert.equal(citEmpty.links.length, 1);

  const citBlocked = webCitations("openai_responses", {
    output: [{ type: "message", content: [{ type: "output_text", text: "Hello", annotations: [{ type: "url_citation", url: "https://evil.example/a", start_index: 0, end_index: 5 }] }] }],
  }, { tools: [{ type: "web_search_preview", filters: { blocked_domains: ["evil.example"] } }] });
  assert.ok(citBlocked.issues.some((i) => i.includes("outside requested domains")));

  const citGemSnake = webCitations("gemini_generate", {
    candidates: [{
      content: { parts: [{ text: "北京" }] },
      grounding_metadata: {
        grounding_chunks: [{ web: { uri: "https://example.com/bj" } }],
        grounding_supports: [{ segment: { part_index: 0, start_index: 0, end_index: 6, text: "北京" }, grounding_chunk_indices: [0] }],
      },
    }],
  });
  assert.deepEqual(citGemSnake.issues, []);
  assert.equal(citGemSnake.links.length, 1);

  const citAntStripped = webCitations("anthropic_messages", {
    content: [{ type: "text", text: "hi", citations: [{ type: "web_search_result_location", url: "https://example.com/fake", cited_text: "hi" }] }],
  });
  assert.ok(citAntStripped.issues.some((i) => i.includes("citation absent from web_search_tool_result")));

  // 4. wire_contracts: Gemini array HTTP error unwrapped, non-/v1/ OpenAI error bound, empty Chat [DONE] rejected
  assert.deepEqual(errorIssues("gemini_generate", [{ error: { code: 400, message: "bad", status: "INVALID_ARGUMENT" } }], 400, "application/json", "https://api.example.com/v1beta/models/gemini:streamGenerateContent?alt=sse"), []);
  assert.ok(errorIssues("openai_chat", { bad: 1 }, 400, "application/json", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions").length > 0);
  const emptyDoneRun = makeRun({
    turns: [{
      exchange: {
        url: "https://gateway.example.com/v1/chat/completions",
        method: "POST",
        status: 200,
        headers: { "content-type": "text/event-stream" },
        request_headers: {},
        request_body: { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }] },
        raw: "data: [DONE]\n\n",
        events: [{ data: "[DONE]", t: 10 }],
        latency_ms: 10,
        ttfb_ms: 10,
      },
      ir: { protocol: "openai_chat", status: 200, ok: true, text: "", reasoning_present: false, reasoning_chars: 0, tool_calls: [], server_tools: [], citations: 0, metrics: {}, body: {}, stream: { grammar: "D", violations: ["no finish_reason in stream"], warnings: [], events: 1, done_sentinel: true, usage_chunks: 0 } },
    }],
  });
  const emptyDoneGuide = describeWire("openai_chat", [emptyDoneRun], new Map([[dummyProbe().id, dummyProbe()]]));
  assert.ok(emptyDoneGuide.rows.some((r) => r.status === "different"));

  // 5. Agent readiness includes Gemini CLI & K-PI3b-tool-result-name
  assert.equal(agentProbeOwner("K-GM1-replay", "gemini_generate")?.agent, "Gemini CLI");
  assert.equal(agentProbeOwner("K-GM2-parallel-tools", "gemini_generate")?.agent, "Gemini CLI");
  assert.equal(agentProbeOwner("K-PI3b-tool-result-name", "openai_chat")?.agent, "pi");
  const gm1 = allProbes.find((p) => p.id === "K-GM1-replay")!;
  const gmRead = buildAgentReadiness({
    started: "2026-01-01T00:00:00Z",
    finished: "2026-01-01T00:01:00Z",
    targets: ["gw"],
    probes: [gm1],
    runs: [makeRun({ probe_id: gm1.id, target: "gw", protocol: "gemini_generate", called_tools: ["read_file"], ir: { protocol: "gemini_generate", ok: true, status: 200, text: "port 8080", body: { candidates: [{ index: 0, content: { role: "model", parts: [{ text: "port 8080" }] }, finishReason: "STOP" }] } } })],
    findings: [],
    fingerprints: {},
  });
  assert.ok(gmRead.some((a) => a.agent === "Gemini CLI" && a.tested_probes === 1));

  // 6. customerAnalytics: no undefined links when platform=0, auto>0, and stacked hit rect aligns with visible bar
  const autoProbe = allProbes.find((p) => p.pack === "auto")!;
  const brief = buildCustomerReport({
    started: "2026-01-01T00:00:00Z",
    finished: "2026-01-01T00:01:00Z",
    targets: ["gw"],
    probes: [probeA, autoProbe],
    runs: [passRun, makeRun({ probe_id: autoProbe.id, target: "gw", protocol: autoProbe.protocols[0]!, ir: { protocol: autoProbe.protocols[0]!, ok: true, status: 200, text: "ok", body: {} } })],
    findings: [],
    fingerprints: {},
  });
  const analyticsHtml = customerAnalytics(brief, "html");
  assert.equal(analyticsHtml.includes("undefined"), false);
  const analyticsMd = customerAnalytics(brief, "md");
  assert.equal(analyticsMd.includes("undefined"), false);

  // 7. attribution: 0-match profile does not enter by_model_family; collectFeatures accumulates multiple anchor values
  const fv = collectFeatures([
    makeRun({ protocol: "openai_chat", signals: [{ id: "anchor.tok.base", value: 10, probe_id: "ID-1", protocol: "openai_chat" }] }),
    makeRun({ protocol: "openai_chat", signals: [{ id: "anchor.tok.base", value: 99, probe_id: "ID-2", protocol: "openai_chat" }] }),
  ]);
  assert.equal(fv.get("anchor.tok.openai_chat.base")?.length, 2);
  const zeroMatchProfiles: Profile[] = [{ id: "zero-deepseek", title: "Zero", family: "deepseek", model_family: "deepseek", rules: [{ signal: "nonexistent.sig", op: "eq", value: 1, weight: 2 }] }];
  const attr = attribute(zeroMatchProfiles, fv);
  assert.equal(attr.by_model_family.length, 0);

  // 8. setEnvVar quotes values with # and UI server accepts multi-target "+" report names + digit-prefixed target saves preserving headers
  const dir = mkdtempSync(join(tmpdir(), "gwprobe-fanout-"));
  try {
    const envPath = join(dir, ".env");
    setEnvVar(envPath, "TEST_HASH_KEY", "sk-abc#123");
    assert.equal(parseEnv(readFileSync(envPath, "utf8")).TEST_HASH_KEY, "sk-abc#123");

    const targetsPath = join(dir, "targets.yaml");
    writeTargetsRaw(targetsPath, {
      "127.0.0.1": { base_url: "http://127.0.0.1:4000", protocols: ["openai_chat"], models: { openai_chat: "m" }, headers: { "x-custom": "keep-me" }, timeout_ms: 45000 },
    });
    const ui = await startUi({ port: 0, host: "127.0.0.1", targetsFile: targetsPath, probesDir: "probes", outDir: join(dir, "out"), baselinesDir: join(dir, "baselines"), envFile: envPath });
    try {
      const H = { "content-type": "application/json", "x-gwprobe": "1" };
      // Save digit-prefixed target with explicit GW_ env var preserves headers & timeout_ms
      const putRes = await fetch(`${ui.url}/api/targets/127.0.0.1`, {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ base_url: "http://127.0.0.1:4000", protocols: ["openai_chat"], models: { openai_chat: "m2" }, api_key_env: "GW_127_0_0_1_API_KEY" }),
      });
      assert.equal(putRes.status, 200);
      const saved = readTargetsRaw(targetsPath)["127.0.0.1"];
      assert.equal(saved.api_key_env, "GW_127_0_0_1_API_KEY");
      assert.deepEqual(saved.headers, { "x-custom": "keep-me" });
      assert.equal(saved.timeout_ms, 45000);

      // Invalid JSON returns 400 (not 500)
      const badJson = await fetch(`${ui.url}/api/jobs/preview`, { method: "POST", headers: H, body: "{broken" });
      assert.equal(badJson.status, 400);

      // Multi-target report directory with '+' is accepted (returns 404 for missing file, NOT 400 bad name)
      const plusRep = await fetch(`${ui.url}/api/reports/2026-01-01-1-alpha+beta/overview`);
      assert.equal(plusRep.status, 404);
    } finally {
      await ui.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
