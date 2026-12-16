import { walkSchema } from "./schema_rules.ts";
import type { Expect, Obj, Probe, ProbeRun, Protocol } from "./types.ts";
import { isObj } from "./util.ts";
import { PARAM_LIMITS, PROTOCOL_EFFORTS } from "./wire_catalog.ts";
import { errorIssues } from "./wire_contracts.ts";

export const schemaDoc = (q: Protocol) => q === "anthropic_messages" ? "https://platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations" : q === "gemini_generate" ? "https://ai.google.dev/gemini-api/docs/structured-output#json-schema" : "https://developers.openai.com/api/docs/guides/structured-outputs#supported-schemas";
const toolDoc = (q: Protocol) => q === "anthropic_messages" ? "https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools" : q === "gemini_generate" ? "https://ai.google.dev/api/caching#FunctionDeclaration" : "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create";

export function requestedSchema(q: Protocol, b: Obj): unknown {
  if (q === "openai_chat") return b.response_format?.type === "json_schema" ? b.response_format.json_schema?.schema : undefined;
  if (q === "openai_responses") return b.text?.format?.type === "json_schema" ? b.text.format.schema : undefined;
  if (q === "anthropic_messages") return b.output_config?.format?.type === "json_schema" ? b.output_config.format.schema : undefined;
  const gc = b.generationConfig ?? b.generation_config;
  return (gc?.responseFormat ?? gc?.response_format)?.text?.schema ?? gc?.responseJsonSchema ?? gc?.response_json_schema ?? gc?.responseSchema ?? gc?.response_schema;
}

export function auxiliary(p: Probe | undefined, r: ProbeRun): boolean {
  if (p?.http || p?.limit || r.limit) return true;
  const ex = r.turns?.[0]?.exchange;
  if (ex?.method && ex.method.toUpperCase() !== "POST") return true;
  const path = (ex?.url ?? p?.path?.[r.protocol] ?? "").split(/[?#]/, 1)[0];
  return /(?:\/(?:models(?:\/[^/:]+)?|files(?:\/[^/]+)?|batches(?:\/[^/]+)?|count_tokens|input_tokens|embeddings|moderations|cachedContents|conversations|compact)|:(?:countTokens|embedContent|batchGenerateContent))\/?$/.test(path) || (!ex?.url && /^EP-|^ID-[a-z]+-(?:models|files|batches|get-missing)$/.test(r.probe_id));
}

export const errorFingerprint = (p: Probe | undefined, id: string) => (Array.isArray(p?.capability) ? p.capability.includes("identity.error_wording") : p?.capability === "identity.error_wording") || /^ID-[a-z]+-err-/.test(id);
export const negative = (p: Probe | undefined, e: Expect) => e.ok === false || e.ok !== true && (p?.auth === "invalid" || p?.auth === "none" || !!p?.oracle?.includes("should_fail") || !!e.status?.length && e.status.every(s => s >= 400));

export function generationProbe(p: Probe | undefined, r: ProbeRun): boolean {
  return !auxiliary(p, r) && !errorFingerprint(p, r.probe_id) && !negative(p, { ...p?.expect, ...p?.expect_by_protocol?.[r.protocol] }) && ![p?.expect_first, p?.expect_each].some(e => e && negative(undefined, e));
}

export type ProbeLayer = "core" | "edge" | "platform" | "auto";

const LEGACY_PLATFORM_ID = /^(?:CAP-ant-(?:computer-use|code-execution(?:-result)?|skills|web-fetch|fast-mode|inference-geo|service-tier|context-1m)|CAP-oai-(?:code-interpreter(?:-result)?|image-generation|background|audio-out|predicted-outputs)|CAP-gem-(?:code-execution|google-maps|url-context|image-generation|tts|service-tier|tool-combination)|EP-(?:oai|gem)-|T1-web-search-|T2-pause-turn|T4-anthropic-builtin-client-tool|T5-previous-response-id|T6-previous-response-id-bogus|T7-|T8-search-)/;
const LEGACY_EDGE_ID = /^(?:SM-|P3-|P6-|H[123]-|ID-|LIM-|G5b-|G11-|R[12346789]-|R10-|T3-|T9-|T11-|CAP-|C2-|D5-|E1[a-z]?-|E2-|E3-|E5-|P1[bc]-|P2b-|P10[a-z]?-|P11-|P12[bc]-|P13[a-z]?-|P14[a-z]?-|P15[a-z]?-|P16[a-z]?-|P17-|P18-|V1[cd]-|K-(?:CC[2-8]|CX[2-5]|OC[2-6]|PI[2-5]|GM[2-9])[a-z]?-)/;

export function isPlatformProbe(p: Probe | undefined, id = p?.id ?? ""): boolean {
  if (p?.scope === "platform") return true;
  if (p?.scope === "protocol" || p?.scope === "edge") return false;
  return LEGACY_PLATFORM_ID.test(id);
}

export function isEdgeProbe(p: Probe | undefined, id = p?.id ?? ""): boolean {
  if (p?.scope === "edge") return true;
  if (p?.scope === "protocol" || p?.scope === "platform") return false;
  if (p?.classify || p?.compare || p?.limit) return true;
  return LEGACY_EDGE_ID.test(id);
}

export function probeLayer(p: Probe | undefined, id = p?.id ?? ""): ProbeLayer {
  if (p?.pack === "auto" || /^AUTO-/.test(id)) return "auto";
  if (isPlatformProbe(p, id)) return "platform";
  if (isEdgeProbe(p, id)) return "edge";
  return "core";
}

// Only name known schema keywords in prose. Saved schema keys can be arbitrary customer data.
const commonKeys = "type properties title description required additionalProperties enum items";
const keys = (s: string) => new Set((commonKeys + " " + s).split(" "));
const oai = keys("anyOf $defs definitions $ref pattern format multipleOf maximum exclusiveMaximum minimum exclusiveMinimum maxItems minItems");
const ant = keys("anyOf allOf $defs definitions $ref const default format pattern minItems");
const gem = keys("anyOf $defs $ref format minimum maximum prefixItems minItems maxItems");
const legacyGem = keys("anyOf nullable format minimum maximum minItems maxItems minLength maxLength pattern minProperties maxProperties propertyOrdering default example");
const known = new Set([...oai, ...ant, ...gem, ...legacyGem, "oneOf", "not", "dependentRequired", "dependentSchemas", "if", "then", "else", "uniqueItems", "patternProperties", "const"]);
const oaiBlocked = new Set("allOf not dependentRequired dependentSchemas if then else".split(" "));
const antBlocked = new Set("oneOf not minimum maximum exclusiveMinimum exclusiveMaximum multipleOf minLength maxLength maxItems uniqueItems prefixItems".split(" "));
export type InputRule = { scope: "outside" | "undocumented" | "supported"; detail: string; source: string };

function schemaRule(q: Protocol, schema: Obj, b: Obj, strict: boolean): InputRule {
  const source = schemaDoc(q), o = q.startsWith("openai_"), a = q === "anthropic_messages";
  const gc = b.generationConfig ?? b.generation_config;
  const legacy = !!gc && (schema === gc.responseSchema || schema === gc.response_schema);
  const supported = o ? oai : a ? ant : legacy ? legacyGem : gem;
  const prefix = o ? "OpenAI 的严格结构化输出" : a ? "Anthropic 的结构化输出" : legacy ? "Gemini 的 responseSchema" : "Gemini 的 JSON Schema";
  if (o && !strict) return { scope: "undocumented", detail: "请求没有启用 strict=true，不能要求模型严格遵守全部结构约束。", source };
  let block = o && (schema.type !== "object" || "anyOf" in schema) ? "根必须是 object，不能是 anyOf" : "", unknown = "";
  walkSchema(schema, "$", node => {
    if (block) return;
    for (const kw of Object.keys(node)) {
      if (o && typeof b.model === "string" && b.model.startsWith("ft:") && /^(minLength|maxLength|pattern|format|minimum|maximum|multipleOf|patternProperties|minItems|maxItems)$/.test(kw)) { block = `在微调模型上不支持 ${kw}`; return; }
      if (o && oaiBlocked.has(kw) || a && antBlocked.has(kw)) { block = `不支持 ${kw}`; return; }
      if (!supported.has(kw) && !unknown) unknown = known.has(kw) ? kw : "至少一个关键字";
    }
    if ((o || a) && (node.type === "object" || isObj(node.properties)) && node.additionalProperties !== false) block = "要求对象明确设置 additionalProperties=false";
    if (o && isObj(node.properties) && Object.keys(node.properties).some(k => !Array.isArray(node.required) || !node.required.includes(k))) block = "要求所有 properties 同时列在 required 中";
    if (a && (node.$ref === "#" || typeof node.$ref === "string" && !node.$ref.startsWith("#"))) block = "不支持递归或外部引用";
    if (a && typeof node.minItems === "number" && node.minItems !== 0 && node.minItems !== 1) block = "只支持取值为 0 或 1 的 minItems";
    if (a && Array.isArray(node.anyOf) && (node.type !== undefined || node.properties !== undefined)) block = "不支持在同一层并列 anyOf 与 type 或 properties";
    if (a && Array.isArray(node.enum) && node.enum.some(v => v !== null && typeof v === "object")) block = "不支持 enum 中的对象或数组";
    if (typeof node.format === "string" && !(o ? /^(date-time|time|date|duration|email|hostname|ipv4|ipv6|uuid)$/ : a ? /^(date-time|time|date|duration|email|hostname|uri|ipv4|ipv6|uuid)$/ : /^(date-time|date|time)$/).test(node.format)) unknown = "此 format 的具体取值";
  });
  return block ? { scope: "outside", detail: `${prefix}${block}。这份输入超出原生约束，拒绝它不是功能故障。`, source } : unknown ? { scope: "undocumented", detail: `${prefix}未保证支持${unknown === "至少一个关键字" ? "本例的全部关键字" : ` ${unknown}`}。可记录这次输出，但不能要求所有模型执行该约束。`, source } : { scope: "supported", detail: `${prefix}列出了本例使用的结构。功能取决于模型，只有完整、正常且未拒答的终态才能核对输出。`, source };
}

export function inputRule(p: Probe | undefined, q: Protocol, b: Obj, headers?: Record<string, string>, member?: number): InputRule | undefined {
  const output = requestedSchema(q, b), format = q === "openai_chat" ? b.response_format?.json_schema : b.text?.format;
  if (isObj(output)) {
    // kN is this member's field in the actual batch, not a separately transmitted request.
    if (member !== undefined && isObj(output.properties?.[`k${member}`])) return schemaRule(q, { ...output, properties: { v: output.properties[`k${member}`] }, required: ["v"] }, b, format?.strict === true);
    return schemaRule(q, output, b, format?.strict === true);
  }
  const defs: Obj[] = Array.isArray(b.tools) ? b.tools.filter(isObj).flatMap((t: Obj) => q === "openai_chat" ? [t.function].filter(isObj) : q === "gemini_generate" ? (Array.isArray(t.functionDeclarations ?? t.function_declarations) ? (t.functionDeclarations ?? t.function_declarations).filter(isObj) : []) : [t]) : [];
  for (const t of defs) {
    const schema = q === "anthropic_messages" ? t.input_schema : t.parameters;
    if (t.strict === true && isObj(schema)) { const rule = schemaRule(q, schema, b, true); if (rule.scope !== "supported") return rule; }
  }
  if (p?.classify === "tool_name" && defs.length === 1 && typeof defs[0]?.name === "string") {
    if (q === "openai_responses") return { scope: "undocumented", detail: "Responses 的 FunctionTool.name 类型是字符串。该字段没有列出 Chat 工具名的 64 字符限制，本例只观察受理和名称往返。", source: "https://developers.openai.com/api/reference/resources/responses/methods/create" };
    const rule = q === "gemini_generate" ? /^[a-zA-Z0-9_.:-]{1,128}$/ : q === "anthropic_messages" ? /^[a-zA-Z0-9_-]{1,128}$/ : /^[a-zA-Z0-9_-]{1,64}$/;
    if (!rule.test(defs[0].name)) return { scope: "outside", detail: `实发工具名不符合函数声明的 ${rule.source}。这是名称约束，不是调用 ID 的长度限制。`, source: toolDoc(q) };
  }
  const effort = q === "anthropic_messages" ? b.output_config?.effort : q === "openai_chat" ? b.reasoning_effort : q === "openai_responses" ? b.reasoning?.effort : undefined;
  if (effort != null) {
    const allowed = q === "anthropic_messages" ? PROTOCOL_EFFORTS.anthropic_messages : PROTOCOL_EFFORTS.openai_chat;
    if (!(allowed as readonly string[]).includes(effort)) return { scope: "outside", detail: `实发推理强度不在原生枚举 ${allowed.join("、")} 中。模型还可以只支持其中一部分。`, source: q === "anthropic_messages" ? "https://platform.claude.com/docs/en/build-with-claude/effort" : "https://developers.openai.com/api/docs/guides/reasoning" };
  }
  if (q === "openai_responses") {
    const unknown = Object.hasOwn(b, "client_metadata") ? "client_metadata" : isObj(b.stream_options) && Object.hasOwn(b.stream_options, "summary_delivery") ? "stream_options.summary_delivery" : isObj(b.stream_options) && Object.hasOwn(b.stream_options, "include_usage") ? "stream_options.include_usage" : undefined;
    if (unknown) return { scope: "undocumented", detail: `Responses 的原生请求类型没有声明 ${unknown}。拒绝它是允许的，接受它也不能证明开关生效。`, source: "https://developers.openai.com/api/reference/resources/responses/methods/create" };
  }
  if (q === "anthropic_messages" && Object.entries(headers ?? {}).some(([k, v]) => k.toLowerCase() === "anthropic-version" && v === "2026-10-21")) {
    const removed = ["temperature", "top_p", "top_k"].find(k => Object.hasOwn(b, k));
    if (removed) return { scope: "outside", detail: `实发 anthropic-version=2026-10-21。此版本已移除 ${removed}，即使传默认值也会拒绝。旧版请求不能代替这个版本的对照。`, source: "https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters-are-removed" };
  }
  const gc = q === "gemini_generate" ? (b.generationConfig ?? b.generation_config) : undefined;
  const maxTokens = q === "gemini_generate" ? (gc?.maxOutputTokens ?? gc?.max_output_tokens) : q === "openai_responses" ? b.max_output_tokens : (b.max_completion_tokens ?? b.max_tokens);
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens < 1) {
    return { scope: "outside", detail: `实发输出上限=${maxTokens} 小于最小值 1。按规范应拒绝，放行属于未校验或被静默改写成默认值。`, source: toolDoc(q) };
  }
  const temp = q === "gemini_generate" ? gc?.temperature : b.temperature;
  if (typeof temp === "number" && Number.isFinite(temp)) {
    const maxTemp = PARAM_LIMITS.temperatureMax[q];
    if (temp < 0 || temp > maxTemp) return { scope: "outside", detail: `实发 temperature=${temp} 超出该协议原生范围 [0, ${maxTemp}]。按规范应拒绝，放行属于宽松或参数被改写。`, source: toolDoc(q) };
  }
  const topP = q === "gemini_generate" ? gc?.topP : b.top_p;
  if (typeof topP === "number" && Number.isFinite(topP) && (topP < PARAM_LIMITS.topP[0] || topP > PARAM_LIMITS.topP[1])) {
    return { scope: "outside", detail: `实发 top_p=${topP} 超出原生范围 [0, 1]。按规范应拒绝。`, source: toolDoc(q) };
  }
  const topK = q === "gemini_generate" ? gc?.topK : b.top_k;
  if ((q === "anthropic_messages" || q === "gemini_generate") && typeof topK === "number" && Number.isFinite(topK) && (!Number.isInteger(topK) || topK < PARAM_LIMITS.topKMin)) {
    return { scope: "outside", detail: `实发 top_k=${topK} 不是有效的正整数（需 ≥ 1）。按规范应拒绝。`, source: toolDoc(q) };
  }
  const pp = q === "gemini_generate" ? gc?.presencePenalty : b.presence_penalty;
  if ((q === "openai_chat" || q === "gemini_generate") && typeof pp === "number" && Number.isFinite(pp) && (pp < PARAM_LIMITS.penalty[0] || pp > PARAM_LIMITS.penalty[1])) {
    return { scope: "outside", detail: `实发 presence_penalty=${pp} 超出原生范围 [-2, 2]。按规范应拒绝。`, source: toolDoc(q) };
  }
  const fp = q === "gemini_generate" ? gc?.frequencyPenalty : b.frequency_penalty;
  if ((q === "openai_chat" || q === "gemini_generate") && typeof fp === "number" && Number.isFinite(fp) && (fp < PARAM_LIMITS.penalty[0] || fp > PARAM_LIMITS.penalty[1])) {
    return { scope: "outside", detail: `实发 frequency_penalty=${fp} 超出原生范围 [-2, 2]。按规范应拒绝。`, source: toolDoc(q) };
  }
  if (q === "openai_chat" && Array.isArray(b.stop) && b.stop.length > PARAM_LIMITS.stopMax.openai_chat) {
    return { scope: "outside", detail: `OpenAI Chat 的 stop 数组最多 ${PARAM_LIMITS.stopMax.openai_chat} 个序列，本例实发 ${b.stop.length} 个。按规范应拒绝。`, source: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create" };
  }
  if (q === "gemini_generate" && Array.isArray(gc?.stopSequences) && gc.stopSequences.length > PARAM_LIMITS.stopMax.gemini_generate) {
    return { scope: "outside", detail: `Gemini 的 stopSequences 最多 ${PARAM_LIMITS.stopMax.gemini_generate} 个序列，本例实发 ${gc.stopSequences.length} 个。按规范应拒绝。`, source: "https://ai.google.dev/api-reference/generate-content/generate-content" };
  }
  if (q === "anthropic_messages" && (JSON.stringify([b.system, b.tools, b.messages]).match(/"cache_control"/g) ?? []).length > PARAM_LIMITS.cacheControlMax) {
    return { scope: "outside", detail: `Anthropic Messages 单次请求最多允许 ${PARAM_LIMITS.cacheControlMax} 个 cache_control 断点，超出应返回 HTTP 400。`, source: "https://platform.claude.com/docs/en/build-with-claude/prompt-caching" };
  }
  if (q === "openai_chat" && Array.isArray(b.messages) && b.messages.length === 0) {
    return { scope: "outside", detail: "OpenAI Chat 的 messages 不能为空数组，按规范应返回 HTTP 400。", source: toolDoc(q) };
  }
  if (q === "gemini_generate" && Array.isArray(b.contents) && b.contents.length === 0) {
    return { scope: "outside", detail: "Gemini 的 contents 不能为空数组，按规范应返回 HTTP 400。", source: toolDoc(q) };
  }
  if (q === "openai_responses" && b.input === undefined && !b.previous_response_id && !b.prompt && !b.conversation) {
    return { scope: "outside", detail: "OpenAI Responses 未提供 input（且无 previous_response_id / prompt / conversation），按规范应返回 HTTP 400。", source: "https://developers.openai.com/api/reference/resources/responses/methods/create" };
  }
  if (q === "anthropic_messages" && isObj(b.thinking) && b.thinking.type === "enabled") {
    const budget = b.thinking.budget_tokens;
    if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 1024) {
      return { scope: "outside", detail: `Anthropic thinking.budget_tokens 需为 ≥ 1024 的整数，本例为 ${budget}。按规范应返回 HTTP 400。`, source: "https://platform.claude.com/docs/en/build-with-claude/extended-thinking" };
    }
    if (typeof b.max_tokens === "number" && budget >= b.max_tokens) {
      return { scope: "outside", detail: `Anthropic 要求 max_tokens (${b.max_tokens}) 严格大于 thinking.budget_tokens (${budget})。按规范应返回 HTTP 400。`, source: "https://platform.claude.com/docs/en/build-with-claude/extended-thinking" };
    }
  }
  return undefined;
}

const dialectKeys = ["thinking", "enable_thinking", "chat_template_kwargs", "chat_template_args", "thinking_budget", "thinking_budget_tokens", "thinking_token_budget", "reasoning_budget", "reasoning", "tool_stream", "priority"];
export const chatDialect = (b: Obj) => dialectKeys.find(k => Object.hasOwn(b, k));

export function policyKind(p: Probe | undefined, r: ProbeRun, b: Obj, e: Expect, rule?: InputRule) {
  if (p?.limit || r.limit) return "limit";
  if (errorFingerprint(p, r.probe_id)) return "fingerprint";
  if (negative(p, e)) return "negative";
  if (auxiliary(p, r)) return "resource";
  if (p?.raw || /^KR-/.test(r.probe_id)) return "capture";
  if (/^AUTO-/.test(r.probe_id) || !!p?.covers?.length && !p.agent && !p.followup) return "sample";
  if (isPlatformProbe(p, r.probe_id)) return "platform";
  if (rule) return rule.scope === "supported" ? "conditional" : rule.scope;
  if (r.protocol === "openai_chat" && chatDialect(b)) return "dialect";
  if (p?.compare || p?.classify || p?.oracle?.includes("stat") || (p?.sequential_ms && !/^P12\b/.test(r.probe_id)) || /^ID-/.test(r.probe_id) || e.input_tokens_max !== undefined || e.input_tokens_range || (e.cache_stable && !/^P12\b/.test(r.probe_id))) return "observe";
  if (p?.raw || p?.agent || p?.followup || p?.capability || p?.headers || /^K-/.test(r.probe_id) || ["tools", "thinking", "reasoning", "reasoning_effort", "response_format", "tool_choice", "audio", "modalities", "web_search_options", "logprobs", "prediction", "service_tier", "stop", "background", "n", "output_config", "generationConfig", "generation_config"].some(k => b[k] !== undefined)) return "conditional";
  return "native";
}

export const POLICY = {
  native: "原生协议规定请求与响应的字段形态。一次生成只验证这份输入，不证明全部功能。",
  conditional: "这是协议提供的功能，能否使用取决于模型、版本和权限。只有已触发功能的原生约束或同条件对照才能证实差异。",
  fingerprint: "故意发送异常输入来采集错误指纹。输入校验拒绝是预期结果，找不到入口不算通过。错误信封单独核对。",
  negative: "本例主动触发拒绝。先确认拒绝确实发生在被测步骤，再单独检查错误字段，不把错误状态本身算作故障。",
  outside: "请求超出文档规定的原生子集。拒绝是预期结果，受理属于额外行为。",
  undocumented: "官方资料没有保证此写法。无同条件对照时只记录端点的处理方式。",
  resource: "这是独立的资源或辅助接口，需核对方法、路径与资源。返回状态不代表模型生成成功。",
  limit: "只测本模型和负载下的接受范围。搜索上界不是服务配额，限流或连接中断不是参数上限。",
  capture: "回放一份历史请求，不运行真实客户端。历史资源、密文与权限可能失效，需要同一环境的新请求作对照。",
  sample: "这是从 SDK 类型生成的字段样例。先核实实发结构与字段依赖，受理不证明字段生效，拒绝也不证明服务有错。",
  dialect: "这是特定客户端或厂商的扩展写法，原生端点没有普遍接受它的义务。",
  platform: "这是厂商 1P 托管或平台专属特性（如 Computer Use、托管代码执行、联网搜索、Skills、异步后台任务等），并非通用协议兼容性的判定点；即便是 AWS Bedrock、Vertex 等官方云渠道也不一定提供。未支持或未触发不计入通用兼容性故障。",
  observe: "本例测量模型选择、分布、用量或参考行为。样例阈值不是协议保证，没有对照时不据此扣分。",
} as const;

export function resourceNotFound(p: Probe | undefined, r: ProbeRun, b: Obj, err: unknown): boolean {
  if (!isObj(err)) return false;
  const message = typeof err.message === "string" ? err.message.slice(0, 2048) : "";
  if (errorFingerprint(p, r.probe_id) && /bad-model/.test(r.probe_id)) return err.code === "model_not_found" || /model.{0,100}(?:not found|does not exist)/i.test(message);
  return (typeof b.previous_response_id === "string" && negative(p, { ...p?.expect, ...p?.expect_by_protocol?.[r.protocol] }) || /\/responses\/resp_gwprobe_does_not_exist$/.test(p?.http?.path ?? "")) && (/previous_response_not_found|response_not_found/.test(String(err.code ?? "")) || /(?:previous.response|response.{0,32}id|resp_[\w-]+).{0,120}(?:not found|does not exist)|(?:not found|no response found).{0,120}(?:resp_|response)/i.test(message));
}

/** A route-level 404 does not establish an API error envelope. A named missing resource on the requested endpoint can. */
export function recordedErrorIssues(p: Probe | undefined, r: ProbeRun, turn: number, body: unknown): string[] {
  const t = r.turns?.[turn - 1], ex = t?.exchange, status = ex?.status ?? t?.ir?.status;
  if (!Number.isInteger(status) || status < 400 || status === 405 || t?.ir?.stream || !isObj(body)) return [];
  if (status === 404) {
    const sent = ex?.request_body ?? r.sent_bodies?.[turn - 1];
    if (!resourceNotFound(p, r, isObj(sent) ? sent : {}, body.error)) return [];
  }
  const mime = Object.entries(ex?.headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1];
  return errorIssues(r.protocol, body, status, mime, ex?.url);
}
