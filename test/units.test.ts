import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderSse, type Resolved } from "../src/mock/render.ts";
import { ADAPTERS } from "../src/protocols/index.ts";
import { checkAnthropicStrict, checkOpenAIStrict, schemaKeywords } from "../src/schema_rules.ts";
import { SseParser, parseSse } from "../src/sse.ts";
import { compressTokens, deepMerge, shapeOf } from "../src/util.ts";

describe("sse", () => {
  test("parses event/data lines, CRLF, comments, multi-line data", () => {
    const evs = parseSse(": keep-alive\r\nevent: ping\r\ndata: {\"a\":1}\r\n\r\ndata: line1\ndata: line2\n\n");
    assert.equal(evs.length, 2);
    assert.equal(evs[0].event, "ping");
    assert.equal(evs[0].data, '{"a":1}');
    assert.equal(evs[1].data, "line1\nline2");
  });
  test("handles frames split across chunks", () => {
    const p = new SseParser();
    const out = [...p.push("data: {\"x\""), ...p.push(":2}\n"), ...p.push("\n"), ...p.end()];
    assert.deepEqual(out.map((e) => e.data), ['{"x":2}']);
  });
});

describe("schema rules", () => {
  test("OpenAI strict: root anyOf, missing additionalProperties, optional property", () => {
    const v = checkOpenAIStrict({ type: "object", properties: { a: { type: "string" } } }).map((x) => x.msg);
    assert.ok(v.some((m) => m.includes("additionalProperties")));
    assert.ok(v.some((m) => m.includes("missing: a")));
    assert.ok(checkOpenAIStrict({ anyOf: [] }).some((x) => x.msg.includes("root")));
    assert.equal(checkOpenAIStrict({ type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }).length, 0);
  });
  test("Anthropic: numeric constraints rejected, missing additionalProperties only warned", () => {
    const v = checkAnthropicStrict({ type: "object", properties: { n: { type: "integer", minimum: 0 } } });
    assert.ok(v.some((x) => x.level === "error" && x.msg.includes("minimum")));
    assert.ok(v.some((x) => x.level === "warn" && x.msg.includes("additionalProperties")));
  });
  test("schemaKeywords ignores property names", () => {
    const k = schemaKeywords({ type: "object", properties: { minimum: { type: "string" } } });
    assert.ok(k.has("properties") && k.has("type") && !k.has("minimum"));
  });
});

describe("util", () => {
  test("deepMerge deletes keys patched with null", () => {
    assert.deepEqual(deepMerge({ a: 1, b: { c: 2, d: 3 } }, { a: null, b: { d: null, e: 4 } }), { b: { c: 2, e: 4 } });
  });
  test("compressTokens folds runs", () => {
    assert.equal(compressTokens(["R", "T", "T", "S0", "A0", "A0", "F", "D"]), "R T+ S0 A0+ F D");
  });
  test("shapeOf collapses arrays", () => {
    const s = shapeOf({ a: [{ b: 1 }, { b: "x" }] });
    assert.deepEqual([...s.get("$.a[].b")!], ["number", "string"]);
  });
});

const sample: Resolved = {
  text: "hi",
  calls: [{ id: "call_1", item_id: "fc_1", name: "get_weather", args_str: '{"city":"Paris"}', args_obj: { city: "Paris" } }],
  finish: "tool",
  input_tokens: 10,
  output_tokens: 5,
  cached_tokens: 0,
  reasoning_tokens: 0,
};

describe("stream reducers", () => {
  test("chat: clean stream has no violations and reconstructs the call", () => {
    const ir = ADAPTERS.openai_chat.parseStream(200, parseSse(renderSse("openai_chat", sample, "m", true)));
    assert.deepEqual(ir.stream?.violations, []);
    assert.equal(ir.tool_calls[0].arguments?.city, "Paris");
    assert.equal(ir.stream?.usage_chunks, 1);
    assert.equal(ir.finish, "tool_call");
  });
  test("chat: detects id change, broken JSON and missing [DONE]", () => {
    let sse = renderSse("openai_chat", sample, "m", false).replace("data: [DONE]\n\n", "");
    sse = sse.replace('"arguments":"{\\"city', '"arguments":"{city');
    sse += `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_OTHER" }] } }] })}\n\n`;
    const v = ADAPTERS.openai_chat.parseStream(200, parseSse(sse)).stream!.violations.join("\n");
    assert.match(v, /missing \[DONE\]/);
    assert.match(v, /id changed/);
    assert.match(v, /not valid JSON/);
  });
  test("anthropic: clean stream, then missing message_stop", () => {
    const sse = renderSse("anthropic_messages", sample, "m", false);
    const ok = ADAPTERS.anthropic_messages.parseStream(200, parseSse(sse));
    assert.deepEqual(ok.stream?.violations, []);
    assert.equal(ok.tool_calls[0].arguments_type, "object");
    const bad = ADAPTERS.anthropic_messages.parseStream(200, parseSse(sse.replace(/event: message_stop\n[^\n]*\n\n/, "")));
    assert.ok(bad.stream?.violations.includes("no message_stop"));
  });
  test("responses: clean stream, then delta/done mismatch", () => {
    const sse = renderSse("openai_responses", sample, "m", false);
    const ok = ADAPTERS.openai_responses.parseStream(200, parseSse(sse));
    assert.deepEqual(ok.stream?.violations, []);
    assert.equal(ok.tool_calls[0].id, "call_1");
    const bad = ADAPTERS.openai_responses.parseStream(200, parseSse(sse.replace('"delta":"{\\"ci', '"delta":"{\\"XX')));
    assert.ok(bad.stream?.violations.some((x) => x.includes("do not concatenate")));
  });
});

test("model echo: normalization ignores provider prefix, date suffix and dots but not the model family", async () => {
  const { normalizeModelName } = await import("../src/oracle.ts");
  assert.equal(normalizeModelName("anthropic/claude-sonnet-4.5"), normalizeModelName("claude-sonnet-4-5-20250929"));
  assert.equal(normalizeModelName("gpt-4o-2024-08-06"), normalizeModelName("gpt-4o"));
  assert.notEqual(normalizeModelName("claude-sonnet-4-5"), normalizeModelName("claude-haiku-3-5"));
});

test("shapeOf treats undefined-valued keys as absent (snapshot baselines lose them in JSON)", async () => {
  const { shapeOf } = await import("../src/util.ts");
  assert.deepEqual([...shapeOf({ a: 1, usage: undefined }).keys()], [...shapeOf(JSON.parse(JSON.stringify({ a: 1, usage: undefined }))).keys()]);
});
