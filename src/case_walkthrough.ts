import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProbes } from "./config.ts";
import { bodyOf, calls, matchedReturns, nativeText, requestedSchema, requestOf, safePath, type Call, type ProbeReview } from "./probe_assessment.ts";
import { auxiliary as auxiliaryEndpoint } from "./probe_policy.ts";
import { ADAPTERS } from "./protocols/index.ts";
import { schemaKeywords } from "./schema_rules.ts";
import type { Expect, Obj, Probe, ProbeRun, Protocol, ResponseIR, Turn } from "./types.ts";
import { deepMerge, getPathAll, isObj, tryJson } from "./util.ts";

interface WalkTurn {
  /** One-based within this conversation, or the trial ordinal for a limit search. */
  turn: number;
  kind?: "main" | "twin" | "sample" | "limit";
  sample?: number;
  label?: string;
  expectedRequest: string;
  actualRequest: string;
  expectedResponse: string;
  actualResponse: string;
  reason: string;
}
export interface CaseWalkthrough {
  purpose: string;
  policy: string;
  verdict: string;
  reason: string;
  impact: string;
  next: string;
  turns: WalkTurn[];
}

const NATIVE = {
  openai_chat: {
    input: "messages", roles: "developer、system、user、assistant、tool 以及旧版 function", decl: "tools[].function.{name,parameters}",
    call: "choices[].message.tool_calls[]", args: "function.arguments 是可解析为对象的 JSON 字符串", result: 'messages[] 中 role="tool" 的 tool_call_id 和 content',
    text: "choices[].message.content", end: "choices[].finish_reason", schema: "response_format.json_schema.schema", media: "messages[].content[]", usage: "usage.prompt_tokens / completion_tokens",
    stream: "choices[].delta 提供增量，正常流由 [DONE] 收尾", error: "error.{type,message,code,param}", citations: "choices[].message.annotations[].url_citation",
  },
  openai_responses: {
    input: "input", roles: "user、assistant、system 或 developer", decl: "tools[].{type,name,parameters}",
    call: "output[type=function_call]", args: "arguments 是可解析为对象的 JSON 字符串，call_id 用于回填，不是输出项的 id", result: 'input[] 中 type="function_call_output" 的 call_id 和 output',
    text: "output[].content[type=output_text].text", end: "status", schema: "text.format.schema", media: "input[].content[]", usage: "usage.input_tokens / output_tokens",
    stream: "按 data.type 和 sequence_number 读取增量，由 response.completed、response.incomplete 或其他终止事件给出结果", error: "error.{type,message,code,param}", citations: "output[].content[].annotations[type=url_citation]",
  },
  anthropic_messages: {
    input: "messages", roles: "user、assistant（当前 SDK 的 SystemMessageParam 也声明了 system，取决于版本）", decl: "tools[].{name,input_schema}",
    call: "content[type=tool_use]", args: "input 是 JSON 对象，id 用于回填", result: 'messages[] 中 role="user" 的 content[type=tool_result].{tool_use_id,content}',
    text: "content[type=text].text", end: "stop_reason", schema: "output_config.format.schema", media: "messages[].content[]", usage: "usage.input_tokens / output_tokens",
    stream: "message_start 之后读取各个内容块，正常流以 message_stop 收尾", error: 'type="error" 和 error.{type,message}', citations: "content[type=text].citations[]",
  },
  gemini_generate: {
    input: "contents", roles: "user 或 model，也可以省略 role", decl: "tools[].functionDeclarations[]", call: "candidates[].content.parts[].functionCall", args: "name 标识函数，args 如出现应是对象，id 可选", result: "contents[].parts[].functionResponse 的 name、response 和调用返回的 id（如有）",
    text: "candidates[].content.parts[].text", end: "candidates[].finishReason", schema: "generationConfig.responseJsonSchema", media: "contents[].parts[]", usage: "usageMetadata.promptTokenCount / candidatesTokenCount",
    stream: "每个 SSE 数据帧承载 GenerateContentResponse，候选的 finishReason 标记其终态，不要求 [DONE]", error: "error.{code,status,message}", citations: "candidates[].groundingMetadata.{groundingChunks,groundingSupports}",
  },
} as const;
const list = (v: unknown): Obj[] => Array.isArray(v) ? v.filter(isObj) : [];
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const owns = (v: unknown, k: string) => isObj(v) && Object.hasOwn(v, k);
const statusLabel = (s: unknown) => s === 0 ? "没有收到 HTTP 响应" : Number.isInteger(s) && Number(s) >= 100 && Number(s) <= 599 ? `HTTP ${s}` : "未保存 HTTP 状态";
const sentences = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join("").replaceAll("；", "。");
const fmtPath = (parts: readonly string[]) => parts.map((k, i) => /^\d+$/.test(k) ? `[${k}]` : (i ? "." : "") + k).join("");
function at(o: unknown, path: readonly string[]): unknown {
  for (const k of path) {
    if (o === null || typeof o !== "object" || !Object.hasOwn(o, k)) return;
    o = (o as Obj)[k];
  }
  return o;
}
const VALUES = new Set(`user assistant system developer tool function model wizard custom json_object json_schema object array string number integer boolean null OBJECT STRING INTEGER NUMBER BOOLEAN ARRAY text grammar lark regex message input_text output_text tool_use tool_result function_call function_call_output custom_tool_call custom_tool_call_output stop end_turn length tool_calls max_tokens stop_sequence pause_turn refusal content_filter STOP MAX_TOKENS SAFETY RECITATION completed incomplete failed cancelled in_progress queued error auto none required any allowed_tools validated ANY AUTO NONE VALIDATED low medium high minimal xhigh max adaptive enabled disabled true false standard standard_only default priority flex fast us global application/json text/x.enum`.split(" "));
const ERROR_CODES = new Set("input_invalid request_params_invalid invalid_request_error unsupported_parameter invalid_value invalid_type invalid_encrypted_content invalid_argument invalid_api_key authentication_error permission_error model_not_found rate_limit_error overloaded_error INVALID_ARGUMENT NOT_FOUND PERMISSION_DENIED RESOURCE_EXHAUSTED UNAUTHENTICATED".split(" "));
function shape(v: unknown, enumField = false): string {
  if (v === undefined) return "未出现";
  if (v === null) return "null";
  if (typeof v === "boolean") return String(v);
  if (num(v)) return Math.abs(v) > 100_000_000 ? "数值" : String(v);
  if (typeof v === "string") return enumField && VALUES.has(v) ? JSON.stringify(v) : v ? "字符串" : "空字符串";
  return Array.isArray(v) ? `数组（${v.length} 项）` : isObj(v) ? "对象" : "类型未记录";
}

// Only shipped, spec-generated fixtures supply printable owner names, paths and enum literals.
// An imported report can carry arbitrary prompts, property names and credentials even in `covers` or `title`.
interface AutoField { cover?: string; subject: string; paths: string[][]; header?: boolean; literal?: string }
let autoFields: Map<string, AutoField> | undefined;
function autoField(id: string, p?: Probe): AutoField | undefined {
  if (!id.startsWith("AUTO-")) return;
  if (!autoFields) {
    let dir = fileURLToPath(new URL("../packs/auto/probes/", import.meta.url));
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (!existsSync(dir) && resources) dir = join(resources, "packs/auto/probes");
    autoFields = new Map();
    if (existsSync(dir)) for (const spec of loadProbes(dir)) {
      const q = spec.protocols[0], cover = spec.covers?.[0];
      const beta = spec.headers?.[q]?.["anthropic-beta"], tool = spec.request.raw_tools?.[q]?.[0];
      if (beta) { autoFields.set(spec.id, { subject: `anthropic-beta=${beta}`, paths: [["anthropic-beta"]], header: true, literal: beta }); continue; }
      if (tool) {
        const key = tool.type ?? Object.keys(tool)[0];
        if (key) autoFields.set(spec.id, { subject: `工具声明 ${key}`, paths: [["tools", "0", tool.type ? "type" : key]], literal: tool.type });
        continue;
      }
      const subject = cover?.split("|")[1] ?? spec.title.match(/ (?:接受|字段探测) (.+)$/)?.[1];
      if (!subject) continue;
      const [field, literal] = subject.split("="), key = field.split(".").at(-1);
      const paths: string[][] = [];
      function visit(value: unknown, parents: string[]): void {
        if (!isObj(value) && !Array.isArray(value)) return;
        for (const [k, child] of Object.entries(value)) {
          const here = [...parents, k];
          if (k === key && (!literal || child === literal || Array.isArray(child) && child.includes(literal))) paths.push(here);
          visit(child, here);
        }
      }
      visit(spec.extra?.[q], []);
      autoFields.set(spec.id, { cover, subject, paths, literal });
    }
  }
  const f = autoFields.get(id);
  return f?.cover && p?.covers !== undefined && (!Array.isArray(p.covers) || !p.covers.includes(f.cover)) ? undefined : f;
}
function fieldFact(f: AutoField, b: unknown, headers: unknown): string {
  if (!f.paths.length) return "记录了覆盖的类型成员，未定位到唯一的原生字段路径。";
  const source = f.header ? headers : b;
  if (!isObj(source)) return f.header ? "未保存请求头，不能核对该版本标记。" : "未保存请求体，不能核对该字段。";
  const facts = f.paths.map(path => {
    const v = f.header ? Object.entries(source).find(([k]) => k.toLowerCase() === path[0])?.[1] : at(source, path);
    const value = f.literal && (v === f.literal || Array.isArray(v) && v.includes(f.literal)) ? JSON.stringify(f.literal) : shape(v, /^(?:type|role|mode|effort)$/.test(path.at(-1)!));
    return `${fmtPath(path)} ${v === undefined ? "未出现" : `为 ${value}`}。`;
  });
  return (facts.length > 1 ? "样例含有同名字段，分别核对各个位置。" : "") + facts.join("");
}

const OPTIONS = `stream stream_options.include_usage tool_choice.type tool_choice.disable_parallel_tool_use parallel_tool_calls reasoning_effort reasoning.effort reasoning.summary thinking.type thinking.budget_tokens output_config.effort enable_thinking chat_template_kwargs.enable_thinking reasoning_budget max_tokens max_completion_tokens max_output_tokens temperature top_p n logprobs top_logprobs stop stop_sequences response_format.type response_format.json_schema.strict text.format.type text.format.strict output_config.format.type background store service_tier inference_geo speed prediction.type web_search_options previous_response_id include generationConfig.responseMimeType generationConfig.responseFormat.text.mimeType generationConfig.maxOutputTokens generationConfig.thinkingConfig.thinkingBudget generationConfig.thinkingConfig.thinkingLevel generationConfig.thinkingConfig.includeThoughts generationConfig.temperature generationConfig.topP generationConfig.stopSequences generationConfig.candidateCount toolConfig.functionCallingConfig.mode`.split(" ");
const KEYWORDS = new Set("type enum const properties required additionalProperties items minItems maxItems uniqueItems minLength maxLength pattern format minimum maximum exclusiveMinimum exclusiveMaximum multipleOf minProperties maxProperties anyOf oneOf allOf not if then else $ref $defs prefixItems contains propertyOrdering dependentRequired dependentSchemas patternProperties".split(" "));
const HEADERS = ["anthropic-beta", "anthropic-version", "retry-after", "content-type", "x-request-id", "request-id", "www-authenticate"];
const METHODS = ["GET", "POST", "DELETE", "PUT", "PATCH", "OPTIONS", "HEAD"];
const customCall = (q: Protocol) => q === "openai_chat" ? 'choices[].message.tool_calls[type=custom].custom.input' : 'output[type=custom_tool_call].input';
const schemaPath = (q: Protocol, b?: Obj) => q === "gemini_generate" && b?.generationConfig?.responseSchema && !b.generationConfig.responseJsonSchema ? "generationConfig.responseSchema" : q === "gemini_generate" && b?.generationConfig?.responseFormat?.text?.schema ? "generationConfig.responseFormat.text.schema" : NATIVE[q].schema;
function wizardAt(q: Protocol, b?: Obj): number {
  const input = b?.[NATIVE[q].input];
  return Array.isArray(input) ? input.findIndex(m => isObj(m) && m.role === "wizard") : -1;
}
const roleCase = (id: string) => /^ID-(?:oai|ant|gem)-err-bad-role$/.test(id);
function schemaNames(schema: unknown): string[] { return [...schemaKeywords(schema)].filter(k => KEYWORDS.has(k)); }
function settings(q: Protocol, b: Obj): string {
  const out: string[] = [];
  for (const path of OPTIONS) {
    const v = at(b, path.split("."));
    if (v !== undefined) out.push(`${path}=${shape(v, !["previous_response_id", "stop", "stop_sequences", "include"].includes(path))}`);
  }
  if (typeof b.tool_choice === "string") out.push(`tool_choice=${shape(b.tool_choice, true)}`);
  if (owns(b, "thinking") && !isObj(b.thinking)) out.push(`thinking=${shape(b.thinking, true)}`);
  if (owns(b, "tools")) {
    out.push(`tools 为${shape(b.tools)}`);
    const tool = list(b.tools)[0];
    if (tool?.type === "custom") {
      out.push('tools[0].type="custom"');
      const path = q === "openai_chat" ? "custom.format.type" : "format.type";
      if (at(tool, path.split(".")) !== undefined) out.push(`tools[0].${path}=${shape(at(tool, path.split(".")), true)}`);
    } else if (tool?.function || tool?.type === "function" || tool?.input_schema || tool?.functionDeclarations) {
      out.push(`函数声明在 ${NATIVE[q].decl}`);
      const definition = q === "openai_chat" ? tool.function : tool;
      if (definition?.strict === true) {
        const path = q === "openai_chat" ? "tools[0].function" : "tools[0]", params = q === "anthropic_messages" ? "input_schema" : "parameters";
        out.push(`${path}.strict=true`);
        const schema = definition[params];
        if (isObj(schema) && schema.type === "object") out.push(`${path}.${params}.additionalProperties ${shape(schema.additionalProperties)}，${Object.keys(schema.properties ?? {}).length} 个属性中有 ${Array.isArray(schema.required) ? schema.required.length : 0} 个列在 required`);
      }
    } else if (tool) {
      const k = ["googleSearch", "codeExecution", "urlContext", "googleMaps", "fileSearch"].find(k => owns(tool, k));
      if (k) out.push(`tools[0].${k} 为${shape(tool[k])}`);
      if (/^(web_search|web_fetch|code_execution|bash|code_interpreter|image_generation)(?:_\d{8}|_preview)?$/.test(tool.type) && typeof tool.type === "string") out.push(`tools[0].type=${tool.type.replace(/_\d{8}$/, "（带版本号）")}`);
    }
  }
  const schema = requestedSchema(q, b);
  if (isObj(schema)) out.push(`${schemaPath(q, b)} 的关键字有 ${schemaNames(schema).join("、") || "未识别项"}`);
  if (q === "gemini_generate" && owns(b.generationConfig, "responseSchema") && owns(b.generationConfig, "responseJsonSchema")) out.push("同时设置了 generationConfig.responseSchema 和 responseJsonSchema");
  if (list(b.messages).some(m => list(m.content).some(c => c.type === "document" && c.citations?.enabled === true))) out.push("messages[].content[type=document].citations.enabled=true");
  if (owns(b, "__stream") && b.__stream === true && q === "gemini_generate") out.push("使用 streamGenerateContent 方法");
  return out.join("，");
}
function requestFacts(q: Protocol, b: Obj, auxiliary: boolean): string {
  const input = NATIVE[q].input, v = b[input];
  const parts: string[] = [];
  if (!auxiliary || v !== undefined) {
    parts.push(`${input} ${Array.isArray(v) ? `有 ${v.length} 项` : `为${shape(v)}`}`);
    if (Array.isArray(v) && v.length && v.length <= 8) {
      const roles = v.map(m => isObj(m) && typeof m.role === "string" && VALUES.has(m.role) ? m.role : "");
      if (roles.every(Boolean)) parts.push(`角色顺序为 ${roles.join(" → ")}`);
    }
  }
  if (auxiliary) {
    const fields = ["model", "input", "contents", "messages", "requests", "prompt", "encoding_format", "dimensions", "metadata", "items"].filter(k => owns(b, k));
    if (fields.length) parts.push(`请求包含 ${fields.join("、")}`);
  }
  const opts = settings(q, b);
  if (opts) parts.push(opts);
  const wizard = wizardAt(q, b);
  if (wizard >= 0) parts.unshift(`${input}[${wizard}].role="wizard"`);
  return parts.length ? parts.join("。") + "。" : "记录了请求体，没有可公开的字段值。";
}
function initialBody(p: Probe | undefined, q: Protocol, twin: boolean): Obj | undefined {
  if (!p) return;
  if (p.http) return p.http.body;
  if (p.limit) return; // generators here are not a materialized request
  let b: Obj;
  if (isObj(p.raw?.body)) b = p.raw.body;
  else {
    if (!Array.isArray(p.request?.messages) || !p.request.messages.every(isObj)) return;
    try { b = ADAPTERS[q].render(twin ? { ...p.request, stream: !p.request.stream } : p.request, ""); }
    catch { return; } // Historical or malformed templates need not be renderable by the current adapter.
  }
  if (p.extra?.[q]) b = deepMerge(b, p.extra[q], true);
  if (p.omit?.[q]?.length) { b = { ...b }; for (const key of p.omit[q]) delete b[key]; }
  return b;
}
function expectAt(p: Probe | undefined, q: Protocol, index: number, length: number): Expect {
  const final = index === length - 1 && (!p?.followup || p.agent || length > 1);
  return { ...p?.expect_each, ...(index === 0 ? p?.expect_first : {}), ...(final ? { ...p?.expect, ...p?.expect_by_protocol?.[q] } : {}) };
}
function identityField(id: string, q: Protocol): string | undefined {
  if (!/^ID-\w+-err-/.test(id)) return;
  const d: Record<string, string> = {
    "bad-model": "model", "bad-tool-name": NATIVE[q].decl, "max-tokens": q === "openai_chat" ? "max_completion_tokens / max_tokens" : "max_tokens", "bad-beta": "anthropic-beta", "bad-version": "anthropic-version", "no-version": "anthropic-version", "no-messages": "messages", "temperature": "temperature", "n-huge": "n", "tool-choice-no-tools": "tool_choice 与 tools", "bad-enum": "toolConfig.functionCallingConfig.mode", "bad-mime": "contents[].parts[].inlineData.mimeType", "bad-image": "messages[].content[].source.data", "bad-image-url": "messages[].content[].image_url.url", "bad-include": "include", "unknown-param": "未声明的顶层参数", "unknown-field": "未声明的顶层字段",
  };
  const suffix = id.replace(/^ID-\w+-err-/, "");
  return Object.hasOwn(d, suffix) ? d[suffix] : undefined;
}

// These constants are deliberately invalid inputs in the repository's identity pack, never arbitrary captured values.
function invalidFieldFact(id: string, q: Protocol, b: Obj | undefined, headers: unknown): string {
  if (!/^ID-\w+-err-/.test(id)) return "";
  const field = identityField(id, q), suffix = id.replace(/^ID-\w+-err-/, "");
  if (field === "anthropic-beta" || field === "anthropic-version") {
    if (!isObj(headers)) return "未记录该请求头。";
    const value = Object.entries(headers).find(([k]) => k.toLowerCase() === field)?.[1];
    return value === "__delete__" || value === undefined ? `未设置 ${field}。` : `${field} ${value === "1999-01-01" || value === "gwprobe-invalid-beta-2099-01-01" ? "使用本例预设的无效值" : "已设置"}。`;
  }
  if (!b) return "";
  if (suffix === "bad-model") return `model ${b.model === "gwprobe-no-such-model" ? "使用本例预设的不存在的模型名" : "未匹配预设的不存在的模型名"}。`;
  if (suffix === "bad-tool-name") {
    const name = q === "openai_chat" ? b.tools?.[0]?.function?.name : b.tools?.[0]?.name;
    return `首个函数名${typeof name === "string" && /[^\w-]/.test(name) ? "含有字母、数字、下划线和短横线以外的字符" : "没有核实到预设的非法字符"}。`;
  }
  if (suffix === "bad-enum" && b.toolConfig?.functionCallingConfig?.mode === "BOGUS") return 'toolConfig.functionCallingConfig.mode="BOGUS"。';
  if (suffix === "bad-include" && Array.isArray(b.include) && b.include.includes("gwprobe.bogus")) return 'include 包含未声明的测试值 "gwprobe.bogus"。';
  if (suffix === "bad-image-url" && b.messages?.[0]?.content?.[0]?.image_url?.url === "not a url") return "messages[0].content[0].image_url.url 不是有效网址或 data URI。";
  if (suffix === "bad-image" && b.messages?.[0]?.content?.[0]?.source?.data === "AAAA") return "messages[0].content[0].source.data 解码后只有三个零字节，不是 PNG 图像。";
  if (suffix === "bad-mime" && b.contents?.[0]?.parts?.[0]?.inlineData?.mimeType === "text/x-gwprobe") return 'contents[0].parts[0].inlineData.mimeType="text/x-gwprobe"。';
  if (suffix === "unknown-param" || suffix === "unknown-field") {
    const k = suffix === "unknown-field" ? "gwprobe_unknown_field" : "gwprobe_unknown_param";
    return `${k} ${owns(b, k) ? "存在" : "未出现"}。`;
  }
  return "";
}
function focusField(p: Probe | undefined, q: Protocol, plan: Obj | undefined, auto: AutoField | undefined, id: string): string | undefined {
  if (auto) return auto.paths.length === 1 ? fmtPath(auto.paths[0]) : auto.subject;
  if (roleCase(id)) return `${NATIVE[q].input}[0].role`;
  const ident = identityField(id, q); if (ident) return ident;
  if (isObj(plan)) {
    if (list(plan.tools).some(t => t.type === "custom")) return q === "openai_chat" ? "tools[].custom" : 'tools[type=custom]';
    if (requestedSchema(q, plan)) return schemaPath(q, plan);
    if (owns(plan, "logprobs") || owns(plan, "top_logprobs")) return "logprobs / top_logprobs";
  }
  return Object.keys(p?.extra?.[q] ?? {}).map(k => safePath(k)).find(Boolean);
}

function checkResponse(q: Protocol, e: Expect): string {
  const parts: string[] = [];
  const count = (v: unknown, text: string) => { if (num(v)) parts.push(text.replace("#", String(v))); };
  count(e.tool_calls_min, "至少 # 个工具调用"); count(e.tool_calls_max, "最多 # 个工具调用"); count(e.candidates, "# 个候选");
  if (Array.isArray(e.allowed_tool_names) && e.allowed_tool_names.length) parts.push("调用名在允许列表内");
  if (Array.isArray(e.called_tools) && e.called_tools.length) parts.push(`整个场景调用指定的 ${e.called_tools.length} 个工具`);
  if (e.agent_done) parts.push("模拟工具循环自行结束");
  count(e.turns_min, "场景至少 # 轮"); count(e.turns_max, "场景最多 # 轮");
  if (Array.isArray(e.finish) && e.finish.length) {
    const states = { stop: "正常完成", length: "预算截断", tool_call: "交给工具", refusal: "拒答", content_filter: "过滤", pause: "暂停", other: "其他终态" };
    const expected = e.finish.filter(k => Object.hasOwn(states, k)).map(k => states[k]);
    if (expected.length) parts.push(`从 ${NATIVE[q].end}${q === "gemini_generate" || q === "openai_responses" ? " 及返回的内容项" : ""}识别${expected.join("或")}`);
  }
  if (e.schema_valid || e.json_text) parts.push(`${NATIVE[q].text} 中的正文能解析为 JSON${e.schema_valid ? " 并满足实发 Schema" : ""}`);
  if (e.schema_key_order) parts.push("正文的键顺序满足场景条件");
  if (e.stream_valid) parts.push(NATIVE[q].stream);
  if (e.usage_chunk && q === "openai_chat") parts.push("完整流在 [DONE] 前有独立的空 choices 用量帧");
  if (e.stream_error) parts.push("已开始的流以可识别的错误事件报告失败");
  if (e.error_envelope) parts.push(`错误体包含 ${NATIVE[q].error}`);
  if (Array.isArray(e.error_matches) && e.error_matches.length) parts.push("错误措辞满足探针的匹配条件");
  if (e.server_tool) parts.push("响应内有服务端工具的执行记录");
  if (e.web_citations || num(e.citations_min)) parts.push(`${NATIVE[q].citations} 能关联正文和来源${num(e.citations_min) ? `，本例至少要 ${e.citations_min} 条引用` : ""}`);
  for (const path of new Set([...(Array.isArray(e.body_has) ? e.body_has : []), ...Object.keys(e.body_matches ?? {})])) { const safe = safePath(path); if (safe) parts.push(`${safe} ${e.body_matches?.[path] ? "满足指定取值条件" : "存在"}`); }
  for (const k of new Set([...(Array.isArray(e.headers_has) ? e.headers_has : []), ...Object.keys(e.headers_equal ?? {})])) if (typeof k === "string" && HEADERS.includes(k.toLowerCase())) parts.push(`响应头 ${k.toLowerCase()} ${e.headers_equal?.[k] !== undefined ? "符合指定值" : "存在"}`);
  if (Array.isArray(e.text_matches) && e.text_matches.length || Array.isArray(e.text_not_matches) && e.text_not_matches.length) parts.push("正文满足本例的文本匹配条件");
  count(e.text_max_chars, "正文不超过 # 个字符");
  if (e.reasoning_present !== undefined) parts.push(e.reasoning_present ? "有可读的推理输出或计数" : "没有可见的推理内容");
  count(e.cached_min, "缓存命中至少 # 个 token"); count(e.input_tokens_max, "输入计数不超过 # 个 token");
  if (Array.isArray(e.input_tokens_range) && e.input_tokens_range.length === 2 && e.input_tokens_range.every(num)) parts.push(`输入计数在 ${e.input_tokens_range.join(" 至 ")} 个 token 之间`);
  if (e.cache_stable) parts.push("多次相同请求的输入与缓存计数稳定");
  return parts.length ? parts.join("。") + "。" : "";
}

function responseFacts(q: Protocol, e: Expect, t: Turn | undefined, ir: ResponseIR | undefined, auxiliary: boolean, a1: boolean, cs: Call[]): string {
  const x = t?.exchange, b = t && bodyOf(t), status = x?.status ?? ir?.status, s = statusLabel(status);
  if (status === 0) return `${s}。${x?.error && /invalid url|failed to parse url|cannot have body|invalid header name/i.test(x.error) ? "执行器无法构造本次请求。" : "没有状态行或响应体可用于字段对照。"}`;
  const notes = [s];
  const rebuilt = !!b && !isObj(x?.json) && b === ir?.body && (Array.isArray(x?.events) || num(ir?.stream?.events) && ir.stream.events > 0);
  const bodySource = q === "openai_chat" ? "Chat 原始帧以 choices[].delta 传递增量。以下完整消息字段来自解析器重建的结果，不是直接收到的单份 JSON" : "以下响应字段取自解析器根据 SSE 事件整理的终态，不是直接收到的单份 JSON";
  const err = isObj(b?.error) ? b.error : undefined;
  if (err || ir?.error || (num(status) && status >= 400)) {
    if (rebuilt) notes.push(bodySource);
    if (err) {
      for (const k of ["code", "type", "status"]) if (Object.hasOwn(err, k)) notes.push(`error.${k}=${ERROR_CODES.has(err[k]) ? err[k] : shape(err[k])}`);
      notes.push(`error.message 为${shape(err?.message)}`);
      const param = safePath(err?.param); if (param) notes.push(`error.param 指向 ${param}`);
      if (q === "anthropic_messages") notes.push(`顶层 type ${b?.type === "error" ? '为 "error"' : b?.type === undefined ? "未出现" : '不是 "error"'}`);
    } else if (b) notes.push("响应 JSON 中没有 error 对象");
    else if (ir?.error) { const tag = [ir.error.code, ir.error.type].find(v => typeof v === "string" && ERROR_CODES.has(v)); notes.push(`解析摘要记录了错误${tag ? ` ${tag}` : ""}`); }
    else notes.push("未保留可核对的原生错误体");
    if (Array.isArray(x?.events) && x.events.length) notes.push(`已收到 ${x.events.length} 个 SSE 事件`);
    return notes.join("。") + "。";
  }
  if (Array.isArray(x?.events)) {
    notes.push(`实收 ${x.events.length} 个 SSE 事件`);
    if (q === "openai_chat") notes.push(x.events.some(ev => ev?.data === "[DONE]") ? "看到了 [DONE]" : "未看到 [DONE]");
    else if (q === "anthropic_messages") notes.push(x.events.some(ev => ev?.event === "message_stop") ? "看到了 message_stop" : "未看到具名的 message_stop");
    if (ir?.stream) {
      if (Array.isArray(ir.stream.violations)) notes.push(`解析器记录 ${ir.stream.violations.length} 处流式规则异常`);
      if (q === "openai_chat" && e.usage_chunk && num(ir.stream.usage_chunks)) notes.push(`解析摘要统计到 ${ir.stream.usage_chunks} 个含用量的帧`);
    }
  } else if (ir?.stream && !t) notes.push(`解析摘要记录 ${num(ir.stream.events) ? ir.stream.events : 0} 个事件`);
  else if (rebuilt) notes.push("没有保存原始 SSE 事件帧");
  else if (ir?.stream && isObj(x?.json)) notes.push("收到单份 JSON，没有记录到 SSE 事件");
  if (rebuilt) notes.push(bodySource);
  if (b && !auxiliary) {
    const finish = q === "openai_chat" ? b.choices?.[0]?.finish_reason : q === "openai_responses" ? b.status : q === "anthropic_messages" ? b.stop_reason : b.candidates?.[0]?.finishReason;
    if (finish !== undefined) notes.push(`${NATIVE[q].end}=${shape(finish, true)}`);
  }
  const text = t ? nativeText(q, t) : ir?.text;
  if (!auxiliary && typeof text === "string") {
    notes.push(`${b ? NATIVE[q].text : "解析摘要的正文"} 有 ${text.length} 个字符`);
    if (e.json_text || e.schema_valid) notes.push(text.length && tryJson(text).ok ? "正文可以解析成 JSON" : "正文不是完整的 JSON");
  } else if (b && !auxiliary && !text) notes.push(`没有从 ${NATIVE[q].text} 读到正文`);
  if (b && e.candidates !== undefined) {
    const xs = q === "openai_chat" ? b.choices : q === "gemini_generate" ? b.candidates : undefined;
    if (Array.isArray(xs)) notes.push(`${rebuilt ? "重建结果" : "响应 JSON"}有 ${xs.length} 个候选`);
  }
  if (t && (b || ir?.tool_calls)) {
    if (cs.length || a1 || e.tool_calls_min !== undefined || e.tool_calls_max !== undefined) {
      notes.push(`${rebuilt ? "重建结果中" : b ? "响应中" : "解析摘要中"}有 ${cs.length} 个客户端工具调用`);
      if (cs.length) {
        const customs = cs.filter(c => c.custom).length, good = cs.filter(c => c.valid).length;
        notes.push(`${customs ? customCall(q) : NATIVE[q].call} 中有 ${good}/${cs.length} 个调用的标识、名称和输入符合相应类型`);
        if (a1 && cs.length === 1 && cs[0].name === "get_weather") notes.push("调用名为 get_weather");
        if (a1 && !customs && cs.every(c => c.valid)) notes.push(NATIVE[q].args);
        if (a1 && (q === "openai_chat" || q === "anthropic_messages" || q === "openai_responses")) {
          const prefix = q === "anthropic_messages" ? "toolu_" : "call_";
          if (cs.some(c => typeof c.id === "string" && c.id && !c.id.startsWith(prefix))) notes.push(`有调用标识未采用示例常见的 ${prefix} 前缀，这只反映命名方式`);
        }
      }
    }
  } else if (!t && Array.isArray(ir?.tool_calls)) notes.push(`解析出 ${ir.tool_calls.length} 个工具调用`);
  if (e.server_tool && Array.isArray(ir?.server_tools)) notes.push(`解析出 ${ir.server_tools.length} 个服务端工具记录`);
  if ((e.web_citations || e.citations_min !== undefined) && num(ir?.citations)) notes.push(`解析出的引用数为 ${ir.citations}，记录数本身不证明引文和来源匹配`);
  if (e.reasoning_present !== undefined && ir?.reasoning_present !== undefined) notes.push(ir.reasoning_present ? "有可见推理字段" : "没有解析到可见推理字段");
  if ((e.cached_min !== undefined || e.input_tokens_max !== undefined || e.input_tokens_range || e.cache_stable) && ir?.metrics) notes.push(`${NATIVE[q].usage} 的解析计数分别为 ${shape(ir.metrics.input)}、${shape(ir.metrics.output)}，缓存计数为 ${shape(ir.metrics.cached)}`);
  if (b) for (const field of new Set([...(Array.isArray(e.body_has) ? e.body_has : []), ...Object.keys(e.body_matches ?? {})])) {
    const safe = safePath(field); if (safe) notes.push(`${safe} ${getPathAll(b, field).some(v => v !== null) ? "有非空值" : "没有读到非空值"}`);
  }
  if (!b && t && !x?.events?.length) notes.push("未保存可对照的原生 JSON");
  if (notes.length === 1) notes.push(b ? "取得响应 JSON，未验证功能效果" : "没有可供核对的内容");
  return notes.join("。") + "。";
}

function weatherOutput(q: Protocol, b: Obj, id: string | undefined): boolean {
  // Only the last result batch is relevant. Never print either the ID or a caller-supplied payload.
  const last = list(b[NATIVE[q].input]).at(-1);
  const block = q === "anthropic_messages" ? list(last?.content).find(c => c.type === "tool_result" && c.tool_use_id === id) : undefined;
  const fr = q === "gemini_generate" ? list(last?.parts).map(p => p.functionResponse).find(f => f?.name === "get_weather" && f?.id === id) : undefined;
  let value: unknown = q === "openai_chat" && last?.role === "tool" && last.tool_call_id === id ? last.content : q === "openai_responses" && last?.type === "function_call_output" && last.call_id === id ? last.output : block?.content ?? fr?.response;
  if (typeof value === "string") { const parsed = tryJson(value); value = parsed.ok ? parsed.value : undefined; }
  return isObj(value) && value.temperature_c === 21 && value.condition === "sunny";
}
const batchNote = (r: ProbeRun) => r.batch && num(r.batch.size) && r.batch.size > 1 && !r.batch.bisected ? `本项来自 ${r.batch.size} 个用例合并的一次请求，按各自子结构核验。` : "";
const mutationPath = (q: Protocol) => ({ openai_chat: "历史助手消息中的推理签名扩展", openai_responses: "input[type=reasoning].encrypted_content", anthropic_messages: "messages[].content[type=thinking].signature", gemini_generate: "contents[].parts[].thoughtSignature" })[q];
function limitAxis(id: string, q: Protocol): string {
  const d = NATIVE[q];
  const axes: Record<string, string> = { "messages-count": `${d.input} 的消息条数`, "images-count": `${d.media} 中的图片数`, "image-bytes": `${d.media} 中的图片字节数`, "image-edge": `${d.media} 中的图片边长`, "pdf-pages": `${d.media} 中的 PDF 页数`, "tools-count": `${d.decl} 的函数个数`, "tool-name-len": `${d.decl} 的名称长度`, "tool-desc-len": `${d.decl} 的描述长度`, "tool-schema-enum-size": `${d.decl} 的参数 Schema 枚举项数`, "schema-anyof": `${d.schema} 的 anyOf 分支数`, "schema-depth": `${d.schema} 的嵌套深度`, "schema-enum-chars": `${d.schema} 的枚举字符串长度`, "schema-enum-size": `${d.schema} 的枚举项数`, "schema-properties": `${d.schema} 的 properties 数量`, "stop-seqs": q === "gemini_generate" ? "generationConfig.stopSequences 的停止串数量" : q === "anthropic_messages" ? "stop_sequences 的停止串数量" : "stop 的停止串数量", temperature: `${q === "gemini_generate" ? "generationConfig.temperature" : "temperature"}（试验值除以 10）`, "max-tokens": q === "openai_chat" ? "max_completion_tokens" : q === "openai_responses" ? "max_output_tokens" : q === "anthropic_messages" ? "max_tokens" : "generationConfig.maxOutputTokens", "max-tokens-legacy": "max_tokens" };
  const suffix = id.replace(/^LIM-/, "");
  return Object.hasOwn(axes, suffix) ? axes[suffix] : "探针指定的请求规模";
}

export function caseWalkthrough(probe: Probe | undefined, run: ProbeRun, assessment: ProbeReview): CaseWalkthrough {
  const q = run.protocol, id = run.probe_id, d = NATIVE[q], summary = assessment.summary, main = run.turns ?? [];
  const role = roleCase(id), a1 = id === "A1-single-tool-roundtrip", auto = autoField(id, probe), plan = initialBody(probe, q, false);
  const feature = summary.feature, auxiliary = auxiliaryEndpoint(probe, run);
  const captured = requestOf(run, Math.max(0, summary.turn - 1));
  const identity = identityField(id, q), focus = focusField(probe, q, plan ?? (isObj(captured) ? captured : undefined), auto, id);
  const schema = probe?.request?.response_format?.schema ?? (plan && requestedSchema(q, plan));
  const schemaCase = !!(probe?.classify === "schema" || probe?.expect?.schema_valid || schema);
  const key = id.startsWith("SM-") ? schemaNames(schema).find(k => k.toLowerCase() === id.slice(3).toLowerCase()) : undefined;
  const custom = !!list(plan?.tools).some(t => t.type === "custom") || feature === "自定义文本工具";
  const turnResult = custom && q === "openai_responses" ? 'input[type=custom_tool_call_output].{call_id,output}' : d.result;
  const preset = probe?.followup?.tool_results?.get_weather;
  const canonWeather = a1 && isObj(preset) && preset.temperature_c === 21 && preset.condition === "sunny";
  let purpose = `${feature}。`;
  if (role) purpose = `检验非法角色是否会被拒绝。${d.input}[].role 的合法取值为 ${d.roles}，不包括 wizard。`;
  else if (a1) purpose = "验证一次函数调用能否完成往返。先取得调用，再把工具结果与该调用配对，最后检查模型能否继续答复。";
  else if (auto) purpose = `观察端点是否受理 ${auto.subject} 的自动生成样例。`;
  else if (identity) purpose = `故意改变 ${identity}，记录异常输入的受理结果与错误结构。`;
  else if (run.limit || probe?.limit) purpose = `测量 ${limitAxis(id, q)} 在本次模型和负载下的边界。`;
  else if (probe?.twin) purpose = `比较同一输入的流式与非流式结果。分别检查${probe.expect?.tool_calls_min ? "工具调用的名称和参数形态" : "可读取的生成内容"}与终态。`;
  else if (probe?.raw) purpose = `验证历史客户端请求在当前端点能否重放。本次没有启动真实客户端。`;
  else if (custom) purpose = "验证自定义工具的自由文本输入与普通函数的 JSON 参数是否按各自格式传递。";
  else if (schemaCase) purpose = `检验 ${schemaPath(q, plan)}${key ? ` 中的 ${key}` : ""} 在本例中的受理与输出。`;
  else if (probe?.agent?.reverse_results) purpose = "将并行调用的结果逆序送回，检查各个结果是否仍关联原调用。";
  else if (Array.isArray(probe?.agent?.then) && probe.agent.then.length) purpose = `在最初的工具场景之后追加 ${probe.agent.then.length} 次用户输入，检查对话能否继续${probe.agent.then.some(s => isObj(s) && s.tools) ? "并使用更换后的工具集" : "并满足最终内容检查"}。`;
  else if (probe?.compare) purpose += "比较本项与对照设置在多次采样中的计数，不从一次答复推断参数效果。";
  else if (probe?.sequential_ms !== undefined) purpose += "顺序重复同一请求，检查缓存命中与输入计数是否稳定。";
  else if (focus) purpose += `本例涉及 ${focus}。`;
  const w: CaseWalkthrough = {
    purpose,
    policy: sentences(assessment.policy), verdict: assessment.label, reason: sentences(summary.actual, batchNote(run)), impact: sentences(summary.impact), next: sentences(summary.next), turns: [],
  };
  if (run.skipped) return w;
  if (run.limit || probe?.limit) {
    const verify = probe?.limit?.verify, axis = limitAxis(id, q);
    const expectedResponse = `记录通过、明确拒绝或无法判定。${verify === "schema_valid" ? "成功响应还需通过 Schema 校验。" : verify === "json_text" ? "成功响应还需返回有效 JSON。" : verify === "tool_call" ? "成功响应还需含有工具调用。" : "本试验未配置额外的输出校验。"}`;
    for (const [i, tr] of (run.limit?.trials ?? []).entries()) {
      const n = num(tr.n) ? tr.n : "未记录", result = tr.verdict === "ok" ? "通过" : tr.verdict === "reject" ? "明确拒绝" : "无法判定";
      w.turns.push({ kind: "limit", turn: i + 1, label: `边界试验 ${i + 1} · n=${n}（试验摘要）`, expectedRequest: `调整 ${axis}。该次取值为 n=${n}。`, actualRequest: `搜索记录的取值为 n=${n}。未将本次试验与任何留存报文按序号对应。`, expectedResponse, actualResponse: `${statusLabel(tr.status)}。试验记录为${result}。`, reason: result === "通过" ? "该取值在本次试验通过，不代表更大取值也通过。" : result === "明确拒绝" ? "此取值遇到了纳入搜索的拒绝状态。它可与已通过的取值一起界定范围。" : "这次结果不能用于确定上限。限流、连接错误或未满足输出校验均不能当作容量边界。" });
    }
    return w;
  }
  function row(kind: "main" | "twin" | "sample", i: number, length: number, t: Turn | undefined, ir: ResponseIR | undefined, prev: Turn | undefined, sample?: number): WalkTurn {
    const n = i + 1, e = expectAt(probe, q, i, length), status = t?.exchange?.status ?? ir?.status, native = kind === "main" ? requestOf(run, i) : t?.exchange?.request_body;
    const b = isObj(native) && !owns(native, "__omitted_bytes") ? native : undefined;
    const src = kind === "twin" ? initialBody(probe, q, true) : plan;
    const full = kind !== "sample", prior = prev ? calls(q, prev) : [], got = t ? calls(q, t) : [];
    const expectedBadRole = role || (e.ok === false && wizardAt(q, src) >= 0);
    const roleIndex = Math.max(0, wizardAt(q, src));
    const noBody = !!probe?.http && (!probe.http.body || ["GET", "DELETE", "OPTIONS"].includes(probe.http.method ?? "GET"));
    const method = probe?.http?.method ?? (probe?.http ? "GET" : "POST");
    const match = prior.length && b ? matchedReturns(q, b, prior, custom) : 0;
    const paired = q === "gemini_generate" ? "按函数名、返回的 id（如有）或顺序" : "按调用 ID";
    const weather = canonWeather && i === 1 && prior.length === 1 && prior[0].name === "get_weather" && b && match === 1 && weatherOutput(q, b, prior[0].id);
    const label = kind === "twin" ? "孪生对照 · 第 1 轮" : kind === "sample" ? `采样 ${sample} · 第 ${n} 轮（解析摘要）` : run.samples?.length ? `采样 1 · 第 ${n} 轮` : `第 ${n} 轮`;
    let expectedRequest: string;
    if (expectedBadRole) expectedRequest = `故意设置 ${d.input}[${roleIndex}].role="wizard"。合法角色为 ${d.roles}。`;
    else if (auto) expectedRequest = `测试 ${auto.subject}。` + fieldFact(auto, src, probe?.headers?.[q]);
    else if (i > 0 && (prior.length || a1 || !full && (probe?.agent || probe?.followup))) expectedRequest = `${prior.length ? `上一轮有 ${prior.length} 个调用，` : "如果上一轮产生调用，"}通过 ${turnResult} ${paired}回填。${canonWeather ? "本例预设结果为 21°C、晴。" : ""}${probe?.agent?.reverse_results ? "本例尝试逆序回填可区分的调用。" : ""}${probe?.agent?.chain === "previous_response_id" ? "用 previous_response_id 续接上次响应。" : ""}`;
    else if (i > 0) expectedRequest = prev?.ir?.finish === "pause" ? "上一轮为 pause_turn。把原有内容带回 Messages 继续处理。" : `向 ${d.input} 追加本场景的后续消息，保留本轮需要的会话历史。`;
    else if (noBody) expectedRequest = `${METHODS.includes(method) ? method : "HTTP"} 请求不发送请求体。`;
    else if (a1) expectedRequest = `在 ${d.input} 中发起用户请求，通过 ${d.decl} 声明${probe?.request?.tools?.some(t => t.name === "get_weather" && t.parameters?.properties?.city?.type === "string" && Array.isArray(t.parameters.required) && t.parameters.required.includes("city")) ? " get_weather，city 为必填字符串" : "函数及其参数结构"}。`;
    else expectedRequest = (probe?.raw ? "重放客户端抓包的首个请求，不启动客户端。" : "") + (src ? requestFacts(q, src, auxiliary) : `按该入口发送 ${d.input}。未保留可展开的探针模板。`);
    if (i === 0 && Array.isArray(probe?.request?.attachments) && probe.request.attachments.length) expectedRequest += `在 ${d.media} 中附上 ${probe.request.attachments.length} 个附件。`;
    if (i === 0 && identity) expectedRequest += invalidFieldFact(id, q, src, probe?.headers?.[q]) || `本例专门改变 ${identity}。`;
    if (i === 0) for (const key of probe?.omit?.[q] ?? []) { const path = safePath(key); if (path) expectedRequest += `刻意省略 ${path}。`; }
    if (i === 0 && probe?.auth === "invalid") expectedRequest += "使用测试用无效鉴权凭据。";
    if ((probe?.followup?.mutate || probe?.agent?.mutate) && i === 1) expectedRequest += `本轮计划修改或移除 ${mutationPath(q)}。`;
    if (kind === "twin") expectedRequest = "保持主样例不变，仅切换流式设置。" + expectedRequest;
    if (kind === "main" && i === 0 && batchNote(run)) expectedRequest = batchNote(run) + expectedRequest;
    let actualRequest = !full ? "只保存本次采样的解析摘要，未保存原生请求。" : !b && !noBody ? "未保存本轮完整的原生请求体。" : "";
    if (full && (b || noBody && t?.exchange)) {
      const field = auto && fieldFact(auto, b, t?.exchange?.request_headers);
      const captured = !!t?.exchange && t.exchange.request_body !== undefined;
      const recordedMethod = t?.exchange?.method;
      actualRequest = (captured ? status === 0 ? "执行器构造的请求，未确认送达。" : "执行器记录的原生请求。" : "执行器的待发请求记录，未保留完整 HTTP 请求。") + (recordedMethod && METHODS.includes(recordedMethod) ? `${recordedMethod}。` : "") + (noBody && (!recordedMethod || ["GET", "DELETE", "OPTIONS"].includes(recordedMethod) || !probe?.http?.body) ? "不带请求体。" : b ? requestFacts(q, b, auxiliary) : "未保存请求体。") + (field || "");
      if (identity) actualRequest += invalidFieldFact(id, q, b, t?.exchange?.request_headers);
      if (b) for (const key of probe?.omit?.[q] ?? []) { const path = safePath(key); if (path) actualRequest += `${path} ${owns(b, key) ? "仍在请求中" : "未出现"}。`; }
      if (prior.length && b) actualRequest += `${turnResult} 中${paired}核对回填，${match}/${prior.length} 个调用配对成功。${weather ? "对应结果是预设的 21°C、晴。" : ""}`;
      if (q === "gemini_generate" && typeof t?.exchange?.url === "string" && /:streamGenerateContent(?:\?|$)/.test(t.exchange.url)) actualRequest += "使用 streamGenerateContent 方法。";
    }
    const bad = e.ok === false || !!e.status?.length && e.status.every(s => s >= 400);
    const code = e.status?.filter(s => Number.isInteger(s) && s >= 100 && s <= 599).map(s => `HTTP ${s}`).join(" 或 ");
    let expectedResponse: string;
    if (expectedBadRole) expectedResponse = `非法角色应触发 HTTP 400，不应生成正常答复。错误体按 ${d.error} 另行核对。`;
    else if (bad || e.stream_error) expectedResponse = `${e.stream_error ? "已开始的流应报告错误" : "本例预期拒绝或返回测试指定的错误"}${code ? `（${code}）` : ""}。${checkResponse(q, e)}`;
    else if (identity || auto) expectedResponse = `记录${focus ? `包含 ${focus} 的请求` : "本次请求"}是否被受理${identity ? "以及返回的错误类别" : ""}。受理不等于字段生效。`;
    else if (a1) expectedResponse = i === 0 ? `返回工具调用 ${d.call}。${d.args}。${checkResponse(q, e) || "本例要求首轮至少一次调用。"}` : `回填后返回可读的 ${d.text}，不再发起工具调用。`;
    else {
      const plannedFollowup = i === 0 && (probe?.followup || probe?.agent) && (!probe?.expect_first && !probe?.expect_each);
      const fallback = plannedFollowup ? `先取得可供下一轮使用的正常响应。如果返回工具调用，应能在 ${d.call} 读取所需字段。` : i > 0 && prior.length ? `读取后续的 ${d.text} 或下一次工具调用。` : summary.expected;
      expectedResponse = sentences(code && `${code}。`, checkResponse(q, e) || fallback);
    }
    if (!expectedBadRole && !bad && !auto && !a1 && custom && !expectedResponse.includes(customCall(q))) expectedResponse += `选用自定义工具时，${customCall(q)} 承载自由文本，不是 JSON 函数参数。`;
    if (!auto && (src?.stream === true || src?.__stream === true) && !expectedResponse.includes(d.stream)) expectedResponse += `本协议的流式形式为 ${d.stream}。`;
    const actualResponse = responseFacts(q, e, t, ir, auxiliary, a1, got);
    let reason: string;
    if (kind === "sample") reason = "这是独立采样的记录。可以比较状态和解析计数，不能用主样例的报文解释它的结果。";
    else if (expectedBadRole) {
      const actualRole = wizardAt(q, b);
      reason = actualRole < 0 ? "未在本轮保存的请求中核实 wizard，不能把状态归因于非法角色。" : status === 400 ? `实发 ${d.input}[${actualRole}].role="wizard"，收到了预期的 HTTP 400。这不是合法输入的生成失败。` : status === 404 ? "请求返回 HTTP 404，没有验证非法角色是否会触发输入校验。" : num(status) && status >= 200 && status < 300 && ir?.ok !== false ? "非法角色仍获受理，与本例要求的拒绝不同。不能由此推断服务如何处理了该角色。" : `本例预期 HTTP 400，记录为${statusLabel(status)}。不是同一种校验结果。`;
    } else if (prior.length && b && match !== prior.length) reason = `仅 ${match}/${prior.length} 个前序调用与本轮结果配对。后续即使有回答，也不能证明其余结果发给了正确的调用。`;
    else if (a1 && kind === "main" && summary.turn === n && summary.state !== "verified") reason = summary.actual;
    else if (num(status) && status >= 200 && status < 300 && ir?.ok !== false && a1 && i === 0 && got.length && got.every(c => c.valid)) reason = "首轮返回了可读取的调用。下一轮需要用实际标识回填，不能用前缀判断往返是否成功。";
    else if (a1 && i > 0 && match && t && !got.length && ir?.ok && nativeText(q, t)?.trim()) {
      reason = `已核实回填并读取后续文本，本轮没有新工具调用。${canonWeather && !weather ? "未核实工具结果与预设天气数据一致。" : ""}`;
      if (weather && /(?:^|[^0-9])21\s*(?:°\s*C|℃|摄氏度|degrees?\s+Celsius)/i.test(ir.text) && /sunny|晴/i.test(ir.text)) reason += "答复中也出现了回填的温度和晴天描述。";
    } else if (kind === "main" && summary.turn === n) reason = summary.actual;
    else if (status === 404) reason = "本轮没有从该入口取得结果。先确认路由、方法和模型，不以 404 判定字段不兼容。";
    else if (status === 0 || !num(status)) reason = "缺少服务端响应，不能判断协议行为。";
    else if (status >= 400) reason = bad && e.status?.includes(status) ? "实际状态符合本轮的错误测试条件。" : "此请求被拒。用能成功的同模型最小请求，只改变本项设置，再核对错误字段。";
    else if (ir?.ok === false) reason = "HTTP 状态没有反映正文或流内的错误，本轮不是成功的生成。";
    else if (kind === "twin") reason = "这是独立的对照请求。应按两边实收结果比较结构和终态，模型措辞不保证逐字一致。";
    else if (got.length) reason = "这一轮返回了工具调用，还需从下一轮的实发请求核实结果是否配对。";
    else reason = "本轮的 HTTP 状态只能说明是否受理，功能结果应以实际内容和本轮的验收条件为准。";
    return { kind, turn: n, label, ...(sample ? { sample } : {}), expectedRequest: sentences(expectedRequest), actualRequest: sentences(actualRequest), expectedResponse: sentences(expectedResponse), actualResponse, reason: sentences(reason) };
  }
  main.forEach((t, i) => w.turns.push(row("main", i, main.length, t, t.ir, main[i - 1])));
  if (run.twin) w.turns.push(row("twin", 0, 1, run.twin, run.twin.ir, undefined));
  for (const [i, sample] of (run.samples ?? []).entries()) (sample.ir ?? []).forEach((ir, j, rs) => w.turns.push(row("sample", j, rs.length, undefined, ir, undefined, i + 2)));
  if (probe?.followup && !probe.agent && main.length === 1) {
    const missing = row("main", 1, 2, undefined, undefined, main[0]);
    missing.label = "计划中的第 2 轮（未记录往返）";
    missing.actualRequest = "没有记录到第二轮的 HTTP 请求。";
    missing.actualResponse = "没有第二轮响应。";
    missing.reason = "没有实际的第二轮往返，不能判断回填能否成功，也不能拿首轮的状态代替。";
    w.turns.splice(1, 0, missing);
  }
  if (role && main.length) {
    const t = w.turns[0];
    const envelope = assessment.observations.find(a => a.feature === "错误响应结构" && a.issue);
    w.reason = sentences(t.reason, envelope && `错误响应结构另有差异。${envelope.actual}`);
    if (envelope) w.impact = sentences(w.impact, envelope.impact);
    w.next = t.reason.includes("收到了预期的 HTTP 400") ? sentences("生产请求使用合法角色，如 user。", envelope ? envelope.next : "此负向用例无需修复。") : "用合法的 user 消息作对照，再只把 role 改成 wizard。分别核对状态、错误结构和路由。";
  } else if (auto && assessment.verdict !== "setup" && assessment.verdict !== "access") w.next = `在相同模型、版本和权限下，先发合法的最小请求，再仅加入 ${focus ?? "目标字段"} 并补齐它所依赖的资源。用功能专属响应或上游记录验证是否生效。`;
  else if (focus && /没有指出|未指明|未点名/.test(summary.actual)) w.next = `保持模型、端点及其余字段不变，分别不带和带上 ${focus}。如果两者都被拒，先验证最小请求和权限。`;
  return w;
}
