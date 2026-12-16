// 执行层：发出请求，保留原始字节、响应头、每个 SSE 事件的时间戳。
import { type Adapter, wantsStream } from "./protocols/index.ts";
import { SseParser } from "./sse.ts";
import type { Exchange, Obj, ResponseIR, SseEvent, StreamTiming, Target } from "./types.ts";
import { INVALID_KEY, isObj, joinUrl, redactHeaders, tryJson } from "./util.ts";
import { errorIR } from "./protocols/common.ts";

export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_SSE_EVENTS = 50_000;

export interface SendOptions {
  invalidAuth?: boolean;
  headers?: Record<string, string>;
  /** 覆盖端点路径（可含 {model}） */
  path?: string;
  /** 默认 POST；通用 HTTP 探针可用 GET / DELETE 等 */
  method?: string;
  /** 不带请求体（GET / DELETE） */
  noBody?: boolean;
  /** 完全不带鉴权头（测未鉴权行为） */
  noAuth?: boolean;
  /** 外部取消信号 */
  signal?: AbortSignal;
}

export async function send(target: Target, adapter: Adapter, body: Obj, opts: SendOptions = {}): Promise<Exchange> {
  const stream = wantsStream(body);
  const model = String(body.model ?? target.models[adapter.protocol] ?? "");
  const basePath = target.paths?.[adapter.protocol] ?? adapter.pathFor(model, stream);
  // 探针的 path 以 + 开头表示在目标的默认路径后追加（如 +/count_tokens），否则整体覆盖
  const rawPath = opts.path ? (opts.path.startsWith("+") ? basePath + opts.path.slice(1) : opts.path) : basePath;
  const url = joinUrl(target.base_url, rawPath.replace("{model}", encodeURIComponent(model)));
  const key = opts.invalidAuth ? INVALID_KEY : (target.api_key ?? "");
  const AUTH_HEADER_KEYS = new Set(["authorization", "x-api-key", "x-goog-api-key", "api-key"]);
  const headerMap = new Map<string, [string, string]>();
  const setHeader = (k: string, v: string) => {
    const lower = k.toLowerCase();
    if (v === "__delete__") headerMap.delete(lower);
    else headerMap.set(lower, [k, v]);
  };
  setHeader("content-type", "application/json");
  setHeader("accept", stream ? "text/event-stream" : "application/json");
  for (const [k, v] of Object.entries(adapter.authHeaders(key, target))) {
    if (opts.noAuth && AUTH_HEADER_KEYS.has(k.toLowerCase())) continue;
    setHeader(k, v);
  }
  for (const [k, v] of Object.entries(target.headers ?? {})) {
    if ((opts.noAuth || opts.invalidAuth) && AUTH_HEADER_KEYS.has(k.toLowerCase())) continue;
    setHeader(k, v);
  }
  for (const [k, v] of Object.entries(opts.headers ?? {})) setHeader(k, v);
  const headers: Record<string, string> = {};
  for (const [, [k, v]] of headerMap) headers[k] = v;
  // __stream 只是内部标记，不上线
  const wire: Obj = { ...body };
  delete wire.__stream;
  const base = { method: opts.method ?? "POST", url, request_headers: redactHeaders(headers), request_body: wire };
  const t0 = performance.now();
  if (opts.signal?.aborted) {
    return { ...base, status: 0, headers: {}, raw: "", latency_ms: 0, ttfb_ms: 0, error: "aborted" };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), target.timeout_ms ?? 120_000);
  const fetchSignal = opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal;
  try {
    const res = await fetch(url, { method: base.method, headers, body: opts.noBody ? undefined : JSON.stringify(wire), signal: fetchSignal });
    const ttfb = performance.now() - t0;
    const respHeaders = redactHeaders(Object.fromEntries(res.headers.entries()));
    const ct = res.headers.get("content-type") ?? "";
    if (stream && res.status >= 200 && res.status < 300 && ct.toLowerCase().includes("text/event-stream") && res.body) {
      const parser = new SseParser(t0);
      const dec = new TextDecoder();
      const events: SseEvent[] = [];
      let raw = "";
      let totalBytes = 0;
      const reader = res.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            return { ...base, status: 0, headers: respHeaders, raw: "", latency_ms: performance.now() - t0, ttfb_ms: ttfb, error: `SSE response exceeded ${MAX_RESPONSE_BYTES} byte limit` };
          }
          const s = dec.decode(value, { stream: true });
          raw += s;
          events.push(...parser.push(s));
          if (events.length > MAX_SSE_EVENTS) {
            await reader.cancel().catch(() => {});
            return { ...base, status: 0, headers: respHeaders, raw: "", latency_ms: performance.now() - t0, ttfb_ms: ttfb, error: `SSE response exceeded ${MAX_SSE_EVENTS} event limit` };
          }
        }
      } finally {
        reader.releaseLock();
      }
      const tail = dec.decode();
      raw += tail;
      events.push(...parser.push(tail), ...parser.end());
      if (events.length > MAX_SSE_EVENTS) {
        return { ...base, status: 0, headers: respHeaders, raw: "", latency_ms: performance.now() - t0, ttfb_ms: ttfb, error: `SSE response exceeded ${MAX_SSE_EVENTS} event limit` };
      }
      return { ...base, status: res.status, headers: respHeaders, raw, events, latency_ms: performance.now() - t0, ttfb_ms: ttfb, sse_meta: parser.meta };
    }
    let raw = "";
    if (res.body) {
      const dec = new TextDecoder();
      const reader = res.body.getReader();
      let totalBytes = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            return { ...base, status: 0, headers: respHeaders, raw: "", latency_ms: performance.now() - t0, ttfb_ms: ttfb, error: `response exceeded ${MAX_RESPONSE_BYTES} byte limit` };
          }
          raw += dec.decode(value, { stream: true });
        }
      } finally {
        reader.releaseLock();
      }
      raw += dec.decode();
    } else {
      raw = await res.text();
      if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) {
        return { ...base, status: 0, headers: respHeaders, raw: "", latency_ms: performance.now() - t0, ttfb_ms: ttfb, error: `response exceeded ${MAX_RESPONSE_BYTES} byte limit` };
      }
    }
    const j = tryJson(raw);
    // 部分反代流式返回错误 Content-Type（如 text/plain），但正文仍是 SSE 帧：照样解析事件以便暴露内部流式语法违规，同时保留错误头供 toIR 报错。
    let recoveredEvents: SseEvent[] | undefined;
    let recoveredMeta: { comments: string[]; noSpaceLines: number } | undefined;
    if (stream && res.status >= 200 && res.status < 300 && !j.ok && /(?:^|\n)(?:event:\s*\S+\r?\n)?data:\s*/.test(raw)) {
      const parser = new SseParser(t0);
      const evs = [...parser.push(raw), ...parser.end()];
      if (evs.length) {
        recoveredEvents = evs;
        recoveredMeta = parser.meta;
      }
    }
    return {
      ...base,
      status: res.status,
      headers: respHeaders,
      raw,
      ...(recoveredEvents ? { events: recoveredEvents, sse_meta: recoveredMeta } : {}),
      json: j.ok ? j.value : undefined,
      latency_ms: performance.now() - t0,
      ttfb_ms: ttfb,
    };
  } catch (e) {
    return { ...base, status: 0, headers: {}, raw: "", latency_ms: performance.now() - t0, ttfb_ms: 0, error: String(e) };
  } finally {
    clearTimeout(timer);
  }
}

function isContentSseEvent(ev: SseEvent): boolean {
  if (ev.data === "[DONE]") return false;
  const p = tryJson(ev.data);
  if (!p.ok || !isObj(p.value)) return false;
  const d = p.value;
  // Anthropic
  if (d.type === "content_block_delta") return true;
  if (d.type === "ping" || d.type === "message_start" || d.type === "message_delta" || d.type === "message_stop" || d.type === "content_block_start" || d.type === "content_block_stop") return false;
  // OpenAI Responses
  if (typeof d.type === "string" && d.type.startsWith("response.")) {
    return d.type.endsWith(".delta");
  }
  // OpenAI Chat
  if (Array.isArray(d.choices)) {
    const delta = d.choices[0]?.delta;
    if (isObj(delta) && (typeof delta.content === "string" && delta.content.length > 0 || typeof delta.reasoning_content === "string" || typeof delta.reasoning === "string" || (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) || Array.isArray(delta.tool_calls))) {
      return true;
    }
    return false;
  }
  // Gemini
  if (Array.isArray(d.candidates)) {
    const parts = d.candidates[0]?.content?.parts;
    return Array.isArray(parts) && parts.length > 0;
  }
  return true;
}

export function computeStreamTiming(ex: Exchange): StreamTiming | undefined {
  const events = ex.events;
  if (!events?.length) return undefined;
  let ts = events.filter(isContentSseEvent).map((e) => e.t);
  if (ts.length < 2) {
    ts = events.filter((e) => e.data !== "[DONE]").map((e) => e.t);
  }
  const first = ts[0];
  const last = ts.at(-1);
  const span_ms = ts.length >= 2 && first !== undefined && last !== undefined ? Math.max(0, last - first) : 0;
  const total_ms = Math.max(Math.round(ex.latency_ms), last ?? 0, 1);
  const ttfb_ms = Math.round(ex.ttfb_ms);
  let max_gap_ms = 0;
  for (let i = 1; i < ts.length; i++) {
    const gap = ts[i]! - ts[i - 1]!;
    if (gap > max_gap_ms) max_gap_ms = gap;
  }
  const tail_burst_ratio =
    ts.length >= 2 && last !== undefined ? +(ts.filter((t) => t >= last - 50).length / ts.length).toFixed(3) : ts.length === 1 ? 1 : 0;
  return {
    ttfb_ms,
    total_ms,
    content_chunks: ts.length,
    first_content_ms: first,
    last_content_ms: last,
    span_ms,
    span_ratio: +(span_ms / total_ms).toFixed(3),
    ttfb_ratio: +(ttfb_ms / total_ms).toFixed(3),
    max_gap_ms,
    tail_burst_ratio,
  };
}

/** Exchange → 规范化 IR */
export function toIR(adapter: Adapter, ex: Exchange, streamRequested: boolean): ResponseIR {
  if (ex.status === 0) {
    const ir = errorIR(adapter.protocol, 0, undefined);
    ir.error = { envelope: "unknown", message: ex.error };
    return ir;
  }
  if (ex.events) {
    const ir = adapter.parseStream(ex.status, ex.events);
    if (ir.stream) {
      const ct = ex.headers["content-type"] ?? "";
      const isSseCt = ct.toLowerCase().includes("text/event-stream");
      if (streamRequested && ex.status >= 200 && ex.status < 300 && !isSseCt) {
        ir.stream.violations.unshift(`stream requested but response content-type is "${ct}"`);
      }
      // 仅对真实按流逐块读取的 text/event-stream 计算分片时序；错误 Content-Type 下整包读完再补解析的事件时间戳均为 EOF，避免误报 STREAM_BUFFERED
      if (isSseCt) {
        const timing = computeStreamTiming(ex);
        if (timing) ir.stream.timing = timing;
      }
      if (ex.sse_meta?.comments.length) ir.stream.sse_comments = ex.sse_meta.comments;
      if (ex.sse_meta && ex.sse_meta.noSpaceLines > 0) {
        ir.stream.sse_no_space = ex.sse_meta.noSpaceLines;
        ir.stream.warnings.push(`non-standard SSE: ${ex.sse_meta.noSpaceLines} frame(s) omit space after colon`);
      }
    }
    return ir;
  }
  const ir = adapter.parse(ex.status, ex.json ?? ex.raw);
  if (streamRequested && ir.ok) {
    ir.stream = {
      grammar: "(non-stream)",
      violations: [`stream requested but response content-type is "${ex.headers["content-type"] ?? ""}"`],
      warnings: [],
      events: 0,
      done_sentinel: false,
      usage_chunks: 0,
    };
  }
  return ir;
}

/** 通用 HTTP 探针的 IR：不假设响应是某个协议的"生成结果"，只保留状态、错误信封与原始体 */
export function genericIR(adapter: Adapter, ex: Exchange): ResponseIR {
  if (ex.status === 0) return toIR(adapter, ex, false);
  const ok = ex.status >= 200 && ex.status < 300;
  const base = errorIR(adapter.protocol, ex.status, ex.json ?? ex.raw);
  return { ...base, ok, status: ex.status, error: ok ? undefined : base.error, text: ok ? ex.raw.slice(0, 4000) : "", body: ex.json };
}

/** 复现用 curl（key 以环境变量占位） */
export function toCurl(ex: Exchange): string {
  const hs = Object.entries(ex.request_headers)
    .map(([k, v]) => `-H '${k}: ${v === "***" ? (k === "authorization" ? "Bearer $GWPROBE_KEY" : "$GWPROBE_KEY") : v}'`)
    .join(" ");
  const body = JSON.stringify(ex.request_body).replace(/'/g, "'\\''");
  return `curl -sS ${ex.url.includes("alt=sse") || ex.request_body.stream ? "-N " : ""}'${ex.url}' ${hs}${Object.keys(ex.request_body).length ? ` -d '${body}'` : ""}`;
}
