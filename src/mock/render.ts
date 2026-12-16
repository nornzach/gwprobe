// 把解析后的剧本渲染成各协议的官方形状（非流式 JSON 与 SSE）。
import type { Obj, Protocol } from "../types.ts";
import { randHex, splitParts } from "../util.ts";

export interface ResolvedCall {
  id: string;
  item_id: string;
  name: string;
  args_str: string;
  /** 参数能解析为对象时才有 */
  args_obj?: Obj;
  /** 自定义（自由文本）工具调用：args_str 就是输入文本 */
  custom?: boolean;
}

export interface Resolved {
  /** Responses 的 response id（供 previous_response_id 续写） */
  response_id?: string;
  text?: string;
  refusal?: string;
  thinking?: string;
  signature?: string;
  calls: ResolvedCall[];
  finish: "stop" | "length" | "tool" | "pause";
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  reasoning_tokens: number;
  /** 请求里带的、需要在响应里体现的可选特性 */
  feat?: { logprobs?: number; prediction?: boolean; background?: boolean; thoughts?: boolean; safety?: boolean; candidates?: number; web_sources?: boolean; server_invocations?: boolean; service_tier?: string; url_context?: boolean; web_fetch?: boolean };
  /** 服务端执行了 web search */
  search?: { queries: string[]; sources: { title: string; url: string; text: string }[] };
  search_error?: string;
}

const now = () => Math.floor(Date.now() / 1000);
const sse = (frames: Obj[], named: boolean) => frames.map((f) => (named ? `event: ${f.type}\n` : "") + `data: ${JSON.stringify(f)}\n\n`).join("");

// ---------- OpenAI Chat ----------

function chatToolCalls(r: Resolved) {
  return r.calls.map((c, i) =>
    c.custom
      ? { id: c.id, type: "custom", custom: { name: c.name, input: c.args_str } }
      : {
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.args_str },
          // 仿 Gemini OpenAI 兼容层：签名挂在第一个工具调用上
          ...(r.signature && i === 0 ? { extra_content: { google: { thought_signature: r.signature } } } : {}),
        },
  );
}

const chatFinish = (r: Resolved) => (r.finish === "tool" ? "tool_calls" : r.finish === "pause" ? "stop" : r.finish);
const chatUsage = (r: Resolved) => ({
  prompt_tokens: r.input_tokens,
  completion_tokens: r.output_tokens,
  total_tokens: r.input_tokens + r.output_tokens,
  prompt_tokens_details: { cached_tokens: r.cached_tokens },
  completion_tokens_details: { reasoning_tokens: r.reasoning_tokens, ...(r.feat?.prediction ? { accepted_prediction_tokens: 0, rejected_prediction_tokens: 0 } : {}) },
});

function chatJson(r: Resolved, model: string): Obj {
  return {
    id: `chatcmpl-${randHex(12)}`,
    object: "chat.completion",
    created: now(),
    model,
    choices: Array.from({ length: r.feat?.candidates ?? 1 }, (_, index) => ({
      index,
      message: {
        role: "assistant",
        content: r.text == null ? null : index ? `${r.text} (${index + 1})` : r.text,
        refusal: r.refusal ?? null,
        ...(r.thinking ? { reasoning_content: r.thinking } : {}),
        ...(r.calls.length ? { tool_calls: chatToolCalls(r) } : {}),
        ...(r.search ? { annotations: r.search.sources.map((s, i) => ({ type: "url_citation", url_citation: { url: s.url, title: s.title, start_index: i, end_index: i + 1 } })) } : {}),
      },
      finish_reason: chatFinish(r),
      logprobs: r.feat?.logprobs === undefined ? null : { content: [{ token: "OK", logprob: -0.01, bytes: [79, 75], top_logprobs: Array.from({ length: r.feat.logprobs }, (_, i) => ({ token: i ? `alt${i}` : "OK", logprob: -0.01 - i, bytes: null })) }], refusal: null },
    })),
    usage: chatUsage(r),
  };
}

function chatSse(r: Resolved, model: string, includeUsage: boolean): string {
  const base = { id: `chatcmpl-${randHex(12)}`, object: "chat.completion.chunk", created: now(), model };
  const u = includeUsage ? { usage: null } : {};
  const chunks: Obj[] = [];
  let index = 0;
  const delta = (d: Obj, finish: string | null = null) => chunks.push({ ...base, choices: [{ index, delta: d, finish_reason: finish }], ...u });
  delta({ role: "assistant", content: "", refusal: null });
  for (const part of r.thinking ? splitParts(r.thinking, 2) : []) delta({ reasoning_content: part });
  for (const part of r.text ? splitParts(r.text, r.text.length > 120 ? 6 : 2) : []) delta({ content: part });
  if (r.refusal) for (const part of splitParts(r.refusal, 2)) delta({ refusal: part });
  const tcs = chatToolCalls(r);
  tcs.forEach((tc: Obj, i) => {
    const args: string = tc.type === "custom" ? tc.custom.input : tc.function.arguments;
    const name: string = tc.type === "custom" ? tc.custom.name : tc.function.name;
    delta({ tool_calls: [{ index: i, id: tc.id, type: tc.type, [tc.type]: { name, [tc.type === "custom" ? "input" : "arguments"]: "" }, ...(tc.extra_content ? { extra_content: tc.extra_content } : {}) }] });
    for (const frag of splitParts(args, 3)) delta({ tool_calls: [{ index: i, [tc.type]: { [tc.type === "custom" ? "input" : "arguments"]: frag } }] });
  });
  if (r.search) delta({ annotations: r.search.sources.map((s, i) => ({ type: "url_citation", url_citation: { url: s.url, title: s.title, start_index: i, end_index: i + 1 } })) });
  delta({}, chatFinish(r));
  for (index = 1; index < (r.feat?.candidates ?? 1); index++) {
    delta({ role: "assistant", content: r.text ? `${r.text} (${index + 1})` : "" });
    delta({}, chatFinish(r));
  }
  if (includeUsage) chunks.push({ ...base, choices: [], usage: chatUsage(r) });
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
}

// ---------- Anthropic Messages ----------

function anthropicSearchBlocks(r: Resolved): Obj[] {
  if (!r.search) return [];
  const id = `srvtoolu_${randHex(10)}`;
  return [
    { type: "server_tool_use", id, name: r.feat?.web_fetch ? "web_fetch" : "web_search", input: r.feat?.web_fetch ? { url: r.search.sources[0]?.url } : { query: r.search.queries[0] ?? "" } },
    {
      type: r.feat?.web_fetch ? "web_fetch_tool_result" : "web_search_tool_result",
      tool_use_id: id,
      content: r.search_error
        ? { type: r.feat?.web_fetch ? "web_fetch_tool_result_error" : "web_search_tool_result_error", error_code: r.search_error }
        : r.feat?.web_fetch
          ? { type: "web_fetch_result", url: r.search.sources[0]?.url, content: { type: "document", source: { type: "text", media_type: "text/plain", data: r.search.sources[0]?.text } } }
          : r.search.sources.map((s) => ({ type: "web_search_result", url: s.url, title: s.title, encrypted_content: `enc_${randHex(8)}`, page_age: null })),
    },
  ];
}

function anthropicContent(r: Resolved): Obj[] {
  const content: Obj[] = [];
  if (r.thinking) content.push({ type: "thinking", thinking: r.thinking, signature: r.signature ?? "" });
  content.push(...anthropicSearchBlocks(r));
  if (r.text) {
    content.push({
      type: "text",
      text: r.text,
      ...(r.search && !r.search_error && !r.feat?.web_fetch ? { citations: r.search.sources.map((s) => ({ type: "web_search_result_location", url: s.url, title: s.title, cited_text: s.text.slice(0, 80), encrypted_index: `idx_${randHex(6)}` })) } : {}),
    });
  }
  // 官方非流式 input 永远是对象；非法参数在这里退化为 {}（流式才会把原始片段吐出去）
  for (const c of r.calls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.args_obj ?? (c.custom ? { input: c.args_str } : {}) });
  return content;
}

const anthropicStop = (r: Resolved) => (r.refusal ? "refusal" : r.finish === "tool" ? "tool_use" : r.finish === "length" ? "max_tokens" : r.finish === "pause" ? "pause_turn" : "end_turn");
const anthropicUsage = (r: Resolved) => ({
  input_tokens: Math.max(r.input_tokens - r.cached_tokens, 0),
  output_tokens: r.output_tokens,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: r.cached_tokens,
  ...(r.thinking ? { output_tokens_details: { thinking_tokens: r.reasoning_tokens } } : {}),
});

function anthropicJson(r: Resolved, model: string): Obj {
  return {
    id: `msg_${randHex(12)}`,
    type: "message",
    role: "assistant",
    model,
    content: anthropicContent(r),
    stop_reason: anthropicStop(r),
    stop_sequence: null,
    usage: anthropicUsage(r),
  };
}

function anthropicSse(r: Resolved, model: string): string {
  const frames: Obj[] = [];
  const msg = anthropicJson(r, model);
  frames.push({
    type: "message_start",
    message: { ...msg, content: [], stop_reason: null, stop_sequence: null, usage: { ...msg.usage, output_tokens: 1 } },
  });
  frames.push({ type: "ping" });
  let index = 0;
  for (const block of msg.content as Obj[]) {
    const i = index++;
    if (block.type === "thinking") {
      frames.push({ type: "content_block_start", index: i, content_block: { type: "thinking", thinking: "", signature: "" } });
      frames.push({ type: "content_block_delta", index: i, delta: { type: "thinking_delta", thinking: block.thinking } });
      frames.push({ type: "content_block_delta", index: i, delta: { type: "signature_delta", signature: block.signature } });
    } else if (block.type === "text") {
      frames.push({ type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
      for (const part of splitParts(block.text, block.text.length > 120 ? 6 : 2)) frames.push({ type: "content_block_delta", index: i, delta: { type: "text_delta", text: part } });
      for (const c of block.citations ?? []) frames.push({ type: "content_block_delta", index: i, delta: { type: "citations_delta", citation: c } });
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      const call = r.calls.find((c) => c.id === block.id);
      const args = call ? call.args_str : JSON.stringify(block.input);
      frames.push({ type: "content_block_start", index: i, content_block: { type: block.type, id: block.id, name: block.name, input: {} } });
      frames.push({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: "" } });
      for (const frag of splitParts(args, 3)) frames.push({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: frag } });
    } else {
      // web_search_tool_result 等：整块一次给出
      frames.push({ type: "content_block_start", index: i, content_block: block });
    }
    frames.push({ type: "content_block_stop", index: i });
  }
  frames.push({ type: "message_delta", delta: { stop_reason: anthropicStop(r), stop_sequence: null }, usage: { output_tokens: r.output_tokens } });
  frames.push({ type: "message_stop" });
  return sse(frames, true);
}

// ---------- OpenAI Responses ----------

function responsesOutput(r: Resolved): Obj[] {
  const out: Obj[] = [];
  if (r.thinking) out.push({ type: "reasoning", id: `rs_${randHex(12)}`, summary: [{ type: "summary_text", text: r.thinking }], encrypted_content: r.signature });
  if (r.search) out.push({ type: "web_search_call", id: `ws_${randHex(12)}`, status: "completed", action: { type: "search", query: r.search.queries[0] ?? "", ...(r.feat?.web_sources ? { sources: r.search.sources.map((s) => ({ type: "url", url: s.url })) } : {}) } });
  if (r.text || r.refusal) {
    out.push({
      type: "message",
      id: `msg_${randHex(12)}`,
      status: "completed",
      role: "assistant",
      content: r.refusal ? [{ type: "refusal", refusal: r.refusal }] : [{
        type: "output_text", text: r.text,
        annotations: (r.search?.sources ?? []).map((s, i) => ({ type: "url_citation", url: s.url, title: s.title, start_index: i, end_index: i + 1 })),
      }],
    });
  }
  for (const c of r.calls) {
    out.push(
      c.custom
        ? { type: "custom_tool_call", id: `ctc_${randHex(10)}`, call_id: c.id, name: c.name, input: c.args_str, status: "completed" }
        : { type: "function_call", id: c.item_id, call_id: c.id, name: c.name, arguments: c.args_str, status: "completed" },
    );
  }
  return out;
}

function responsesJson(r: Resolved, model: string): Obj {
  const cut = r.finish === "length";
  return {
    id: r.response_id ?? `resp_${randHex(12)}`,
    object: "response",
    created_at: now(),
    status: r.feat?.background ? "queued" : cut ? "incomplete" : "completed",
    incomplete_details: cut ? { reason: "max_output_tokens" } : null,
    error: null,
    model,
    output: r.feat?.background ? [] : responsesOutput(r),
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    usage: {
      input_tokens: r.input_tokens,
      input_tokens_details: { cached_tokens: r.cached_tokens },
      output_tokens: r.output_tokens,
      output_tokens_details: { reasoning_tokens: r.reasoning_tokens },
      total_tokens: r.input_tokens + r.output_tokens,
    },
  };
}

function responsesSse(r: Resolved, model: string): string {
  const resp = responsesJson(r, model);
  const frames: Obj[] = [];
  let seq = 0;
  const e = (type: string, payload: Obj) => frames.push({ type, sequence_number: seq++, ...payload });
  const pending = { ...resp, status: "in_progress", output: [], usage: null };
  e("response.created", { response: pending });
  e("response.in_progress", { response: pending });
  resp.output.forEach((item: Obj, output_index: number) => {
    if (item.type === "message") {
      const part = item.content[0];
      e("response.output_item.added", { output_index, item: { ...item, status: "in_progress", content: [] } });
      const field = part.type === "refusal" ? "refusal" : "text";
      const prefix = part.type === "refusal" ? "response.refusal" : "response.output_text";
      const at = { item_id: item.id, output_index, content_index: 0 };
      e("response.content_part.added", { ...at, part: { type: part.type, [field]: "", ...(part.type === "output_text" && { annotations: [] }) } });
      for (const delta of splitParts(part[field], part[field].length > 120 ? 6 : 2)) e(`${prefix}.delta`, { ...at, delta });
      for (const [annotation_index, annotation] of (part.annotations ?? []).entries()) e("response.output_text.annotation.added", { ...at, annotation_index, annotation });
      e(`${prefix}.done`, { ...at, [field]: part[field] });
      e("response.content_part.done", { item_id: item.id, output_index, content_index: 0, part });
    } else if (item.type === "function_call") {
      e("response.output_item.added", { output_index, item: { ...item, arguments: "", status: "in_progress" } });
      for (const delta of splitParts(item.arguments, 3)) e("response.function_call_arguments.delta", { item_id: item.id, output_index, delta });
      e("response.function_call_arguments.done", { item_id: item.id, output_index, arguments: item.arguments });
    } else if (item.type === "custom_tool_call") {
      e("response.output_item.added", { output_index, item: { ...item, input: "", status: "in_progress" } });
      for (const delta of splitParts(item.input, 3)) e("response.custom_tool_call_input.delta", { item_id: item.id, output_index, delta });
      e("response.custom_tool_call_input.done", { item_id: item.id, output_index, input: item.input });
    } else if (item.type === "reasoning" && Array.isArray(item.summary) && item.summary.length) {
      e("response.output_item.added", { output_index, item: { ...item, summary: [] } });
      item.summary.forEach((part: Obj, summary_index: number) => {
        const at = { item_id: item.id, output_index, summary_index };
        e("response.reasoning_summary_part.added", { ...at, part: { type: part.type ?? "summary_text", text: "" } });
        for (const delta of splitParts(part.text ?? "", 2)) e("response.reasoning_summary_text.delta", { ...at, delta });
        e("response.reasoning_summary_text.done", { ...at, text: part.text ?? "" });
        e("response.reasoning_summary_part.done", { ...at, part });
      });
    } else {
      e("response.output_item.added", { output_index, item });
    }
    e("response.output_item.done", { output_index, item });
  });
  e(resp.status === "incomplete" ? "response.incomplete" : "response.completed", { response: resp });
  return sse(frames, true);
}

// ---------- Gemini generateContent ----------

function geminiParts(r: Resolved): Obj[] {
  const parts: Obj[] = [];
  // 思考摘要只在请求 includeThoughts 时才返回（与官方一致）
  if (r.search && r.feat?.server_invocations) {
    const id = `search_${randHex(8)}`;
    parts.push({ toolCall: { toolType: "GOOGLE_SEARCH_WEB", id, args: { queries: r.search.queries } } });
    parts.push({ toolResponse: { toolType: "GOOGLE_SEARCH_WEB", id, response: { sources: r.search.sources } } });
  }
  if (r.thinking && r.feat?.thoughts) parts.push({ text: r.thinking, thought: true });
  if (r.text) parts.push({ text: r.text });
  r.calls.forEach((c, i) => {
    // 文档：签名只挂在每步的第一个 functionCall 上；没有工具调用时挂在最后一个文本 part 上
    parts.push({ functionCall: { id: c.id, name: c.name, args: c.args_obj ?? (c.custom ? { input: c.args_str } : {}) }, ...(r.signature && i === 0 ? { thoughtSignature: r.signature } : {}) });
  });
  if (r.signature && !r.calls.length && parts.length) parts[parts.length - 1].thoughtSignature = r.signature;
  return parts;
}

const geminiUsage = (r: Resolved) => ({
  promptTokenCount: r.input_tokens,
  candidatesTokenCount: Math.max(r.output_tokens - r.reasoning_tokens, 0),
  totalTokenCount: r.input_tokens + r.output_tokens,
  ...(r.thinking ? { thoughtsTokenCount: r.reasoning_tokens } : {}),
  ...(r.cached_tokens ? { cachedContentTokenCount: r.cached_tokens } : {}),
  ...(r.feat?.service_tier && { serviceTier: r.feat.service_tier }),
});

const geminiFinish = (r: Resolved) => (r.refusal ? "SAFETY" : r.finish === "length" ? "MAX_TOKENS" : "STOP");

function geminiGrounding(r: Resolved): Obj | undefined {
  if (!r.search || r.feat?.url_context) return undefined;
  const chars = Array.from(r.text ?? "");
  const partIndex = (r.thinking && r.feat?.thoughts ? 1 : 0) + (r.feat?.server_invocations ? 2 : 0);
  return {
    webSearchQueries: r.search.queries,
    groundingChunks: r.search.sources.map((s) => ({ web: { uri: s.url, title: s.title } })),
    groundingSupports: r.search.sources.slice(0, chars.length).map((_, i) => ({ segment: { partIndex, startIndex: Buffer.byteLength(chars.slice(0, i).join("")), endIndex: Buffer.byteLength(chars.slice(0, i + 1).join("")), text: chars[i] }, groundingChunkIndices: [i] })),
  };
}

function geminiJson(r: Resolved, model: string): Obj {
  const g = geminiGrounding(r);
  return {
    candidates: Array.from({ length: r.feat?.candidates ?? 1 }, (_, index) => ({ content: { role: "model", parts: index && r.text ? [{ text: `${r.text} (${index + 1})` }] : geminiParts(r) }, finishReason: geminiFinish(r), index, ...(g ? { groundingMetadata: g } : {}), ...(r.feat?.url_context && { urlContextMetadata: { urlMetadata: [{ retrievedUrl: "https://example.com/", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" }] } }), ...(r.feat?.safety ? { safetyRatings: ["HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_HATE_SPEECH", "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_DANGEROUS_CONTENT"].map((category) => ({ category, probability: "NEGLIGIBLE" })) } : {}) })),
    usageMetadata: geminiUsage(r),
    modelVersion: model,
    responseId: randHex(11),
  };
}

function geminiSse(r: Resolved, model: string): string {
  const parts = geminiParts(r);
  const frames: Obj[] = [];
  const meta = { modelVersion: model, responseId: randHex(11) };
  // 每个 part 一个 chunk（文本再拆开）；最后一个 chunk 带 finishReason 与 usage
  const chunks: Obj[][] = [];
  for (const p of parts) {
    if (typeof p.text === "string" && p.text.length > 1 && !p.thoughtSignature) chunks.push(splitParts(p.text, p.text.length > 120 ? 6 : 2).map((t) => ({ ...p, text: t })));
    else chunks.push([p]);
  }
  const flat = chunks.flat();
  flat.forEach((p, i) => {
    const last = i === flat.length - 1;
    const g = last ? geminiGrounding(r) : undefined;
    frames.push({
      candidates: [{ content: { role: "model", parts: [p] }, index: 0, ...(last ? { finishReason: geminiFinish(r) } : {}), ...(g ? { groundingMetadata: g } : {}) }],
      ...(last ? { usageMetadata: geminiUsage(r) } : {}),
      ...meta,
    });
  });
  if (!flat.length) frames.push({ candidates: [{ content: { role: "model", parts: [] }, finishReason: geminiFinish(r), index: 0 }], usageMetadata: geminiUsage(r), ...meta });
  if ((r.feat?.candidates ?? 1) > 1) frames[0].candidates.push(...geminiJson(r, model).candidates.slice(1));
  return sse(frames, false);
}

// ---------- 对外 ----------

export function renderJson(protocol: Protocol, r: Resolved, model: string): Obj {
  if (protocol === "openai_chat") return chatJson(r, model);
  if (protocol === "anthropic_messages") return anthropicJson(r, model);
  if (protocol === "gemini_generate") return geminiJson(r, model);
  return responsesJson(r, model);
}

export function renderSse(protocol: Protocol, r: Resolved, model: string, includeUsage: boolean): string {
  if (protocol === "openai_chat") return chatSse(r, model, includeUsage);
  if (protocol === "anthropic_messages") return anthropicSse(r, model);
  if (protocol === "gemini_generate") return geminiSse(r, model);
  return responsesSse(r, model);
}

/** 流到一半出错：先吐一个正常开头，再吐一个错误事件 */
export function renderStreamError(protocol: Protocol, model: string): string {
  const err = { message: "mock upstream failed mid-stream", type: "server_error" };
  if (protocol === "anthropic_messages") {
    return sse(
      [
        { type: "message_start", message: { id: `msg_${randHex(8)}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
      ],
      true,
    );
  }
  if (protocol === "openai_responses") {
    return sse([{ type: "response.created", sequence_number: 0, response: { id: `resp_${randHex(8)}`, status: "in_progress", output: [] } }, { type: "error", sequence_number: 1, code: "server_error", message: err.message }], true);
  }
  if (protocol === "gemini_generate") {
    return sse([{ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] }, index: 0 }] }, { error: { code: 503, message: err.message, status: "UNAVAILABLE" } }], false);
  }
  const base = { id: `chatcmpl-${randHex(8)}`, object: "chat.completion.chunk", created: now(), model };
  return `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ error: err })}\n\n`;
}

export function errorBody(protocol: Protocol, status: number, message: string, code?: string): Obj {
  if (protocol === "anthropic_messages") {
    const type =
      status === 401 ? "authentication_error" : status === 404 ? "not_found_error" : status === 429 ? "rate_limit_error" : status === 529 || status === 503 ? "overloaded_error" : status >= 500 ? "api_error" : "invalid_request_error";
    return { type: "error", error: { type, message }, request_id: `req_mock${randHex(8)}` };
  }
  if (protocol === "gemini_generate") {
    const gs: Record<number, string> = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 429: "RESOURCE_EXHAUSTED", 500: "INTERNAL", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED" };
    return { error: { code: status, message, status: gs[status] ?? "UNKNOWN" } };
  }
  return { error: { message, type: status === 429 ? "rate_limit_error" : status >= 500 ? "server_error" : "invalid_request_error", param: null, code: code ?? null } };
}
