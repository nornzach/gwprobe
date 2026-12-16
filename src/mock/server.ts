// mock 上游：会说 OpenAI Chat / Anthropic Messages / OpenAI Responses / Gemini generateContent 四种协议的假上游。
// 把它注册成网关的一个渠道（base URL 指向这里），就能：
//   1) 看见网关改写后的上游请求（日志）
//   2) 按剧本确定性地返回边界响应，零 token 成本
//   3) 下发随机签名并逐字节校验网关的回传
//   4) 当严格校验器，提前报告真实上游会拒绝的请求
//   5) 模拟缓存命中、推理量随 effort 变化、服务端搜索、自定义工具、各类上游错误
import { inspectImages, inspectPdfs } from "./images.ts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { webCitations } from "../citations.ts";
import { ADAPTERS, type RequestSummary } from "../protocols/index.ts";
import { sampleFromSchema } from "../schema_rules.ts";
import type { MockJournalEntry, Obj, Protocol } from "../types.ts";
import { INVALID_KEY, MOCK_MARKER_RE, isObj, randHex, redactHeaders, tryJson } from "../util.ts";
import { errorBody, type Resolved, type ResolvedCall, renderJson, renderSse, renderStreamError } from "./render.ts";
import { expandHeaders, PERSONAS, type Persona, personaViolation, rewriteIds } from "./personas.ts";
import { autoThinkingLength, SCRIPTS, SERVER_TOOL_RE, type ScriptTurn } from "./scripts.ts";
import { validateRequest } from "./validate.ts";

export interface MockOptions {
  port?: number;
  host?: string;
  /** 只记录违规，不按真实上游那样返回 400 */
  lenient?: boolean;
  log?: boolean;
  /** 流式响应帧间延迟（毫秒），用于端到端测试真流式 vs 假流式 */
  streamDelayMs?: number;
}

export interface MockServer {
  url: string;
  journal: MockJournalEntry[];
  close(): Promise<void>;
}

/** 已知的"跳过签名校验"占位值（Gemini 文档列出；CLIProxyAPI / LiteLLM 会注入） */
const PLACEHOLDER_SIGNATURES = ["skip_thought_signature_validator", "context_engineering_is_the_way_to_go"];

function routeFor(path: string): { protocol: Protocol; stream?: boolean } | undefined {
  if (/\/models\/[^/:]+:(stream)?[gG]enerateContent$/.test(path)) return { protocol: "gemini_generate", stream: path.includes(":streamGenerateContent") };
  if (path.endsWith("/chat/completions")) return { protocol: "openai_chat" };
  if (path.endsWith("/messages")) return { protocol: "anthropic_messages" };
  if (path.endsWith("/responses")) return { protocol: "openai_responses" };
  return undefined;
}

function apiKey(protocol: Protocol, h: http.IncomingHttpHeaders, url: URL): string | undefined {
  const bearer = typeof h.authorization === "string" ? h.authorization.replace(/^Bearer\s+/i, "") : undefined;
  if (protocol === "anthropic_messages") return (h["x-api-key"] as string | undefined) ?? bearer;
  if (protocol === "gemini_generate") return (h["x-goog-api-key"] as string | undefined) ?? url.searchParams.get("key") ?? bearer;
  return bearer ?? (h["api-key"] as string | undefined);
}

/** 从上游请求里取出"上一轮 assistant 带着的签名"，与本 run 下发过的签名比对 */
function checkSignature(protocol: Protocol, body: Obj, issued: Set<string> | undefined): MockJournalEntry["signature_check"] {
  if (!issued?.size) return undefined;
  const found: string[] = [];
  let carrier = false;
  if (protocol === "anthropic_messages") {
    for (const m of body.messages ?? []) {
      if (m.role !== "assistant" || !Array.isArray(m.content) || !m.content.some((b: Obj) => b.type === "tool_use")) continue;
      carrier = true;
      for (const b of m.content) if (b.type === "thinking" && b.signature) found.push(b.signature);
    }
  } else if (protocol === "openai_chat") {
    for (const m of body.messages ?? []) {
      if (m.role !== "assistant" || !Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
      carrier = true;
      for (const tc of m.tool_calls) {
        const s = tc.extra_content?.google?.thought_signature;
        if (s) found.push(s);
      }
    }
  } else if (protocol === "gemini_generate") {
    for (const c of body.contents ?? []) {
      if (c.role !== "model" || !Array.isArray(c.parts) || !c.parts.some((p: Obj) => p.functionCall)) continue;
      carrier = true;
      for (const p of c.parts) if (p.thoughtSignature) found.push(p.thoughtSignature);
    }
  } else {
    const input: Obj[] = Array.isArray(body.input) ? body.input : [];
    if (input.some((i) => i.type === "function_call")) carrier = true;
    for (const i of input) if (i.type === "reasoning" && i.encrypted_content) found.push(i.encrypted_content);
  }
  if (!carrier) return undefined;
  if (!found.length) return "missing";
  if (found.some((s) => PLACEHOLDER_SIGNATURES.includes(s))) return "forged";
  if (found.some((s) => !issued.has(s))) return "mismatch";
  return "ok";
}

const SEARCH_RE = SERVER_TOOL_RE;

function resolve(protocol: Protocol, spec: ScriptTurn, s: RequestSummary, body: Obj, stream: boolean, cachedTokens: number): Resolved {
  let text = spec.text;
  let calls = spec.calls ?? [];
  const hasTools = s.tools.length > 0 || s.raw_tool_types.length > 0;
  const forced = s.tool_choice?.startsWith("name:") ? s.tool_choice.slice(5) : undefined;
  if (!hasTools || s.tool_choice === "none") calls = [];
  else {
    if (forced) {
      const schema = s.tools.find((t) => t.name === forced)?.schema;
      calls = calls.length ? calls.map((c) => ({ ...c, name: forced })) : [{ name: forced, args: sampleFromSchema(schema) }];
    } else {
      const allowed = s.tool_allowed_names;
      if (allowed) calls = calls.filter((c) => allowed.includes(c.name ?? s.tools[c.tool ?? 0]?.name));
      const choice = s.tools.find((t) => !allowed || allowed.includes(t.name));
      if (s.tool_choice === "required" && !calls.length && choice) calls = [{ name: choice.name, args: sampleFromSchema(choice.schema) }];
    }
    if (s.parallel_single) calls = calls.slice(0, 1);
  }
  if (!calls.length && !text && spec.calls?.length) text = "(mock) A tool call was planned, but no tool is available.";
  const resolvedCalls: ResolvedCall[] = calls.map((c) => {
    const custom = c.custom !== undefined;
    const args_str = custom ? c.custom! : (c.raw_args ?? JSON.stringify(c.args ?? {}));
    const parsed = custom ? { ok: false as const, error: "" } : tryJson(args_str);
    return {
      id: protocol === "anthropic_messages" ? `toolu_${randHex(12)}` : `call_${randHex(12)}`,
      item_id: `fc_${randHex(12)}`,
      name: c.name ?? s.tools[c.tool ?? 0]?.name ?? "unknown_tool",
      // Anthropic 非流式只能给出对象，非法参数退化为 {}
      // Anthropic 非流式与 Gemini 只能表达对象，残缺的参数退化为 {}
      args_str: ((protocol === "anthropic_messages" && !stream) || protocol === "gemini_generate") && !custom && !(parsed.ok && isObj(parsed.value)) ? "{}" : args_str,
      args_obj: parsed.ok && isObj(parsed.value) ? parsed.value : undefined,
      custom,
    };
  });

  // 推理：具体文本，或 "auto"（长度随 reasoning 设置变化）
  let thinking = spec.thinking;
  if (thinking === "auto") {
    const n = autoThinkingLength(s);
    thinking = n ? "t".repeat(n) : undefined;
  } else if (thinking && s.reasoning?.off) thinking = undefined;
  // 服务端搜索：只有请求里确实带了搜索工具才会执行
  const search = (spec.search || spec.search_error) && s.raw_tool_types.some((t) => SEARCH_RE.test(t)) ? spec.search ?? { queries: ["another search"], sources: [] } : undefined;
  const finish: Resolved["finish"] = spec.finish === "pause" ? "pause" : spec.finish === "length" ? "length" : resolvedCalls.length ? "tool" : "stop";

  const outLen = (text?.length ?? 0) + resolvedCalls.reduce((n, c) => n + c.args_str.length, 0);
  const reasoning_tokens = thinking ? Math.ceil(thinking.length / 4) : 0;
  const input_tokens = approxTokens(body);
  // 请求里带了哪些"需要在响应里体现"的可选特性（logprobs、predicted outputs、background、includeThoughts、safetySettings）
  const gc = body.generationConfig ?? {};
  const feat: Resolved["feat"] = {
    logprobs: protocol === "openai_chat" && body.logprobs === true ? Number(body.top_logprobs ?? 0) : undefined,
    prediction: protocol === "openai_chat" && !!body.prediction,
    background: protocol === "openai_responses" && body.background === true,
    thoughts: protocol === "gemini_generate" && gc.thinkingConfig?.includeThoughts === true,
    safety: protocol === "gemini_generate" && Array.isArray(body.safetySettings) && body.safetySettings.length > 0,
    candidates: Math.min(8, (protocol === "openai_chat" ? body.n : protocol === "gemini_generate" ? gc.candidateCount : undefined) || 1),
    web_sources: Array.isArray(body.include) && body.include.includes("web_search_call.action.sources"),
    server_invocations: protocol === "gemini_generate" && body.toolConfig?.includeServerSideToolInvocations === true,
    service_tier: protocol === "gemini_generate" && typeof body.serviceTier === "string" ? body.serviceTier : undefined,
    url_context: protocol === "gemini_generate" && s.raw_tool_types.includes("urlContext"),
    web_fetch: protocol === "anthropic_messages" && s.raw_tool_types.some((t) => /^web_fetch/.test(t)),
  };
  return {
    feat,
    text,
    refusal: spec.refusal,
    search_error: spec.search_error,
    thinking,
    signature: thinking ? `mocksig_${randHex(16)}` : undefined,
    calls: resolvedCalls,
    finish,
    input_tokens,
    output_tokens: Math.ceil(outLen / 4) + 1 + reasoning_tokens,
    cached_tokens: Math.min(cachedTokens, input_tokens),
    reasoning_tokens,
    search,
  };
}

/** 近似分词：剥除内部 mock 标记后只数请求里的字符串值，单词、每 3 位数字、标点各算 1 个 token，外加固定信封开销 */
function approxTokens(body: unknown): number {
  const texts: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") texts.push(v.replace(/\[mock:[^\]]+\]/g, ""));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(body);
  const n = texts.join(" ").match(/\p{L}+|\d{1,3}|[^\s\p{L}\d]/gu)?.length ?? 0;
  return n + 7;
}

const MAX_JOURNAL = 20_000;
const MAX_STATE = 5_000;
function pushJournal(journal: MockJournalEntry[], entry: MockJournalEntry) {
  journal.push(entry);
  if (journal.length > MAX_JOURNAL) journal.splice(0, 2000);
}
function capSet<K, V>(map: Map<K, V>, key: K, value: V) {
  map.set(key, value);
  if (map.size > MAX_STATE) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
}

export async function startMock(opts: MockOptions = {}): Promise<MockServer> {
  const journal: MockJournalEntry[] = [];
  const issued = new Map<string, Set<string>>();
  /** 每个 run 上一轮的输入 token 数：用来模拟前缀缓存命中 */
  const lastInput = new Map<string, number>();
  /** Responses 的已发出响应：id → 累计的工具结果数（previous_response_id 续写时还原上下文） */
  const responses = new Map<string, { toolResults: number; script: string; run: string; tokens: number }>();
  const replayContent = new Map<string, Obj[]>();
  const log = (...a: unknown[]) => opts.log && console.error("[mock]", ...a);

  const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    try {
      // 人格：/p/<名字>/…，让同一个 mock 装成不同来源（边界、响应头、id 前缀）
      let persona: Persona | undefined;
      const pm = /^\/p\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname);
      if (pm) {
        persona = PERSONAS[pm[1]!];
        if (!persona) return json(res, 404, { error: { message: `unknown persona ${pm[1]} (have: ${Object.keys(PERSONAS).join(", ")})`, type: "not_found" } });
        url.pathname = pm[2]!;
        for (const [k, v] of Object.entries(expandHeaders(persona))) res.setHeader(k, v);
        const end = res.end.bind(res);
        const pr = persona;
        res.end = ((chunk?: any, ...rest: any[]) => end(typeof chunk === "string" ? rewriteIds(pr, chunk) : chunk, ...rest)) as typeof res.end;
      }
      if (url.pathname === "/_mock/journal") {
        if (req.method === "DELETE") {
          journal.length = 0;
          return json(res, 204, {});
        }
        const run = url.searchParams.get("run");
        return json(res, 200, run ? journal.filter((e) => e.run === run) : journal);
      }
      if (req.method === "GET" && url.pathname.endsWith("/models")) {
        return json(res, 200, { object: "list", data: [{ id: "mock-model", object: "model", created: 0, owned_by: "gwprobe" }] });
      }
      if (req.method === "POST" && url.pathname.endsWith("/messages/count_tokens")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const pb = tryJson(rawBody);
        if (!pb.ok || !isObj(pb.value)) return json(res, 400, errorBody("anthropic_messages", 400, "request body is not a JSON object"));
        if ("max_tokens" in pb.value) return json(res, 400, errorBody("anthropic_messages", 400, "max_tokens: Extra inputs are not permitted"));
        const cm = MOCK_MARKER_RE.exec(rawBody);
        pushJournal(journal, { run: cm?.[2] ?? "unknown", script: cm?.[1] ?? "count_tokens", protocol: "anthropic_messages", path: url.pathname, turn: 1, headers: redactHeaders(req.headers), body: pb.value, violations: [], issued: [], emitted: [], status: 200, t: Date.now() });
        const overhead = Array.isArray(pb.value.tools) && pb.value.tools.length ? 286 : 0;
        return json(res, 200, { input_tokens: Math.ceil(JSON.stringify({ ...pb.value, tools: undefined }).length / 4) + overhead + (Array.isArray(pb.value.tools) ? Math.ceil(JSON.stringify(pb.value.tools).length / 4) : 0) });
      }
      const route = routeFor(url.pathname);
      if (req.method !== "POST" || !route) return json(res, 404, { error: { message: `no mock route for ${req.method} ${url.pathname}`, type: "not_found" } });
      const protocol = route.protocol;

      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = tryJson(raw);
      if (!parsed.ok || !isObj(parsed.value)) return json(res, 400, errorBody(protocol, 400, "request body is not a JSON object"));
      const body: Obj = parsed.value;

      const marker = MOCK_MARKER_RE.exec(raw);
      // previous_response_id 续写时请求里没有原始用户消息，剧本标记要从上一个响应继承
      const inherited = protocol === "openai_responses" && typeof body.previous_response_id === "string" ? responses.get(body.previous_response_id) : undefined;
      const script = marker?.[1] ?? inherited?.script ?? "text_only";
      const run = marker?.[2] ?? inherited?.run ?? "unknown";
      const entry: MockJournalEntry = {
        run,
        script,
        protocol,
        path: url.pathname,
        turn: journal.filter((e) => e.run === run && e.protocol === protocol).length + 1,
        headers: redactHeaders(req.headers),
        body,
        violations: [],
        issued: [],
        emitted: [],
        status: 0,
        t: Date.now(),
      };
      pushJournal(journal, entry);
      const fail = (status: number, message: string, code?: string, headers: Record<string, string> = {}) => {
        entry.status = status;
        log(protocol, run, status, message);
        return json(res, status, errorBody(protocol, status, message, code), headers);
      };

      const key = apiKey(protocol, req.headers, url);
      if (!key) return fail(401, "missing API key", "missing_api_key");
      if (key === INVALID_KEY) return fail(401, "invalid x-api-key / Authorization", "invalid_api_key");

      if (persona) {
        const v = personaViolation(persona, protocol, body);
        if (v) return fail(v.status, v.message, v.code);
      }
      const violations = validateRequest(protocol, body);
      const sig = checkSignature(protocol, body, issued.get(run));
      if (sig) {
        entry.signature_check = sig;
        // 网关回传的签名不是 mock 下发的：Anthropic / OpenAI 会拒；Gemini 兼容层接受文档里的占位值
        if (sig === "mismatch" || (sig === "forged" && protocol !== "openai_chat" && protocol !== "gemini_generate")) {
          violations.push({ level: "error", msg: "Invalid `signature` in `thinking` block (signature was not issued by upstream)" });
        } else if (sig === "missing" && protocol !== "openai_responses") {
          violations.push({ level: "error", msg: "reasoning signature from the previous assistant turn was not replayed" });
        }
      }
      entry.violations = violations.map((v) => `${v.level}: ${v.msg}`);
      const firstError = violations.find((v) => v.level === "error");
      if (firstError && !opts.lenient) return fail(400, firstError.msg);

      const summary = ADAPTERS[protocol].summarize(body);
      summary.images = inspectImages(body);
      summary.pdfs = inspectPdfs(body);
      if (protocol === "openai_responses" && typeof body.previous_response_id === "string") {
        const prev = responses.get(body.previous_response_id);
        if (!prev) return fail(404, `Previous response with id '${body.previous_response_id}' not found.`, "previous_response_not_found");
        summary.tool_result_count += prev.toolResults;
        summary.has_tool_results = summary.tool_result_count > 0;
      }
      const keepContent = script === "pause_turn" || script === "mixed_tool_answer";
      const keyForReplay = `${protocol}:${run}`;
      const previousContent = replayContent.get(keyForReplay);
      replayContent.delete(keyForReplay);
      const spec = (SCRIPTS[script] ?? SCRIPTS.text_only)({ summary, turn: entry.turn, protocol, body, previousContent });
      if (spec.error) {
        if (spec.error.html) {
          entry.status = spec.error.status;
          res.writeHead(spec.error.status, { "content-type": "text/html" });
          return res.end(`<html><body><h1>${spec.error.status} ${spec.error.message}</h1></body></html>`);
        }
        // 529 只有 Anthropic 有；其它协议用 503
        const status = spec.error.status === 529 && protocol !== "anthropic_messages" ? 503 : spec.error.status;
        return fail(status, spec.error.message, undefined, spec.error.headers);
      }

      const stream = protocol === "gemini_generate" ? !!route.stream : body.stream === true;
      const model = protocol === "gemini_generate" ? (/\/models\/([^/:]+):/.exec(url.pathname)?.[1] ?? "mock-model") : String(body.model ?? "mock-model");
      if (spec.stream_error && stream) {
        entry.status = 200;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        return res.end(renderStreamError(protocol, model));
      }
      // 前缀缓存：命中上一轮输入的 90%，按 64 token 取整（≥256 才缓存）
      const prev = lastInput.get(run) ?? 0;
      const cached = prev >= 256 ? Math.floor((prev * 0.9) / 64) * 64 : 0;
      const r = resolve(protocol, spec, summary, body, stream, cached);
      // Responses 链式续写：上游会把前序对话也算进 input
      if (inherited) r.input_tokens += inherited.tokens;
      if (protocol === "openai_responses") {
        r.response_id = `resp_${randHex(12)}`;
        capSet(responses, r.response_id, { toolResults: summary.tool_result_count, script, run, tokens: r.input_tokens + r.output_tokens });
      }
      capSet(lastInput, run, r.input_tokens);
      if (r.signature) {
        if (!issued.has(run)) capSet(issued, run, new Set());
        issued.get(run)!.add(r.signature);
        entry.issued.push(r.signature);
      }
      entry.emitted = r.calls.map((c) => ({ name: c.name, args: c.args_str }));
      entry.status = 200;
      log(protocol, run, script, stream ? "stream" : "json", `${r.calls.length} call(s)`);
      if (r.search && r.text && !r.search_error && !r.feat?.url_context && !r.feat?.web_fetch) entry.web_links = webCitations(protocol, renderJson(protocol, r, model)).links;
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const payload = renderSse(protocol, r, model, body.stream_options?.include_usage === true);
        if (opts.streamDelayMs && opts.streamDelayMs > 0) {
          const frames = payload.split("\n\n").filter(Boolean);
          for (const f of frames) {
            res.write(f + "\n\n");
            await new Promise((ok) => setTimeout(ok, opts.streamDelayMs));
          }
          res.end();
        } else {
          res.end(payload);
        }
      } else {
        const output = renderJson(protocol, r, model);
        if (keepContent && entry.turn === 1) capSet(replayContent, keyForReplay, protocol === "gemini_generate" ? output.candidates[0].content.parts : output.content);
        json(res, 200, output);
      }
    } catch (e) {
      json(res, 500, { error: { message: `mock crashed: ${String(e)}`, type: "server_error" } });
    }
  });

  await new Promise<void>((ok) => server.listen(opts.port ?? 8787, opts.host ?? "127.0.0.1", ok));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://${addr.address}:${addr.port}`,
    journal,
    close: () => new Promise<void>((ok) => { server.close(() => ok()); server.closeAllConnections(); }),
  };
}
