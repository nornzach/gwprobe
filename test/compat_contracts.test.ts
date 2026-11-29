import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { capabilityCoverage } from "../src/capabilities.ts";
import { webCitations } from "../src/citations.ts";
import { loadProbes } from "../src/config.ts";
import { checkKeyOrder, validate } from "../src/jsonschema.ts";
import { startMock } from "../src/mock/server.ts";
import { evaluate } from "../src/oracle.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { runProbe } from "../src/runner.ts";
import { coverage, specDiff } from "../src/spec.ts";
import { parseSse } from "../src/sse.ts";
import type { Obj, Probe, Protocol, ResponseIR } from "../src/types.ts";
import { PROBES, describeFindings, has, mockTarget, probeOnce } from "./helpers/suite.ts";

const frames = (...values: (Obj | string)[]) => parseSse(values.map((v) => `data: ${typeof v === "string" ? v : JSON.stringify(v)}\n\n`).join(""));

test("Chat interleaves distinct candidates, including matching tool indices and independent finishes", () => {
  const delta = (index: number, fields: Obj, finish_reason: string | null = null) => ({ index, delta: fields, finish_reason });
  const call = (id: string, name: string, args: string) => ({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: args } }] });
  const ir = ADAPTERS.openai_chat.parseStream(200, frames(
    { choices: [delta(1, { content: "second ", ...call("call_b", "get_time", '{"c":') }), delta(0, { content: "first ", ...call("call_a", "get_weather", '{"c":') })] },
    { choices: [delta(0, { content: "answer", tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }, "tool_calls")] },
    { choices: [{ ...delta(1, { content: "answer", tool_calls: [{ index: 0, function: { arguments: '"Tokyo"}' } }] }, "length"), logprobs: { content: [{ token: "answer" }] } }] },
    { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } }, "[DONE]",
  ));
  assert.deepEqual(ir.stream?.violations, []);
  assert.deepEqual(ir.candidates?.map((c) => [c.index, c.text, c.tool_calls[0].id, c.tool_calls[0].arguments?.c, c.finish]), [
    [0, "first answer", "call_a", "Paris", "tool_call"], [1, "second answer", "call_b", "Tokyo", "length"],
  ]);
  assert.equal(ir.body.choices[1].logprobs.content[0].token, "answer");
  const sync = ADAPTERS.openai_chat.parse(200, { ...ir.body, choices: ir.body.choices.toReversed() });
  assert.equal(sync.text, "first answer");
});

test("Gemini preserves indexed candidates, signed parts and evidence across frames", () => {
  const adapter = ADAPTERS.gemini_generate;
  const ir = adapter.parseStream(200, frames(
    { candidates: [{ index: 1, content: { parts: [{ text: "B" }] }, finishReason: "MAX_TOKENS" }, { index: 0, content: { parts: [{ text: "北京" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/one" } }] } }], usageMetadata: { promptTokenCount: 7 } },
    { candidates: [{ index: 0, content: { parts: [{ text: "", thoughtSignature: "opaque" }] }, urlContextMetadata: { urlMetadata: [{ retrievedUrl: "https://example.com" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/two" } }], groundingSupports: [{ segment: { partIndex: 0, startIndex: 3, endIndex: 6, text: "京" }, groundingChunkIndices: [1] }] }, finishReason: "STOP" }], usageMetadata: { candidatesTokenCount: 3, toolUsePromptTokenCount: 2, totalTokenCount: 12 } },
  ));
  assert.deepEqual(ir.stream?.violations, []);
  assert.deepEqual(ir.candidates?.map((c) => [c.index, c.text, c.finish]), [[0, "北京", "stop"], [1, "B", "length"]]);
  assert.equal(ir.body.candidates[0].content.parts[1].thoughtSignature, "opaque");
  assert.equal(ir.body.candidates[0].urlContextMetadata.urlMetadata[0].retrievedUrl, "https://example.com");
  assert.equal(ir.stream?.usage_chunks, 2);
  assert.equal(ir.metrics.tool_input, 2);
  assert.deepEqual(webCitations("gemini_generate", ir.body), { links: [{ text: "京", url: "https://example.com/two" }], issues: [] });
  const bad = structuredClone(ir.body);
  bad.candidates[0].groundingMetadata.groundingSupports[0].groundingChunkIndices = [3];
  assert.match(webCitations("gemini_generate", bad).issues.join(" "), /invalid groundingChunkIndices/);
  bad.candidates[0].groundingMetadata.groundingSupports[0].segment.startIndex = 2;
  assert.match(webCitations("gemini_generate", bad).issues.join(" "), /UTF-8 byte range/);
  const blocked = adapter.parseStream(200, frames({ promptFeedback: { blockReason: "BLOCKLIST" } }));
  assert.deepEqual(blocked.stream?.violations, []);
  assert.equal(blocked.finish, "content_filter");
  assert.equal(blocked.finish_raw, "BLOCKLIST");
});

test("Responses checks text and annotations against the final snapshot", () => {
  const annotation = { type: "url_citation", start_index: 0, end_index: 4, url: "https://example.com/a", title: "A" };
  const part = { type: "output_text", annotations: [annotation], text: "beta" };
  const item = { id: "msg_a", type: "message", role: "assistant", content: [part] };
  const at = { output_index: 0, content_index: 0, item_id: item.id };
  const feed = (last: Obj) => ADAPTERS.openai_responses.parseStream(200, frames(...[
    { type: "response.created", response: { id: "resp_a", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.content_part.added", ...at, part: { ...part, text: "", annotations: [] } },
    { type: "response.output_text.delta", ...at, delta: "be" },
    { type: "response.output_text.delta", ...at, delta: "ta" },
    { type: "response.output_text.annotation.added", ...at, annotation_index: 0, annotation },
    { type: "response.output_text.done", ...at, text: "beta" },
    { type: "response.content_part.done", ...at, part },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_a", status: "completed", output: [last] } },
  ].map((v, sequence_number) => ({ ...v, sequence_number }))));
  assert.deepEqual(feed(item).stream?.violations, []);
  const corrupt = { ...item, content: [{ ...part, text: "zeta", annotations: [] }] };
  const issues = feed(corrupt).stream?.violations.join("\n") ?? "";
  assert.match(issues, /text changed/);
  assert.match(issues, /annotations\[0\] missing/);
});

test("schema contracts distinguish key order from values and enforce dependencies", () => {
  const schema = { type: "OBJECT", properties: { note: { type: "STRING" }, "1": { type: "INTEGER" } }, propertyOrdering: ["note", "1"] };
  assert.deepEqual(checkKeyOrder('{"note":"escaped \\\"x\\\" : value","1":2}', schema, "gemini_generate"), []);
  assert.match(checkKeyOrder('{"1":2,"note":"value"}', schema, "gemini_generate").join(" "), /property order/);
  const dep = { type: "object", dependentSchemas: { flag: { required: ["detail"] } } };
  assert.deepEqual(validate({ flag: true, detail: "present" }, dep), []);
  assert.match(validate({ flag: true }, dep).join(" "), /missing required "detail"/);
});

test("committed AUTO probes send arrays with usable siblings and media matching its MIME type", () => {
  const gems = loadProbes("packs/auto/probes").filter((p) => p.id.startsWith("AUTO-gem-"));
  const fixture = (field: string) => gems.find((p) => p.covers?.includes(`gemini|${field}`))?.extra?.gemini_generate;
  for (const p of gems) for (const key of ["tools", "safetySettings"]) {
    const extra = p.extra?.gemini_generate;
    if (extra && key in extra) assert.ok(Array.isArray(extra[key]), p.id);
  }
  assert.equal(fixture("FunctionDeclaration.description")?.tools[0].functionDeclarations[0].name, "lookup");
  assert.equal(fixture("SafetySetting.threshold")?.safetySettings[0].category, "HARM_CATEGORY_HARASSMENT");
  assert.equal(fixture("Part.text")?.contents[0].role, "user");
  const checks = { jpeg: "ffd8ff", gif: "47494638", png: "89504e47", webp: "52494646" };
  const ant = loadProbes("packs/auto/probes").filter((p) => p.id.startsWith("AUTO-ant-"));
  for (const [type, magic] of Object.entries(checks)) {
    const key = `anthropic|BetaBase64ImageSourceParam.media_type=image/${type}`;
    const emitted = ant.find((p) => p.covers?.includes(key))?.extra?.anthropic_messages?.messages;
    const source = emitted?.[0].content[0].source;
    assert.equal(source?.media_type, `image/${type}`);
    assert.ok(Buffer.from(source.data, "base64").toString("hex").startsWith(magic), type);
  }
});

test("positive logprob and nested Anthropic tool fixtures include their required fields", () => {
  const generated = loadProbes("packs/auto/probes");
  for (const id of ["AUTO-oai-chat-CreateChatCompletionRequest-top-logprobs", "AUTO-oai-sdk-chat-CompletionCreateParamsBase-top-logprobs"]) {
    const body = generated.find((p) => p.id === id)?.extra?.openai_chat;
    assert.equal(body?.logprobs, true, id);
    assert.equal(body?.top_logprobs, 1, id);
  }
  const block = generated.find((p) => p.id === "AUTO-ant-BetaAdvisorTool20260301-name")?.extra?.anthropic_messages?.messages?.[0]?.content?.[0];
  assert.equal(block?.type, "compaction");
  const addition = block?.tool_changes?.[0];
  assert.equal(addition?.type, "tool_addition");
  assert.equal(addition?.tool?.type, "tool_definition");
  assert.equal(addition?.tool?.definition?.type, "advisor_20260301");
  assert.equal(addition?.tool?.definition?.name, "advisor");
});

test("name matches and handwritten status-only probes cannot close a coverage gap", () => {
  const leaf = { vendor: "gemini" as const, owner: "ToolConfig", name: "mode", kind: "field" as const, surfaces: ["POST models.generateContent"] };
  const [row] = coverage([leaf], "a mode happened to appear in the adapter");
  assert.equal(row.mode, "name");
  assert.deepEqual(specDiff([row], []).uncovered.map((r) => r.key), ["gemini|ToolConfig.mode"]);
  assert.equal(specDiff([row], [{ owner: "ToolConfig", reason: "fixture exclusion" }]).excluded[0].reason, "fixture exclusion");
  const pass: Probe = { ...PROBES[0], capability: "test", expect_first: undefined, expect: { ok: true }, followup: undefined };
  assert.equal(capabilityCoverage([{ id: "test", vendor: "gemini" }], [pass])[0].state, "accept_only");
});

test("parallel results and citation targets fail when a relay swaps only payloads", async (t) => {
  const mock = await startMock({ port: 0 });
  t.after(() => mock.close());
  for (const protocol of Object.keys(ADAPTERS) as Protocol[]) {
    const clean = await probeOnce(mockTarget("clean", mock.url, mock.url), "G3-parallel-reverse-results", protocol);
    assert.deepEqual(clean.findings, [], describeFindings(clean.findings));
  }
  const relay = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const results: Obj[] = body.messages?.filter((m: Obj) => m.role === "tool") ?? [];
    if (results.length === 2) [results[0].content, results[1].content] = [results[1].content, results[0].content];
    const upstream = await fetch(mock.url + req.url, { method: "POST", headers: { authorization: "Bearer mock", "content-type": "application/json" }, body: JSON.stringify(body) });
    const output = await upstream.json() as Obj;
    const annotations = output.choices?.[0]?.message?.annotations;
    if (annotations?.length === 2) [annotations[0].url_citation.url, annotations[1].url_citation.url] = [annotations[1].url_citation.url, annotations[0].url_citation.url];
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(JSON.stringify(output));
  });
  const listening = Promise.withResolvers<void>();
  relay.once("error", listening.reject);
  relay.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  t.after(async () => {
    const closed = Promise.withResolvers<void>();
    relay.close((error) => error ? closed.reject(error) : closed.resolve());
    await closed.promise;
  });
  const target = mockTarget("exchanged", `http://127.0.0.1:${(relay.address() as AddressInfo).port}`, mock.url);
  const calls = await probeOnce(target, "G3-parallel-reverse-results", "openai_chat");
  assert.match(calls.run.turns[1].ir.text, /Paris: 21/);
  assert.ok(has(calls.findings, "SEMANTIC_DEGRADED", "Paris"), describeFindings(calls.findings));
  const citations = await probeOnce(target, "T1-web-search-sync", "openai_chat");
  assert.ok(has(citations.findings, "RESPONSE_REWRITE", "citation text/source"), describeFindings(citations.findings));
});

test("native null survives template expansion and wire rendering, and omissions stay omitted", async (t) => {
  const mock = await startMock({ port: 0 });
  t.after(() => mock.close());
  const target = mockTarget("clean", mock.url, mock.url);
  const base = PROBES.find((p) => p.id === "F2-malformed-request")!;
  const omitted = await runProbe(base, target, "anthropic_messages");
  assert.equal(Object.hasOwn(omitted.sent_bodies[0], "max_tokens"), false);
  const raw: Probe = { ...base, omit: undefined, extra: { anthropic_messages: { max_tokens: null } }, raw: { protocol: "anthropic_messages", body: { max_tokens: 16, metadata: null, messages: [{ role: "user", content: "hello" }] } } };
  const sent = await runProbe(raw, target, "anthropic_messages");
  assert.equal(sent.turns[0].exchange.request_body.max_tokens, null);
  assert.equal(sent.turns[0].exchange.request_body.metadata, null);
  assert.equal(sent.mock?.[0].body.max_tokens, null);
  const positive = { ...raw, id: "AUTO-test-positive", oracle: ["baseline_diff"] as const, expect: undefined };
  const report = evaluate({ ...positive, oracle: [...positive.oracle] }, sent, sent);
  assert.ok(has(report, "INCONCLUSIVE", "baseline also rejected"), describeFindings(report));
});

test("Claude stream keeps tool and billing extensions, including cache-duration reconciliation", () => {
  const d = (type: string, value: Obj = {}) => ({ type, ...value });
  const events = parseSse([
    d("message_start", { message: { id: "msg_cache", model: "mock-model", content: [], usage: { input_tokens: 5, cache_read_input_tokens: 3 } } }),
    d("ping"),
    d("message_delta", { delta: { stop_reason: "refusal", stop_details: { type: "refusal" } }, context_management: { applied_edits: [{ type: "clear_thinking_20251015" }] }, usage: { output_tokens: 2, cache_creation_input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 7 } } }),
    d("message_stop"),
  ].map((x: Obj) => `event: ${x.type}\ndata: ${JSON.stringify(x)}\n\n`).join(""));
  const ir: ResponseIR = ADAPTERS.anthropic_messages.parseStream(200, events);
  assert.deepEqual(ir.stream?.violations, []);
  assert.equal(ir.finish, "refusal");
  assert.equal(ir.body.stop_details.type, "refusal");
  assert.equal(ir.body.context_management.applied_edits[0].type, "clear_thinking_20251015");
  assert.equal(ir.metrics.input, 18);
  assert.equal(ir.metrics.cache_write_5m, 3);
  assert.equal(ir.metrics.cache_write_1h, 7);
});

test("structured output reports an invalid value but preserves refusal and truncation outcomes", async (t) => {
  const mock = await startMock({ port: 0 });
  t.after(() => mock.close());
  const target = mockTarget("schema", mock.url, mock.url);
  const good = PROBES.find((p) => p.id === "E4-json-schema-output")!;
  const run = await runProbe(good, target, "openai_chat");
  const wire = structuredClone(run.turns[0].ir.body);
  wire.choices[0].message.content = '{"name":"Ada","age":"36"}';
  run.turns[0].ir = ADAPTERS.openai_chat.parse(200, wire);
  assert.ok(has(evaluate(good, run), "SEMANTIC_DEGRADED", "type string is not integer"));
  for (const [key, outcome] of [["refusal", "refusal"], ["truncated", "length"]]) {
    const template = PROBES.find((p) => p.id === `E6-structured-${key}`)!;
    const probe: Probe = { ...template, classify: "schema", expect: { ...template.expect, schema_valid: true } };
    const result = await runProbe(probe, target, "openai_responses");
    const findings = evaluate(probe, result);
    assert.equal(result.outcome, outcome);
    assert.ok(has(findings, "INCONCLUSIVE", "structured output ended"), describeFindings(findings));
    assert.equal(has(findings, "SEMANTIC_DEGRADED"), false);
  }
});
