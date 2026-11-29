import assert from "node:assert/strict";
import { test } from "node:test";
import { caseWalkthrough } from "../src/case_walkthrough.ts";
import { reviewProbe } from "../src/probe_assessment.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import type { Obj, Probe, ProbeRun, Protocol, Turn } from "../src/types.ts";

const privateText = "privateCanaryNeverShowThisValue";
const hiddenID = `opaque-${privateText}-1234567890123456789`;
const error = { error: { type: "input_invalid", message: privateText, param: privateText } };
const chat = (text: string) => ({ object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
function probe(id: string, q: Protocol, patch: Partial<Probe> = {}): Probe {
  return { id, protocols: [q], cost: "low", group: "test", title: privateText, description: privateText, oracle: ["shape"], request: { messages: [{ role: "user", content: privateText }] }, ...patch };
}
function turn(q: Protocol, request_body: Obj, status: number, json: Obj): Turn {
  return { exchange: { url: `https://host.invalid/${privateText}`, request_headers: { authorization: privateText }, request_body, headers: {}, raw: "", status, json, latency_ms: 5, ttfb_ms: 4 }, ir: ADAPTERS[q].parse(status, json) };
}
function run(p: Probe, ...turns: Turn[]): ProbeRun {
  return { protocol: p.protocols[0], run_id: hiddenID, target: privateText, probe_id: p.id, turns, sent_bodies: turns.map(t => t.exchange.request_body), notes: [] };
}
function walk(p: Probe, r: ProbeRun) {
  const result = caseWalkthrough(p, r, reviewProbe(p, r, []));
  assert.ok(!JSON.stringify(result).includes(privateText), "walkthrough exposed a private field, payload, identifier, or title");
  return result;
}

test("negative wizard roles explain the native input and distinguish validation from an unavailable route or acceptance", () => {
  for (const [q, prefix, field] of [["openai_chat", "oai", "messages"], ["anthropic_messages", "ant", "messages"], ["gemini_generate", "gem", "contents"]] as const) {
    const b = { model: privateText, max_tokens: 16, [field]: [{ role: "wizard", content: privateText, parts: [{ text: privateText }] }] };
    const p = probe(`ID-${prefix}-err-bad-role`, q, { extra: { [q]: b } });
    const [rejected] = walk(p, run(p, turn(q, b, 400, error))).turns;
    assert.ok(rejected.expectedRequest.includes(`${field}[0].role="wizard"`));
    assert.match(rejected.expectedRequest, /user/); assert.match(rejected.expectedResponse, /HTTP 400/);
    assert.match(rejected.actualResponse, /HTTP 400/); assert.match(rejected.actualResponse, /input_invalid/); assert.match(rejected.reason, /预期的 HTTP 400/);
    assert.match(walk(p, run(p, turn(q, b, 404, error))).reason, /404.*没有验证/);
    assert.match(walk(p, run(p, turn(q, b, 200, chat(privateText)))).turns[0].reason, /仍获受理/);
    const valid = { ...b, [field]: [{ role: "user", content: privateText, parts: [{ text: privateText }] }] };
    assert.doesNotMatch(walk(p, run(p, turn(q, valid, 400, error))).reason, /收到了预期的 HTTP 400/);
  }
});

test("A1 reports the native type, opaque ID linkage and the matched weather result, without echoing private arguments or identifiers", () => {
  for (const q of ["openai_chat", "anthropic_messages"] as const) {
    const p = probe("A1-single-tool-roundtrip", q, {
      request: { messages: [{ role: "user", content: privateText }], tools: [{ name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }], tool_choice: "auto", max_tokens: 512 },
      followup: { tool_results: { get_weather: { temperature_c: 21, condition: "sunny" } } }, expect_first: { ok: true, tool_calls_min: 1, finish: ["tool_call"] }, expect: { ok: true, tool_calls_max: 0 },
    });
    const firstBody = ADAPTERS[q].render(p.request, "mock"), payload = { temperature_c: 21, condition: "sunny" };
    const firstJSON = q === "openai_chat" ? { choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: hiddenID, type: "function", function: { name: "get_weather", arguments: JSON.stringify({ city: privateText }) } }] } }] } : { type: "message", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: hiddenID, name: "get_weather", input: { city: privateText } }] };
    const first = turn(q, firstBody, 200, firstJSON);
    const secondBody = ADAPTERS[q].nextTurn(firstBody, first.ir, () => ({ content: payload })).body;
    const answer = q === "openai_chat" ? chat(privateText) : { type: "message", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: privateText }] };
    const [a, b] = walk(p, run(p, first, turn(q, secondBody, 200, answer))).turns;
    assert.match(a.expectedResponse, q === "openai_chat" ? /function\.arguments.*JSON 字符串/ : /tool_use.*input 是 JSON 对象/);
    assert.match(a.actualResponse, /get_weather/); assert.match(a.actualResponse, /前缀.*命名/);
    assert.match(b.expectedRequest, q === "openai_chat" ? /tool_call_id/ : /tool_use_id/);
    assert.match(b.actualRequest, /1\/1.*配对成功/); assert.match(b.actualRequest, /21°C、晴/);
    assert.match(b.reason, /回填.*后续文本/);
    const other = structuredClone(firstBody);
    (q === "openai_chat" ? other.tools[0].function : other.tools[0]).name = "different_declared_function";
    const undeclared = walk(p, run(p, turn(q, other, 200, firstJSON), turn(q, secondBody, 200, answer)));
    assert.notEqual(undeclared.verdict, "验证通过"); assert.match(undeclared.turns[0].reason, /实发/); assert.match(undeclared.turns[0].reason, /调用名|名称/);
    if (q === "openai_chat") secondBody.messages.at(-1).tool_call_id = "wrong";
    else secondBody.messages.at(-1).content[0].tool_use_id = "wrong";
    const mismatch = walk(p, run(p, first, turn(q, secondBody, 200, answer))).turns[1];
    assert.match(mismatch.reason, /0\/1/); assert.doesNotMatch(mismatch.actualRequest, /对应结果是预设/);
    assert.match(walk(p, run(p, first, turn(q, firstBody, 400, error))).turns[1].actualResponse, /HTTP 400/);
    const incomplete = walk(p, run(p, turn(q, firstBody, 400, error)));
    assert.match(incomplete.turns[1].label!, /未记录往返/); assert.match(incomplete.turns[1].actualResponse, /没有第二轮响应/);
  }
});

test("AUTO selects the declared SDK member and captured native path, never arbitrary report keys or title", () => {
  const q = "openai_chat", id = "AUTO-oai-sdk-chat-PromptCacheBreakpoint-mode-explicit";
  const wire = (mode: string) => ({ messages: [{ role: "developer", content: [{ type: "text", text: privateText, prompt_cache_breakpoint: { mode } }] }], model: privateText });
  const p = probe(id, q, { covers: ["openai|PromptCacheBreakpoint.mode=explicit"], extra: { [q]: wire("explicit") } });
  const [t] = walk(p, run(p, turn(q, wire(privateText), 400, error))).turns;
  assert.match(t.expectedRequest, /PromptCacheBreakpoint\.mode=explicit/);
  assert.match(t.expectedRequest, /messages\[0\]\.content\[0\]\.prompt_cache_breakpoint\.mode.*explicit/);
  assert.match(t.actualRequest, /prompt_cache_breakpoint\.mode 为 字符串/);
  assert.match(t.expectedResponse, /受理不等于字段生效/);
  const forged = { ...p, covers: [`openai|${privateText}.${privateText}`] };
  walk(forged, run(forged, turn(q, wire(privateText), 200, chat(privateText))));
});

test("twin, repeated multi-turn samples and limit trials do not inherit the main exchange", () => {
  const q = "openai_chat", p = probe("V3-twin-text", q, { twin: true, samples: 2, expect: { ok: true } });
  const b = { model: privateText, messages: [{ role: "user", content: privateText }] };
  const main = turn(q, b, 200, chat(privateText)), twin = turn(q, { ...b, stream: true }, 429, error), extra = turn(q, b, 422, error);
  const w = walk(p, { ...run(p, main), twin, samples: [{ ir: [main.ir, extra.ir], called: [] }] });
  assert.deepEqual(w.turns.map(x => [x.kind, x.turn, x.sample]), [["main", 1, undefined], ["twin", 1, undefined], ["sample", 1, 2], ["sample", 2, 2]]);
  assert.match(w.turns[1].actualRequest, /stream=true/); assert.match(w.turns[1].actualResponse, /HTTP 429/);
  assert.match(w.turns[3].actualRequest, /未保存原生请求/); assert.match(w.turns[3].actualResponse, /HTTP 422/); assert.match(w.turns[3].label!, /采样 2.*第 2 轮/);
  const lim = probe("LIM-messages-count", q, { limit: { min: 1, max: 20 } });
  const wl = walk(lim, { ...run(lim, twin, extra), limit: { bounded: "range", value: 4, first_reject: 10, var: privateText, trials: [{ n: 1, verdict: "ok", status: 200 }, { n: 10, verdict: "reject", status: 413, message: privateText }, { n: 4, verdict: "ok", status: 201 }] } });
  assert.deepEqual(wl.turns.map(t => [t.kind, t.turn]), [["limit", 1], ["limit", 2], ["limit", 3]]);
  assert.match(wl.turns[1].actualRequest, /n=10/); assert.match(wl.turns[1].actualResponse, /HTTP 413/);
  assert.doesNotMatch(JSON.stringify(wl.turns), /HTTP 429|HTTP 422/);
});

test("schema, custom input, citations, and an unattributed input_invalid expose the requested comparison not payload contents", () => {
  const q = "openai_responses", schema = { type: "object", properties: { [privateText]: { type: "number", minimum: 2 } }, required: [privateText], additionalProperties: false };
  const p = probe("SM-minimum", q, { classify: "schema", request: { messages: [{ role: "user", content: privateText }], response_format: { name: privateText, schema } } });
  const z = walk(p, run(p, turn(q, ADAPTERS[q].render(p.request, "mock"), 400, error)));
  assert.match(z.purpose, /text\.format\.schema.*minimum/); assert.match(z.turns[0].actualResponse, /input_invalid/);
  const c = probe("T3-custom-tool", q, { request: { messages: [{ role: "user", content: privateText }], raw_tools: { [q]: [{ type: "custom", name: privateText, format: { type: "text" } }] } }, expect_first: { ok: true, tool_calls_min: 1 } });
  const wc = walk(c, run(c, turn(q, ADAPTERS[q].render(c.request, "mock"), 400, error)));
  assert.match(wc.turns[0].expectedRequest, /tools\[0\]\.type="custom"/); assert.match(wc.turns[0].expectedResponse, /custom_tool_call.*自由文本/);
  const search = probe("T8-search-responses-sources-filter", q, { expect: { ok: true, server_tool: true, web_citations: true } });
  const ws = walk(search, run(search, turn(q, { input: privateText }, 200, { object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: privateText, annotations: [] }] }] })));
  assert.match(ws.turns[0].expectedResponse, /annotations\[type=url_citation\]/); assert.match(ws.turns[0].actualResponse, /引用数为 0/);
});

test("a bare 200 is not generation proof, and a rejected valid-parameter combination needs a one-setting control", () => {
  const q = "openai_chat", b = { model: "mock", messages: [{ role: "user", content: privateText }] };
  const p = probe("positive", q, { expect: { ok: true } });
  const w = walk(p, run(p, turn(q, b, 200, {})));
  assert.match(w.turns[0].actualResponse, /HTTP 200.*没有从 choices\[\]\.message\.content 读到正文/);
  assert.notEqual(w.verdict, "验证通过");
  const c = probe("CAP-oai-logprobs", q, { expect: { ok: true }, extra: { openai_chat: { logprobs: true, top_logprobs: 3 } } });
  const result = walk(c, run(c, turn(q, { ...b, logprobs: true, top_logprobs: 3 }, 400, error)));
  assert.match(result.turns[0].actualRequest, /logprobs=true.*top_logprobs=3/);
  assert.match(result.next, /logprobs/); assert.notEqual(result.verdict, "已证实差异");
});

test("a malformed imported list cannot use its length property to print private data", () => {
  const q = "openai_chat", p = probe("malformed-import", q, { expect: { ok: true } });
  const b = { model: "mock", messages: [{ role: "user", content: privateText }] };
  const forgedList = { length: privateText };
  Object.assign(p.expect!, { called_tools: forgedList });
  Object.assign(p.request, { attachments: forgedList });
  const failed = turn(q, b, 400, error);
  Object.assign(failed.exchange, { events: forgedList });
  const rejected = walk(p, run(p, failed));
  assert.doesNotMatch(rejected.turns[0].actualResponse, /个 SSE 事件/);
  const streamed = turn(q, b, 200, chat(privateText));
  streamed.exchange.events = [{ t: 1, data: "[DONE]" }];
  Object.assign(streamed.ir, { stream: { events: 1, violations: forgedList, warnings: [] } });
  Object.assign(p, { agent: { then: forgedList } });
  const accepted = walk(p, run(p, streamed));
  assert.match(accepted.turns[0].actualResponse, /实收 1 个 SSE 事件/);
  assert.doesNotMatch(accepted.turns[0].actualResponse, /处流式规则异常/);
});

test("streamed Chat distinguishes received delta frames from the reconstructed message", () => {
  const q = "openai_chat", p = probe("D1-stream-tool-call", q, { request: { stream: true, messages: [{ role: "user", content: privateText }] }, expect: { ok: true, stream_valid: true } });
  const request = ADAPTERS[q].render(p.request, "mock");
  const t = turn(q, request, 200, {});
  const chunk = (delta: Obj, finish_reason: string | null) => JSON.stringify({ id: hiddenID, created: 1, model: "mock", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] });
  const events = [{ t: 1, data: chunk({ role: "assistant", content: privateText }, null) }, { t: 2, data: chunk({}, "stop") }, { t: 3, data: "[DONE]" }];
  delete t.exchange.json;
  t.exchange.events = events;
  t.ir = ADAPTERS[q].parseStream(200, events);
  assert.match(walk(p, run(p, t)).turns[0].actualResponse, /实收 3 个 SSE 事件.*choices\[\]\.delta.*重建.*choices\[\]\.message\.content/s);
  assert.doesNotMatch(walk(p, run(p, turn(q, request, 200, chat(privateText)))).turns[0].actualResponse, /重建/);
});
