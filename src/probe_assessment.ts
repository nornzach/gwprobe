import { webCitations } from "./citations.ts";
import { checkKeyOrder, validate } from "./jsonschema.ts";
import type { Expect, Finding, Obj, Probe, ProbeRun, Protocol, Turn } from "./types.ts";
import { getPathAll, isObj, tryJson } from "./util.ts";
import { usageChecks } from "./oracle.ts";
import { auxiliary, chatDialect, errorFingerprint, inputRule, isPlatformProbe, negative, POLICY, policyKind, recordedErrorIssues, requestedSchema, resourceNotFound, type InputRule } from "./probe_policy.ts";
import { recordedEvents, requestIssues } from "./wire_contracts.ts";
export { requestedSchema };

export interface Assessment {
  feature: string;
  state: "verified" | "difference" | "rejected" | "setup" | "uncertain" | "accepted" | "expected" | "untested";
  requirement: string;
  expected: string;
  actual: string;
  impact: string;
  next: string;
  basis: string;
  source?: string;
  turn: number;
  issue?: { label: Finding["label"]; severity: Finding["severity"]; tier: NonNullable<Finding["evidence_tier"]>; twin?: true };
}

type Subject = Pick<Assessment, "feature" | "requirement" | "expected" | "source">;
const OAI = "https://developers.openai.com/api/docs/guides/";
const CLAUDE = "https://platform.claude.com/docs/en/";
const GEM = "https://aistudio.google.com/docs/";
const API: Record<Protocol, string> = {
  openai_chat: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
  openai_responses: "https://developers.openai.com/api/reference/resources/responses/methods/create",
  anthropic_messages: CLAUDE + "api/messages",
  gemini_generate: "https://aistudio.google.com/api-reference/generate-content/generate-content",
};
const TOOL_DOC: Record<Protocol, string> = { openai_chat: OAI + "function-calling", openai_responses: OAI + "function-calling", anthropic_messages: CLAUDE + "agents-and-tools/tool-use/handle-tool-calls", gemini_generate: GEM + "function-calling" };
const TOOL_CALL: Record<Protocol, string> = { openai_chat: "choices[].message.tool_calls[] 的 function.arguments 是 JSON 字符串", openai_responses: "output[] 的 function_call 带 call_id、name 和 JSON 字符串 arguments", anthropic_messages: "content[] 的 tool_use 带 id、name 和对象 input", gemini_generate: "candidates[].content.parts[] 的 functionCall 带 name，参数以 args 对象表示" };
const FINISH_PATH: Record<Protocol, string> = { openai_chat: "choices[].finish_reason", openai_responses: "status", anthropic_messages: "stop_reason", gemini_generate: "candidates[].finishReason" };
const TEXT_PATH: Record<Protocol, string> = { openai_chat: "choices[].message.content", openai_responses: "output[].content[] 中的 output_text", anthropic_messages: "content[] 中的 text 块", gemini_generate: "candidates[].content.parts[].text" };
const SEARCH_PATH: Record<Protocol, string> = { openai_chat: "choices[].message.annotations[].url_citation", openai_responses: "output[] 的 web_search_call 和 output_text.annotations 中的 url_citation", anthropic_messages: "content[] 的 server_tool_use、web_search_tool_result 以及文本块中的 citations", gemini_generate: "candidates[].groundingMetadata 的 groundingChunks 和 groundingSupports" };
const NATIVE = "原生协议结构";
const MODEL = "功能有条件：取决于模型、API 版本或部署提供的工具";
const CASE = "本场景的验收条件，不是所有模型每次都必须做到";
const OBS = "只观察这个请求是否被接受，不要求所有服务实现";
const recorded = "依据本轮保存的请求和响应。";
const paired = "在同一模型、同一端点只改变此设置做对照。";
const list = (v: unknown): Obj[] => Array.isArray(v) ? v.filter(isObj) : [];
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const owns = (v: unknown, key: string) => isObj(v) && Object.hasOwn(v, key);
export function bodyOf(t?: Turn): Obj | undefined {
  if (isObj(t?.exchange?.json)) return t.exchange.json;
  if (isObj(t?.ir?.body)) return t.ir.body;
  const raw = t?.exchange?.raw;
  if (typeof raw !== "string" || !/^\s*\{/.test(raw)) return;
  const parsed = tryJson(raw);
  return parsed.ok && isObj(parsed.value) ? parsed.value : undefined;
}
export function requestOf(r: ProbeRun, i: number): unknown {
  const ex = r.turns?.[i]?.exchange;
  const b = ex?.request_body !== undefined ? ex.request_body : r.sent_bodies?.[i];
  return owns(b, "__omitted_bytes") ? undefined : b;
}
const statusOf = (t?: Turn) => t?.exchange?.status ?? t?.ir?.status;
const failed = (t?: Turn) => { const s = statusOf(t); return s === undefined || s < 200 || s >= 300 || t?.ir?.ok === false || isObj(bodyOf(t)?.error); };
const http = (s?: number) => s === 0 ? "没有收到 HTTP 响应" : num(s) && s >= 100 && s <= 599 ? `HTTP ${s}` : "未记录 HTTP 状态";
const subject = (feature: string, requirement: string, expected: string, source?: string): Subject => ({ feature, requirement, expected, source });
const row = (s: Subject, turn: number, state: Assessment["state"], actual: string, impact: string, next: string, basis = recorded): Assessment => ({ ...s, turn, state, actual, impact, next, basis });

// Only these protocol words, enum values and derived numbers may go into prose. Saved probes, error messages, keys and IDs are untrusted.
const WORDS = new Set(`choices message messages delta annotations url_citation logprobs top_logprobs token content text audio data transcript
  input output error code type param details status request_id model modelVersion role object id index finish_reason stop_reason stop_sequence finishReason
  candidates parts groundingMetadata groundingChunks groundingSupports citations cited_text tool_calls function function_call custom arguments call_id name
  input_schema tools tool_choice parameters tool_use tool_use_id tool_result source url media_type toolConfig generationConfig
  input_tokens output_tokens prompt_tokens completion_tokens total_tokens cached_tokens reasoning_tokens input_tokens_details output_tokens_details
  prompt_tokens_details completion_tokens_details accepted_prediction_tokens rejected_prediction_tokens cache_creation_input_tokens cache_read_input_tokens usage
  usageMetadata service_tier speed inference_geo reasoning thinking reasoning_effort effort encrypted_content stream stream_options include_usage max_tokens
  max_output_tokens max_completion_tokens maxOutputTokens previous_response_id items result results outputs container skills background temperature top_p top_k topK topP stop stop_sequences stopSequences cache_control
  response_format output_config format input_text output_text signature thoughtSignature image_url responseId safetyRatings blockReason promptFeedback response
  numberOfTokens executionResult executableCode codeExecutionResult functionCall args functionResponse inlineData mimeType fileData fileUri
  usage_metadata cache_creation content_block partial_json action sources start_index end_index metadata predict prediction totalTokenCount promptTokenCount
  candidatesTokenCount thoughtsTokenCount cachedContentTokenCount textTokens audio_tokens promptTokensDetails embeddings embedding inputTokenCount totalTokens
  tokens serviceTier text_editor requestedServiceTier generatedImages imageBytes headers additionalProperties required properties schema server_tool_use
  urlContextMetadata urlMetadata retrievedUrl urlRetrievalStatus toolCall toolType toolResponse functionDeclarations`.split(/\s+/));
export function safePath(p: unknown): string | undefined {
  if (typeof p !== "string" || !p.length || p.length > 150) return;
  const path = p.replace(/^\$\.?/, "").replace(/\[(\d{1,4})?\]/g, (_, n) => `.${n ?? "*"}`);
  const keys = path.split(".");
  return keys.length <= 12 && keys.every(k => WORDS.has(k) || k === "*" || /^\d{1,4}$/.test(k)) ? keys.map((k, i) => k === "*" ? "[]" : /^\d+$/.test(k) ? `[${k}]` : i ? `.${k}` : k).join("") : undefined;
}
const ENUM = new Set("queued in_progress completed incomplete failed cancelled stop length tool_calls function_call content_filter end_turn max_tokens stop_sequence tool_use pause_turn refusal STOP MAX_TOKENS SAFETY RECITATION OTHER MALFORMED_FUNCTION_CALL UNEXPECTED_TOOL_CALL error assistant user system developer auto none required any validated ANY AUTO NONE VALIDATED low medium high xhigh max adaptive enabled disabled us global standard standard_only priority fast default flex text function custom json_schema json_object url_citation reasoning message tool_result tool_use web_search_call image_generation_call code_interpreter_call output_text thinking text_delta thinking_delta".split(" "));
function show(v: unknown): string { return v === undefined ? "未出现" : v === null ? "null" : typeof v === "boolean" || num(v) ? String(v) : typeof v === "string" ? (ENUM.has(v) ? v : v ? "字符串（值不展示）" : "空字符串") : Array.isArray(v) ? `数组（${v.length} 项）` : isObj(v) ? "对象" : "未能读取"; }
const CODE = new Set("input_invalid request_params_invalid invalid_request_error unsupported_parameter invalid_value invalid_type invalid_encrypted_content permission_error authentication_error invalid_api_key model_not_found rate_limit_error rate_limited resource_exhausted overloaded_error invalid_argument INVALID_ARGUMENT RESOURCE_EXHAUSTED NOT_FOUND UNAUTHENTICATED PERMISSION_DENIED".split(" "));
const hasType = (b: Obj, re: RegExp) => list(b.tools).some(t => re.test(typeof t.type === "string" ? t.type : ""));
const encrypted = (b: Obj) => list(b.input).some(i => i.type === "reasoning" && str(i.encrypted_content));
const effortMarker = (b: Obj) => list(b.messages).some(m => m.role === "system" && isObj(m.output_config) && owns(m.output_config, "effort"));
const isAuto = (r: ProbeRun) => /^AUTO-/.test(r.probe_id);

function describe(p: Probe | undefined, r: ProbeRun, b: Obj, e: Expect): Subject {
  const id = r.probe_id ?? "", q = r.protocol, source = API[q];
  const s = (name: string, req: string, exp: string, link = source) => subject(name, req, exp, link);
  if (p?.limit || r.limit) {
    const k = p?.limit?.signal ?? id;
    const axis = /image/i.test(k) ? "图片" : /tool/i.test(k) ? "工具" : /schema|enum/i.test(k) ? "结构化输出" : /token|context/i.test(k) ? "上下文" : "请求规模";
    return s(`${axis}边界`, CASE, "逐步增加一个输入值，记录实际通过与首次拒绝的位置。没有遇到拒绝不等于没有上限。");
  }
  if (p?.raw || /^KR-/.test(id)) {
    const client = /^KR-codex-/.test(id) ? "Codex" : /^KR-pi-/.test(id) ? "pi" : /^KR-opencode-/.test(id) ? "opencode" : "客户端";
    return s(`${client} 抓包请求回放${encrypted(b) ? "：含加密推理历史" : ""}`, "重放已记录的一次 HTTP 请求，不运行客户端程序", encrypted(b) ? "Responses 的 reasoning 项可携带上一轮返回的 encrypted_content。应使用同一环境实际签发的内容测试续接。" : "端点能读取这份历史请求，并返回客户端能解析的模型输出。", encrypted(b) ? OAI + "reasoning" : source);
  }
  if (auxiliary(p, r)) {
    const path = p?.http?.path ?? p?.path?.[q] ?? r.turns?.[0]?.exchange?.url ?? "";
    const name = /count_tokens|countTokens/.test(path) ? "输入 token 计数" : /models(?:\/|\?|$)/.test(path) ? "模型目录或详情" : /embeddings|embedContent/.test(path) ? "向量嵌入" : /files/.test(path) ? "文件接口" : /batches/.test(path) ? "批处理接口" : /cachedContents/.test(path) ? "缓存资源接口" : /images/.test(path) ? "图像接口" : /moderations/.test(path) ? "内容审核接口" : /conversations/.test(path) ? "会话管理" : /compact/.test(path) ? "上下文压缩接口" : "辅助 HTTP 接口";
    return s(name, "这是独立端点，不是生成请求", name === "输入 token 计数" ? `返回计数对象中的 ${q === "gemini_generate" ? "totalTokens" : "input_tokens"}。` : "查看此端点自身的状态和响应字段；不要求返回聊天消息。");
  }
  if (errorFingerprint(p, id)) {
    const wizard = [...list(b.messages), ...list(b.contents), ...list(b.input)].some(m => m.role === "wizard");
    return s(wizard ? "非法消息角色" : "异常输入的错误提示", POLICY.fingerprint, wizard ? `实发 role 为 wizard，不在 ${q === "anthropic_messages" ? "Messages 的 user、assistant" : q === "gemini_generate" ? "Gemini 的 user、model" : "原生消息角色"}枚举内。本例预期输入校验拒绝，而不是成功生成。` : "采集异常输入如何被处理。不能用它验证正常生成，也不能把不同的自由文本错误措辞当作违约。");
  }
  if (negative(p, e)) {
    const condition = p?.auth === "invalid" ? "无效凭据" : p?.followup?.mutate || p?.agent?.mutate ? "被修改的推理签名" : owns(b, "previous_response_id") ? "不存在的上一轮响应 ID" : q === "openai_responses" && owns(b.stream_options, "include_usage") ? "将 Chat 的 include_usage 发给 Responses" : /cache-control-over-limit|cache-breakpoints/i.test(id) ? "超限 cache_control 断点" : /temperature-out-of-range/i.test(id) ? "越界 temperature" : /top-p-out-of-range/i.test(id) ? "越界 top_p" : /top-k-out-of-range/i.test(id) ? "越界 top_k" : /stop-over-limit/i.test(id) ? "超限 stop 序列" : /strict|schema|anyof|keyword/i.test(id) ? "不满足约束的 JSON Schema" : /effort|thinking|reasoning/i.test(id) ? "不适用的推理设置" : /upstream/.test(id) ? "模拟上游错误的传递" : /malformed/.test(id) ? "不完整的生成请求" : "特意构造的异常输入";
    return s(condition + "校验", "反向测试：本次刻意触发错误", e.stream_error ? "HTTP 流已经开始时，客户端仍应能读到流内错误。" : `探针预期拒绝这份输入${e.status?.length ? `（${e.status.filter(n => Number.isInteger(n) && n >= 100 && n <= 599).map(n => `HTTP ${n}`).join(" 或 ")}）` : ""}。这是本例的预期，不是正常请求失败。`);
  }
  if (isAuto(r)) {
    const area = /(?:^AUTO-ant-beta-|header-anthropic-beta)/.test(id) ? "beta 请求头" : /^AUTO-tool-/.test(id) ? "工具声明" : /(?:Tool|tool|Function|function)/.test(id) ? "工具与工具结果" : /(?:image|audio|video|document|file)/i.test(id) ? "媒体与文件" : /reason|think|effort/i.test(id) ? "推理字段" : /Content|Message|Input|Part|Block/i.test(id) ? "消息与内容项" : /cache/i.test(id) ? "缓存字段" : "其他请求字段";
    return s(`自动生成样例：${area}`, OBS, "按 SDK 字段生成的样例只测受理情况。孤立字段可能缺少搭配的值、资源或权限；返回成功也不证明字段生效。");
  }
  if (/CC5-per-turn/.test(id) || effortMarker(b)) return s("逐轮切换推理强度", "Claude 的原生 beta 功能，取决于版本和模型", "BetaSystemMessageParam 允许 system 消息携带 output_config.effort。只有当前部署开放逐轮配置时，才能要求它处理这种消息。", "https://github.com/anthropics/anthropic-sdk-python/blob/main/src/anthropic/types/beta/beta_system_message_param.py");
  const dialect = q === "openai_chat" ? chatDialect(b) : undefined;
  if (dialect) {
    return s(`兼容端点推理扩展：${dialect}`, "第三方请求方言，不是原生 Chat Completions 的必填或通用字段", `本例发送 ${dialect}（${typeof b[dialect] === "string" ? "字符串：" : ""}${show(b[dialect])}）。只有目标声明兼容这种写法时，才应按其开关改变行为。`);
  }
  if (q === "openai_chat" && (/logprobs/i.test(id) || b.logprobs === true || owns(b, "top_logprobs"))) return s("逐 token 概率", MODEL, "Chat 使用 logprobs=true；top_logprobs 可取 0 至 20，表示每个位置最多返回几个候选。生成文本的概率在 choices[].logprobs.content 中。");
  if (/citations/.test(id) && q === "anthropic_messages") return s("文档引用", "Claude 的文档引用功能；不是普通文本消息的必填项", "在 document 块上设置 citations.enabled=true；引用文档的回答会在 text 块的 citations 中标出出处。", CLAUDE + "build-with-claude/citations");
  if (/skills/.test(id) || Array.isArray(b.container?.skills)) return s("Agent Skills", MODEL, "container.skills 指定技能，配合相应的代码执行工具、权限和版本才能使用。普通文本生成不需要 Skills。", CLAUDE + "build-with-claude/skills-guide");
  if (/web-fetch/.test(id) || hasType(b, /^web_fetch/)) return s("网页抓取", MODEL, "启用对应版本的 web_fetch。实际抓取会返回 web_fetch_tool_result；仅声明工具不等于已取得网页。", CLAUDE + "agents-and-tools/tool-use/web-fetch-tool");
  if (/code-execution|code-interpreter/.test(id) || hasType(b, /^(code_execution|code_interpreter)/)) return s("托管代码执行", MODEL, q === "anthropic_messages" ? "声明带版本的 code_execution；实际执行应有 server_tool_use 和对应的执行结果块。" : q === "gemini_generate" ? "实际执行会返回 executableCode 和 codeExecutionResult。" : "实际调用会在 output[] 中出现 code_interpreter_call；普通文本计算结果不是运行凭据。", q === "anthropic_messages" ? CLAUDE + "agents-and-tools/tool-use/code-execution-tool" : q === "gemini_generate" ? GEM + "code-execution" : OAI + "tools-code-interpreter");
  if (/builtin-client-tool/.test(id) || hasType(b, /^bash_/)) return s("Bash 客户端工具", MODEL, "原生 bash_20250124 用 type 和 name 声明，不要求自填 input_schema。模型返回 tool_use，命令由客户端执行。", CLAUDE + "agents-and-tools/tool-use/bash-tool");
  if (/computer-use/.test(id) || hasType(b, /^computer/)) return s("计算机操作工具", MODEL, "模型返回电脑操作指令；客户端需自行执行。工具版本、显示尺寸和模型要匹配。", q === "anthropic_messages" ? CLAUDE + "agents-and-tools/tool-use/computer-use-tool" : source);
  if (/^T[39]-custom|tooltype-custom/.test(id) || (hasType(b, /^custom$/) && list(b.tools).length === 1)) return s("自定义文本工具", MODEL, q === "openai_chat" ? "tools[].type=custom，定义放在 tools[].custom。模型调用时，message.tool_calls[].custom.input 是自由文本，不是函数的 JSON 参数。" : "tools[].type=custom，名称与 format 在工具顶层；模型返回 custom_tool_call.input，客户端用 custom_tool_call_output 按 call_id 回填。", OAI + "function-calling#custom-tools");
  if (/^D2-stream/.test(id)) return usageSubject();
  if (/web-search|^T8-search|google-search/.test(id) || owns(b, "web_search_options") || e.web_citations) return s("联网搜索与来源引用", MODEL, `启用搜索不等于每次都搜索。带来源的回答可用 ${SEARCH_PATH[q]} 核对。`, q === "anthropic_messages" ? CLAUDE + "agents-and-tools/tool-use/web-search-tool" : q === "gemini_generate" ? GEM + "google-search" : OAI + "web-search");
  if (/^D5-responses/.test(id)) return s("Responses 的流式选项", OBS, "include_usage 是 Chat 流式片段的开关。Responses 通常在响应终态中提供用量，不能用两者的 HTTP 状态代替对比。");
  if (/url-context/.test(id)) return s("网址检索", MODEL, "urlContext 用来取回网址。核对候选中的 urlContextMetadata.urlMetadata 和检索状态，再判断是否成功。", GEM + "url-context");
  if (/google-maps/.test(id)) return s("地图来源", MODEL, "请求 googleMaps 后，返回的地点来源应在候选的 groundingMetadata 中可定位。", GEM + "maps-grounding");
  if (/tool-name/.test(id) || p?.classify === "tool_name") return s("工具名称往返", CASE, "模型应能返回本例声明的工具名；可用字符和长度需按协议和模型核对。", TOOL_DOC[q]);
  if (/system-canary|attribution-canary/.test(id)) return s("系统指令的执行效果", CASE, "本例检查回答是否体现了系统指令，不展示指令或回读值。只有两侧日志才能证明指令在传输中被改写。");
  if (/background/.test(id) || b.background === true) return s("后台生成", MODEL, "background=true 时可凭响应 ID 查询状态；短任务可能在首次读取时已经 completed，不必先看到 queued。", OAI + "background");
  if (e.schema_valid || e.json_text || p?.classify === "schema" || /schema|json-mode/i.test(id)) {
    const field = q === "openai_chat" ? "response_format" : q === "openai_responses" ? "text.format" : q === "anthropic_messages" ? "output_config.format" : "generationConfig";
    return s("结构化 JSON 输出", MODEL, `${field} 声明格式；正常完成且未拒答时，输出应能解析成 JSON${e.schema_valid || p?.classify === "schema" ? "，并满足实际提交的 Schema" : ""}。`, q === "anthropic_messages" ? CLAUDE + "build-with-claude/structured-outputs" : q === "gemini_generate" ? GEM + "structured-output" : OAI + "structured-outputs");
  }
  if (/^(?:K-|G[789]-replay)/.test(id) && /replay/.test(id) && (p?.agent || p?.followup)) return s("客户端请求与工具循环回放", "探针模拟客户端消息和工具结果，不运行真实 CLI", `${TOOL_CALL[q]}。给调用回填模拟结果后，应能收到下一轮答复。`, TOOL_DOC[q]);
  if (/agent|roundtrip|reverse-results|^G\d|parallel-tools|^B[1-4]-|allowed-tools|forced-named-tool/.test(id) || p?.agent || p?.followup || e.tool_calls_min || e.allowed_tool_names || e.tool_calls_max !== undefined) {
    const name = /reverse-results/.test(id) ? "并行工具结果配对" : /tool-choice-none|parallel-false|allowed-tools|forced-named-tool/.test(id) ? "工具选择限制" : /parallel-tools/.test(id) ? "并行工具调用" : p?.agent || p?.followup ? "工具调用与结果回传" : "函数工具调用";
    return s(name, CASE, `${TOOL_CALL[q]}。${p?.agent || p?.followup ? "有调用时应能回填对应结果并继续对话。" : "只有指定或强制调用时，才应要求模型选中工具。"}`, TOOL_DOC[q]);
  }
  if (/thinking|reasoning|effort/.test(id) || p?.compare || e.reasoning_present !== undefined) return s("推理控制与可见输出", MODEL, q === "anthropic_messages" ? "thinking 和 output_config.effort 取决于模型；思考块的可见性不等于全部内部推理。" : q === "gemini_generate" ? "thinkingConfig 控制支持模型的思考配置；可见的 thought 部分不代表全部推理。" : "支持的模型可接受推理强度设置；没有公开推理文本不能证明没有推理。", q === "anthropic_messages" ? CLAUDE + "build-with-claude/effort" : q === "gemini_generate" ? GEM + "thinking" : OAI + "reasoning");
  if (num(e.input_tokens_max) || e.input_tokens_range) return s("输入用量与探针阈值", "经验阈值，不是官方计费标准", num(e.input_tokens_max) ? `本例把 ${e.input_tokens_max} 个输入 token 作为核查阈值。` : "本例采用有限样本估算的 token 区间，不是模型通用的计费公式。");
  if (/cache-control/i.test(id)) return s("cache_control 与前缀缓存有效性", MODEL, "发送带 cache_control 断点的长前缀，检查连续重复请求的 cache_read 命中、写入状态及 4 断点上限约束。", CLAUDE + "build-with-claude/prompt-caching");
  if (/cache|billing|tok-anchor/.test(id)) return s("缓存与输入用量", CASE, "比较相同前缀的 input 与 cached token。命中依赖模型、前缀长度、保留时间和复用条件，不是每次都应命中。");
  if (/image|vision|multimodal|audio|tts/.test(id)) return s(/audio|tts/.test(id) ? "音频输入或输出" : "图像输入或输出", MODEL, /audio|tts/.test(id) ? "需要支持的音频模型和格式；请求输出音频时，返回的数据中应有音频载荷。" : "读取图片要能答出图片中的信息；请求生成图片时要有实际图像数据，不能只看文字回复。");
  if (/beta/.test(id)) return s("版本与 beta 请求头", OBS, "anthropic-beta 标记特定功能。HTTP 成功不证明上游收到了该标记或已启用功能。", CLAUDE + "api/beta-headers");
  if (/service-tier|inference-geo|fast-mode|prediction|predicted-outputs|context-1m/.test(id)) {
    const name = /service-tier/.test(id) ? "服务等级" : /inference-geo/.test(id) ? "推理区域" : /fast-mode/.test(id) ? "快速模式" : /context-1m/.test(id) ? "长上下文" : "预测输出";
    return s(name, MODEL, `${name}取决于模型和部署。需要对应的用量字段或实际负载，才能确认产生了预期效果。`);
  }
  if (/top-p|top-k|temperature-bounds/i.test(id)) return s("采样参数边界（temperature / top_p / top_k）", MODEL, "在协议允许的边界值（如 0、1、0.05 等）内应正常生成；超出协议边界的值应被输入校验拒绝。");
  if (/stop-sequence|stop-multi|max-tokens|truncated/.test(id)) return s("停止条件与输出上限", MODEL, `设置终止串或输出预算后，结合 ${FINISH_PATH[q]} 和实际输出检查停止原因；字符数不是 token 数。`);
  if (/candidate|n-choices/.test(id) || e.candidates !== undefined) return s("多个候选答案", MODEL, "支持多候选的模型应按请求数量返回可区分的候选。");
  if (/stream|pacing/.test(id) || e.stream_valid) return s("流式交付", NATIVE, `能逐段读取事件，并按本协议的结束信号收尾；一次返回完整 JSON 不等于流式可读。`);
  if (/^EP-|^ID-|^K-|^CAP-/.test(id)) return s("请求选项受理", OBS, "先确认此组字段可被读取；若要证明效果，需要单独检查响应或上游实收请求。");
  return s("消息与文本答复", CASE, `正常的文本答复在 ${TEXT_PATH[q]} 中；只有 HTTP 成功、没有生成内容，不足以验证回答。`);
}

function usageSubject(): Subject { return subject("流末尾的 token 用量", "Chat 流式选项：仅在请求 include_usage=true 且流完整结束时要求", "在 [DONE] 前额外发一个 choices=[] 的片段，里面的 usage 是全请求总量；其他片段的 usage 为 null。", API.openai_chat); }
function usageAssessment(r: ProbeRun, turn: number): Assessment {
  const t = r.turns[turn - 1], b = requestOf(r, turn - 1), ex = t?.exchange, stream = t?.ir?.stream;
  const enabled = isObj(b) && b.stream_options?.include_usage === true;
  const events = ex && recordedEvents("openai_chat", ex, true);
  let count = stream?.usage_chunks, complete = false, withChoices = 0, finalUsage = false, omitted = 0, badCounts = false;
  if (events?.length) {
    count = 0; let lastUsage = -1, done = 0, payloadError = false;
    for (const [i, ev] of events.entries()) {
      if (ev?.data === "[DONE]") { done++; finalUsage = lastUsage === i - 1; continue; }
      if (typeof ev?.data !== "string") continue;
      const p = tryJson(ev.data); if (!p.ok || !isObj(p.value)) continue;
      if (p.value.error != null) payloadError = true;
      if (!owns(p.value, "usage")) omitted++;
      if (p.value.usage == null) continue;
      count++; lastUsage = i; if (!Array.isArray(p.value.choices) || p.value.choices.length) withChoices++;
      const u = p.value.usage; badCounts ||= !isObj(u) || ![u.prompt_tokens, u.completion_tokens, u.total_tokens].every(v => Number.isSafeInteger(v) && v >= 0);
    }
    complete = !ex?.error && !payloadError && t?.ir?.ok === true && done === 1 && events.at(-1)?.data === "[DONE]";
  }
  const s = usageSubject();
  if (!enabled) return row(s, turn, "uncertain", `${isObj(b) ? "本轮未启用" : "未保存请求，无法核对"} include_usage=true。${num(count) ? `流中有 ${count} 个片段带非空 usage。` : "未留下可核对的片段计数。"}`, "这是额外的用量信号，不代表已违反开启该选项时的末片约定；不能把每片数字相加来核算费用。", "显式开启 include_usage，用一次完整的流核对末片。");
  const mismatch = complete && (count !== 1 || !!withChoices || !finalUsage || !!omitted || badCounts);
  return row(s, turn, !complete ? "uncertain" : mismatch ? "difference" : "verified", `请求启用了 stream_options.include_usage。${num(count) ? `收到了 ${count} 个带用量数字的片段。` : "记录中没有可核对的片段计数。"}${withChoices ? `${withChoices} 个用量片段的 choices 不是空数组。` : ""}${omitted ? `${omitted} 个中间帧没有 usage 键。` : ""}${badCounts ? "用量对象没有完整的非负整数计数。" : ""}${!complete ? "没有取得完整流的终止证据。" : ""}`, mismatch ? "按片累加可能重复统计 token，也可能取不到最终总量。扣费需以账单为准。" : complete ? "客户端可在流结束前读取一次总用量。" : "流可能中断，不要求此时一定出现完整末帧。", mismatch ? "按原生约定发送一份独立的末尾用量，并将其他帧的 usage 设为 null。" : "核对完整 SSE 帧、结束状态和 [DONE] 前一片。");
}

function alternatives(q: Protocol, b: Obj | undefined): Obj[] {
  return list(q === "openai_chat" ? b?.choices : q === "gemini_generate" ? b?.candidates : undefined);
}

export function nativeText(q: Protocol, t?: Turn): string | undefined {
  const b = bodyOf(t);
  if (!b) return typeof t?.ir?.text === "string" ? t.ir.text : undefined;
  const candidates = alternatives(q, b), primary = candidates.find(c => c.index === 0) ?? candidates[0];
  const parts = q === "openai_responses" ? list(b.output).filter(i => i.type === "message").flatMap(i => list(i.content).filter(c => c.type === "output_text")) : q === "anthropic_messages" ? list(b.content).filter(i => i.type === "text") : q === "gemini_generate" ? list(primary?.content?.parts).filter(i => !i.thought) : undefined;
  if (!parts) { const content = primary?.message?.content; return typeof content === "string" ? content : undefined; }
  return parts.length ? parts.map(i => typeof i.text === "string" ? i.text : "").join("") : undefined;
}
export interface Call { id?: string; name?: string; custom: boolean; valid: boolean; wireTypeOk: boolean }
export function calls(q: Protocol, t?: Turn): Call[] {
  const b = bodyOf(t), candidates = alternatives(q, b), primary = candidates.find(c => c.index === 0) ?? candidates[0];
  return candidateCalls(q, b, primary, t?.ir?.tool_calls);
}

function candidateCalls(q: Protocol, b: Obj | undefined, candidate: Obj | undefined, irCalls: unknown): Call[] {
  if (!b) return list(irCalls).map(c => {
    const wireTypeOk = c.custom ? typeof c.arguments_raw === "string" : c.arguments_type === (q.startsWith("openai_") ? "string" : "object");
    return { id: c.id, name: c.name, custom: c.custom === true, wireTypeOk, valid: wireTypeOk && str(c.name) && (q === "gemini_generate" || str(c.id)) && (c.custom || c.arguments_valid === true) };
  });
  const xs = q === "openai_chat" ? list(candidate?.message?.tool_calls) : q === "openai_responses" ? list(b.output).filter(i => i.type === "function_call" || i.type === "custom_tool_call") : q === "anthropic_messages" ? list(b.content).filter(i => i.type === "tool_use") : list(candidate?.content?.parts).map(p => p.functionCall).filter(isObj);
  return xs.map(c => {
    const custom = c.type === "custom_tool_call" || c.type === "custom";
    const name = q === "openai_chat" ? (custom ? c.custom?.name : c.function?.name) : c.name;
    const id = q === "openai_responses" ? c.call_id : c.id;
    const args = q === "openai_chat" ? (custom ? c.custom?.input : c.function?.arguments) : q === "openai_responses" ? (custom ? c.input : c.arguments) : q === "anthropic_messages" ? c.input : c.args;
    const parsed = !custom && q.startsWith("openai_") && typeof args === "string" ? tryJson(args) : undefined;
    const wireTypeOk = custom || q.startsWith("openai_") ? typeof args === "string" : isObj(args) || (q === "gemini_generate" && args === undefined);
    const valid = str(name) && (q === "gemini_generate" || str(id)) && wireTypeOk && (!parsed || parsed.ok && isObj(parsed.value));
    return { id, name, custom, valid, wireTypeOk };
  });
}
function declaredNames(q: Protocol, b: Obj): string[] {
  const tools = list(b.tools);
  return tools.flatMap(t => q === "openai_chat" ? [t.function?.name ?? t.custom?.name] : q === "gemini_generate" ? list(t.functionDeclarations ?? t.function_declarations).map(f => f.name) : [t.name]).filter(str);
}

export function matchedReturns(q: Protocol, body: unknown, pending: Call[], customOnly: boolean): number {
  if (!isObj(body)) return 0;
  const byId = new Map<string, Call | undefined>(), anonymous: Call[] = [];
  for (const call of pending) {
    if (str(call.id)) byId.set(call.id, byId.has(call.id) ? undefined : call);
    else if (q === "gemini_generate") anonymous.push(call);
  }
  let matched = 0, index = 0;
  function take(id: unknown, custom = false, name?: unknown) {
    const call = str(id) ? byId.get(id) : anonymous[index++];
    if (str(id)) byId.delete(id); // A result cannot satisfy two parallel calls.
    if (call?.valid && (q === "openai_chat" || custom === call.custom) && (!customOnly || call.custom) && (q !== "gemini_generate" || name === call.name)) matched++;
  }
  const messages = list(q === "openai_responses" ? body.input : q === "gemini_generate" ? body.contents : body.messages);
  // Full replay includes old results. Chained Responses input contains only new outputs and has no call marker.
  const lastCall = messages.findLastIndex(m => q === "openai_responses" ? m.type === "function_call" || m.type === "custom_tool_call" : m.role === (q === "gemini_generate" ? "model" : "assistant"));
  for (let j = lastCall + 1; j < messages.length; j++) {
    const m = messages[j];
    if (q === "openai_responses") {
      if ((m.type === "custom_tool_call_output" || m.type === "function_call_output") && owns(m, "output")) take(m.call_id, m.type === "custom_tool_call_output");
    } else if (q === "openai_chat") {
      if (m.role === "tool" && owns(m, "content")) take(m.tool_call_id);
    } else if (q === "anthropic_messages" && m.role === "user") {
      for (const block of list(m.content)) if (block.type === "tool_result") take(block.tool_use_id);
    } else if (q === "gemini_generate") {
      for (const part of list(m.parts)) if (isObj(part.functionResponse?.response)) take(part.functionResponse.id, false, part.functionResponse.name);
    }
  }
  return matched;
}
function searchResult(q: Protocol, t: Turn, b: Obj, s: Subject, turn: number): Assessment {
  const wire = bodyOf(t); const c = list(wire?.content), items = list(wire?.output);
  const used = q === "anthropic_messages" ? c.filter(i => i.type === "server_tool_use" && i.name === "web_search").length : q === "openai_responses" ? items.filter(i => i.type === "web_search_call").length : q === "gemini_generate" ? list(wire?.candidates).filter(i => list(i.groundingMetadata?.groundingChunks).length).length : 0;
  const refs = wire ? webCitations(q, wire, b) : undefined;
  const n = refs?.links.length ?? 0;
  const fault = c.some(i => i.type === "web_search_tool_result" && i.content?.type === "web_search_tool_result_error") || items.some(i => i.type === "web_search_call" && i.status === "failed");
  if (!wire) return row(s, turn, "uncertain", "没有保存可核对来源的原生回答。", "不能确认联网搜索或引用可用。", "保留实际响应中的搜索项和引用位置。");
  if (n && !refs?.issues.length && !fault) return row(s, turn, "verified", `回答中有 ${n} 条引用能从文本定位到来源。`, "本次回答可追溯到来源；不评价来源本身是否正确。", "上线时保留原生引用位置和 URL。");
  const issues = refs?.issues.length ?? 0;
  return row(s, turn, used || issues || fault ? "difference" : "uncertain", `${used ? `观察到 ${used} 个搜索调用或检索记录` : "未看到可确认执行的搜索记录"}，${n ? `能定位的来源引用有 ${n} 条` : "没有可定位的来源引用"}。${fault ? "搜索结果块报告了工具错误。" : issues ? "引用与文本或来源的关联未通过检查。" : ""}`, "本次答案不能用来证明搜索和引用均可用。未选用工具不等于网关删除了工具。", "选用明确支持联网搜索的模型，核对实际调用、结果和文本引用。");
}

function reason(t: Turn, b: Obj, s: Subject): { detail: string; next?: string } {
  const err = bodyOf(t)?.error ?? t.ir?.error, raw = typeof err?.message === "string" ? err.message.slice(0, 2048) : "";
  const code = [err?.type, err?.code, err?.status].find(x => CODE.has(x));
  const name = code ? `（${code}）` : "";
  const empty = /\bmessages\[(\d{1,4})\]\.content (?:cannot|must not) be empty\b/i.exec(raw);
  if (empty && Array.isArray(b.messages?.[+empty[1]]?.content) && !b.messages[+empty[1]].content.length) return { detail: `响应明确指出 messages[${+empty[1]}].content 不能为空；实发值是空数组。${effortMarker(b) ? "该消息携带逐轮 effort 扩展，不是普通文本消息。" : ""}`, next: "保留其余字段，只替换这条空消息；逐轮控制还要核对模型和 beta 版本。" };
  if (encrypted(b) && /encrypted(?:_| )content.{0,32}(?:not supported|not valid|invalid|cannot be verified)|invalid_encrypted_content|encrypted.{0,32}(?:could not|cannot) be verified/i.test(raw + " " + (code ?? ""))) return { detail: /not supported/i.test(raw) ? "响应明确称不支持 encrypted_content；实发 input 中确有带密文的 reasoning 项。" : "响应点名 encrypted_content 的校验失败；实发 input 中确有加密推理历史。", next: "改用当前端点新返回的加密推理项续接一次。旧抓包可能已失效，不能代替同一环境的新会话。" };
  if (hasType(b, /^custom$/) && /(?:invalid|unsupported|unknown) tool type\s*[:=]?\s*["'`]?custom\b|custom (?:tools?|tool type) (?:is |are )?not supported/i.test(raw)) return { detail: "响应明确不接受工具类型 custom。", next: "需要自由文本工具时，使用已完成工具回填的入口。改用普通函数工具时，要相应调整参数格式。" };
  if (owns(b, "thinking") && /thinking.{0,35}(?:must|should|expected|requires?).{0,18}(?:object|dict)|(?:object|dict).{0,24}(?:for|at) ["'`]?thinking\b/i.test(raw)) return { detail: `响应点名 thinking 需为对象，实发为${show(b.thinking)}。`, next: "按该模型的扩展文档传对象，或移除此开关再对照。" };
  if (s.feature === "逐 token 概率" && /\b(?:top_logprobs|logprobs)\b.{0,40}(?:not supported|unsupported|requires|must be|invalid)|(?:unknown|unsupported) (?:parameter|field)\s*[:=]?\s*["'`]?(?:top_)?logprobs\b/i.test(raw)) return { detail: "响应点名概率参数或其搭配不被接受；不能据此推断其他模型的支持情况。" };
  const named = safePath(err?.param) ?? safePath(/^(?:Request param:\s*)?["']?([\w.\[\]]{1,140})["']? (?:is (?:required|invalid)|must be|cannot be|is not supported)/i.exec(raw)?.[1]);
  if (named) return { detail: `响应将问题定位到 ${named}${name}。这是此端点给出的原因，不是已证实的网关改写。` };
  return { detail: `${name ? `返回${name}，` : ""}错误没有指出可核实的具体字段或原因。${encrypted(b) ? "请求含历史密文；它是否过期尚不能确定。" : s.feature.startsWith("兼容端点推理扩展") && typeof b.thinking === "string" ? "不能由此认定服务只接受对象形式的 thinking。" : ""}` };
}
function sentOption(b: Obj): string { return [typeof b.logprobs === "boolean" ? `logprobs=${b.logprobs}` : "", num(b.top_logprobs) ? `top_logprobs=${b.top_logprobs}` : ""].filter(Boolean).join("、"); }
function refusal(s: Subject, p: Probe | undefined, t: Turn, i: number, body: unknown): Assessment {
  const n = i + 1, status = statusOf(t), b = isObj(body) ? body : {}, code = http(status), why = reason(t, b, s);
  const options = s.feature === "逐 token 概率" ? sentOption(b) : "";
  const outcome = `${options ? `实发 ${options}。` : ""}第 ${n} 轮${code.startsWith("HTTP") ? "返回 " : ""}${code}。`;
  if (!status || status === 408 || status === 429 || status >= 500) return row(s, n, "uncertain", `${outcome}${status === 429 ? "请求被限流。" : status && status >= 500 ? "服务在本轮报错。" : "本轮没有可用的生成结果。"}`, "未能完成这次功能测试，不足以判定格式不兼容。", status === 429 ? "降低并发，按限流信息退避后重试。" : "先检查连接或服务状态，再用同一请求复测。");
  if (status === 401 || status === 403) return row(s, n, "uncertain", outcome + "请求未获授权。", "没有进入可验证功能的阶段，不能由此判断消息格式。", "核对凭据、模型权限和该部署是否开放所需功能。");
  if (status >= 200 && status < 300) return row(s, n, "difference", `${outcome}响应正文或流内报告了错误，不是一次成功的模型答复。`, "只看 HTTP 成功的客户端可能漏掉失败状态。", "检查正文 error、流内错误事件及结束状态。");
  if (status === 404 || status === 405) return row(s, n, "rejected", outcome + "未从该地址取得本项结果。", "需要先确认方法、端点或引用的资源；不能推断所有响应字段都缺失。", "核对本轮实际方法、地址和模型或资源的可访问性。");
  return row(s, n, "rejected", outcome + why.detail, p?.raw ? "这份抓包请求不能在此端点重放；尚未运行真实客户端。" : "这个请求组合在本轮未能使用；不能外推为整个协议或客户端不可用。", why.next ?? (s.requirement === MODEL ? "核对该模型、工具版本与账号权限；用同一模型逐项增减字段。" : paired), body === undefined ? "只保存了状态或错误，无法复核实发请求。" : "请求与错误响应只能证明本轮被拒；没有点名字段时，不归因给配置或网关。");
}

function fixtureError(q: Protocol, body: unknown): string | undefined {
  const issues = requestIssues(q, body);
  if (isObj(body) && issues.length && q === "anthropic_messages" && Array.isArray(body.messages)) {
    for (const [i, m] of body.messages.entries()) {
      const j = Array.isArray(m?.content) ? m.content.findIndex((v: unknown) => isObj(v) && v.type === undefined) : -1;
      if (j >= 0) { issues.unshift(`messages[${i}].content[${j}].type 未出现`); break; }
    }
  }
  return issues.length ? issues.slice(0, 2).join("；") : undefined;
}

function measuredLimit(s: Subject, r: ProbeRun, fs: readonly Finding[]): Assessment {
  const l = r.limit, trials = Array.isArray(l?.trials) ? l.trials.length : 0;
  const state = l?.bounded;
  const reject = num(l?.first_reject) ? `首次拒绝值为 ${l.first_reject}` : "未测到拒绝值";
  const actual = !l ? "未保存边界试验。" : l.ignored ? "请求被接受，但响应未满足探针用来确认功能生效的条件。" : `共试了 ${trials} 个取值。${num(l.value) ? `已通过的最大值为 ${l.value}；` : ""}${reject}。`;
  const usable = !!l && !l.ignored && state !== "inconclusive" && (num(l.value) || num(l.first_reject));
  const diff = fs.find(f => f.label === "LIMIT_DIFF");
  const evidence = isObj(diff?.evidence) ? diff.evidence : undefined;
  const base = evidence?.baseline;
  const hasBase = isObj(base) && (num(base.value) || num(base.first_reject));
  return row(s, 1, !usable ? "uncertain" : diff ? "difference" : "verified", actual + (hasBase && num(base.value) ? `同项直连对照已通过的最大值为 ${base.value}。` : diff ? "与探针采用的参考值或拒绝行为不同。" : ""), !usable ? "本次不能给出可靠上限。" : state === "exact" ? "这是本模型和本次负载测到的边界。" : "只能使用实际测到的范围，不能当作平台的精确上限。", "按业务负载在边界附近复测，并区分限流、拒绝和功能未生效。", hasBase ? "依据两侧为这一项保存的边界试验。" : "依据本次各个取值的试验结果，不是厂商配额声明。");
}

// Saved regexes are untrusted. The suite's literal alternatives and simple separators do not need arbitrary regex programs.
function textCheck(text: string, e: Expect): boolean | undefined {
  for (const [patterns, want] of [[e.text_matches, true], [e.text_not_matches, false]] as const) for (const pattern of patterns ?? []) {
    if (pattern.length > 180 || !/^(?:[\p{L}\p{N} _:,?^$|.\-]|\\[b\[\]]|\\s\*|\^\([\w|-]+\)\$)+$/u.test(pattern)) return;
    try { if (new RegExp(pattern, "i").test(text) !== want) return false; }
    catch { return; }
  }
  return e.text_max_chars === undefined || text.length <= e.text_max_chars;
}

function bodyCheck(s: Subject, turn: number, t: Turn, rawPath: string, pattern?: string): Assessment {
  const path = safePath(rawPath), b = bodyOf(t), vs = path && b ? getPathAll(b, rawPath) : [];
  const literal = /^\^([a-zA-Z_]+)\$$/.exec(pattern ?? "")?.[1];
  const expected = literal && ENUM.has(literal) ? `为 ${literal}` : pattern ? "满足本场景的取值条件" : "存在";
  const value = vs.find(v => literal && v === literal) ?? vs[0];
  if (!path || !b) return row(s, turn, "uncertain", "记录不足，不能核对实际响应中的预期字段。", "无法据此断定原生字段缺失。", "保留本轮原生响应和适用的字段定义。");
  return row({ ...s, expected: `${s.expected} 本例检查 ${path} ${expected}。` }, turn, "difference", `${http(statusOf(t))}；${path} ${vs.length ? `实际为${show(value)}` : "未出现"}。`, "本例所需的信息未按预期提供；是否必填取决于所选功能和终态。", "核对响应终态、模型支持范围和字段的所在层级。");
}

function core(s: Subject, p: Probe | undefined, r: ProbeRun, fs: readonly Finding[], e: Expect, i: number, rule?: InputRule): Assessment {
  const t = r.turns[i], n = i + 1, q = r.protocol, sent = requestOf(r, i), b = isObj(sent) ? sent : {}, wire = bodyOf(t), status = statusOf(t), code = http(status);
  const result = (state: Assessment["state"], actual: string, impact: string, next: string, basis?: string) => row(s, n, state, actual, impact, next, basis);
  const neg = negative(p, e), mutateNA = r.notes?.some(x => typeof x === "string" && x.startsWith("mutation"));
  if (status === 404 || status === 405) {
    if (status === 404 && resourceNotFound(p, r, b, wire?.error ?? t.ir?.error)) return result("expected", "HTTP 404 的原生错误明确指向本例引用的不存在资源。", "符合缺失资源测试的预期，不代表生成成功。", "用同一环境创建的真实资源做正向查询。");
    return refusal(s, p, t, i, sent);
  }
  if (errorFingerprint(p, r.probe_id)) {
    if (status === 400 || status === 422 || status === 413) return result("expected", `端点对这份故意构造的输入返回 ${code}。`, "这是预期的输入拒绝，不是测试配置错误或生成失败。错误响应的字段另行检查。", "确认该入口的正常请求能成功，再按需核对机器可读的错误字段。");
    if (!failed(t)) return result("accepted", `端点受理了异常输入（${code}）。`, "这是错误指纹采样。不要求所有实现对未知字段采用相同策略。", "检查该值是否真的被使用，再与原生端点对照。");
    return refusal(s, p, t, i, sent);
  }
  if (neg && (mutateNA || ((p?.agent?.mutate || p?.followup) && r.turns.length < 2 && !failed(t)))) return result("uncertain", "前一轮没有提供可修改或回填的内容，计划中的负向输入没有得到验证。", "不能把前一轮成功当作异常输入被接受。", "先取得可用的调用或签名，再测试异常回传。");
  if (neg && !(i === 0 && (p?.agent?.mutate || p?.followup) && r.turns.length < 2)) {
    const wanted = !!status && (e.status?.length ? e.status.includes(status) : status === 400 || status === 413 || status === 422 || p?.auth === "invalid" && status === 401);
    if (wanted && failed(t) && (!e.stream_error || t.ir?.stream && t.ir.error?.message)) return result("expected", `本轮${code}，按计划返回错误${e.stream_error ? "，完整记录中含有流内错误" : ""}。`, "这是预期的拒绝或错误传递，不是正向功能故障。", "将本例与正常输入的成功情况分开看。");
    if (!failed(t)) return result("difference", `本例刻意发送异常输入，端点仍返回 ${code}。`, "这表示校验比探针预期宽松；没有证据表明参数生效、被删除或被改写。", "用相同版本的原生接口对照，并核查异常字段是否真的起作用。");
    if (status === 400 || status === 413 || status === 422) return result("uncertain", `端点拒绝了请求（${code}），但与探针设定的状态不同。`, "仅凭预设的状态不能证明服务违反协议。", "核对适用版本与本项原生错误条件，必要时使用直连对照。");
  }
  if (neg && i === 0 && (p?.followup || p?.agent?.mutate) && r.turns.length < 2) return result("uncertain", `首轮${code}，未取得可用于后续负向试验的正常调用或签名。`, "计划中要验证的异常回传没有发生。", "先验证第一轮成功，再测试第二轮的拒绝行为。");
  if (!neg && rule?.scope === "outside" && (status === 400 || status === 422 || !failed(t))) {
    if (/^AUTO-/.test(r.probe_id) || p?.covers?.length) return result("setup", `本轮${code}。生成样例本身使用了超出原生子集的输入。`, "这不是对合法字段组合的验证。", "改用该模型文档列出的字段和约束，补齐依赖后再试。", rule.detail);
    return result(failed(t) ? "expected" : "accepted", failed(t) ? `端点拒绝了超出原生约束的请求（${code}）。错误本身不一定点名这个约束。` : `端点受理了超出原生约束的请求（${code}）。`, "不能用这份输入判定供应商未实现官方功能。接受它也不代表其中的约束生效。", "改用文档支持的最小请求再测。", rule.detail);
  }
  if (!neg && !auxiliary(p, r) && !effortMarker(b) && sent !== undefined && num(status) && (status === 400 || status === 422 || status >= 200 && status < 300)) {
    const issue = fixtureError(q, sent);
    if (issue) return result("setup", `第 ${n} 轮返回 ${code}。实发样例存在结构问题：${issue}。`, status < 300 ? "这份格式有误的样例被受理，不能用来证明原生功能生效。" : "这份请求不能作为该能力不兼容的证据；也不能据此认定这是服务端唯一的拒绝原因。", "先修正已指出的结构，再用同一模型和端点测试。", "对照实际发出的请求体与原生字段约束，不从状态码反推原因。");
  }
  if (failed(t)) return refusal(s, p, t, i, sent);
  if (s.feature === "流末尾的 token 用量") return usageAssessment(r, n);
  const text = nativeText(q, t), finish = t.ir?.finish, partial = finish === "length" || finish === "refusal" || finish === "content_filter" || wire?.status === "incomplete";
  const capture = !!p?.raw || /^KR-/.test(r.probe_id);
  const expectField = [...(e.body_has ?? []), ...Object.keys(e.body_matches ?? {})];
  const accept = (note = "尚未验证这项设置的效果。") => result("accepted", `${code}。${note}`, "只能据此确认本次请求被接受。", "用能触发此功能的输入，核对专属响应字段或上游记录。");
  if (capture) {
    const output = str(text) || calls(q, t).some(c => c.valid);
    return result(output && sent !== undefined ? "verified" : "accepted", `${code}；${output ? "这份抓包请求收到了可解析的回答或工具调用。" : "没有足够证据检查这份请求的生成结果。"}`, "只验证了这一份请求，不代表客户端启动、执行命令或完成任务。", "用当前模型和配置实际运行客户端，并检查任务产物。");
  }
  if (isAuto(r)) return accept("字段样例获得响应。未核查模型使用了该字段或上游实际收到了它。");
  if (s.feature === "输入用量与探针阈值") {
    const v = t.ir?.metrics?.input, bound = e.input_tokens_range;
    const exceeds = num(v) && (num(e.input_tokens_max) && v > e.input_tokens_max || (Array.isArray(bound) && bound.every(num) && (v < bound[0] || v > bound[1])));
    return result(num(v) ? exceeds ? "difference" : "verified" : "uncertain", `响应报告的输入用量：${show(v)}${num(v) ? ` 个 token，${exceeds ? "超出" : "在"}本例预设范围${exceeds ? "" : "内"}` : ""}。`, "此数值不是实际账单，也不能证明注入了提示词。", "用同一模型对照分词计数、实际转发内容和账单。");
  }
  if (s.feature === "网址检索") {
    const statuses = list(wire?.candidates).flatMap(c => list(c.urlContextMetadata?.urlMetadata));
    const ok = statuses.some(x => str(x.retrievedUrl) && x.urlRetrievalStatus === "URL_RETRIEVAL_STATUS_SUCCESS");
    return result(ok ? "verified" : "uncertain", `${code}；${ok ? "urlContextMetadata 中有成功取回的网址记录。" : "未取得带成功状态的 urlMetadata。"}`, "只有成功取回的记录能用于确认本次检索。", "用可访问的公开网址检查检索状态。");
  }
  if (s.feature === "联网搜索与来源引用" && (e.server_tool || e.web_citations || e.citations_min)) return searchResult(q, t, b, s, n);
  if (s.feature === "后台生成" && wire?.status === "completed") return result("uncertain", "请求 background=true 后首次响应已是 completed，没有观察到可供轮询的中间状态。", "任务可能很快完成；此结果不能证明不支持后台运行。", "用耗时任务取得响应 ID 并查询状态，或核对完成通知。");
  if (s.feature === "逐 token 概率") {
    const ps = list(wire?.choices).flatMap(c => list(c.logprobs?.content));
    const good = ps.some(x => typeof x.token === "string" && num(x.logprob) && (b.top_logprobs == null || (Array.isArray(x.top_logprobs) && x.top_logprobs.length <= b.top_logprobs && x.top_logprobs.every((v: unknown) => isObj(v) && typeof v.token === "string" && num(v.logprob)))));
    return result(good && b.logprobs === true ? "verified" : !wire || b.logprobs !== true || !str(text) ? "uncertain" : "difference", `${sentOption(b) ? `实发 ${sentOption(b)}。` : ""}${code}；${good ? `读到了 ${ps.length} 个位置的概率记录。` : "没有读到符合请求的 choices[].logprobs.content 概率记录。"}`, good ? "本例可读取概率信息。" : "应用不能据此取得逐词置信信息。", "用支持概率输出的文本模型核对该数组与候选数。");
  }
  if (s.feature === "文档引用") {
    const cites = list(wire?.content).flatMap(c => list(c.citations)).filter(c => str(c.cited_text));
    return result(cites.length ? "verified" : wire && str(text) ? "difference" : "uncertain", cites.length ? `文本块附带 ${cites.length} 条有 cited_text 的引用。` : `${code}；未取得带 cited_text 的文档引用。`, cites.length ? "本次可以追溯回答中的文档引用。" : "本例不能把回答关联回文档。", "确认文档启用了 citations，检查所有文本块，不只看第一个块。");
  }
  if (e.server_tool && !e.web_citations) {
    const content = list(wire?.content), output = list(wire?.output), parts = list(list(wire?.candidates)[0]?.content?.parts);
    const web = s.feature === "网页抓取", codeTool = s.feature === "托管代码执行" || s.feature === "Agent Skills";
    const antCalls = content.filter(x => x.type === "server_tool_use" && (web ? x.name === "web_fetch" : !codeTool || /^(?:bash_|text_editor_)?code_execution$/.test(x.name)));
    const ran = q === "anthropic_messages" ? antCalls.length > 0 : q === "openai_responses" ? output.some(x => x.type === (codeTool ? "code_interpreter_call" : "image_generation_call") && x.status !== "failed") : parts.some(x => x.executableCode || x.codeExecutionResult);
    const concrete = q === "anthropic_messages" ? content.some(x => antCalls.some(a => str(a.id) && a.id === x.tool_use_id) && (web ? x.type === "web_fetch_tool_result" && x.content?.type === "web_fetch_result" : /code_execution_tool_result$/.test(x.type) && isObj(x.content) && !/error/.test(x.content.type))) : q === "openai_responses" ? output.some(x => (x.type === "code_interpreter_call" && x.status === "completed") || (x.type === "image_generation_call" && str(x.result))) : parts.some(x => x.codeExecutionResult?.outcome === "OUTCOME_OK");
    return result(concrete && s.feature !== "Agent Skills" ? "verified" : "uncertain", `${code}。${concrete ? "观察到工具的实际结果。" : ran ? "观察到工具调用，但没有核实成功结果。" : "未观察到所请求工具的调用或执行结果。"}${s.feature === "Agent Skills" ? "仅有代码执行也不能证明指定技能被使用。" : ""}`, "工具声明被接受与任务真正执行是两件事。", "核对该模型已启用对应工具，并检查具体调用及其结果。");
  }
  if (e.schema_valid || e.schema_key_order || e.json_text || p?.classify === "schema") {
    const parsed = str(text) ? tryJson(text) : undefined;
    const schema = requestedSchema(q, b), checked = !!e.schema_valid || p?.classify === "schema";
    if (partial) return result("uncertain", `本轮结束于 ${show(t.ir?.finish_raw ?? wire?.status)}，未取得可用于验证 Schema 的完整正常回答。`, "拒答或截断不能直接算作结构约束失效。", "提高合理预算或换可答输入，再检验完整输出。");
    let invalid = false;
    if (parsed?.ok && isObj(schema)) {
      try {
        const member = r.batch && !r.batch.bisected ? /_m(\d+)$/.exec(r.run_id)?.[1] : undefined;
        if (r.batch && !r.batch.bisected && (member === undefined || !isObj(schema.properties?.[`k${member}`]) || !isObj(parsed.value))) return result("uncertain", "这是合并请求，缺少本成员与输出属性的映射。", "不能把整个对象的结果当作本成员的验证。", "单独发送该成员的 Schema。");
        invalid = member !== undefined ? !Object.hasOwn(parsed.value, `k${member}`) || validate(parsed.value[`k${member}`], schema.properties[`k${member}`], schema).length > 0 : validate(parsed.value, schema).length > 0 || (!!e.schema_key_order && checkKeyOrder(text!, schema, q).length > 0);
      }
      catch { return result("uncertain", "正文能解析为 JSON，但保存的 Schema 无法用于本地校验。", "不能证实输出受到了该结构的约束。", "检查实发 Schema 和校验器支持的关键字。"); }
    }
    if (invalid || (str(text) && !parsed?.ok)) return result("difference", parsed?.ok ? "回答可解析为 JSON，但未满足实发结构或本例要求的键顺序。" : "返回的正文不能解析为所需的 JSON。", "依赖这份结构的下游程序不能直接使用本次输出。", "核对实际下发的 Schema、模型支持的关键字与返回结构。");
    if (parsed?.ok && (!checked || isObj(schema)) && (e.json_text || checked)) return result("verified", checked ? `${code}；正文能解析为 JSON，按实发 Schema 校验通过。` : `${code}；返回的正文能解析为 JSON。`, "本次样例产出了所需结构；不等于证明网关采用了原生约束解码。", "对业务实际使用的约束重复验证。", r.batch && r.batch.size > 1 && !r.batch.bisected ? "由一次合并请求的分项校验得出，不是每个关键字各发一次。" : "依据实际输出和本探针可检查的 Schema 约束。");
    return result("uncertain", `${code}；缺少实发 Schema、完整正文或对应校验，不能核实约束。`, "不能把受理请求算作结构约束已经生效。", "保留原生格式字段及完整终态，重新校验输出。");
  }
  const exerciseTools = !!(p?.agent || p?.followup || e.tool_calls_min || e.allowed_tool_names || e.tool_calls_max !== undefined || p?.classify === "tool_name");
  if (exerciseTools) {
    const expectsCustom = s.feature === "自定义文本工具";
    if (p?.agent || p?.followup) {
      let total = 0;
      for (let j = 0; j < r.turns.length; j++) {
        const pending = calls(q, r.turns[j]);
        const sent = requestOf(r, j), declared = isObj(sent) ? declaredNames(q, sent) : [];
        if (pending.length && r.probe_id === "A1-single-tool-roundtrip" && (!declared.length || pending.some(c => !c.name || !declared.includes(c.name)))) return row(s, j + 1, "uncertain", `第 ${j + 1} 轮没有核实调用名属于本轮实发的函数声明。`, "即使收到下一轮文字，也不能证明调用了预定的工具。", "核对此轮 tools、返回的 name 与对应回填。");
        if (!pending.length) continue;
        total += pending.length;
        const next = j + 1;
        const matched = next < r.turns.length ? matchedReturns(q, requestOf(r, next), pending, expectsCustom) : 0;
        if (matched !== pending.length) return row(s, Math.min(next + 1, r.turns.length), "uncertain", `第 ${j + 1} 轮有 ${pending.length} 个工具调用；${next < r.turns.length ? `第 ${next + 1} 轮请求中仅核实了 ${matched} 个对应回填` : "没有记录下一轮请求来核对回填"}。`, "未验证完整的调用链。后面即使有文本答复，也不能代替缺失的调用配对证据。", "按轮核对调用标识、原生结果消息和最终答复。");
      }
      const first = calls(q, r.turns[0]), last = calls(q, t), called = new Set(r.turns.flatMap(turn => calls(q, turn).map(c => c.name)));
      const expectationFailed = !text || textCheck(text, e) !== true || (e.called_tools !== undefined && (!Array.isArray(e.called_tools) || e.called_tools.some(name => !called.has(name)))) || e.turns_min !== undefined && r.turns.length < e.turns_min || e.turns_max !== undefined && r.turns.length > e.turns_max || first.length < (p.expect_first?.tool_calls_min ?? 0) || last.length > (e.tool_calls_max ?? Infinity) || (e.finish !== undefined && (!Array.isArray(e.finish) || !finish || !e.finish.includes(finish)));
      if (total && !r.notes?.includes("agent_incomplete") && !partial && !expectationFailed && str(text)) {
        if (num(e.cached_min) && !(num(t.ir?.metrics?.cached) && t.ir.metrics.cached >= e.cached_min)) {
          return result("uncertain", `共 ${r.turns.length} 轮。工具循环完成，但最终轮未观测到缓存命中（cached=${show(t.ir?.metrics?.cached)}，期望 ≥ ${e.cached_min}）。`, "工具循环可用，但不能据此证明前缀缓存生效或 cache_control 被透传。", "对比直连上游缓存字段并核对前缀长度与断点位置。");
        }
        return result("verified", `共 ${r.turns.length} 轮。${total} 个${expectsCustom ? "自定义文本" : "工具"}调用都在各自的下一轮请求中找到对应回填，最后一轮得到文本答复。`, "本次请求链可以往返；没有实际运行客户端程序或本地命令。", "在生产客户端用真实工具结果复测最重要的任务。");
      }
      return result("uncertain", total ? `已逐轮核对 ${total} 个工具调用的回填，但没有核实符合本场景要求的最终答复。` : `${code}；没有记录可配对的工具调用及回填。`, "这次工具循环没有完整验证，不能评价真实 Agent 任务能否完成。", "保留实际产生调用的各轮请求、响应及任务终态。");
    }
    if (p?.classify === "tool_name" && (r.outcome === "not_called" || r.outcome?.startsWith("renamed:"))) return result(r.outcome === "not_called" ? "uncertain" : "difference", r.outcome === "not_called" ? "返回结果没有调用这项工具，无法核对名称。" : "返回调用中的工具名与本例声明的名称不同。", "无法依靠这次响应按原名分派工具。", "用一个受支持的名称作对照，并按实发名称检查回填。");
    const xs = calls(q, t), valid = xs.every(c => c.valid && (!expectsCustom || c.custom) && (e.allowed_tool_names === undefined || (Array.isArray(e.allowed_tool_names) && c.name && e.allowed_tool_names.includes(c.name))));
    if (xs.length && valid && xs.length >= (e.tool_calls_min ?? 0) && xs.length <= (e.tool_calls_max ?? Infinity)) return result("verified", `响应内有 ${xs.length} 个名称和参数可解析的${expectsCustom ? "自定义文本" : "工具"}调用。`, "客户端能读取这些调用；这不是工具实际执行的凭据。", "再回填工具结果，检查下一轮能否继续。");
    if (wire && e.tool_calls_max === 0 && !xs.length && str(text)) return result("verified", "模型给出了文本答复，没有发出工具调用，符合本例的禁用条件。", "此样例没有误触发工具。", "用真实客户端测试代表性输入。");
    return result("uncertain", `${code}；可读取 ${xs.length} 个工具调用，未证实本场景要求的调用形态。`, "模型可自行选工具；无调用时不能推断声明在传输中丢失。", "区分自动选择与强制调用，并检查模型支持的模式。");
  }
  if (e.usage_chunk) return usageAssessment(r, n);
  if (expectField.length && wire) {
    const ps = expectField.filter(k => safePath(k)); const values = ps.map(k => getPathAll(wire, k));
    const literalsMatch = ps.every((k, i) => {
      const pattern = e.body_matches?.[k];
      if (!pattern) return true;
      const names = /^\^\(?([a-zA-Z_]+(?:\|[a-zA-Z_]+)*)\)?\$$/.exec(pattern)?.[1].split("|");
      return names ? values[i].some(v => typeof v === "string" && names.includes(v)) : false;
    });
    if (ps.length === expectField.length && literalsMatch && values.every(v => v.length && v.some(x => x !== null && x !== ""))) return result("verified", `${code}。读到了本例检查的 ${safePath(ps[0])}（${show(values[0][0])}）${ps.length > 1 ? `等 ${ps.length} 个字段` : ""}。`, "可以使用本次实测返回的字段，不代表整项服务在所有配置下可用。", "在业务使用的版本和模型中检查同一字段。");
    if (ps.length && values.some(v => !v.length)) { const k = ps[values.findIndex(v => !v.length)]; return bodyCheck(s, n, t, k, e.body_matches?.[k]); }
  }
  if (auxiliary(p, r)) return accept("辅助端点返回成功状态；没有验证聊天生成功能。");
  if (e.cache_stable && Array.isArray(r.samples) && r.samples.length >= 2) {
    const warm = r.samples.map(x => Array.isArray(x?.ir) ? x.ir.at(-1) : undefined).filter((ir): ir is NonNullable<typeof ir> => !!ir && ir.ok);
    const hits = warm.filter(x => num(x.metrics?.cached) && x.metrics.cached > 0);
    const writesOnly = warm.filter(x => num(x.metrics?.cache_write) && x.metrics.cache_write > 0 && !(num(x.metrics?.cached) && x.metrics.cached > 0));
    const unstable = fs.some(f => f.severity === "S2" && (f.label === "USAGE_ARITH" || f.label === "SEMANTIC_DEGRADED"));
    if (writesOnly.length > 0 && hits.length === 0) {
      return result("difference", `后 ${warm.length} 次重复请求均出现缓存写入（cache_write > 0）但命中为 0。`, "说明网关可能在转发时注入/改写动态前缀或未做粘性路由，缓存未复用且可能产生重复写入费用。", "核对上游实收前缀是否逐字节一致，检查多账号/多渠道粘性路由。");
    }
    if (hits.length > 0 && hits.length < warm.length) {
      return result("difference", `后 ${warm.length} 次暖请求仅 ${hits.length} 次命中缓存，存在缓存抖动。`, "多渠道轮询缺少粘性路由会导致部分请求按全价计费。", "检查网关渠道粘性与前缀一致性。");
    }
    if (warm.length >= 2 && hits.length === warm.length && !unstable) {
      return result("verified", `连续 ${1 + warm.length} 次相同长前缀请求，后 ${warm.length} 次暖请求均命中缓存（${hits.map(x => x.metrics!.cached).join(" / ")} tokens）。`, "已证实 cache_control 断点被透传且前缀缓存有效命中。", "结合业务前缀长度与 TTL 核对账单。");
    }
    return result("uncertain", `连续 ${1 + warm.length} 次相同长前缀请求均返回 ${code}，但未观测到缓存命中（cached=0 或缺少缓存字段）。`, "不能证明缓存生效；可能是模型未达门槛、部署未开缓存，或网关剥离了 cache_control / 缓存计数。", "对比直连上游的 usage 缓存字段，确认 cache_control 是否透传。");
  }
  if (num(e.candidates) && wire) {
    const choices = q === "openai_chat" ? list(wire.choices) : q === "gemini_generate" ? list(wire.candidates) : [];
    const distinct = new Set(choices.map((c, i) => c.index ?? i)).size;
    const ok = choices.length === e.candidates && distinct === e.candidates && choices.every(c => q === "openai_chat" ? isObj(c.message) && str(c.finish_reason) : isObj(c.content) && str(c.finishReason));
    return result(ok ? "verified" : "difference", `请求希望得到 ${e.candidates} 个候选；原生响应返回 ${choices.length} 个，可区分 ${distinct} 个${ok ? "，均有内容和结束信号" : "，未满足本例的数量或完整性要求"}。`, "只能据此评价本次多候选生成。", "按候选索引逐项读取结果和终态。");
  }
  if (e.reasoning_present !== undefined) {
    const chars = t.ir?.reasoning_chars, tok = t.ir?.metrics?.reasoning, visible = t.ir?.reasoning_present;
    const got = visible === true && ((num(chars) && chars > 0) || (num(tok) && tok > 0));
    if (got && e.reasoning_present) return result("verified", `观察到可见推理内容${num(chars) ? `（${chars} 个字符）` : ""}。`, "能读取本次公开的推理输出；不代表强度或预算已生效。", paired);
    if (got || visible === false && e.reasoning_present) return result(got ? "difference" : "uncertain", got ? "本例要求关闭可见推理，但响应仍含有推理内容或计数。" : "本例期望看到推理输出，但响应没有可识别的推理内容。", "只反映可见输出，不足以判断内部推理是否开关或参数被网关删除。", paired);
    if (visible === false && !e.reasoning_present && str(text)) return result("verified", "本次返回了文本答复，没有观察到公开的推理内容。", "符合本例对可见输出的要求；不能据此证明关闭了全部内部推理。", paired);
  }
  if (!partial && str(text) && (e.text_matches?.length || e.text_not_matches?.length || e.text_max_chars !== undefined)) {
    const match = textCheck(text, e);
    return result(match === true ? "verified" : "uncertain", match === true ? `${code}。实收文本满足本场景的内容条件。` : match === false ? `${code}。实收文本没有满足本场景的内容条件。` : `${code}。本地无法安全复核这份报告的文本模式。`, "这是本次业务样例的实测结果，不能推断请求在转发中被改写。", "使用同一模型复测，必要时对照上游记录。", "依据本轮实际正文和场景约定，不展示用户内容。");
  }
  if (s.requirement === OBS || /^兼容端点推理扩展/.test(s.feature) || p?.compare || (s.feature !== "消息与文本答复" && !e.stream_valid && !e.text_matches?.length)) return accept();
  if (e.stream_valid && t.ir?.stream && num(t.ir.stream.events) && t.ir.stream.events > 0 && !t.ir.stream.violations?.length && (str(text) || calls(q, t).some(c => c.valid))) return result("verified", `收到 ${t.ir.stream.events} 个流事件，探针能合成可读的生成结果。`, "本次流可按记录的协议读取。时延和扩展字段另行检查。", "在完整业务流中验证取消、断流与重连。");
  if (!e.stream_valid && str(text) && !partial && s.feature === "消息与文本答复" && !fs.some(f => f.label === "SEMANTIC_DEGRADED" || f.label === "PARAM_IGNORED")) return result("verified", `${code}；收到可读的文本答复${wire ? `，位置为 ${TEXT_PATH[q]}` : "（旧记录只保留解析结果）"}。`, "这次文本生成可用；不能外推到工具、流式或其他模型。", "按业务所需的具体功能继续核对。");
  return accept();
}

function observation(f: Finding, p: Probe | undefined, r: ProbeRun, s: Subject, n: number, e: Expect): Assessment | undefined {
  const q = r.protocol, t = r.turns[n - 1], ir = t?.ir, b = bodyOf(t), sent = requestOf(r, n - 1), status = statusOf(t);
  const m = (typeof f.message === "string" ? f.message : "").replace(/^candidate\[\d+\]: /, "");
  const ev = isObj(f.evidence) ? f.evidence : {};
  const out = (name: string, state: Assessment["state"], req: string, exp: string, actual: string, impact: string, next: string, basis = recorded, link = API[q]) => row(subject(name, req, exp, link), n, state, actual, impact, next, basis);
  const cmp = f.evidence_tier === "baseline_diff" || /^(?:baseline (?:accepted|rejected|executed)|fields missing vs baseline:|extra fields vs baseline:)/.test(m);
  if (cmp) {
    const basis = "依据报告中针对同一探针的直连对照记录；不同模型、版本或权限仍会影响比较。";
    let actual: string;
    const path = safePath(/^type changed:\s*(\S+?):/.exec(m)?.[1]);
    if (/no (?:usable )?baseline|^baseline skipped/.test(m)) actual = "未取得这项测试可用的直连响应。";
    else if (/direct baseline also rejected/.test(m)) actual = `直连对照和当前端点都拒绝了此样例（当前为 ${http(status)}）。`;
    else if (/^baseline accepted/.test(m)) actual = `直连对照接受了本例，当前端点返回 ${http(status)}。`;
    else if (/^baseline rejected/.test(m)) actual = `直连对照拒绝了本例，当前端点接受了请求（${http(status)}）。`;
    else if (/^(fields missing|extra fields)/.test(m)) { const paths = Array.isArray(f.evidence) ? f.evidence.map(safePath).filter(Boolean).slice(0, 3) : []; actual = `比直连样本${f.label === "MISSING" ? "少了" : "多了"}响应字段${paths.length ? `：${paths.join("、")}` : "（字段名未安全保留）"}。可选字段也会随输出变化。`; }
    else if (path) actual = `与直连记录比较，${path} 的 JSON 类型不同。`;
    else if (/baseline executed/.test(m)) actual = "直连响应有服务端工具执行记录，当前响应没有相应记录。";
    else if (/finish|stop reason/.test(m)) actual = `两侧的结束信号不同；当前 ${FINISH_PATH[q]} 为 ${show(ir?.finish_raw)}。`;
    else if (/error status/.test(m)) actual = `两侧拒绝状态不同；当前为 ${http(status)}。`;
    else if (/error/.test(m)) actual = "直连和当前响应的错误字段或结构不同。";
    else if (/stream/.test(m)) actual = "直连和当前响应的流事件序列不同；不同的合法分块也可能造成差别。";
    else if (/tool call\(s\)|candidate|turn\(s\)/.test(m)) actual = `两次场景的轮数、候选数或调用数不同；当前共 ${r.turns.length} 轮。`;
    else if (/model/.test(m)) actual = "响应回显的模型标识不同；名称别名不能证明实际换了模型。";
    else actual = "同项直连记录与本端点的回包不同；记录不足以定位转发中的哪一步。";
    return out(s.feature + "的直连对照", f.label === "INCONCLUSIVE" ? "uncertain" : "difference", "实测对照，不是协议的静态要求", "同样输入、模型和条件下，比较两侧的受理结果或原生响应。", actual, "只说明这两次测量的关系；不能单凭差异确定由哪一层造成。", "保持模型和权限一致，再对照两侧请求与响应。", basis);
  }
  if ((f.label === "REJECT_FLIP" || f.label === "ACCEPT_FLIP") && !/\(\d+\/\d+ samples\)/.test(m)) return; // The core row already describes this turn's status.
  if (/\((\d{1,6})\/(\d{1,6}) samples\)$/.test(m)) { const [, count, all] = /\((\d{1,6})\/(\d{1,6}) samples\)$/.exec(m)!; return out(s.feature + "的重复测量", "uncertain", CASE, s.expected, `共 ${all} 次采样，其中 ${count} 次未达到同一条验收条件。单次保存的原始往返不一定就是失败采样。`, "不能用某一次的错误原因解释所有采样。", "分开保留每次失败请求，再检查复现条件。"); }
  if (/^hidden content suspected|^token count is not linear/.test(m)) {
    if (num(ir?.metrics?.input) && s.feature === "输入用量与探针阈值") return;
    const count = ev.input_tokens ?? ir?.metrics?.input, lim = ev.max ?? e.input_tokens_max, range = ev.range ?? e.input_tokens_range;
    return out("输入用量与探针阈值", "difference", "经验阈值，不是官方计费标准", num(lim) ? `本例把 ${lim} 个输入 token 作为核查阈值。` : Array.isArray(range) && range.length === 2 && range.every(num) ? `本例估算区间为 ${range[0]} 至 ${range[1]} 个输入 token。` : "用量应与同模型、同分词器的对照样例比较。", num(count) ? `响应报告 ${count} 个输入 token，落在探针预期之外。` : "报告指出用量偏离样例阈值，旧记录未保存可复核的数值。", "此数值不是实际账单，也不能证明注入了提示词。", "用同一模型对照分词计数、实际转发内容和账单。");
  }
  const journal = r.mock?.findLast(j => j?.turn === n);
  const isJournal = f.label === "REQUEST_REWRITE" || f.label === "RESPONSE_REWRITE" || f.label === "UPSTREAM_INVALID" || f.label === "SIGNATURE_FORGED" || /^(?:reasoning signature was not replayed upstream|upstream (?:returned HTTP|429 carried))/.test(m);
  if (isJournal && journal) {
    const side = f.label === "REQUEST_REWRITE" ? "转发请求" : f.label === "RESPONSE_REWRITE" ? "回传响应" : "上游校验";
    const field = /system prompt/.test(m) ? "系统指令" : /signature/.test(m) ? "推理签名" : /schema|structured output/.test(m) ? "结构约束" : /tool_choice|allowed tool/.test(m) ? "工具选择范围" : /tool|arguments/.test(m) ? "工具定义或调用" : /anthropic-beta/.test(m) ? "anthropic-beta" : /header|retry-after|anthropic-version/.test(m) ? "请求或响应头" : /reasoning|thinking/.test(m) ? "推理设置" : /max tokens/.test(m) ? "输出预算" : /model name/.test(m) ? "模型标识" : /web citation/.test(m) ? "引用及其来源" : /cache_control/.test(m) ? "缓存断点" : /stop sequence/.test(m) ? "停止串" : /temperature/.test(m) ? "temperature" : /stream_options/.test(m) ? "stream_options" : "字段";
    const state = f.label === "SIGNATURE_FORGED" && !["missing", "mismatch", "forged"].includes(journal.signature_check ?? "") ? "uncertain" : "difference";
    let actual = `${side}在${field}上出现差异。`;
    if (field === "系统指令") actual = /injected/.test(m) ? "对照客户端请求和模拟上游实收请求，后者多了系统指令。" : "对照客户端请求和模拟上游实收请求，系统指令内容不同。";
    else if (/^upstream emitted/.test(m)) actual = `模拟上游记录了 ${Array.isArray(journal.emitted) ? journal.emitted.length : 0} 个工具调用，客户端解析出 ${calls(q, t).length} 个。`;
    else if (field === "推理签名") actual = journal.signature_check === "missing" ? "模拟上游没有收到需要回填的签名。" : journal.signature_check === "forged" || journal.signature_check === "mismatch" ? "模拟上游实收的签名与该上游先前签发的内容不一致。" : "报告标出了签名差异，日志未保留对应的签名校验结果。";
    else if (f.label === "UPSTREAM_INVALID") actual = `模拟上游的实收请求触发结构检查，模拟上游返回 ${http(journal.status)}。`;
    else if (/^upstream returned HTTP/.test(m)) actual = `模拟上游返回 ${http(journal.status)}，客户端收到 ${http(status)}。`;
    else if (/^same-protocol passthrough changed (\d{1,9})/.test(m)) actual = `同协议对照发现 ${/^same-protocol passthrough changed (\d{1,9})/.exec(m)![1]} 处字段变化。`;
    else if (/re-serialized/.test(m)) actual = "两侧参数的 JSON 内容相同，序列化字节不同。";
    return out(`模拟上游：${field}`, state, "可控上游的两侧记录；限于这个测试环境", `在需要透传${field}时，应能将客户端与上游同轮记录对应起来。`, actual, "可以定位到这段受控链路；不能外推到未记录的生产上游。", "核对对应方向的协议转换规则；字节、名称与实际语义应分开处理。", "依据客户端往返和同轮模拟上游日志。");
  }
  if (r.twin && /stream(?:ed|ing)? (?:and|variant|text|but)|non-stream|when streamed|nonstream/i.test(m)) {
    const a = r.turns[0], b = r.twin, split = a.ir?.stream || (!b.ir?.stream && owns(requestOf(r, 0), "stream") && a.exchange?.request_body?.stream === true) ? [a, b] : [b, a];
    const [stream, sync] = split;
    const fact = /input token|billed/.test(m) ? `流式 input 为 ${show(stream.ir?.metrics?.input)}，非流式为 ${show(sync.ir?.metrics?.input)}` : /tool call/.test(m) ? `流式和非流式分别有 ${calls(q, stream).length}、${calls(q, sync).length} 个工具调用，调用内容未完全一致` : /finish/.test(m) ? `结束信号分别为 ${show(stream.ir?.finish_raw)} 和 ${show(sync.ir?.finish_raw)}` : /text/.test(m) ? `两次返回的文本不同（字符数 ${nativeText(q, stream)?.length ?? 0} 和 ${nativeText(q, sync)?.length ?? 0}）` : `流式为 ${http(statusOf(stream))}，非流式为 ${http(statusOf(sync))}，两份结果未通过同一项检查`;
    return out("流式与非流式对照", "difference", "同一输入的两次采样，只切换流式选项", "两种传输方式都应提供可用的结果；模型文本并不保证逐字相同。", `${fact}。`, "差异可能影响两种客户端路径；这不能单独证明丢包、篡改或额外收费。", "固定设置重复采样，区分输出随机性与稳定的结构差异。", "依据这一次保存的流式与非流式实测。");
  }
  if (q === "openai_chat" && /usage (?:chunk|arrived)|include_usage:/.test(m)) return usageAssessment(r, n);
  if (f.label === "STREAM_BUFFERED") {
    const timing = ir?.stream?.timing ?? (isObj(ev.target) ? ev.target : ev);
    return out("流式内容到达时间", timing && num(timing.content_chunks) ? "difference" : "uncertain", "体验指标，协议未保证固定分片间隔", "交互客户端希望内容随生成陆续到达，而不是集中在末尾。", num(timing?.content_chunks) && num(timing.span_ms) && num(timing.total_ms) ? `${timing.content_chunks} 个内容片段集中在 ${Math.round(timing.span_ms)} 毫秒内到达；总耗时 ${Math.round(timing.total_ms)} 毫秒。` : "报告记录了到达时间过于集中，但旧记录缺少完整的分片计时。", "用户可能要等较久才看到文字；不能由此断言网关伪造流式。", "重复测量，并分别记录上游、代理与客户端的首片时间。", "依据客户端实收事件的时间戳。");
  }
  if (f.label === "STREAM_GRAMMAR" || /mid-stream|stream.error/.test(m)) {
    const issue = /\[DONE\]/.test(m) ? q === "openai_chat" ? "未按预期收到 [DONE] 结束标记" : "观察到本协议不以其作为终态的 [DONE] 标记" : /reasoning delta arrived after/.test(m) ? "正文后仍出现了推理增量；这是扩展输出的顺序观察" : /no finish|missing.*terminal/.test(m) ? `没有读到预期结束信号（${FINISH_PATH[q]}）` : /index|sequence_number/.test(m) ? "流式片段的索引或序号缺失、重复或顺序异常" : /tool_call|arguments/.test(m) ? "工具调用的流式增量未能按预期拼成完整调用" : /non-JSON/.test(m) ? "收到无法解析为 JSON 的数据片段" : /expected a streamed response/.test(m) ? "请求期待事件流，实际未识别到 SSE 响应" : /error/.test(m) ? "中途错误的传递或终止方式未达到本例要求" : "记录中的开始、增量或结束事件没有按预期配对";
    return out("流式事件与终止", ir?.stream || t?.exchange?.json ? "difference" : "uncertain", /reasoning delta/.test(m) ? "扩展的可见顺序，不是通用协议要求" : CASE, "应能区分内容增量、错误与终止，正确拼接本轮的输出。", `${issue}。${num(ir?.stream?.events) ? `本轮共 ${ir.stream.events} 个事件。` : ""}`, "依赖特定顺序的流式客户端可能无法完整解析。", "核对该协议原始事件及其终止方式，不从最终文本反推分片。");
  }
  if (f.label === "USAGE_ARITH" || /cached.token|prompt.cache|cache (?:hit|stability)|cached tokens/.test(m)) {
    const met = ir?.metrics, u = b?.usage ?? b?.usageMetadata ?? ir?.usage;
    const cache = /cache/i.test(m), tok = cache ? met?.cached : met?.input;
    const samples = [met, ...(Array.isArray(r.samples) ? r.samples.map(x => Array.isArray(x?.ir) ? x.ir.at(-1)?.metrics : undefined) : [])].map(x => cache ? x?.cached : x?.input).filter(num);
    const detail = /total_tokens/.test(m) && num(u?.total_tokens) ? `响应 total_tokens=${u.total_tokens}，输入=${show(met?.input)}，输出=${show(met?.output)}。` : /reasoning_tokens=0/.test(m) ? `响应报告 reasoning_tokens=0；另有 ${num(ir?.reasoning_chars) ? ir.reasoning_chars : 0} 个可见推理字符。` : samples.length > 1 ? `${samples.length} 次有计数的响应中，${cache ? "缓存" : "输入"} token 从 ${Math.min(...samples)} 到 ${Math.max(...samples)}。` : cache ? `本轮缓存 token：${show(tok)}${num(e.cached_min) ? `；本例希望至少 ${e.cached_min}` : ""}。` : `响应的输入、输出 token 分别为 ${show(met?.input)}、${show(met?.output)}；报告记录了计数间的不一致。`;
    return out(cache ? "缓存命中与用量" : "token 用量核算", /no .*field|cache not hit|no prompt-cache hit|only \d+ successful/.test(m) || !u && !samples.length ? "uncertain" : "difference", cache ? "缓存命中有前提；用量不能代替账单" : "字段有明确含义，实扣金额需要账单验证", cache ? "满足缓存条件的重复前缀可能产生 cached token；区分未返回字段与明确为零。" : "应按协议核对总量、输入、输出及各分项的关系。", detail, "这份用量不直接证明多收费、删历史或改写请求。", "用同一模型重复测量，并将上游用量明细和实际账单对齐。");
  }
  if (s.feature === "联网搜索与来源引用" && /citation|server-side tool|web source|search failed|grounding|url_citation/.test(m) && t) return searchResult(q, t, isObj(sent) ? sent : {}, s, n);
  if (/server-side tool was not executed/.test(m) && e.server_tool && ["托管代码执行", "网页抓取", "网址检索", "Agent Skills", "图像输入或输出"].includes(s.feature)) return;
  if (/^response body (?:has no )?"/.test(m) && t) {
    if (s.feature === "后台生成" && b?.status === "completed") return;
    const path = /^response body (?:has no )?"([^"]{1,150})"/.exec(m)?.[1];
    if (path) return bodyCheck(s, n, t, path, e.body_matches?.[path]);
  }
  if (/^response model/.test(m)) return out("模型标识回显", "difference", "模型别名观察，不是模型身份的证明", "请求模型与响应 model 或 modelVersion 可逐项对照。", "本次响应的模型标识与请求不同（不展示私有标识）。", "可能是部署别名，不能认定换了底层模型。", "核对该端点公开的别名映射和实际路由日志。");
  if (/^tool_call\[\d+\] (?:arguments|has no)/.test(m)) return out("工具调用的名称、标识与参数", "difference", NATIVE, TOOL_CALL[q] + "。", /has no id/.test(m) ? "实际返回的调用缺少可回填的标识。" : /has no name/.test(m) ? "实际调用没有工具名。" : `本轮有 ${calls(q, t).filter(c => !c.valid).length} 个调用的标识、名称或参数未能按原生类型解析。`, "客户端可能无法分派调用或回填对应结果。", "检查调用的原生字段和 JSON 类型，并区分普通函数与自定义文本工具。", recorded, TOOL_DOC[q]);
  if (/^(?:\d+ tool call\(s\), expected|call to disallowed tool|tool ".+?" was never called)/.test(m)) {
    const actual = calls(q, t).length;
    return out(s.feature, "difference", CASE, /disallowed/.test(m) ? "发出的调用应落在指定工具集合内。" : num(e.tool_calls_min) ? `本轮希望至少 ${e.tool_calls_min} 个调用。` : num(e.tool_calls_max) ? `本轮最多允许 ${e.tool_calls_max} 个调用。` : "完成场景需要选中指定工具。", /disallowed/.test(m) ? "响应内出现了不在允许集合的工具调用。" : /never called/.test(m) ? "场景没有调用预定工具。" : `本轮实际有 ${actual} 个工具调用。`, "应用不能依赖本次选择或数量；未使用工具不等于服务端不支持工具。", "核对工具声明、选择模式和实际返回的调用。", recorded, TOOL_DOC[q]);
  }
  if (/^(?:final text|response text)/.test(m)) {
    const len = nativeText(q, t)?.length;
    return out(s.feature, "difference", CASE, /^response text is not valid JSON/.test(m) ? "返回正文应能解析为 JSON。" : num(e.text_max_chars) ? `本例限制最终文本不超过 ${e.text_max_chars} 个字符。` : "最终答复需符合场景的内容验收条件。", `本轮正文${num(len) ? `有 ${len} 个字符` : "未保留"}，没有满足样例要求${/not valid JSON/.test(m) ? "的 JSON 语法" : ""}。`, "本例的业务结果未达预期；生成偏差本身不能证明请求被改写。", "比较相同模型的多次结果，必要时对照上游实收内容。");
  }
  if (/^higher setting|^lower setting|too few samples|compare skipped/.test(m)) {
    const ratio = /\(ratio (\d{1,7}(?:\.\d{1,3})?), (\d{1,6}) samples each\)/.exec(m);
    return out(s.feature + "的设置对照", "uncertain", "跨样例统计，不是强度开关的硬性保证", "比较两个设置下的可见推理量或 token，用多次独立样本判断差距。", ratio ? `每档 ${Number(ratio[2])} 个样本，测得均值比为 ${Number(ratio[1])}${num(p?.compare?.min_ratio) ? `；本例阈值为 ${p.compare.min_ratio}` : ""}。` : "没有可用的对照样本、测量字段或足够的数据。", "没有测出预期差距不等于已经证明参数被忽略。", "增加采样量、固定输入，核对厂商是否公开该指标。", "依据探针设定的跨样例对照，无上游转发证明。");
  }
  if (/^no finish|^finish "|finish_reason=error/.test(m)) return out("回答的结束原因", ir ? "difference" : "uncertain", CASE, `根据 ${FINISH_PATH[q]} 区分正常完成、截断、拒答和工具调用。`, `实际结束信号为 ${show(ir?.finish_raw)}。`, "客户端可能需要继续取结果或处理截断和拒答。", "按该协议原生终态决定是否继续，不只检查 HTTP 状态。");
  if (/^expected \d+ candidates/.test(m)) return out("候选答案数量", "difference", MODEL, `探针要求 ${num(e.candidates) ? e.candidates : "指定数量的"} 个候选答案。`, Array.isArray(ir?.candidates) ? `记录可解析的候选数为 ${ir.candidates.length}。` : "没有保存可按数组核对的候选列表。", "依赖多个候选的调用方未得到预期数量。", "核对模型的多候选支持及不同 index 的响应。");
  if (/^agent did not finish|^\d+ turn\(s\), expected/.test(m)) return out(s.feature, "difference", CASE, "模拟工具循环应在设定轮数内达到任务终态。", `本次记录 ${r.turns.length} 轮。${r.notes?.includes("agent_incomplete") ? "达到轮数上限时仍未完成。" : "未达到场景的轮数条件。"}`, "只说明这个模拟场景未通过，不是真实 Agent 启动失败。", "检查停止条件、工具选择和结果回填。");
  if (/^HTTP status|^validation error returned as HTTP|^error message does not match/.test(m)) return out("拒绝状态与错误类别", "difference", CASE, "用场景预期的状态和机器可读错误判断是否重试或调整输入。", `客户端收到 ${http(status)}；错误类别、状态或措辞与场景预期不同。`, "验收差异不自动等于输入格式有错。", "优先检查原生错误结构和状态，避免依赖自由文本措辞。");
  if (/reasoning content|no reasoning content/.test(m) && e.reasoning_present !== undefined) return; // Visible reasoning is handled in the capability row.
  if (/^outcome .*reference behaviour/.test(m)) return out(s.feature + "的文献参考", "uncertain", "研究笔记中的观察，不是直连基线或协议硬要求", "按同一模型和版本做实测；文档和笔记不能代替真实对照。", "本次样例结果与探针记录的参考行为不同。", "不能把与参考不同写成服务不兼容。", paired, "来自探针的参考说明；没有该项直连比较。");
  if (f.label === "INCONCLUSIVE") return out(s.feature, "uncertain", s.requirement, s.expected, /^mutation|^final-turn/.test(m) ? "首轮没有产生所需的签名或工具调用，后续校验未能完成。" : /^no upstream request/.test(m) ? "未取得该轮模拟上游的实收请求。" : `${http(status)}；记录没有提供足以判断此项的前提或对照。`, "不能据此判断该功能支持或不支持。", "补齐对应的正常输入、原生响应或直连对照，再检查这一项。");
  // Older report versions can contain labels without structured evidence. Keep the question; don't invent the answer.
  const aspect: Record<Finding["label"], string> = { MISSING: "期望字段", EXTRA: "额外字段", TYPE_CHANGED: "字段类型", ENUM_REMAPPED: "取值", ORDER_CHANGED: "返回顺序", ID_SHAPE: "标识", ACCEPT_FLIP: "异常输入受理", REJECT_FLIP: "受理结果", SEMANTIC_DEGRADED: "业务结果", PARAM_IGNORED: "参数效果", STREAM_GRAMMAR: "流事件", STREAM_BUFFERED: "流式时延", USAGE_ARITH: "用量", REQUEST_REWRITE: "转发请求", RESPONSE_REWRITE: "回传内容", UPSTREAM_INVALID: "上游校验", SIGNATURE_FORGED: "签名回填", LIMIT_DIFF: "边界", INCONCLUSIVE: "适用条件" };
  return out(`${s.feature}：${aspect[f.label] ?? "验收条件"}`, "uncertain", s.requirement, s.expected, `本轮${http(status)}。记录提示${aspect[f.label] ?? "验收条件"}有差异，但未提供足以复核的字段、取值或两侧记录。`, `不能把这一条旧记录认作${s.feature}整体失败或网关改写的证明。`, "保留这轮实发请求、响应和必要的对照，再核对此项。");
}

function withIssue(a: Assessment, label: Finding["label"], severity: Finding["severity"], tier: NonNullable<Finding["evidence_tier"]> = "deterministic"): Assessment {
  return { ...a, issue: { label, severity, tier } };
}

function nativeRows(p: Probe | undefined, r: ProbeRun, t: Turn, n: number, findings: readonly Finding[]): Assessment[] {
  const q = r.protocol, b = bodyOf(t), status = statusOf(t), ex = t.exchange;
  if (!num(status)) return [];
  if (status >= 400) {
    const missing = recordedErrorIssues(p, r, n, b);
    if (!missing.length) return [];
    const source = q === "anthropic_messages" ? CLAUDE + "api/errors" : q === "gemini_generate" ? "https://ai.google.dev/api/common#Status" : "https://github.com/openai/openai-openapi";
    const expected = q === "anthropic_messages" ? 'Messages 的 API 错误有顶层 type="error" 和嵌套的 error.type、error.message。' : q === "gemini_generate" ? "Google 的 JSON 错误用 error 对象提供 code、message 和状态类别。" : "绑定 ErrorResponse 的 HTTP 错误包含 error 对象。type 和 message 是字符串，code 和 param 可为 null，但规范列出的键不能省略。";
    const a = row(subject("错误响应结构", "只在本路由、本状态适用原生错误信封时检查", expected, source), n, "difference", `${http(status)}。${missing.join("。") }。`, "只影响按原生错误字段分支的客户端。这不是请求被拒的原因，也不改变负例主结论。", "保留对应错误状态与原生字段，用 SDK 测试错误处理分支。", "核对本轮 HTTP 状态、响应体与对应原生错误定义。");
    return [withIssue(a, "TYPE_CHANGED", "S3")];
  }
  if (failed(t)) return [];
  const candidates = b ? alternatives(q, b) : list(t.ir?.candidates), rows: Assessment[] = [];
  if ((q === "openai_chat" || q === "gemini_generate") && candidates.length) {
    for (const [position, c] of candidates.entries()) {
      if (b ? c.finish_reason === "length" || c.finishReason === "MAX_TOKENS" : c.finish === "length") continue;
      const index = Number.isSafeInteger(c.index) ? c.index : position;
      appendCallRows(q, n, findings, b, ex?.request_body, candidateCalls(q, b, c, c.tool_calls), rows, candidates.length > 1 ? `候选索引 ${index}。` : "");
    }
  } else if (t.ir?.finish !== "length") appendCallRows(q, n, findings, b, ex?.request_body, calls(q, t), rows, "");
  return rows;
}

function appendCallRows(q: Protocol, n: number, findings: readonly Finding[], b: Obj | undefined, sent: unknown, xs: Call[], rows: Assessment[], location: string) {
  const ids = xs.map(c => c.id).filter(str);
  const out = (name: string, expected: string, actual: string, label: Finding["label"]) => rows.push(withIssue(row(subject(name, NATIVE, expected, TOOL_DOC[q]), n, "difference", location + actual, "客户端可能无法分派调用或把结果关联到正确的调用。", "核对该候选的原生工具调用，再用实收标识回填。"), label, "S2"));
  if (q !== "gemini_generate" && xs.length > ids.length) out("工具调用标识", "每个工具调用要有可用于回填的字符串标识。", `${xs.length} 个调用中有 ${xs.length - ids.length} 个缺少可用标识。`, "MISSING");
  if (new Set(ids).size < ids.length) out("工具调用标识的配对", "同轮未完成的调用要能分别对应结果。", "同一轮有两个或更多调用使用了相同标识，无法唯一关联结果。", "ID_SHAPE");
  if (q === "anthropic_messages" && ids.some(id => !/^[a-zA-Z0-9_-]+$/.test(id))) out("工具调用标识的字符", "Messages 的 ToolUseBlock.id 必须匹配 ^[a-zA-Z0-9_-]+$。这里没有前缀或固定长度要求。", "本轮 tool_use.id 含有原生字段不允许的字符。", "ID_SHAPE");
  if (xs.some(c => !str(c.name))) out("工具调用名称", "原生调用要给出客户端可分派的工具名。", "本轮至少一个调用没有非空的 name 字符串。", "MISSING");
  if (xs.some(c => !c.wireTypeOk)) out("工具调用的参数类型", TOOL_CALL[q] + "。自定义文本工具使用字符串 input。", "响应中的工具参数不是该调用类型规定的 JSON 类型。", "TYPE_CHANGED");
  if (isObj(sent)) {
    const names = declaredNames(q, sent), choice = sent.tool_choice, gc = (sent.toolConfig ?? sent.tool_config)?.functionCallingConfig ?? sent.tool_config?.function_calling_config;
    const mode = typeof choice === "string" ? choice : choice?.type ?? gc?.mode;
    const allowed = choice?.allowed_tools ?? choice;
    const named = mode === "function" || mode === "custom" || mode === "tool" ? choice?.function?.name ?? choice?.custom?.name ?? choice?.name : undefined;
    const only = str(named) ? [named] : mode === "allowed_tools" ? list(allowed?.tools).map(t => t.function?.name ?? t.name).filter(str) : gc?.allowedFunctionNames ?? gc?.allowed_function_names;
    if (xs.length && (mode === "none" || mode === "NONE")) out("禁用工具仍返回调用", "实发 tool_choice=none 或 Gemini 的 NONE 时不能发出函数调用。", `本轮仍返回 ${xs.length} 个调用。`, "SEMANTIC_DEGRADED");
    else if (xs.length && (sent.parallel_tool_calls === false || choice?.disable_parallel_tool_use === true) && xs.length > 1) out("禁用并行仍返回多个调用", "关闭并行后，每轮最多返回一个调用。", `本轮实际返回 ${xs.length} 个调用。`, "SEMANTIC_DEGRADED");
    if (names.length === 1 && list(sent.tools).length === 1 && xs.some(c => str(c.name) && c.name !== names[0]) || Array.isArray(only) && only.length && xs.some(c => str(c.name) && !only.includes(c.name))) out("调用名与实发工具不匹配", "调用名应属于实发声明及 tool_choice 允许的范围。", "本轮返回了不在实发工具或指定允许集合中的名称。", "SEMANTIC_DEGRADED");
  }
  const prefix = q === "anthropic_messages" ? "toolu_" : "call_", prefixCount = ids.filter(id => !id.startsWith(prefix)).length;
  const legacyLength = findings.some(f => f.label === "ID_SHAPE" && (f.turn ?? 1) === n && /length|convention/.test(f.message));
  const itemCount = q === "openai_responses" ? list(b?.output).filter(x => x.type === "function_call" && str(x.id) && !x.id.startsWith("fc_")).length : 0;
  if (q !== "gemini_generate" && (prefixCount || itemCount || legacyLength && ids.length)) rows.push(row(subject("工具调用标识的命名", "命名惯例，不是协议要求", `示例中常见 ${prefix}${q === "openai_responses" ? " 或项目标识 fc_" : ""} 前缀。回填依据实收 ID，不解析其外观。`, TOOL_DOC[q]), n, "accepted", [prefixCount ? `本轮有 ${prefixCount} 个调用标识不以 ${prefix} 开头。` : "", itemCount ? `${itemCount} 个项目标识没有 fc_ 前缀。` : "", legacyLength ? "旧记录提示标识较长，但该接口没有所称的统一 40 或 64 字符上限。" : ""].join(""), "命名不同不妨碍按原值回填，不影响兼容性结论。", "把标识当作不透明字符串，不按前缀或长度截断。"));
}

const verdictLabel = { pass: "验证通过", difference: "已证实差异", expected: "拒绝符合预期", optional: "可选能力未证实", observation: "仅作观察", setup: "样例需修正", unverified: "证据不足", access: "接入未成功", skipped: "未执行" } as const;
export interface ProbeReview {
  verdict: keyof typeof verdictLabel;
  policy: string;
  label: string;
  summary: Assessment;
  observations: Assessment[];
}

function autoResampleRecovered(probe: Probe | undefined, run: ProbeRun, e: Expect): { total: number; ok: number } | undefined {
  if (!run.notes?.includes("auto_resampled_on_behavioral_miss") || !Array.isArray(run.samples) || !run.samples.length) return;
  if (negative(probe, e) || e.schema_valid || e.json_text) return;
  if (run.turns.some(t => (t.ir.stream?.violations?.length ?? 0) > 0 || t.ir.tool_calls.some(tc => !tc.arguments_valid))) return;
  const ok = run.samples.filter(s => {
    if (!Array.isArray(s?.ir) || !s.ir.length || s.ir.some(ir => !ir?.ok) || s.incomplete) return false;
    if (s.ir.some(ir => (ir.stream?.violations?.length ?? 0) > 0 || ir.tool_calls.some(tc => !tc.arguments_valid))) return false;
    const last = s.ir.at(-1)!;
    if (e.tool_calls_min !== undefined && last.tool_calls.length < e.tool_calls_min) return false;
    if (probe?.expect_first?.tool_calls_min !== undefined && (s.ir[0]?.tool_calls.length ?? 0) < probe.expect_first.tool_calls_min) return false;
    if (e.called_tools?.length && e.called_tools.some(n => !s.called.includes(n))) return false;
    if (e.text_matches?.length && e.text_matches.some(re => !new RegExp(re, "i").test(last.text ?? ""))) return false;
    return true;
  }).length;
  // Majority recovery across total 3 attempts (initial miss + >=2 passing resamples).
  return ok >= Math.min(2, run.samples.length) ? { total: run.samples.length, ok } : undefined;
}

export function assessProbe(probe: Probe | undefined, run: ProbeRun, findings: readonly Finding[]): Assessment[] {
  const turns = Array.isArray(run.turns) ? run.turns : [], e: Expect = { ...probe?.expect, ...probe?.expect_by_protocol?.[run.protocol] };
  // Prefer the first actual failure over an unrelated final success. A second-turn validation must inspect that turn's request.
  const bad = turns.findIndex(failed), i = bad < 0 ? Math.max(0, turns.length - 1) : bad;
  const b = requestOf(run, i), body = isObj(b) ? b : {};
  const member = run.batch && !run.batch.bisected ? /_m(\d+)$/.exec(run.run_id)?.[1] : undefined;
  const rule = inputRule(probe, run.protocol, body, turns[i]?.exchange?.request_headers, member === undefined ? undefined : Number(member)), s = describe(probe, run, body, e);
  if (rule) { s.requirement = rule.detail; s.source = rule.source; if (rule.scope !== "supported") s.expected = rule.detail; }
  if (!run.skipped && !turns.length && !run.limit) {
    const legacy = (run as ProbeRun & { status?: unknown }).status;
    if (num(legacy) || findings.length) return [row(s, 1, "uncertain", num(legacy) ? `旧记录仅保留 ${http(legacy)}，没有本轮原生往返。` : "仅保留了发现摘要，没有可复核的请求和原生响应。", "不能从摘要判断该功能是否生效或归因给请求配置。", "重新采集同项请求、响应及适用的场景条件。", "旧报告摘要。")];
  }
  if (run.skipped || (!turns.length && !run.limit)) return [row(s, 1, "untested", run.skipped ? "此场景被跳过，没有发送可用于判断的请求。" : "没有保存此场景的 HTTP 往返。", "未测试不是不支持。", "确认此端点、模型与测试前提后，再运行所需场景。", "无可用往返。")];
  if (probe?.limit || run.limit) {
    const a = measuredLimit(s, run, findings);
    const paired = findings.some(f => f.label === "LIMIT_DIFF" && isObj(f.evidence) && isObj(f.evidence.baseline) && isObj(f.evidence.target) && !f.evidence.baseline.ignored && !f.evidence.target.ignored && f.evidence.baseline.bounded !== "inconclusive" && f.evidence.target.bounded !== "inconclusive");
    return [paired && a.state === "difference" ? withIssue(a, "LIMIT_DIFF", "S3", "baseline_diff") : a];
  }
  let primary = core(s, probe, run, findings, e, i, rule);
  const resampled = primary.state === "difference" || primary.state === "uncertain" ? autoResampleRecovered(probe, run, e) : undefined;
  if (resampled) {
    primary = { ...primary, state: "uncertain", actual: `首次请求在 HTTP 2xx 下未满足行为期望，但自动补采的 ${resampled.total} 次复核中有 ${resampled.ok} 次通过，表现存在随机波动。`, impact: "单次模型输出波动不足以证明网关剥离或破坏了协议字段。", next: "增加固定输入采样或开启直连基线对照，区分模型概率随机性与稳定故障。" };
  }
  if (primary.state === "difference") {
    const t = turns[i], explicitBadInput = negative(probe, e) && !failed(t) && (rule?.scope === "outside" || probe?.auth === "invalid" || !auxiliary(probe, run) && !!fixtureError(run.protocol, b));
    if (explicitBadInput) primary = withIssue(primary, "ACCEPT_FLIP", probe?.severity ?? "S2");
    else if (rule?.scope === "supported" && isObj(requestedSchema(run.protocol, body)) && (probe?.classify === "schema" || e.schema_valid || e.schema_key_order) || e.json_text && (body.response_format?.type === "json_object" || body.text?.format?.type === "json_object")) primary = withIssue(primary, "SEMANTIC_DEGRADED", "S2");
    else if (e.cache_stable && primary.feature.includes("缓存")) primary = withIssue(primary, "SEMANTIC_DEGRADED", "S2", "behavioral");
    else if (primary.feature === "流末尾的 token 用量" || primary.feature === "逐 token 概率" && body.logprobs === true) primary = withIssue(primary, "MISSING", "S3");
  }
  const rows = [primary];
  if (!auxiliary(probe, run)) for (const [j, t] of turns.entries()) rows.push(...nativeRows(probe, run, t, j + 1, findings));
  for (const f of findings) {
    const n = Number.isSafeInteger(f.turn) && f.turn! > 0 ? f.turn! : i + 1;
    const test = { ...(n === 1 ? probe?.expect_first : {}), ...probe?.expect_each, ...(n === turns.length ? e : {}) };
    if (n > turns.length) { if (!rows.some(a => a.turn === n)) rows.push(row(s, n, "uncertain", "报告提及这一轮，但没有保存它的请求或响应。", "不能借用其他轮次的数据判断本轮。", "保留对应轮次的完整记录。")); continue; }
    if (f.label === "ID_SHAPE" || /error envelope|error\.message is missing|error response fields|^tool_call\[\d+\] (?:arguments is|has no)/i.test(f.message)) continue;
    const a = observation(f, probe, run, s, n, test);
    if (!a || rows.some(x => x.feature === a.feature && x.state === a.state && x.turn === a.turn && x.actual === a.actual)) continue;
    const t = turns[n - 1], ev = isObj(f.evidence) ? f.evidence : {};
    const okStatus = (v: unknown) => num(v) && v >= 200 && v < 300, inputStatus = (v: unknown) => v === 400 || v === 413 || v === 422;
    const platform = isPlatformProbe(probe, run.probe_id);
    const paired = primary.state !== "setup" && primary.state !== "expected" && rule?.scope !== "outside" && f.evidence_tier === "baseline_diff" && ev.same_input === true && ev.same_model === true && ev.target_status === statusOf(t) && ((!platform && (f.label === "REJECT_FLIP" && okStatus(ev.baseline_status) && inputStatus(ev.target_status) || f.label === "ACCEPT_FLIP" && inputStatus(ev.baseline_status) && okStatus(ev.target_status))) || f.label === "TYPE_CHANGED" && okStatus(ev.baseline_status) && okStatus(ev.target_status));
    const journal = a.basis === "依据客户端往返和同轮模拟上游日志。" && !/re-serialized/.test(f.message);
    const stream = f.label === "STREAM_GRAMMAR" && !!t?.ir?.stream?.violations?.includes(f.message) && !/usage chunks|reasoning delta arrived after/i.test(f.message);
    let arithmetic = false;
    if (f.label === "USAGE_ARITH" && /^(?:negative usage values|total_tokens \d+ ≠|cached_tokens > prompt_tokens|cached_tokens > input_tokens|reasoning_tokens > completion_tokens|cache_creation_input_tokens differs)/.test(f.message)) {
      const wire = bodyOf(t);
      usageChecks(run.protocol, wire ? wire.usage ?? wire.usageMetadata : t.ir?.usage, n, (_label, _sev, message) => { if (message === f.message) arithmetic = true; });
    }
    const usage = a.feature === "流末尾的 token 用量";
    const twin = !!run.twin && t?.ir?.ok !== run.twin.ir.ok && /^the (?:non-)?streaming variant/.test(f.message);
    if (a.state === "difference" && (paired || journal || stream || usage || arithmetic || twin)) {
      const result = withIssue(a, f.label, f.severity, paired ? "baseline_diff" : twin ? "behavioral" : "deterministic");
      if (twin && t.ir.ok && !run.twin!.ir.ok) result.issue!.twin = true;
      rows.push(result);
    } else rows.push(a);
  }
  return rows;
}

export function effectiveFindings(probe: Probe | undefined, run: ProbeRun, findings: readonly Finding[], assessments = assessProbe(probe, run, findings)): Finding[] {
  return assessments.flatMap(a => a.issue ? [{ probe_id: run.probe_id, target: run.target, protocol: run.protocol, turn: a.turn, severity: a.issue.severity, label: a.issue.label, evidence_tier: a.issue.tier, message: `${a.feature}。${a.actual}`, evidence: { expected: a.expected, actual: a.actual, basis: a.basis, impact: a.impact, next: a.next, source: a.source, ...(a.issue.twin ? { twin: true } : {}) } }] : []);
}

export function reviewProbe(probe: Probe | undefined, run: ProbeRun, findings: readonly Finding[], assessments = assessProbe(probe, run, findings)): ProbeReview {
  const [primary] = assessments, i = primary.turn - 1, sent = requestOf(run, i), b = isObj(sent) ? sent : {}, e = { ...probe?.expect, ...probe?.expect_by_protocol?.[run.protocol] };
  const index = run.batch && !run.batch.bisected ? /_m(\d+)$/.exec(run.run_id)?.[1] : undefined;
  const rule = inputRule(probe, run.protocol, b, run.turns?.[i]?.exchange?.request_headers, index === undefined ? undefined : Number(index)), kind = policyKind(probe, run, b, e, rule), status = statusOf(run.turns?.[i]);
  const issue = assessments.find(a => a.issue && a.feature !== "错误响应结构");
  let verdict: ProbeReview["verdict"], summary = primary;
  if (run.skipped) verdict = "skipped";
  else if (primary.state === "expected") verdict = "expected";
  else if (primary.state === "setup") verdict = "setup";
  else if (status === 404 || status === 405 || status === 401 || status === 403 || status === 0) verdict = isPlatformProbe(probe, run.probe_id) && status === 404 && !issue ? "optional" : "access";
  else if (issue) { verdict = "difference"; summary = issue; }
  else if (status === undefined && !run.limit || primary.state === "untested" || status === 429 || status === 408 || status !== undefined && status >= 500) verdict = "unverified";
  else if (kind === "sample" || kind === "fingerprint" || kind === "dialect" || kind === "outside" || kind === "undocumented" || kind === "observe" || kind === "limit" && primary.state !== "uncertain") verdict = "observation";
  else if (primary.state === "verified") verdict = "pass";
  else if ((kind === "conditional" || kind === "platform") && (primary.state === "rejected" || primary.state === "accepted" || (kind === "platform" && primary.state === "uncertain"))) verdict = "optional";
  else if (kind === "resource" && primary.state === "accepted") verdict = "observation";
  else if (kind === "resource" && isPlatformProbe(probe, run.probe_id) && (primary.state === "rejected" || primary.state === "uncertain")) verdict = "optional";
  else verdict = "unverified";
  if (verdict === "pass" && Array.isArray(run.samples) && run.samples.length) {
    const failedSamples = run.samples.filter(s => !Array.isArray(s?.ir) || !s.ir.length || s.ir.some(ir => !ir?.ok) || s.incomplete).length, total = 1 + run.samples.length;
    if ((total - failedSamples) / total < (probe?.expect_rate ?? 1)) {
      verdict = "unverified";
      summary = { ...primary, state: "uncertain", actual: `保留原始往返的样本通过了本项检查，但另外 ${failedSamples} 个样本未完成。共采样 ${total} 次。`, impact: "这些记录未能稳定复现本次成功，不能合并算作通过。", next: "分别保存失败采样的原生请求与响应，再区分连接、负载与模型行为。" };
    }
  }
  if (summary.state === "difference" && !summary.issue) summary = { ...summary, state: "uncertain" };
  return { verdict, label: verdictLabel[verdict], policy: rule?.detail ?? POLICY[kind], summary, observations: assessments.filter(a => a !== (issue && verdict === "difference" ? issue : primary)).map(a => a.state === "difference" && !a.issue ? { ...a, state: "uncertain" } : a) };
}
