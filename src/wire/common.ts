import type { Obj, Protocol } from "../types.ts";
import { isObj, tryJson } from "../util.ts";
import {
  DIFF, MATCH, MISSING, WRONG,
  array, google, int, messages, object, string, text, textOrNull, textOrParts, tokens, assistantContent,
  chatHttpError, responsesHttpError,
  type Emit, type Presence, type Rule, type Shape,
} from "../wire_catalog.ts";

// Note: wire_catalog does not export jsonMime; define shared MIME/header shapes here.
export type UsageCoverage = { interrupted: number; unrequested: number; unknown: number };
export interface StreamContext {
  interrupted: boolean;
  usageCoverage: UsageCoverage;
  errorsOnly: boolean;
  requestBody: unknown;
}

export function field(emit: Emit, rule: Rule, path: string, value: unknown, shape: Shape, presence: Presence = "required"): boolean {
  if (presence === "optional" && value === undefined || presence === "ifNonNull" && value == null) return false;
  const state = value === undefined ? MISSING : shape.test(value) ? MATCH : WRONG;
  emit(rule, state, path, value, shape);
  return state === MATCH;
}

export function items(emit: Emit, rule: Rule, path: string, value: unknown, visit: (item: Obj, path: string) => void, presence: Presence = "required"): void {
  if (!field(emit, rule, path, value, array, presence) || !Array.isArray(value)) return;
  for (const item of value) {
    if (isObj(item)) visit(item, `${path}[]`);
    else field(emit, rule, `${path}[]`, item, object);
  }
}

export function content(emit: Emit, rule: Rule, path: string, value: unknown, allowedNull = false): void {
  if (string(value)) { field(emit, rule, path, value, text); return; }
  if (allowedNull && value === null) { field(emit, rule, path, value, assistantContent); return; }
  if (!Array.isArray(value)) { field(emit, rule, path, value, textOrParts); return; }
  items(emit, rule, path, value, (part, key) => {
    field(emit, rule, `${key}.type`, part.type, text);
    if (part.type === "text" || part.type === "input_text") field(emit, rule, `${key}.text`, part.text, text);
    if (part.type === "refusal") field(emit, rule, `${key}.refusal`, part.refusal, text);
  });
}

// Protobuf JSON 也接受字段原名（snake_case）。
export function g(body: unknown, camel: string, snake: string): unknown {
  return isObj(body) ? (Object.hasOwn(body, camel) ? body[camel] : body[snake]) : undefined;
}

export function hasWireBody(body: unknown): boolean {
  return body !== undefined && !(isObj(body) && typeof body.__omitted_bytes === "number" && Object.keys(body).length === 1);
}

export function header(headers: unknown, key: string): unknown {
  if (!isObj(headers)) return undefined;
  if (Object.hasOwn(headers, key)) return headers[key];
  for (const candidate in headers) if (Object.hasOwn(headers, candidate) && candidate.toLowerCase() === key) return headers[candidate];
  return undefined;
}

export function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : undefined;
}

export function validMethod(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const method = value.toUpperCase();
  return /^(GET|POST|HEAD|DELETE|PUT|PATCH|OPTIONS)$/.test(method) ? method : undefined;
}

export const mime = (v: unknown): string | undefined => string(v) ? v.split(";", 1)[0]?.trim().toLowerCase() : undefined;
const mimeValues: Readonly<Record<string, true>> = { "application/json": true, "text/plain": true, "text/html": true, "text/event-stream": true, "application/x-ndjson": true };
const showMime = (v: unknown): string | undefined => { const type = mime(v); return type && Object.hasOwn(mimeValues, type) ? type : undefined; };
export const jsonMime: Shape = { test: (v) => mime(v) === "application/json", expected: "application/json", show: showMime };
export const sseMime: Shape = { test: (v) => mime(v) === "text/event-stream", expected: "text/event-stream", show: showMime };
export const bearer: Shape = { test: (v) => v === "***" || string(v) && /^Bearer\s+\S+$/i.test(v), expected: "Bearer 鉴权头" };
export const credential: Shape = { test: (v) => string(v) && v.trim().length > 0, expected: "非空鉴权值" };

export function counts(emit: Emit, rule: Rule, usage: unknown, input: string, output: string, total = false, prefix = "usage"): void {
  if (field(emit, rule, prefix, usage, object) && isObj(usage)) {
    field(emit, rule, `${prefix}.${input}`, usage[input], tokens);
    field(emit, rule, `${prefix}.${output}`, usage[output], tokens);
    if (total) field(emit, rule, `${prefix}.total_tokens`, usage.total_tokens, tokens);
  }
}

export function inspectError(rule: Rule, body: unknown, emit: Emit, status?: number): void {
  if (status !== undefined) emit(rule, MATCH, `HTTP ${status}`);
  if (!isObj(body)) { field(emit, rule, "响应体", body, object); return; }
  if (rule === messages.error) field(emit, rule, "type", body.type, { test: (v) => v === "error", expected: "error", show: (v) => v === "error" ? "error" : undefined });
  if (!field(emit, rule, "error", body.error, object)) return;
  const error: Obj = body.error;
  field(emit, rule, "error.message", error.message, text);
  if (rule === google.error) {
    field(emit, rule, "error.code", error.code, int);
    if (status !== undefined && int.test(error.code) && error.code !== status) emit(rule, WRONG, `error.code=${error.code}，应与 HTTP ${status} 相同`);
    field(emit, rule, "error.status", error.status, text);
    field(emit, rule, "error.details", error.details, array, "optional");
  } else {
    field(emit, rule, "error.type", error.type, text);
    if (rule === messages.error) field(emit, rule, "request_id", body.request_id, textOrNull, "optional");
    else {
      field(emit, rule, "error.code", error.code, textOrNull);
      field(emit, rule, "error.param", error.param, textOrNull);
    }
  }
}

export function httpErrorRule(protocol: Protocol, status: number, contentType: unknown, url?: URL): Rule | undefined {
  if (!int.test(status) || status < 400 || status > 599) return;
  if (protocol === "anthropic_messages") return messages.error;
  if (protocol === "gemini_generate") return google.error;
  const path = url?.pathname;
  if (protocol === "openai_chat" && path && /\/chat\/completions\/?$/.test(path) &&
    (status === 400 || status === 401 && mime(contentType) !== "text/plain" || status === 404 || status === 429 || status === 500 || status === 503)) return chatHttpError;
  if (protocol === "openai_responses" && path && /\/responses\/?$/.test(path) &&
    (status === 400 || status === 404 || status === 429 || status === 503)) return responsesHttpError;
  return undefined;
}

export function inspectHttpError(protocol: Protocol, body: unknown, status: number, contentType: unknown, url: URL | undefined, emit: Emit): boolean {
  const rule = httpErrorRule(protocol, status, contentType, url);
  // MIME 已为 JSON，或确实保存了 JSON 容器。空的路由 404 和代理 HTML 不足以确认 API 错误体。
  if (!rule || body === undefined || !jsonMime.test(contentType) && !isObj(body) && !Array.isArray(body)) return false;
  // Google :streamGenerateContent 的 HTTP 错误响应是 1 元素数组 [{ error: {...} }]
  const unwrapped = protocol === "gemini_generate" && Array.isArray(body) && body.length === 1 && isObj(body[0]) ? body[0] : body;
  inspectError(rule, unwrapped, emit, status);
  if (contentType !== undefined) field(emit, rule, "Content-Type", contentType, jsonMime);
  return true;
}

export function citation(emit: Emit, rule: Rule, path: string, mark: Obj): void {
  field(emit, rule, `${path}.url`, mark.url, text);
  field(emit, rule, `${path}.title`, mark.title, text);
  field(emit, rule, `${path}.start_index`, mark.start_index, int);
  field(emit, rule, `${path}.end_index`, mark.end_index, int);
}

export function chatCall(emit: Emit, rule: Rule, path: string, call: Obj, kind: "function" | "custom", presence: Presence): void {
  const setting = call[kind];
  if (field(emit, rule, `${path}.${kind}`, setting, object, presence)) {
    field(emit, rule, `${path}.${kind}.name`, setting.name, text, presence);
    const argument = kind === "function" ? "arguments" : "input";
    field(emit, rule, `${path}.${kind}.${argument}`, setting[argument], text, presence);
  }
}

export function decodedJson(raw: string): unknown {
  const parsed = tryJson(raw);
  return parsed.ok ? parsed.value : raw;
}

export function display(value: unknown): string {
  if (value === undefined) return "未出现";
  if (value === null) return "为 null";
  if (typeof value === "boolean") return `为 ${value}`;
  if (typeof value === "number") return int.test(value) ? "是整数" : "是数字";
  if (string(value)) return value.length ? "是字符串" : "是空字符串";
  if (Array.isArray(value)) return `是数组（${value.length} 项）`;
  return isObj(value) ? "是对象" : "无法读取类型";
}

export function describeField(path: string, value: unknown, shape: Shape | undefined, state: number): string {
  if (!shape) return path;
  const show = shape.show?.(value);
  return `${path}${show === undefined ? ` ${display(value)}` : `=${show}`}${state & DIFF ? `，应为${shape.expected}` : ""}`;
}
