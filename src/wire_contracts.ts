import { SseParser } from "./sse.ts";
import type { Exchange, Obj, Probe, ProbeRun, Protocol, SseEvent } from "./types.ts";
import { isObj } from "./util.ts";
import {
  DIFF, MATCH, MISSING, PROTOCOL_ROLES, REQUIRED, WRONG,
  bodyRule, catalog, chat, chatHttpError, contentType, google, integer, messages,
  object, openaiAuth, responses, responsesHttpError, sections, string, text,
  type Emit, type Rule, type Shape, type WireGuide, type WireRow,
} from "./wire_catalog.ts";
import {
  bearer, credential, decodedJson, describeField, field, hasWireBody, header, httpErrorRule, httpUrl,
  inspectError, inspectHttpError, items, jsonMime, sseMime, validMethod, type StreamContext, type UsageCoverage,
} from "./wire/common.ts";
import { inspectChatRequest, inspectChatResponse, inspectChatStream } from "./wire/openai_chat.ts";
import { inspectResponsesRequest, inspectResponsesResponse, inspectResponsesStream } from "./wire/openai_responses.ts";
import { inspectMessagesRequest, inspectMessagesResponse, inspectMessagesStream } from "./wire/anthropic_messages.ts";
import { inspectGeminiRequest, inspectGeminiResponse, inspectGeminiStream } from "./wire/gemini_generate.ts";

export { PROTOCOL_ROLES, type WireGuide, type WireRow };

function inspectRequest(protocol: Protocol, body: unknown, emit: Emit): void {
  if (!hasWireBody(body)) return;
  field(emit, bodyRule, "请求体", body, object);
  if (!isObj(body)) return;
  switch (protocol) {
    case "openai_chat": inspectChatRequest(body, emit); break;
    case "openai_responses": inspectResponsesRequest(body, emit); break;
    case "anthropic_messages": inspectMessagesRequest(body, emit); break;
    case "gemini_generate": inspectGeminiRequest(body, emit); break;
  }
}

/** Structurally impossible forms in a captured, positive, native generation request. */
export function requestIssues(protocol: Protocol, body: unknown): string[] {
  const issues = new Set<string>();
  inspectRequest(protocol, body, (rule, state, path, value, shape) => {
    if (rule.proof && state & DIFF) issues.add(`${rule.path}：${describeField(path, value, shape, state)}`);
  });
  return Array.from(issues);
}

const authName = /^(?:x[-_](?:goog[-_])?|proxy[-_])?(?:api[-_]?keys?|keys?|(?:access|auth|refresh|oauth)[-_]?tokens?|tokens?|secrets?|authorization|bearer|credentials?|cookie)$/i;
const tokenLike = /(?:^|[=;/:])(?:sk[-_][\w-]{4,}|rk[-_][\w-]{4,}|sess[-_][\w-]{4,}|xox[a-z]-[\w-]+|gh[opsur]_[\w-]+|AIza[\w-]{10,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/i;
function decodeSegment(segment: string): string {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

/** The path of the recorded request. Older exchanges get their method from the runner's defaults. */
export function wireEndpoint(run: ProbeRun, probe?: Probe, turn = 1): string | undefined {
  const ex: unknown = run.turns?.[turn - 1]?.exchange;
  if (!isObj(ex)) return undefined;
  const url = httpUrl(ex.url);
  if (!url) return undefined;
  const method = ex.method === undefined ? validMethod(probe?.http ? probe.http.method ?? "GET" : "POST") : validMethod(ex.method);
  if (!method) return undefined;
  const secrets = new Set<string>();
  if (url.username) secrets.add(decodeSegment(url.username));
  if (url.password) secrets.add(decodeSegment(url.password));
  for (const [key, value] of url.searchParams) if (authName.test(key)) secrets.add(value);
  if (isObj(ex.request_headers)) for (const [key, value] of Object.entries(ex.request_headers)) {
    if (authName.test(key) && typeof value === "string" && value !== "***") secrets.add(value.replace(/^Bearer\s+/i, ""));
  }
  let afterCredentialName = false;
  const redact = (segment: string): string => {
    if (!segment) return segment;
    const decoded = decodeSegment(decodeSegment(segment));
    const pending = afterCredentialName;
    afterCredentialName = authName.test(decoded);
    // ponytail: ordinary path segments have no secret metadata. Mask known credentials and token-like values.
    if (pending || tokenLike.test(decoded) || /^[\w-]{28,}$/.test(decoded) && /[a-z]/i.test(decoded) && /\d/.test(decoded)) return "[已隐藏]";
    for (const [, field] of decoded.matchAll(/(?:^|[;/?&#])([a-z_-]+)[=:]/gi)) if (authName.test(field!)) return "[已隐藏]";
    for (const secret of secrets) {
      if (secret === decoded || secret.length >= 8 && decoded.includes(secret)) return "[已隐藏]";
    }
    return segment;
  };
  return `${method} ${url.origin}${url.pathname.split("/").map(redact).join("/")}`;
}

function inspectHeaders(protocol: Protocol, headers: Obj, url: URL | undefined, emit: Emit): void {
  field(emit, contentType, "Content-Type", header(headers, "content-type"), jsonMime);
  const authorization = header(headers, "authorization");
  if (protocol === "anthropic_messages" || protocol === "gemini_generate") {
    const anth = protocol === "anthropic_messages";
    const key = header(headers, anth ? "x-api-key" : "x-goog-api-key");
    const query = anth ? undefined : url?.searchParams.get("key") ?? url?.searchParams.get("access_token") ?? undefined;
    const rule = anth ? messages.auth : google.auth;
    if (bearer.test(authorization)) emit(rule, MATCH, "Authorization 已记录（凭据隐藏）");
    else if (credential.test(key)) emit(rule, MATCH, `${anth ? "x-api-key" : "x-goog-api-key"} 已记录（凭据隐藏）`);
    else if (credential.test(query)) emit(rule, MATCH, "已记录 URL 鉴权参数（凭据隐藏）");
    else {
      if (authorization !== undefined) field(emit, rule, "Authorization", authorization, bearer);
      if (key !== undefined) field(emit, rule, anth ? "x-api-key" : "x-goog-api-key", key, credential);
      if (query !== undefined) field(emit, rule, "URL 鉴权参数", query, credential);
      if (authorization === undefined && key === undefined && query === undefined) emit(rule, MISSING, "已记录的请求没有可识别的鉴权头或参数");
    }
    if (anth) field(emit, messages.version, "anthropic-version", header(headers, "anthropic-version"), text);
  } else field(emit, openaiAuth, "Authorization", authorization, bearer);
}

/** HTTP 错误形状只在该 API 状态绑定结构且留有可以检查的响应体时核对。 */
export function errorIssues(protocol: Protocol, body: unknown, status: number, contentType: unknown, url?: string): string[] {
  const issues = new Set<string>();
  inspectHttpError(protocol, body, status, contentType, httpUrl(url), (_rule, state, path, value, shape) => {
    if (state & DIFF) issues.add(describeField(path, value, shape, state));
  });
  return Array.from(issues);
}

function inspectStream(protocol: Protocol, events: readonly unknown[], ctx: StreamContext, emit: Emit): void {
  switch (protocol) {
    case "openai_chat": inspectChatStream(events, ctx, emit); break;
    case "openai_responses": inspectResponsesStream(events, ctx, emit); break;
    case "anthropic_messages": inspectMessagesStream(events, ctx, emit); break;
    case "gemini_generate": inspectGeminiStream(events, ctx, emit); break;
  }
}

function auxiliary(probe: Probe | undefined, run: ProbeRun, ex: Obj, url: URL | undefined): boolean {
  if (probe?.http) return true;
  if (ex.method !== undefined && validMethod(ex.method) !== "POST") return true;
  const path = url?.pathname ?? probe?.path?.[run.protocol]?.split(/[?#]/, 1)[0];
  if (!path || /\/(?:chat\/completions|responses|messages|models\/[^/]+:(?:generateContent|streamGenerateContent))\/?$/.test(path)) return false;
  return /(?:(?:^|\/)(?:models(?:\/[^/:]+)?|files|batches|embeddings|moderations|images|conversations|cachedContents)(?:\/[^:?#]*)?|\/(?:count_tokens|input_tokens|compact)|:(?:countTokens|batchGenerateContent|embedContent))\/?$/.test(path);
}

function expectsError(probe: Probe | undefined, protocol: Protocol, turn: number, last: boolean): boolean {
  if (!probe) return false;
  if (probe.auth === "invalid" || probe.auth === "none" || probe.capability === "identity.error_wording" ||
    Array.isArray(probe.capability) && probe.capability.includes("identity.error_wording")) return true;
  const expected = { ...(turn === 1 ? probe.expect_first : {}), ...probe.expect_each, ...(last ? { ...probe.expect, ...probe.expect_by_protocol?.[protocol] } : {}) };
  return expected.ok === false || expected.ok !== true && (probe.oracle?.includes("should_fail") || !!expected.stream_error ||
    Array.isArray(expected.status) && expected.status.length > 0 && expected.status.every((status) => status >= 400));
}

interface Coverage {
  skipped: number; deduplicated: number; absent: number; auxiliary: number; negative: number; generation: number;
  requests: number; requestHeaders: number; noStatus: number; streams: number; frames: number;
  interrupted: number; sync: number; json: number; jsonStreams: number; error: number; missingErrorBody: number; unboundError: number; usage: UsageCoverage;
}

export function recordedEvents(protocol: Protocol, ex: Exchange, streamRequested: boolean): readonly SseEvent[] | undefined {
  const saved = Array.isArray(ex.events) && ex.events.length ? ex.events : undefined;
  const raw = ex.raw;
  // The collector can flush a pending event at EOF. Chat completion requires a dispatched [DONE].
  if (streamRequested && typeof raw === "string" && /\S/.test(raw) &&
    (saved ? protocol === "openai_chat" : /^\uFEFF?data[:\r\n]/m.test(raw))) {
    return new SseParser().push(raw.replace(/^\uFEFF/, "").replace(/\r(?!\n)/g, "\n"));
  }
  return saved;
}

function inspectExchange(protocol: Protocol, turn: unknown, run: ProbeRun, probe: Probe | undefined, negative: boolean, coverage: Coverage, emit: Emit): void {
  if (!isObj(turn) || !isObj(turn.exchange)) { coverage.absent++; return; }
  // 边界试验只保留部分往返，保存位置不等于实际试验序号。
  if (probe?.limit || run.limit) { coverage.auxiliary++; return; }
  const ex = turn.exchange;
  const url = httpUrl(ex.url);
  const aux = auxiliary(probe, run, ex, url);
  const generation = !negative && !aux;
  const requestBody: unknown = ex.request_body;
  if (generation) {
    coverage.generation++;
    if (hasWireBody(requestBody)) { coverage.requests++; inspectRequest(protocol, requestBody, emit); }
    if (isObj(ex.request_headers)) { coverage.requestHeaders++; inspectHeaders(protocol, ex.request_headers, url, emit); }
  } else if (aux) coverage.auxiliary++;
  else coverage.negative++;

  const status = ex.status;
  if (!integer(status) || status < 200 || status >= 300 && status < 400 || status > 599) {
    if (generation) coverage.noStatus++;
    return;
  }
  const type = header(ex.headers, "content-type");
  const sse = sseMime.test(type);
  const geminiStreamRoute = protocol === "gemini_generate" && url?.pathname.endsWith(":streamGenerateContent");
  const streamRequested = Array.isArray(ex.events) || sse || isObj(requestBody) && requestBody.stream === true ||
    geminiStreamRoute && url?.searchParams.get("alt") === "sse" || sseMime.test(header(ex.request_headers, "accept")) || isObj(turn.ir?.stream);
  const events = recordedEvents(protocol, ex as Exchange, streamRequested);
  const json: unknown = ex.json === undefined && !events && typeof ex.raw === "string" && /\S/.test(ex.raw) ? decodedJson(ex.raw) : ex.json;
  const error = isObj(json) && (json.error != null || json.type === "error");
  const nativeFailure = protocol === "openai_responses" && isObj(json) && (json.object === "response" || json.status === "failed" && json.error != null);
  const interrupted = ex.error != null;
  const streamCtx = (errorsOnly: boolean): StreamContext => ({ interrupted, usageCoverage: coverage.usage, errorsOnly, requestBody });

  if (status >= 400) {
    coverage.error++;
    // 辅助端点没有生成端点的 OpenAI 路径绑定。Claude 错误格式覆盖 API，Gemini 引用只覆盖生成。
    const rule = aux && (protocol !== "anthropic_messages" || !error) ? undefined : httpErrorRule(protocol, status, type, url);
    if (events && !aux) inspectStream(protocol, events, streamCtx(true), emit);
    if (!rule) coverage.unboundError++;
    else if (!inspectHttpError(protocol, json, status, type, url, emit)) coverage.missingErrorBody++;
    return;
  }
  if (aux) return;
  if (error && !nativeFailure && !events) {
    coverage.error++;
    if (protocol === "anthropic_messages") inspectError(messages.error, json, emit, status);
    else if (protocol === "gemini_generate") inspectError(google.error, json, emit);
    else coverage.unboundError++;
    return;
  }
  if (negative) {
    if (events) inspectStream(protocol, events, streamCtx(true), emit);
    else if (nativeFailure && isObj(json)) inspectResponsesResponse(json, emit, false, true);
    return;
  }
  if (geminiStreamRoute && url?.searchParams.get("alt") !== "sse" && !sse && !events?.length) {
    if (Array.isArray(json)) {
      coverage.jsonStreams++;
      items(emit, google.candidates, "流式 JSON 响应", json, (body) => inspectGeminiResponse(body, emit, true));
    }
    return;
  }
  if (streamRequested) {
    coverage.streams++;
    const rule = protocol === "openai_chat" ? chat.sse : protocol === "openai_responses" ? responses.sse : protocol === "anthropic_messages" ? messages.sse : google.sse;
    if (isObj(ex.headers)) field(emit, rule, "响应 Content-Type", type, sseMime);
    if (events?.length) {
      coverage.frames++;
      if (interrupted) coverage.interrupted++;
      inspectStream(protocol, events, streamCtx(false), emit);
    } else if (protocol === "openai_chat" && isObj(requestBody) && requestBody.stream_options?.include_usage === true) coverage.usage.interrupted++;
    return;
  }
  coverage.sync++;
  if (json === undefined) return;
  coverage.json++;
  if (!isObj(json)) {
    field(emit, protocol === "openai_chat" ? chat.envelope : protocol === "openai_responses" ? responses.envelope : protocol === "anthropic_messages" ? messages.envelope : google.candidates, "响应体", json, object);
    return;
  }
  if (protocol === "openai_chat") inspectChatResponse(json, emit);
  else if (protocol === "openai_responses") inspectResponsesResponse(json, emit);
  else if (protocol === "anthropic_messages") inspectMessagesResponse(json, "", emit, false);
  else inspectGeminiResponse(json, emit, false);
}

function zeroReason(rule: Rule, c: Coverage): string {
  if (rule === chatHttpError || rule === responsesHttpError || rule === messages.error || rule === google.error || rule === responses.failed || rule === responses.streamError) {
    if (!c.error && !c.frames && (rule !== responses.failed || !c.json)) return "没有保存可用于这项检查的错误响应。";
    if (rule === responses.failed) return "保存的 Responses 快照没有触发带 error 的失败终态。";
    if (rule === responses.streamError) return "保存的 SSE 帧没有触发独立的 Responses error 事件。";
    if (c.error) return `共记录 ${c.error} 次错误响应。${c.unboundError ? `${c.unboundError} 次的路径、状态或媒体格式不属于本行对应的错误结构。` : ""}${c.missingErrorBody ? `${c.missingErrorBody} 次没有保存可检查的 JSON 错误体。` : ""}`;
    return "保存的往返没有出现对应协议的错误体。";
  }
  if (!c.generation) {
    const omitted = [c.negative && `${c.negative} 轮反向测试`, c.auxiliary && `${c.auxiliary} 轮辅助接口或边界试验`, c.absent && `${c.absent} 轮缺少 HTTP 往返记录`, c.skipped && `${c.skipped} 个未运行探针`].filter(Boolean);
    return `没有可检查的正常生成往返。${omitted.length ? `现有记录包括${omitted.join("、")}。` : ""}`;
  }
  if (rule.area === "请求" || rule.area === "请求头") {
    const headers = rule.area === "请求头";
    const saved = headers ? c.requestHeaders : c.requests;
    const name = headers ? "请求头" : "请求体";
    return saved ? `已保存 ${saved} 轮${name}，未使用这里的配置或结构。${saved < c.generation ? `另有 ${c.generation - saved} 轮没有保存${name}。` : ""}` : `${c.generation} 轮生成请求都没有保存可检查的${name}。`;
  }
  if (rule.area === "流式") {
    if (!c.streams) return `没有成功取得 SSE 样本。${c.noStatus ? `${c.noStatus} 轮未取得可用的 HTTP 状态。` : ""}`;
    if (rule.path === "Content-Type") return `记录了 ${c.streams} 轮 SSE 请求或响应，响应头未保留。`;
    if (rule === chat.streamUsage) {
      const { interrupted, unrequested, unknown } = c.usage;
      return `没有保存一轮开启 include_usage=true 且正常收到 [DONE] 的流。${interrupted ? `${interrupted} 轮已开启但缺少完整帧或正常结束。` : ""}${unrequested ? `${unrequested} 轮有帧但没有开启。` : ""}${unknown ? `${unknown} 轮有帧但未保存请求体。` : ""}`;
    }
    if (!c.frames) return `有 ${c.streams} 轮 SSE 请求或响应，未保留数据帧。`;
    if (c.frames === c.interrupted) return `已保存 ${c.frames} 轮 SSE 的部分帧，记录同时显示传输中断。`;
    return `保存了 ${c.frames} 轮 SSE 帧，未出现这一行检查的事件或输出。`;
  }
  const syncOnly = sections.openai_chat.includes(rule) && rule !== chat.reasoningTokens;
  const responseRecords = [c.json && `${c.json} 轮非流式响应`, !syncOnly && c.frames && `${c.frames} 轮 SSE 帧`, c.jsonStreams && `${c.jsonStreams} 轮流式 JSON`].filter(Boolean);
  const missing = c.sync - c.json;
  if (!responseRecords.length) return missing ? `有 ${missing} 轮非流式成功状态，原始响应体未保留。` : syncOnly ? "没有非流式成功响应样本。" : "没有保存可检查的生成响应。";
  return `已保存${responseRecords.join("、")}，未出现这一行检查的输出。${missing ? `另有 ${missing} 轮未保留原始响应体。` : ""}`;
}

function guidance(rule: Rule): [impact: string, next: string] {
  if (rule === chatHttpError || rule === responsesHttpError || rule === messages.error || rule === google.error) return [
    "错误解析器可能丢失错误分类、参数定位或重试依据。HTTP 拒绝是否符合预期由用例单独判断。",
    "对照实际方法、路径、HTTP 状态和 Content-Type。用同一类错误比较网关与上游原始响应，保留规定的字段及显式 null。",
  ];
  if (rule === responses.failed || rule === responses.streamError) return ["客户端可能漏报已开始生成的请求在中途失败。", "检查终止 Response 的 error 和独立 SSE error 的各自结构，按错误类型将失败传给调用方。"];
  if (rule === chat.streamUsage) return ["按帧累加统计可能重复计入 token。只读取独立末帧的客户端可能得不到总量。用实际账单核实扣费。", "显式开启 include_usage 并抓取直到 [DONE]。将全量统计放在唯一一个 choices=[] 的末帧，中间帧写入 usage:null。"];
  if (rule === chat.usage || rule === responses.usage || rule === messages.usage || rule === messages.streamUsage || rule === google.usage || rule === chat.reasoningTokens) return ["客户端可能无法拆分输入、输出或推理 token。重复累加累计值会影响使用量统计。", "使用本协议的用量字段和最终累计值。核对网关是否改了字段名或类型，再和上游用量或账单对账。"];
  if (rule === chat.call || rule === responses.call || rule === messages.call || rule === google.call || rule === responses.callResult) return ["工具参数读取或多轮调用与结果配对可能失败。ID 是不透明字符串，可按原值关联。", "抓取一次完整的工具往返。核对本协议参数应为字符串还是对象，并原样回填该轮返回的关联键。"];
  if (rule === chat.sse || rule === responses.sse || rule === messages.sse || rule === google.sse) return ["SSE 客户端可能把响应当成普通正文，直到请求结束才能读取。", "抓取响应头，检查网关是否保留 text/event-stream。确认目标端点支持本次请求的流式传输方式。"];
  if (rule === chat.end || rule === responses.end || rule === messages.end || rule === google.end) return ["客户端可能把截断内容当成完整结果，或持续等待结束信号。", "从首帧抓到连接关闭，对照协议的结束事件与候选结束原因。同步查看上游断流、代理超时和缓冲日志。"];
  if (rule === chat.citations || rule === responses.citations || rule === messages.citations || rule === google.citations || rule === responses.searchCall) return ["来源可能无法展示，或无法和正文的位置对应。", "用能触发搜索或文档引用的请求复测，读取该协议的引用对象并校验定位字段。"];
  if (rule === responses.thoughts || rule === messages.thoughts || rule === google.thoughts) return ["解析器可能无法识别思考块，续轮也可能因遗漏需要原样回传的字段而失败。", "用同一模型复测并核对思考项的类型。按当前 API 版本原样回传必须保留的签名或密文。"];
  if (rule.area === "请求头") return ["请求可能在到达模型前被媒体类型、版本或鉴权校验拒绝。", "核对线上的请求头及网关转发后的请求头。比较字段存在性和格式，保持凭据脱敏。"];
  if (rule.area === "请求") return ["请求可能在生成前就被校验拒绝。模型可选配置的支持范围还取决于型号、版本和权限。", "先按原生字段结构修正实发请求或探针夹具。用同一模型发送最小合法请求，再逐项加入待查配置。"];
  if (rule.area === "流式") return ["客户端可能无法按类型分派事件，或无法正确拼接增量。", "保存原始 SSE 并对照事件名称、字段路径和类型。让网关保留原生帧结构，再和直连结果对照。"];
  return ["仅按原生 JSON 路径读取的客户端可能丢失内容或无法解析该项。", "比较同协议同模型的上游原始 JSON 与网关响应。检查这条字段的路径、类型、缺失和 null 是否被改写。"];
}

function samplingNext(protocol: Protocol, rule: Rule, fallback: string): string {
  if (rule === chatHttpError || rule === responsesHttpError || rule === messages.error || rule === google.error) {
    return "先确认正常生成的地址可用。再故意传一个错型参数，保存 HTTP 状态、Content-Type 和错误体，检查该状态对应的格式。";
  }
  if (rule === responses.failed) return "复测一个先被受理、后在生成中失败的请求。保存失败终态的 Response 快照及其中的 error 对象。";
  if (rule === responses.streamError) return "在受控环境复测一次 SSE 握手后的中途失败。保存实际发出的独立 error 事件和 JSON 数据。";
  if (rule === chat.streamUsage) return "设置 stream=true 和 stream_options.include_usage=true。保存原始 SSE 直到收到 [DONE]，检查用量帧及相邻帧。";
  if (rule.area === "流式") {
    const start = protocol === "gemini_generate" ? "用 :streamGenerateContent?alt=sse 发出流式请求。" : "设置 stream=true 发出流式请求。";
    return `${start}保存响应头和原始 SSE，记录从首帧到结束信号或 EOF。`;
  }
  if (rule === chat.call || rule === responses.call || rule === messages.call || rule === google.call || rule === responses.callResult) {
    return "选择支持工具的模型，声明一个简单函数并让模型调用。保存调用及回填结果两轮的实际请求和响应。";
  }
  if (rule === chat.citations || rule === responses.citations || rule === messages.citations || rule === google.citations || rule === responses.searchCall) {
    return "选择支持引用的模型，显式启用搜索或文档引用，再用需要核对来源的问题触发该功能，保存原始引文结构。";
  }
  if (rule === responses.thoughts || rule === messages.thoughts || rule === google.thoughts || rule === chat.reasoningTokens) {
    return "选用文档注明会返回此类输出的模型，在支持的推理设置下完成一次生成，保留原始响应中的字段结构。";
  }
  if (rule.area === "请求" && rule.requirement !== REQUIRED) {
    return `用支持此配置的模型和版本，按下列形式构造请求并保存实发请求体。${rule.expected}`;
  }
  if (rule.area === "响应") return "用同一模型完成一个能触发该项输出的生成请求，保留原始 JSON 或终止帧。";
  return fallback;
}

export function describeWire(protocol: Protocol, runs: readonly ProbeRun[], probes: ReadonlyMap<string, Probe>): WireGuide {
  const { name, endpoint, source } = catalog[protocol];
  const coverage: Coverage = {
    skipped: 0, deduplicated: 0, absent: 0, auxiliary: 0, negative: 0, generation: 0, requests: 0, requestHeaders: 0,
    noStatus: 0, streams: 0, frames: 0, interrupted: 0, sync: 0, json: 0, jsonStreams: 0, error: 0, missingErrorBody: 0, unboundError: 0,
    usage: { interrupted: 0, unrequested: 0, unknown: 0 },
  };
  type Evidence = { state: number; notes: string[]; matches: Map<string, string>; failures: Map<string, string> };
  const checks = new Map<Rule, Evidence>();
  const totals = new Map<Rule, { samples: WireRow["samples"]; matched: number; missing: number; wrong: number }>();
  const batches = new Set<string>();
  const emit: Emit = (rule, state, path, value, shape) => {
    let check = checks.get(rule);
    if (!check) { check = { state: 0, notes: [], matches: new Map(), failures: new Map() }; checks.set(rule, check); }
    check.state |= state;
    if (!shape && !check.notes.includes(path) && check.notes.length < 4) check.notes.push(path);
    else if (shape) {
      const fields = state & DIFF ? check.failures : check.matches;
      if (fields.size < 5 && !fields.has(path)) fields.set(path, describeField(path, value, shape, state));
    }
  };
  for (const run of runs) {
    if (run?.protocol !== protocol) continue;
    if (run.skipped) { coverage.skipped++; continue; }
    if (run.batch && !run.batch.bisected) {
      const key = `${run.target}/${run.batch.id}`;
      if (batches.has(key)) { coverage.deduplicated++; continue; }
      batches.add(key);
    }
    const probe = probes.get(run.probe_id);
    const observe = (saved: unknown, turn: number, last: boolean, twin?: boolean) => {
      inspectExchange(protocol, saved, run, probe, expectsError(probe, protocol, turn, last), coverage, emit);
      for (const [rule, check] of checks) {
        const total = totals.get(rule) ?? { samples: [], matched: 0, missing: 0, wrong: 0 };
        const ok = !(check.state & DIFF);
        if (ok) total.matched++;
        if (check.state & MISSING) total.missing++;
        if (check.state & WRONG) total.wrong++;
        const detail = [...check.notes, ...(check.failures.size ? check.failures.values() : check.matches.values())].join("。") + "。";
        total.samples.push({ probeId: run.probe_id, turn, ...(twin ? { twin } : {}), ok, detail });
        totals.set(rule, total);
      }
      checks.clear();
    };
    if (Array.isArray(run.turns) && run.turns.length) run.turns.forEach((turn, i) => observe(turn, i + 1, i === run.turns.length - 1));
    else if (!run.twin) coverage.absent++;
    if (run.twin) observe(run.twin, 1, run.turns?.length === 1, true);
  }
  const rows = sections[protocol].map((rule): WireRow => {
    const { area, path, requirement, expected } = rule;
    const { matched = 0, missing = 0, wrong = 0, samples = [] } = totals.get(rule) ?? {};
    const checked = samples.length;
    const denominator = coverage.deduplicated ? ` 同一批次共享的 ${coverage.deduplicated} 条成员记录未重复计数。` : "";
    const observed = (checked ? `${checked} 次可检查，${matched} 次符合${missing ? `，${missing} 次有必需字段或信号缺失` : ""}${wrong ? `，${wrong} 次有取值或结构偏差` : ""}。` : zeroReason(rule, coverage)) + denominator;
    const status = !checked ? "unassessed" : matched === checked ? "matched" : matched ? "mixed" : "different";
    const [impact, next] = guidance(rule);
    return { area, path, requirement, expected, observed, status, checked, missing, source: rule.source ?? source, samples, impact,
      next: checked ? next : samplingNext(protocol, rule, next) };
  });
  return { name, endpoint, source, rows };
}
