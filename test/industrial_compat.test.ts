// 工业级边缘兼容（new-api/litellm/sub2api/OpenRouter 故障注入）、先合后拆分组探测、以及科学报告统计测试。
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadProbes } from "../src/config.ts";
import { runSchemaGroupBatch } from "../src/group_test.ts";
import {
  buildAuditLedger,
  buildCredibility,
  buildEvidenceBreakdown,
  wilsonCI,
} from "../src/insights.ts";
import { customerHtml, customerMarkdown } from "../src/customer_render.ts";
import { buildCustomerReport } from "../src/customer_report.ts";
import { startMock } from "../src/mock/server.ts";
import { findPreset, matchPreset } from "../src/presets.ts";
import { reviewProbe } from "../src/probe_assessment.ts";
import { evaluate } from "../src/oracle.ts";
import { openaiChat } from "../src/protocols/openai_chat.ts";
import { renderHtml, renderMarkdown } from "../src/report.ts";
import { parseSse } from "../src/sse.ts";
import { runSuite } from "../src/suite.ts";
import { PROTOCOLS } from "../src/types.ts";
import { startNaughtyGateway } from "./helpers/naughty_gateway.ts";
import { PROBES, describeFindings, has, mockTarget, probeOnce } from "./helpers/suite.ts";

test("fault injection: catches leaked Anthropic ping, HTTP 200 error, and finish_reason=error in OpenAI Chat", async () => {
  const m = await startMock({ port: 0 });
  const pingGw = await startNaughtyGateway(m.url, { leakAnthropicPing: true });
  const err200Gw = await startNaughtyGateway(m.url, { http200Error: true });
  const finishErrGw = await startNaughtyGateway(m.url, { finishReasonError: true });
  try {
    const ping = await probeOnce(mockTarget("ping-gw", pingGw.url, m.url), "D1-stream-tool-call", "openai_chat");
    assert.ok(has(ping.findings, "STREAM_GRAMMAR", "ping"), describeFindings(ping.findings));
    assert.equal(ping.findings[0]?.evidence_tier, "deterministic");

    const err200 = await probeOnce(mockTarget("err200-gw", err200Gw.url, m.url), "A1-single-tool-roundtrip", "openai_chat");
    assert.ok(
      err200.findings.some((f) => f.label === "TYPE_CHANGED" && f.severity === "S2" && f.evidence_tier === "deterministic"),
      describeFindings(err200.findings),
    );

    const ferr = await probeOnce(mockTarget("ferr-gw", finishErrGw.url, m.url), "D1-stream-tool-call", "openai_chat");
    assert.ok(
      has(ferr.findings, "STREAM_GRAMMAR", "finish_reason=error") || has(ferr.findings, "SEMANTIC_DEGRADED", "finish_reason=error"),
      describeFindings(ferr.findings),
    );
  } finally {
    await finishErrGw.close();
    await err200Gw.close();
    await pingGw.close();
    await m.close();
  }
});

test("OpenRouter reasoning_details array streams, replays in nextTurn, and mutates cleanly", () => {
  const sseText = [
    `data: ${JSON.stringify({ id: "chatcmpl-or1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", reasoning_details: [{ type: "reasoning.text", id: "r1", index: 0, text: "Step 1. " }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chatcmpl-or1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { reasoning_details: [{ type: "reasoning.text", id: "r1", index: 0, text: "Step 2." }, { type: "reasoning.encrypted", id: "r2", index: 1, data: "sig_abcdef1234" }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chatcmpl-or1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_abc", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "chatcmpl-or1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");

  const ir = openaiChat.parseStream(200, parseSse(sseText));
  assert.equal(ir.ok, true);
  assert.equal(ir.reasoning_present, true);
  assert.equal(ir.reasoning_field, "reasoning_details");
  assert.equal(ir.body.choices[0].message.reasoning_details.length, 2);
  assert.equal(ir.body.choices[0].message.reasoning_details[0].text, "Step 1. Step 2.");

  const nextClean = openaiChat.nextTurn(
    { model: "m", messages: [{ role: "user", content: "hi" }] },
    ir,
    () => ({ content: { sunny: true } }),
    { reasoning_replay: "real" },
  );
  assert.equal(nextClean.body.messages[1].reasoning_details.length, 2);
  assert.equal(nextClean.body.messages[1].reasoning_details[1].data, "sig_abcdef1234");

  const nextTampered = openaiChat.nextTurn(
    { model: "m", messages: [{ role: "user", content: "hi" }] },
    ir,
    () => ({ content: { sunny: true } }),
    { reasoning_replay: "real", mutate: "tamper_signature" },
  );
  assert.equal(nextTampered.applied, true);
  assert.notEqual(nextTampered.body.messages[1].reasoning_details[1].data, "sig_abcdef1234");
});

test("fault injection: catches non-contiguous Anthropic index, bloated __thought__ tool ID, non-stream stream_options, and none+disable_parallel", async () => {
  const m = await startMock({ port: 0 });
  const idxGw = await startNaughtyGateway(m.url, { nonContiguousAnthropicIndex: true });
  const idGw = await startNaughtyGateway(m.url, { bloatToolId: true });
  const soGw = await startNaughtyGateway(m.url, { injectStreamOptions: true });
  const noneGw = await startNaughtyGateway(m.url, { badNoneDisableParallel: true });
  try {
    const idx = await probeOnce(mockTarget("idx-gw", idxGw.url, m.url), "D4-stream-thinking-parallel-tools", "anthropic_messages");
    assert.ok(has(idx.findings, "STREAM_GRAMMAR", "not sequential"), describeFindings(idx.findings));

    const bloat = await probeOnce(mockTarget("bloat-gw", idGw.url, m.url), "A1-single-tool-roundtrip", "openai_chat");
    const returnedId = bloat.run.turns[0].ir.tool_calls[0]?.id;
    assert.ok(returnedId?.includes("__thought__") && returnedId.length > 64, "the fault actually changed the ID");
    assert.equal(bloat.run.turns[1].exchange.request_body.messages.at(-1).tool_call_id, returnedId, "the client returned the exact opaque ID");
    assert.equal(has(bloat.findings, "ID_SHAPE", "length"), false, "ChatCompletionMessageFunctionToolCall.id is a string without a universal 64-character limit");
    assert.equal(reviewProbe(PROBES.find(p => p.id === bloat.run.probe_id), bloat.run, bloat.findings).verdict, "pass");

    const so = await probeOnce(mockTarget("so-gw", soGw.url, m.url), "A1-single-tool-roundtrip", "openai_chat");
    assert.ok(has(so.findings, "REQUEST_REWRITE", "stream_options"), describeFindings(so.findings));
    assert.ok(has(so.findings, "UPSTREAM_INVALID", "stream_options"), describeFindings(so.findings));

    const none = await probeOnce(mockTarget("none-gw", noneGw.url, m.url), "B4-tool-choice-none-parallel-false", "anthropic_messages");
    assert.ok(has(none.findings, "UPSTREAM_INVALID", "disable_parallel_tool_use"), describeFindings(none.findings));
  } finally {
    await noneGw.close();
    await soGw.close();
    await idGw.close();
    await idxGw.close();
    await m.close();
  }
});

test("SSE tolerates missing colon space with warning and captures comments as OpenRouter signal", async () => {
  const m = await startMock({ port: 0 });
  const gw = await startNaughtyGateway(m.url, { noSpaceSse: true, sseComment: "OPENROUTER PROCESSING" });
  try {
    const res = await probeOnce(mockTarget("or-gw", gw.url, m.url), "D1-stream-tool-call", "openai_chat");
    const stream = res.run.turns[0]?.ir.stream;
    assert.ok(stream);
    assert.ok((stream.sse_no_space ?? 0) > 0);
    assert.ok(stream.warnings.some((w) => w.includes("omit space after colon")), JSON.stringify(stream.warnings));
    assert.deepEqual(stream.sse_comments, ["OPENROUTER PROCESSING"]);
    const sig = res.run.signals?.find((s) => s.id === "openai_chat.stream.sse_comments");
    assert.ok(sig && Array.isArray(sig.value) && sig.value.includes("OPENROUTER PROCESSING"), JSON.stringify(sig));
  } finally {
    await gw.close();
    await m.close();
  }
});

test("new industrial & compact probes (M1, D4, D5, B4, R9, R10, C1/C2 w/ gemini) pass clean self-check", async () => {
  const m = await startMock({ port: 0, streamDelayMs: 40 });
  try {
    const compact = findPreset("compact");
    assert.ok(compact);
    const ids = new Set(["M1-compact-agent-stream", "B4-tool-choice-none-parallel-false", "C1-reasoning-signature-roundtrip", "C2-reasoning-signature-tamper", "D4-stream-thinking-parallel-tools", "D5-responses-stream-options-reject", "R9-thinking-temperature-conflict", "R10-thinking-only-turn-followup"]);
    const probes = PROBES.filter((p) => ids.has(p.id));
    assert.equal(probes.length, 8);
    assert.ok(matchPreset("compact", PROBES).some((p) => p.id === "M1-compact-agent-stream"));

    const report = await runSuite({
      targets: { direct: mockTarget("direct", m.url, m.url), baseline: mockTarget("baseline", m.url, m.url) },
      targetNames: ["direct"],
      baseline: { target: "baseline" },
      probes,
      protocols: [...PROTOCOLS],
    });
    const real = report.findings.filter((f) => f.label !== "INCONCLUSIVE");
    assert.equal(real.length, 0, describeFindings(real));
    assert.ok(report.meta?.probes_digest && report.meta.probes_digest.length === 16);
    assert.ok((report.meta?.http_requests ?? 0) > 0);
  } finally {
    await m.close();
  }
});

test("Group Testing: batches schema probes on Chat and bisects mixed 400 rejections on Anthropic with 100% parity", async () => {
  const m = await startMock({ port: 0 });
  try {
    const smProbes = loadProbes("probes").filter((p) => p.id.startsWith("SM-"));
    const target = mockTarget("mock", m.url, m.url);

    // 1) OpenAI Chat: 批量合并执行显著减少 HTTP 请求数，且 28 条 outcome 与逐条完全一致
    const atomicChat = await runSuite({
      targets: { mock: target },
      targetNames: ["mock"],
      probes: smProbes,
      protocols: ["openai_chat"],
    });
    const groupChat = await runSuite({
      targets: { mock: target },
      targetNames: ["mock"],
      probes: smProbes,
      protocols: ["openai_chat"],
      groupTest: true,
    });
    assert.equal(groupChat.meta?.execution_mode, "group_test");
    assert.ok((groupChat.meta?.group_test_saved_requests ?? 0) >= 8, `saved=${groupChat.meta?.group_test_saved_requests}`);
    assert.ok((groupChat.meta?.http_requests ?? 999) < (atomicChat.meta?.http_requests ?? 0));
    const mapOutcomes = (rs: typeof atomicChat.runs) => new Map(rs.map((r) => [r.probe_id, r.outcome]));
    assert.deepEqual(mapOutcomes(groupChat.runs), mapOutcomes(atomicChat.runs));

    // 2) Anthropic: 大量关键字被 400 拒绝的极端场景下，自动二分仍保持 100% 原子等价性
    const atomicAnth = await runSuite({
      targets: { mock: target },
      targetNames: ["mock"],
      probes: smProbes,
      protocols: ["anthropic_messages"],
    });
    const groupAnth = await runSuite({
      targets: { mock: target },
      targetNames: ["mock"],
      probes: smProbes,
      protocols: ["anthropic_messages"],
      groupTest: true,
    });
    assert.deepEqual(mapOutcomes(groupAnth.runs), mapOutcomes(atomicAnth.runs));

    // 3) 无先验 reference 时混合 400 关键字：自动触发二分并准确隔离 rejected(400) 与 enforced
    const mixed = smProbes
      .filter((p) => p.id === "SM-enum" || p.id === "SM-minimum" || p.id === "SM-const")
      .map((p) => ({ ...p, reference: undefined }));
    const bisected = await runSchemaGroupBatch(mixed, target, "anthropic_messages", 3);
    assert.equal(new Map(bisected.runs.map((r) => [r.probe_id, r.outcome])).get("SM-minimum"), "rejected(400)");
    assert.equal(new Map(bisected.runs.map((r) => [r.probe_id, r.outcome])).get("SM-enum"), "enforced");
    assert.equal(new Map(bisected.runs.map((r) => [r.probe_id, r.outcome])).get("SM-const"), "enforced");
    assert.ok(bisected.runs.some((r) => r.batch?.bisected === true));

    const { savedRequests } = await runSchemaGroupBatch(
      smProbes.filter((p) => p.id === "SM-enum" || p.id === "SM-const" || p.id === "SM-format-email"),
      target,
      "anthropic_messages",
      3,
    );
    assert.equal(savedRequests, 2);
  } finally {
    await m.close();
  }
});

test("scientific insights: Wilson CI, 3-tier evidence grading, audit ledger, validity threats, and report rendering", () => {
  assert.deepEqual(wilsonCI(0, 0), [0, 0]);
  const full10 = wilsonCI(10, 10);
  assert.ok(full10[0] > 0.7 && full10[0] < 0.75 && full10[1] === 1, JSON.stringify(full10));
  const ci95 = wilsonCI(95, 100);
  assert.ok(ci95[0] > 0.88 && ci95[1] < 0.99, JSON.stringify(ci95));

  const request = { model: "test", messages: [{ role: "user", content: "test" }] };
  const probe = { ...PROBES.find(p => p.id === "V3-twin-text")!, oracle: ["shape", "baseline_diff"] as ("shape" | "baseline_diff")[] };
  const body = { object: "chat.completion", id: 42, created: 1, model: "test", choices: [{ index: 0, message: { role: "assistant", content: "PONG-7731" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 121, prompt_tokens_details: { cached_tokens: 50 } } };
  const fakeData: Parameters<typeof buildEvidenceBreakdown>[0] = {
    started: "2026-11-27T00:00:00.000Z",
    finished: "2026-11-27T00:00:10.000Z",
    targets: ["gw"],
    probes: [probe],
    runs: [
      {
        run_id: "r1",
        probe_id: probe.id,
        model: "test",
        target: "gw",
        protocol: "openai_chat",
        sent_bodies: [request],
        notes: [],
        turns: [
          {
            exchange: { url: "http://localhost/v1/chat/completions", request_headers: {}, request_body: request, status: 200, headers: {}, json: body, raw: "", latency_ms: 50, ttfb_ms: 10 },
            ir: openaiChat.parse(200, body),
          },
        ],
      },
    ],
    findings: [],
    fingerprints: {},
    meta: {
      gwprobe_version: "0.1.0",
      node_version: "v26",
      oracle_modes: ["静态不变量"],
      target_models: {},
      probes_digest: "deadbeef12345678",
      execution_mode: "group_test",
      group_test_saved_requests: 12,
    },
  };

  const run = fakeData.runs[0]!, base = structuredClone(run), good = { ...body, id: "a-string", usage: { ...body.usage, total_tokens: 120 } };
  base.turns[0].exchange.json = good; base.turns[0].ir = openaiChat.parse(200, good);
  const err = { error: { type: "invalid_request_error", message: "no stream", param: "stream", code: null } };
  run.twin = { exchange: { ...run.turns[0].exchange, request_body: { ...request, stream: true }, status: 400, json: err }, ir: openaiChat.parse(400, err) };
  fakeData.findings = evaluate(probe, run, base);
  const ev = buildEvidenceBreakdown(fakeData);
  assert.equal(ev.deterministic.total, 1);
  assert.equal(ev.baseline_diff.total, 1);
  assert.equal(ev.behavioral.total, 1);
  assert.equal(buildAuditLedger(fakeData).http_requests, 2, "the saved twin is a separate HTTP exchange");

  const ledger = buildAuditLedger(fakeData);
  assert.equal(ledger.probes_digest, "deadbeef12345678");
  assert.equal(ledger.input_tokens, 100);
  assert.equal(ledger.output_tokens, 20);
  assert.equal(ledger.cached_tokens, 50);
  assert.equal(ledger.group_test_saved_requests, 12);

  const cred = buildCredibility(fakeData);
  assert.ok(cred.validity.some((v) => v.category === "construct"));
  assert.ok(cred.validity.some((v) => v.category === "statistical"));
  assert.ok(cred.validity.some((v) => v.category === "internal"));

  const md = renderMarkdown(fakeData);
  assert.match(md, /技术附录/);
  assert.ok(md.includes("deadbeef12345678"), "the appendix retains the digest of the measured probes");

  const html = renderHtml(fakeData);
  assert.match(html, /技术附录/);
  assert.match(html, /<svg\b[^>]*role="group"/);
  assert.match(html, /href="#review\?/);
  assert.equal((html.match(/id="review"/g) ?? []).length, 1, "one case explorer handles the entire report");

  const untested = buildCustomerReport({
    ...fakeData,
    runs: [{ ...fakeData.runs[0]!, skipped: "test precondition not met", turns: [] }],
    findings: [],
  });
  for (const output of [customerHtml(untested), customerHtml(untested, true), customerMarkdown(untested)]) {
    assert.match(output, /未执行/);
    assert.doesNotMatch(output, /查看请求样例/);
  }
});
