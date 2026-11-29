import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSse } from "../src/sse.ts";
import type { Exchange, Probe, ProbeRun, Protocol, SseEvent } from "../src/types.ts";
import { describeWire, errorIssues, requestIssues, wireEndpoint, type WireGuide, type WireRow } from "../src/wire_contracts.ts";

const fixtures = {
  openai_chat: { path: "chat/completions", body: { model: "chat", messages: [{ role: "user", content: "private-prompt" }] } },
  openai_responses: { path: "responses", body: { model: "responses", input: "private-prompt" } },
  anthropic_messages: { path: "messages", body: { model: "claude", max_tokens: 8, messages: [{ role: "user", content: "private-prompt" }] } },
  gemini_generate: { path: "models/gem:generateContent", body: { contents: [{ parts: [{ text: "private-prompt" }] }] } },
};

function run(protocol: Protocol, extra: Partial<Exchange> & { method?: string }, id = "generation"): ProbeRun {
  const { path, body } = fixtures[protocol];
  const exchange: Exchange = {
    url: `https://relay.example/step_plan/v1/${path}`,
    status: 200,
    request_body: body,
    request_headers: { "content-type": "application/json", authorization: "Bearer credential-secret", "anthropic-version": "2023-06-01" },
    headers: { "content-type": "application/json" },
    latency_ms: 0,
    ttfb_ms: 0,
    raw: "",
    ...extra,
  };
  // An older saved turn may have raw exchange evidence without IR.
  return { protocol, run_id: id, probe_id: id, target: "relay", sent_bodies: [], notes: [], turns: [{ exchange } as ProbeRun["turns"][number]] };
}

function probe(protocol: Protocol, id: string, extra: Partial<Probe>): Probe {
  return { id, group: "test", title: "test", protocols: [protocol], oracle: ["shape"], cost: "low", request: { messages: [] }, ...extra };
}

function check(guide: WireGuide, path: string, status: string, checked: number, missing = 0, area?: string): WireRow {
  const row = guide.rows.find((row) => row.path === path && (!area || row.area === area));
  assert.ok(row, path);
  assert.deepEqual([row.status, row.checked, row.missing], [status, checked, missing], `${path}: ${row.observed}`);
  assert.equal(row.samples.length, checked);
  assert.ok(row.impact && row.next);
  return row;
}

const msgBase = { type: "message", id: "msg", model: "claude", role: "assistant", usage: { input_tokens: 4, output_tokens: 1 } };
const chatBase = { object: "chat.completion", id: "cmpl", model: "chat", created: 0 };
const responseBase = { object: "response", id: "resp", model: "responses", created_at: 0 };
const sseHeaders = { "content-type": "text/event-stream; charset=utf-8" };

function frame(value: unknown, event?: string): SseEvent {
  return { data: value === "[DONE]" ? value : JSON.stringify(value), event, t: 0 };
}

void test("requestIssues only returns evidence of structural violations in saved request bodies", () => {
  for (const protocol of Object.keys(fixtures) as Protocol[]) {
    assert.deepEqual(requestIssues(protocol, fixtures[protocol].body), []);
    assert.deepEqual(requestIssues(protocol, undefined), []);
    assert.deepEqual(requestIssues(protocol, { __omitted_bytes: 200_001 }), []);
    assert.ok(requestIssues(protocol, 0).length > 0);
  }
  assert.deepEqual(requestIssues("openai_chat", {
    ...fixtures.openai_chat.body,
    messages: [{ role: "assistant", tool_calls: [{ type: "function", id: "t", function: { name: "f", arguments: "{}" } }] }],
    tools: [{ type: "custom", custom: { name: "c" } }, { type: "function", function: { name: "f" } }],
    reasoning_effort: "model-dependent",
  }), []);
  assert.deepEqual(requestIssues("openai_responses", {
    prompt: { id: "template" },
    tools: [{ type: "function", name: "f", parameters: null }],
  }), []);
  assert.deepEqual(requestIssues("anthropic_messages", {
    ...fixtures.anthropic_messages.body,
    max_tokens: 0,
    messages: [{ role: "system", content: [], output_config: { effort: "low" } }],
    thinking: { type: "adaptive" },
  }), []);
  assert.deepEqual(requestIssues("gemini_generate", {
    ...fixtures.gemini_generate.body,
    tools: [{ function_declarations: [{ name: "f", description: "private-description", parameters: { type: "OBJECT" } }, { name: "g", description: "private-description" }] }],
    generation_config: { response_format: { text: { mime_type: "APPLICATION_JSON", schema: { type: "object" } } } },
  }), []);
  const chat = requestIssues("openai_chat", { model: 42, messages: [{ role: "user" }], tools: [{ type: "function", name: "private-prompt" }] });
  assert.ok(chat.some((issue) => issue.startsWith("model")));
  assert.ok(chat.some((issue) => issue.startsWith("messages")));
  assert.ok(chat.some((issue) => issue.startsWith("tools")));
  assert.ok(!JSON.stringify(chat).includes("private-prompt"));
  assert.ok(requestIssues("openai_responses", { text: { format: { type: "json_schema", name: "x" } } }).length > 0);
  assert.ok(requestIssues("anthropic_messages", { ...fixtures.anthropic_messages.body, max_tokens: "8" }).some((issue) => issue.startsWith("max_tokens")));
  assert.ok(requestIssues("gemini_generate", { contents: [{ role: "user" }] }).some((issue) => issue.startsWith("contents")));
});

void test("Chat reports the actual main and twin rounds with only safe shape evidence", () => {
  const functionArgs = (args: unknown) => ({ ...chatBase, choices: [{ index: 0, finish_reason: "tool_calls", message: {
    role: "assistant", content: null, tool_calls: [{ type: "function", id: "call", function: { name: "f", arguments: args } }],
  } }] });
  const noTools = { ...chatBase, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", annotations: [], content: "private-answer" } }] };
  const first = run("openai_chat", { json: functionArgs('{"private-arg":true}') });
  first.turns.push(run("openai_chat", { json: functionArgs({ a: 1 }) }).turns[0]!);
  first.twin = run("openai_chat", { json: functionArgs("{}") }).turns[0]!;
  const guide = describeWire("openai_chat", [
    first,
    run("openai_chat", { raw: JSON.stringify(noTools), request_body: { ...fixtures.openai_chat.body, tools: [{ type: "function", function: { name: "f" } }] } }),
    run("openai_chat", { status: 404, json: { error: { type: "invalid_request_error", message: "private-rejection", code: null, param: null } } }),
    run("openai_chat", { status: 200, json: { data: [] }, request_body: {} }, "metadata"),
  ], new Map([["metadata", probe("openai_chat", "metadata", { http: { path: "/custom-model-route", method: "GET" } })]]));
  assert.equal(guide.endpoint, "POST /v1/chat/completions");
  check(guide, "{object,id,model,created,choices}", "matched", 4);
  check(guide, "tools[type=function].function.{name,parameters}", "matched", 1);
  const calls = check(guide, "choices[].message.tool_calls[].function.arguments", "mixed", 3);
  assert.deepEqual(calls.samples.map(({ probeId, turn, twin, ok }) => [probeId, turn, !!twin, ok]), [
    ["generation", 1, false, true], ["generation", 2, false, false], ["generation", 1, true, true],
  ]);
  assert.match(calls.samples[1]!.detail!, /function.arguments 是对象，应为字符串/);
  check(guide, "choices[].message.content", "matched", 4);
  check(guide, "choices[].message.annotations[].url_citation", "unassessed", 0);
  check(guide, "error.{type,message,code,param}", "matched", 1);
  const rendered = JSON.stringify(guide);
  assert.doesNotMatch(rendered, /credential-secret|private-(prompt|arg|answer|rejection)/);
});

void test("a generation suffix takes precedence over an auxiliary-looking URL namespace", () => {
  const url = "https://relay.example/models/team/v1/chat/completions";
  const guide = describeWire("openai_chat", [
    run("openai_chat", { method: "POST", url, json: { ...chatBase, choices: [] } }, "generation"),
    run("openai_chat", { method: "GET", url, json: {} }, "get"),
    run("openai_chat", { method: "POST", url, json: {} }, "metadata"),
    run("openai_chat", { method: "POST", url: `${url}/count_tokens`, json: { input_tokens: 12 } }, "count"),
  ], new Map([["metadata", probe("openai_chat", "metadata", { http: { path: "/v1/chat/completions", method: "POST" } })]]));
  const requests = check(guide, "model", "matched", 1);
  const responses = check(guide, "{object,id,model,created,choices}", "matched", 1, 0, "响应");
  assert.deepEqual(requests.samples.map(({ probeId }) => probeId), ["generation"]);
  assert.deepEqual(responses.samples.map(({ probeId }) => probeId), ["generation"]);
});

void test("Chat assesses include_usage at normal stream completion and accepts null intermediate usage", () => {
  const request_body = { ...fixtures.openai_chat.body, stream: true, stream_options: { include_usage: true } };
  const head = { ...chatBase, object: "chat.completion.chunk" };
  const delta = frame({ ...head, choices: [{ index: 0, delta: { content: "answer" }, finish_reason: null }], usage: null });
  const finish = frame({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null });
  const usage = frame({ ...head, choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
  const done = frame("[DONE]");
  const repeated = frame({ ...head, choices: [{ index: 0, delta: {}, finish_reason: null }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } });
  const guide = describeWire("openai_chat", [
    run("openai_chat", { request_body, headers: sseHeaders, events: [delta, finish, usage, done] }, "valid"),
    run("openai_chat", { request_body, headers: sseHeaders, events: [delta, finish, done] }, "omitted"),
    run("openai_chat", { request_body, headers: sseHeaders, events: [repeated, finish, usage, done] }, "repeated"),
    run("openai_chat", { request_body, headers: sseHeaders, events: [repeated] }, "interrupted"),
    run("openai_chat", { headers: sseHeaders, events: [repeated, finish, usage, done] }, "unrequested"),
  ], new Map());
  const row = check(guide, "stream_options.include_usage → choices: [] + usage", "mixed", 3, 1);
  assert.deepEqual(row.samples.map((sample) => [sample.probeId, sample.ok]), [["valid", true], ["omitted", false], ["repeated", false]]);
  assert.match(row.samples[2]!.detail!, /include_usage=true.*2 个帧的 usage 非 null，其中 1 个同时带有非空 choices.*\[DONE\] 前一帧有 choices=\[\]（空数组）/);
  check(guide, "choices[].finish_reason / data: [DONE]", "mixed", 5, 1);
  check(guide, "{object,id,model,created,choices}", "matched", 5, 0, "流式");
  check(guide, "{object,id,model,created,choices}", "unassessed", 0, 0, "响应");
});

void test("Responses reads native incomplete and refusal items and keeps error shapes separate", () => {
  const output = (part: unknown) => [{ type: "message", id: "m", role: "assistant", status: "incomplete", content: [part] }];
  const rawResponse = { ...responseBase, status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
    output: [...output({ type: "output_text", text: "partial", annotations: [] }), { type: "reasoning", id: "rs", summary: [] }] };
  const guide = describeWire("openai_responses", [
    run("openai_responses", { json: rawResponse }),
    run("openai_responses", { json: { ...responseBase, status: "completed", output: output({ type: "refusal", refusal: "safe refusal" }) } }),
    run("openai_responses", { json: { ...responseBase, status: "completed", output: [{ type: "function_call", name: "f", call_id: "call", arguments: 0 }] } }),
    run("openai_responses", { json: { ...responseBase, status: "failed", error: { code: "server_error", message: "error" } } }),
    run("openai_responses", { status: 400, json: { error: { type: "invalid_request_error", message: "error", code: null, param: null } } }),
    run("openai_responses", { headers: sseHeaders, events: [frame({ type: "response.incomplete", sequence_number: 1, response: rawResponse }, "response.incomplete")] }),
  ], new Map());
  check(guide, "status / incomplete_details.reason", "matched", 4);
  check(guide, "output[].content[type=output_text].text", "matched", 2);
  check(guide, "output[].content[type=refusal].refusal", "matched", 1);
  check(guide, "output[type=function_call].{name,call_id,arguments}", "different", 1);
  check(guide, "output[type=reasoning].{id,summary,encrypted_content}", "matched", 2);
  check(guide, "response.completed | response.incomplete | response.failed", "matched", 1);
  check(guide, "error.{type,message,code,param}", "matched", 1);
  check(guide, "status=failed → error.{code,message}", "matched", 1);
});

void test("Anthropic counts missing error structure on rejected generation and skips intentional invalid requests", () => {
  const guide = describeWire("anthropic_messages", [
    run("anthropic_messages", { json: { ...msgBase, stop_reason: "end_turn", content: [{ type: "text", text: "answer" }] } }),
    run("anthropic_messages", { json: { ...msgBase, stop_reason: "tool_use", content: [{ type: "tool_use", id: "tool", name: "f" }] } }),
    run("anthropic_messages", { status: 400, request_body: {}, json: { type: "error", error: { type: "invalid_request_error", message: "error" } } }, "negative"),
    run("anthropic_messages", { status: 400, request_headers: { "content-type": "application/json", "x-api-key": "***" }, json: { message: "not a native envelope" } }),
    run("anthropic_messages", { method: "POST", url: "https://relay.example/models/team/v1/messages/count_tokens", request_body: {}, json: { input_tokens: 12 } }),
    run("anthropic_messages", { status: 400, json: { type: "error", error: { type: "invalid_request_error", message: "limit rejection" } }, request_body: {} }, "limits"),
  ], new Map([
    ["negative", probe("anthropic_messages", "negative", { oracle: ["should_fail"] })],
    ["limits", probe("anthropic_messages", "limits", { limit: { min: 1, max: 8 } })],
  ]));
  check(guide, "anthropic-version", "mixed", 3, 1);
  check(guide, "max_tokens", "matched", 3);
  check(guide, "{type,id,model,role,content}", "matched", 2);
  check(guide, "content[type=tool_use].{id,name,input}", "different", 1, 1);
  const error = check(guide, "{type:error,error:{type,message}}", "mixed", 2, 1);
  const observed = error.samples[1]!.detail!;
  assert.match(observed, /HTTP 400.*type 未出现，应为error/);
  assert.match(observed, /error 未出现，应为对象/);
});

void test("Anthropic distinguishes native event usage from an error ending a stream", () => {
  const lead = frame({ type: "message_start", message: { ...msgBase, content: [], stop_reason: null } }, "message_start");
  const delta = frame({ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 1 } }, "message_delta");
  const stop = frame({ type: "message_stop" }, "message_stop");
  const err = frame({ type: "error", error: { type: "overloaded_error", message: "error" } }, "error");
  const guide = describeWire("anthropic_messages", [
    run("anthropic_messages", { headers: sseHeaders, events: [lead, delta, stop] }),
    run("anthropic_messages", { headers: sseHeaders, events: [lead, err] }),
    run("anthropic_messages", { status: 400, headers: sseHeaders, events: [frame({ message: "unexpected" }, "error")] }),
  ], new Map());
  check(guide, "message_delta.usage.output_tokens", "matched", 1);
  check(guide, "message_start → message_delta → message_stop", "matched", 1);
  check(guide, "{type:error,error:{type,message}}", "mixed", 2, 1);
});

void test("Gemini accepts blocked prompts and optional call args and observes terminal frames from raw SSE", () => {
  const guide = describeWire("gemini_generate", [
    run("gemini_generate", { json: { promptFeedback: { blockReason: "SAFETY" } } }),
    run("gemini_generate", { json: { candidates: [{ content: { parts: [{ functionCall: { name: "f" } }] } }] } }),
    run("gemini_generate", { json: { candidates: [{ content: { parts: [{ functionCall: { name: "f", args: "{}" } }] } }] } }),
    run("gemini_generate", { headers: sseHeaders,
      url: "https://relay.example/v1beta/models/gem:streamGenerateContent?alt=sse&key=gemini-secret",
      raw: 'data: {"candidates":[{"content":{"parts":[{"text":"answer"}]}}]}\n\ndata: {"candidates":[{"finishReason":"STOP"}]}\n\ndata: {"usageMetadata":{"totalTokenCount":3}}\n\n',
    }),
  ], new Map());
  assert.match(guide.endpoint, /POST \/v1beta\/models\/\{model\}:streamGenerateContent\?alt=sse/);
  check(guide, "candidates[] / promptFeedback.blockReason", "matched", 4);
  check(guide, "candidates[].content.parts[].functionCall.{name,args}", "mixed", 2);
  check(guide, "candidates[].finishReason / EOF", "matched", 1);
  check(guide, "usageMetadata.{promptTokenCount,candidatesTokenCount,totalTokenCount}", "matched", 1);
  check(guide, "candidates[].content.parts[].text", "matched", 1);
});

void test("wireEndpoint uses the recorded origin and path and removes credential material", () => {
  const protocol = "openai_chat";
  const example = run(protocol, { url: "https://user:password@relay.example:8443/step_plan/v1/chat/completions?key=query-secret#fragment" });
  example.turns.push(run(protocol, { method: "patch", url: "https://relay.example/key/path-secret/%73k-token-here/header-secret/auth;api_key=matrix-secret/v1/models",
    request_headers: { "x-goog-api-key": "header-secret" },
  }).turns[0]!);
  assert.equal(wireEndpoint(example), "POST https://relay.example:8443/step_plan/v1/chat/completions");
  const second = wireEndpoint(example, undefined, 2);
  assert.match(second ?? "", /^PATCH https:\/\/relay\.example\/key\/.*\/v1\/models$/);
  assert.doesNotMatch(second ?? "", /path-secret|token-here|header-secret|matrix-secret/);
  assert.equal(wireEndpoint(example, probe(protocol, "generation", { http: { path: "/irrelevant" } })), "GET https://relay.example:8443/step_plan/v1/chat/completions");
  assert.equal(wireEndpoint(example, undefined, 3), undefined);
  assert.equal(wireEndpoint(run(protocol, { url: "relay/openai_chat" })), undefined);
  assert.equal(wireEndpoint(run(protocol, { url: "file:///tmp/example" })), undefined);
});

void test("old reports with only a reconstructed stream body produce unassessed rows", () => {
  const old = {
    protocol: "anthropic_messages", target: "relay", probe_id: "missing",
    turns: [{
      exchange: { status: 200 },
      ir: {
        stream: { grammar: "ms md mstop", violations: [], warnings: [], events: 3, done_sentinel: false, usage_chunks: 0 },
        body: { ...msgBase, content: [], stop_reason: "end_turn" },
      },
    }, null],
  } as unknown as ProbeRun;
  const guide = describeWire("anthropic_messages", [old], new Map());
  assert.ok(guide.rows.length > 0);
  assert.ok(guide.rows.every((row) => row.status === "unassessed" && row.checked === 0 && row.source.startsWith("https://")));
  assert.match(guide.rows.find((row) => row.path === "event / data.type")!.observed, /未保留数据帧/);
  assert.equal(wireEndpoint(old), undefined);
});

void test("HTTP ErrorResponse follows the bound OpenAPI status and distinguishes null from omitted keys", () => {
  const body = { error: { type: "invalid_request_error", message: "private-data" } };
  const presentNulls = { error: { ...body.error, code: null, param: null } };
  const negative = probe("openai_chat", "reject", { expect: { ok: false, status: [400] } });
  const guide = describeWire("openai_chat", [
    run("openai_chat", { status: 400, json: body, request_body: { model: "m", messages: [{ role: "wizard" }] } }, "reject"),
    run("openai_chat", { status: 400, json: presentNulls }, "nulls"),
    run("openai_chat", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" }, json: presentNulls }, "bad-media"),
    run("openai_chat", { status: 401, headers: { "content-type": "text/plain" }, json: body }, "documented-text"),
    run("openai_chat", { status: 403, headers: { "content-type": "text/plain" }, json: body }, "documented-403"),
    run("openai_chat", { status: 404, headers: {}, json: undefined }, "route-missing"),
    run("openai_chat", { status: 400, url: "https://relay.example/v1/chat/completions/count_tokens", json: body }, "aux-error"),
  ], new Map([[negative.id, negative]]));
  const row = check(guide, "error.{type,message,code,param}", "mixed", 3, 1);
  assert.deepEqual(row.samples.map((sample) => [sample.probeId, sample.ok]), [["reject", false], ["nulls", true], ["bad-media", false]]);
  assert.match(row.samples[0]!.detail!, /HTTP 400.*error\.code 未出现.*error\.param 未出现/);
  assert.match(row.samples[1]!.detail!, /error\.code 为 null.*error\.param 为 null/);
  assert.match(row.samples[2]!.detail!, /Content-Type=text\/plain，应为application\/json/);
  assert.doesNotMatch(JSON.stringify(guide), /private-data|wizard/);
  const url = "https://relay.example/v1/responses";
  assert.deepEqual(errorIssues("openai_responses", body, 401, "application/json", url), []);
  assert.equal(errorIssues("openai_responses", body, 400, "application/json", url).length, 2);
});

void test("Wire excludes aliases of a single physical batch and confines negative expectations to their own turn", () => {
  const generation = { ...chatBase, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: null } }] };
  const one = run("openai_chat", { json: generation }, "batch-representative");
  one.batch = { id: "shared", size: 2 };
  const alias = { ...one, probe_id: "batch-alias" };
  const multi = run("openai_chat", { json: generation }, "ends-negative");
  multi.turns.push(run("openai_chat", { status: 400, request_body: {}, json: { error: { type: "bad", message: "bad", code: null, param: null } } }).turns[0]!);
  const meta = probe("openai_chat", "ends-negative", { expect: { ok: false, status: [400] } });
  const guide = describeWire("openai_chat", [one, alias, multi], new Map([[meta.id, meta]]));
  const row = check(guide, "model", "matched", 2);
  assert.deepEqual(row.samples.map(({ probeId, turn }) => [probeId, turn]), [["batch-representative", 1], ["ends-negative", 1]]);
  assert.match(row.observed, /共享的 1 条成员记录未重复计数/);
  assert.equal(check(guide, "error.{type,message,code,param}", "matched", 1).samples[0]!.turn, 2);
});

void test("Responses does not substitute SDK output_text for the required raw output array", () => {
  const guide = describeWire("openai_responses", [
    run("openai_responses", { json: { ...responseBase, output_text: "private-answer" } }),
    run("openai_responses", { json: { ...responseBase, output: [{ type: "reasoning", id: "opaque-id", summary: [], encrypted_content: "ciphertext" }] } }),
  ], new Map());
  const envelope = check(guide, "{object,id,model,created_at,output}", "mixed", 2, 1);
  assert.match(envelope.samples[0]!.detail!, /output 未出现，应为数组/);
  const reasoning = check(guide, "output[type=reasoning].{id,summary,encrypted_content}", "matched", 1);
  assert.doesNotMatch(JSON.stringify(reasoning), /opaque-id|ciphertext/);
  check(guide, "output[].content[type=output_text].text", "unassessed", 0);
});

void test("a complete Gemini stream can use a JSON array instead of SSE", () => {
  const guide = describeWire("gemini_generate", [run("gemini_generate", {
    url: "https://relay.example/v1beta/models/gem:streamGenerateContent",
    request_headers: { accept: "text/event-stream" },
    json: [{ candidates: [{ content: { parts: [{ text: "private-answer" }] } }] }, { candidates: [{ finishReason: "STOP" }] }],
  })], new Map());
  check(guide, "candidates[].content.parts[].text", "matched", 1);
  check(guide, "Content-Type", "unassessed", 0, 0, "流式");
  assert.match(check(guide, "error.{code,status,message,details}", "unassessed", 0).next, /故意传一个错型参数/);
  assert.match(check(guide, "candidates[].finishReason / EOF", "unassessed", 0).next, /:streamGenerateContent\?alt=sse/);
});

void test("Chat takes [DONE] framing from raw SSE even when the collector flushed it at EOF", () => {
  const head = { ...chatBase, object: "chat.completion.chunk" };
  const finish = { ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null };
  const usage = { ...head, choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } };
  const request_body = { ...fixtures.openai_chat.body, stream: true, stream_options: { include_usage: true } };
  const raw = `data: ${JSON.stringify(finish)}\r\n\r\ndata: ${JSON.stringify(usage)}\r\n\r\ndata: [DONE]\r\n`;
  const events = parseSse(raw);
  assert.equal(events.at(-1)?.data, "[DONE]");
  for (const captured of [undefined, events]) {
    const guide = describeWire("openai_chat", [run("openai_chat", { request_body, headers: sseHeaders, raw, events: captured })], new Map());
    const row = check(guide, "stream_options.include_usage → choices: [] + usage", "unassessed", 0);
    assert.match(row.observed, /1 轮已开启但缺少完整帧或正常结束/);
    check(guide, "choices[].finish_reason / data: [DONE]", "different", 1, 1);
  }
  const complete = describeWire("openai_chat", [run("openai_chat", { request_body, headers: sseHeaders, raw: raw + "\r\n", events })], new Map());
  check(complete, "stream_options.include_usage → choices: [] + usage", "matched", 1);
});
