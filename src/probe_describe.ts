import { mapProtocols } from "./protocol_registry.ts";
import type { Expect, Obj, Probe, ProbeRun, Protocol } from "./types.ts";
import { isObj } from "./util.ts";
import { auxiliary, chatDialect, errorFingerprint, negative, POLICY } from "./probe_policy.ts";
import { list, num, owns, str } from "./probe_extract.ts";

export interface Subject {
  feature: string;
  requirement: string;
  expected: string;
  source?: string;
}

export const OAI = "https://developers.openai.com/api/docs/guides/";
export const CLAUDE = "https://platform.claude.com/docs/en/";
export const GEM = "https://aistudio.google.com/docs/";
export const API: Record<Protocol, string> = mapProtocols((_, m) => m.docUrl);
export const TOOL_DOC: Record<Protocol, string> = mapProtocols((_, m) => m.toolDocUrl);
export const TOOL_CALL: Record<Protocol, string> = mapProtocols((_, m) => m.toolCallSpec);
export const FINISH_PATH: Record<Protocol, string> = mapProtocols((_, m) => m.finishPath);
export const TEXT_PATH: Record<Protocol, string> = mapProtocols((_, m) => m.textPath);
export const SEARCH_PATH: Record<Protocol, string> = mapProtocols((_, m) => m.searchPath);
export const NATIVE = "原生协议结构";
export const MODEL = "功能有条件：取决于模型、API 版本或部署提供的工具";
export const CASE = "本场景的验收条件，不是所有模型每次都必须做到";
export const OBS = "只观察这个请求是否被接受，不要求所有服务实现";
export const recorded = "依据本轮保存的请求和响应。";
export const paired = "在同一模型、同一端点只改变此设置做对照。";
export const subject = (feature: string, requirement: string, expected: string, source?: string): Subject => ({ feature, requirement, expected, source });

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

export const ENUM = new Set("queued in_progress completed incomplete failed cancelled stop length tool_calls function_call content_filter end_turn max_tokens stop_sequence tool_use pause_turn refusal STOP MAX_TOKENS SAFETY RECITATION OTHER MALFORMED_FUNCTION_CALL UNEXPECTED_TOOL_CALL error assistant user system developer auto none required any validated ANY AUTO NONE VALIDATED low medium high xhigh max adaptive enabled disabled us global standard standard_only priority fast default flex text function custom json_schema json_object url_citation reasoning message tool_result tool_use web_search_call image_generation_call code_interpreter_call output_text thinking text_delta thinking_delta".split(" "));

export function show(v: unknown): string {
  return v === undefined ? "未出现" : v === null ? "null" : typeof v === "boolean" || num(v) ? String(v) : typeof v === "string" ? (ENUM.has(v) ? v : v ? "字符串（值不展示）" : "空字符串") : Array.isArray(v) ? `数组（${v.length} 项）` : isObj(v) ? "对象" : "未能读取";
}

export const CODE = new Set("input_invalid request_params_invalid invalid_request_error unsupported_parameter invalid_value invalid_type invalid_encrypted_content permission_error authentication_error invalid_api_key model_not_found rate_limit_error rate_limited resource_exhausted overloaded_error invalid_argument INVALID_ARGUMENT RESOURCE_EXHAUSTED NOT_FOUND UNAUTHENTICATED PERMISSION_DENIED".split(" "));
export const hasType = (b: Obj, re: RegExp) => list(b.tools).some(t => re.test(typeof t.type === "string" ? t.type : ""));
export const encrypted = (b: Obj) => list(b.input).some(i => i.type === "reasoning" && str(i.encrypted_content));
export const effortMarker = (b: Obj) => list(b.messages).some(m => m.role === "system" && isObj(m.output_config) && owns(m.output_config, "effort"));
export const isAuto = (r: ProbeRun) => /^AUTO-/.test(r.probe_id);

export function usageSubject(): Subject {
  return subject("流末尾的 token 用量", "Chat 流式选项：仅在请求 include_usage=true 且流完整结束时要求", "在 [DONE] 前额外发一个 choices=[] 的片段，里面的 usage 是全请求总量；其他片段的 usage 为 null。", API.openai_chat);
}

export function describe(p: Probe | undefined, r: ProbeRun, b: Obj, e: Expect): Subject {
  const id = r.probe_id ?? "", q = r.protocol, source = API[q];
  const s = (name: string, req: string, exp: string, link = source) => subject(name, req, exp, link);
  if (p?.limit || r.limit) {
    const k = p?.limit?.signal ?? id;
    const axis = /image/i.test(k) ? "图片" : /tool/i.test(k) ? "工具" : /schema|enum/i.test(k) ? "结构化输出" : /token|context/i.test(k) ? "上下文" : "请求规模";
    return s(`${axis}边界`, CASE, "逐步增加一个输入值，记录实际通过与首次拒绝的位置。没有遇到拒绝不等于没有上限。");
  }
  if (p?.raw || /^KR-/.test(id)) {
    const rawClient = p?.capture?.client ?? (/^KR-codex-/.test(id) ? "codex" : /^KR-pi-/.test(id) ? "pi" : /^KR-opencode-/.test(id) ? "opencode" : /^KR-claude-/.test(id) ? "claude" : "");
    const client = rawClient === "codex" ? "Codex" : rawClient === "claude" ? "Claude Code" : rawClient === "opencode" || rawClient === "pi" ? rawClient : "客户端";
    const prov = [p?.capture?.client_version ? `v${p.capture.client_version}` : "", p?.capture?.captured_at ?? ""].filter(Boolean).join(" / ");
    const req = `重放已记录的一次 HTTP 请求，不运行客户端程序${prov ? `（录制基线 ${prov}）` : ""}`;
    return s(`${client} 抓包请求回放${encrypted(b) ? "：含加密推理历史" : ""}`, req, encrypted(b) ? "Responses 的 reasoning 项可携带上一轮返回的 encrypted_content。应使用同一环境实际签发的内容测试续接。" : "端点能读取这份历史请求，并返回客户端能解析的模型输出。", encrypted(b) ? OAI + "reasoning" : source);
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
    const condition = p?.auth === "invalid" ? "无效凭据" : p?.auth === "none" ? "缺失鉴权凭据" : p?.followup?.mutate || p?.agent?.mutate ? "被修改的推理签名" : owns(b, "previous_response_id") ? "不存在的上一轮响应 ID" : q === "openai_responses" && owns(b.stream_options, "include_usage") ? "将 Chat 的 include_usage 发给 Responses" : /cache-control-over-limit|cache-breakpoints/i.test(id) ? "超限 cache_control 断点" : /temperature-out-of-range/i.test(id) ? "越界 temperature" : /top-p-out-of-range/i.test(id) ? "越界 top_p" : /top-k-out-of-range/i.test(id) ? "越界 top_k" : /stop-over-limit/i.test(id) ? "超限 stop 序列" : /strict|schema|anyof|keyword/i.test(id) ? "不满足约束的 JSON Schema" : /effort|thinking|reasoning/i.test(id) ? "不适用的推理设置" : /upstream/.test(id) ? "模拟上游错误的传递" : /malformed/.test(id) ? "不完整的生成请求" : "特意构造的异常输入";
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
