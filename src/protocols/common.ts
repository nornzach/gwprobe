import type { Resolver } from "../sim.ts";
import type {
  ErrorIR,
  Metrics,
  Mutation,
  Obj,
  Protocol,
  ResponseIR,
  SemanticRequest,
  SemanticTool,
  SseEvent,
  Target,
  ToolCallIR,
} from "../types.ts";
import { isObj, jsonType, tryJson } from "../util.ts";

/** 请求的语义摘要：跨协议比较"网关把请求改成了什么" */
export interface RequestSummary {
  system?: string;
  max_tokens?: number;
  tools: { name: string; strict?: boolean; schema?: Obj }[];
  /** 原生/内置工具的类型名（web_search_20250305、googleSearch、custom、bash_20250124……） */
  raw_tool_types: string[];
  /** auto | validated | none | required | name:<tool> */
  tool_choice?: string;
  tool_allowed_names?: string[];
  parallel_single: boolean;
  rf_schema?: Obj;
  rf_strict?: boolean;
  has_tool_results: boolean;
  tool_result_count: number;
  message_count: number;
  last_user_text: string;
  /** system 是否带缓存断点 */
  cache_control: boolean;
  reasoning?: { effort?: string; off?: boolean; budget?: number };
  stop?: string[];
  temperature?: number;
  /** 请求里内联 PNG 的数量与第一个像素的颜色名（mock 用来"看图"） */
  images?: { count: number; colors: string[] };
  /** 请求里内联 PDF 的数量与提取出的正文文本（mock 用来"读 PDF"） */
  pdfs?: { count: number; texts: string[] };
}

export interface NextTurn {
  body: Obj;
  /** 要求的 mutation 是否真的作用到了某个签名上 */
  applied: boolean;
}

export interface NextOpts {
  mutate?: Mutation;
  reverse?: boolean;
  chain?: "previous_response_id";
  reasoning_replay?: "real" | "empty" | "omit" | "as_text";
  tool_result_name?: boolean;
  tool_output?: "array";
}

export interface Adapter {
  protocol: Protocol;
  pathFor(model: string, stream: boolean): string;
  authHeaders(key: string, target?: Target): Record<string, string>;
  /** 语义请求 → wire body */
  render(req: SemanticRequest, model: string): Obj;
  renderTools(tools: SemanticTool[]): any[];
  /** 非流式响应 → IR */
  parse(status: number, body: unknown): ResponseIR;
  /** SSE 事件 → IR（含重建的最终 body 与流式违规） */
  parseStream(status: number, events: SseEvent[]): ResponseIR;
  /** 构造工具结果回传的下一轮请求 */
  nextTurn(prev: Obj, ir: ResponseIR, resolve: Resolver, opts?: NextOpts): NextTurn;
  /** 把模型这一轮的回答并入历史，再追加一条用户消息 */
  appendUser(prev: Obj, ir: ResponseIR, text: string): Obj;
  setTools(body: Obj, tools: SemanticTool[]): Obj;
  setSystem(body: Obj, text: string): Obj;
  summarize(body: Obj): RequestSummary;
}

/** 按信封形状判断错误来源 */
export function detectError(body: unknown): ErrorIR {
  if (Array.isArray(body) && isObj(body[0]) && isObj(body[0].error)) body = body[0];
  if (!isObj(body)) return { envelope: "unknown", message: typeof body === "string" ? body.slice(0, 300) : undefined };
  if (body.type === "error" && isObj(body.error)) {
    return { envelope: "anthropic", type: body.error.type, message: body.error.message, request_id: body.request_id, details: body.error.details };
  }
  if (isObj(body.error)) {
    const e = body.error;
    if (typeof e.status === "string" && typeof e.code === "number") {
      return { envelope: "google", type: e.status, code: e.code, message: e.message, details: e.details };
    }
    return { envelope: "openai", type: e.type, code: e.code, message: e.message, ...(e.param != null ? { details: { param: e.param } } : {}) };
  }
  // DeepSeek 的 Anthropic 端点在 422 时返回 {type, message}（没有 error 嵌套）
  if (typeof body.message === "string") return { envelope: "unknown", type: typeof body.type === "string" ? body.type : undefined, message: body.message };
  return { envelope: "unknown", message: JSON.stringify(body).slice(0, 300) };
}

export const EMPTY_METRICS: Metrics = {};

export function errorIR(protocol: Protocol, status: number, body: unknown): ResponseIR {
  return {
    protocol,
    status,
    ok: false,
    error: detectError(body),
    text: "",
    reasoning_present: false,
    reasoning_chars: 0,
    tool_calls: [],
    server_tools: [],
    citations: 0,
    metrics: {},
    body,
  };
}

export function makeToolCall(id: unknown, name: unknown, raw: unknown, extra: Partial<ToolCallIR> = {}): ToolCallIR {
  let args: Obj | undefined;
  let valid = false;
  if (extra.custom) {
    valid = typeof raw === "string";
  } else if (typeof raw === "string") {
    const p = tryJson(raw);
    if (p.ok && isObj(p.value)) {
      args = p.value;
      valid = true;
    }
  } else if (isObj(raw)) {
    args = raw;
    valid = true;
  }
  return {
    id: typeof id === "string" ? id : undefined,
    name: typeof name === "string" ? name : undefined,
    arguments_raw: raw,
    arguments_type: raw === undefined ? "undefined" : jsonType(raw),
    arguments: args,
    arguments_valid: valid,
    ...extra,
  };
}

export function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : isObj(b) && typeof b.text === "string" ? b.text : ""))
      .join("");
  }
  return undefined;
}

export function normalizeChoice(tc: unknown): string | undefined {
  if (tc === undefined || tc === null) return undefined;
  if (typeof tc === "string") return tc;
  if (isObj(tc)) {
    if (tc.type === "allowed_tools") return (tc.allowed_tools ?? tc).mode ?? "auto";
    const name = tc.name ?? tc.function?.name;
    if (name) return `name:${name}`;
    if (tc.type === "any") return "required";
    if (typeof tc.type === "string" && tc.type !== "function" && tc.type !== "tool") return tc.type;
  }
  return JSON.stringify(tc);
}

export function allowedNames(tc: unknown): string[] | undefined {
  if (!isObj(tc) || tc.type !== "allowed_tools") return undefined;
  const tools = (tc.allowed_tools ?? tc).tools;
  return Array.isArray(tools) ? tools.filter((t) => isObj(t) && t.type === "function").map((t) => t.function?.name ?? t.name).filter((name) => typeof name === "string").sort() : undefined;
}

/** 字符串或 {text} 数组的总长度 */
export function charLen(v: unknown): number {
  if (typeof v === "string") return v.length;
  if (Array.isArray(v)) return v.reduce((n, x) => n + (typeof x === "string" ? x.length : isObj(x) ? charLen(x.text ?? x.thinking ?? x.summary ?? x.data ?? "") : 0), 0);
  return 0;
}

export function lastUserText(msgs: Obj[], textOfMsg: (m: Obj) => string | undefined): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === "user") {
      const t = textOfMsg(msgs[i]);
      if (t) return t;
    }
  }
  return "";
}

/** 跨协议 token 统计归一化 */
export function usageMetrics(protocol: Protocol, u: unknown): Metrics {
  if (!isObj(u)) return {};
  const n = (x: unknown): number | undefined => (typeof x === "number" ? x : undefined);
  if (protocol === "openai_chat")
    return {
      input: n(u.prompt_tokens),
      output: n(u.completion_tokens),
      cached: n(u.prompt_tokens_details?.cached_tokens) ?? n(u.prompt_cache_hit_tokens),
      cache_write: n(u.prompt_tokens_details?.cache_write_tokens),
      reasoning: n(u.completion_tokens_details?.reasoning_tokens),
    };
  if (protocol === "openai_responses")
    return {
      input: n(u.input_tokens),
      output: n(u.output_tokens),
      cached: n(u.input_tokens_details?.cached_tokens),
      cache_write: n(u.input_tokens_details?.cache_write_tokens),
      reasoning: n(u.output_tokens_details?.reasoning_tokens),
    };
  if (protocol === "anthropic_messages") {
    const baseIn = n(u.input_tokens);
    const read = n(u.cache_read_input_tokens);
    const cache_write_5m = n(u.cache_creation?.ephemeral_5m_input_tokens);
    const cache_write_1h = n(u.cache_creation?.ephemeral_1h_input_tokens);
    const write = n(u.cache_creation_input_tokens) ?? (cache_write_5m !== undefined || cache_write_1h !== undefined ? (cache_write_5m ?? 0) + (cache_write_1h ?? 0) : undefined);
    const hasIn = baseIn !== undefined || read !== undefined || write !== undefined;
    return {
      // Anthropic 的 input_tokens 不含缓存部分，这里统一成"总输入"
      input: hasIn ? (baseIn ?? 0) + (read ?? 0) + (write ?? 0) : undefined,
      output: n(u.output_tokens),
      cached: read,
      cache_write: write,
      cache_write_5m,
      cache_write_1h,
      reasoning: n(u.output_tokens_details?.thinking_tokens),
    };
  }
  const candOut = n(u.candidatesTokenCount);
  const thinkOut = n(u.thoughtsTokenCount);
  return {
    input: n(u.promptTokenCount),
    output: candOut !== undefined || thinkOut !== undefined ? (candOut ?? 0) + (thinkOut ?? 0) : undefined,
    cached: n(u.cachedContentTokenCount),
    tool_input: n(u.toolUsePromptTokenCount),
    reasoning: thinkOut,
  };
}
