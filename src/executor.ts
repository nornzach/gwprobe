// 执行层：发出请求，保留原始字节、响应头、每个 SSE 事件的时间戳。
import { type Adapter, wantsStream } from "./protocols/index.ts";
import { SseParser } from "./sse.ts";
import type { Exchange, Obj, ResponseIR, SseEvent, Target } from "./types.ts";
import { INVALID_KEY, joinUrl, redactHeaders, tryJson } from "./util.ts";
import { errorIR } from "./protocols/common.ts";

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
}

export async function send(target: Target, adapter: Adapter, body: Obj, opts: SendOptions = {}): Promise<Exchange> {
  const stream = wantsStream(body);
  const model = String(body.model ?? target.models[adapter.protocol] ?? "");
  const basePath = target.paths?.[adapter.protocol] ?? adapter.pathFor(model, stream);
  // 探针的 path 以 + 开头表示在目标的默认路径后追加（如 +/count_tokens），否则整体覆盖
  const rawPath = opts.path ? (opts.path.startsWith("+") ? basePath + opts.path.slice(1) : opts.path) : basePath;
  const url = joinUrl(target.base_url, rawPath.replace("{model}", encodeURIComponent(model)));
  const key = opts.invalidAuth ? INVALID_KEY : (target.api_key ?? "");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: stream ? "text/event-stream" : "application/json",
    ...(opts.noAuth ? {} : adapter.authHeaders(key, target)),
    ...(target.headers ?? {}),
    ...(opts.headers ?? {}),
  };
  // 值为 "__delete__" 的头表示"不要发这个头"（测缺失 anthropic-version 之类）
  for (const [k, v] of Object.entries(headers)) if (v === "__delete__") delete headers[k];
  // __stream 只是内部标记，不上线
  const wire: Obj = { ...body };
  delete wire.__stream;
  const base = { url, request_headers: redactHeaders(headers), request_body: wire };
  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), target.timeout_ms ?? 120_000);
  try {
    const res = await fetch(url, { method: opts.method ?? "POST", headers, body: opts.noBody ? undefined : JSON.stringify(wire), signal: ctrl.signal });
    const ttfb = performance.now() - t0;
    const respHeaders = redactHeaders(Object.fromEntries(res.headers.entries()));
    const ct = res.headers.get("content-type") ?? "";
    if (stream && ct.includes("text/event-stream") && res.body) {
      const parser = new SseParser(t0);
      const dec = new TextDecoder();
      const events: SseEvent[] = [];
      let raw = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        const s = dec.decode(chunk, { stream: true });
        raw += s;
        events.push(...parser.push(s));
      }
      const tail = dec.decode();
      raw += tail;
      events.push(...parser.push(tail), ...parser.end());
      return { ...base, status: res.status, headers: respHeaders, raw, events, latency_ms: performance.now() - t0, ttfb_ms: ttfb };
    }
    const raw = await res.text();
    const j = tryJson(raw);
    return {
      ...base,
      status: res.status,
      headers: respHeaders,
      raw,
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

/** Exchange → 规范化 IR */
export function toIR(adapter: Adapter, ex: Exchange, streamRequested: boolean): ResponseIR {
  if (ex.status === 0) {
    const ir = errorIR(adapter.protocol, 0, undefined);
    ir.error = { envelope: "unknown", message: ex.error };
    return ir;
  }
  if (ex.events) return adapter.parseStream(ex.status, ex.events);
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
