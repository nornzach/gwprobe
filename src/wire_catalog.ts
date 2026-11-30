import { ALL_EFFORTS, mapProtocols, PROTOCOL_META } from "./protocol_registry.ts";
import type { Protocol } from "./types.ts";
import { isObj } from "./util.ts";

export interface WireGuide {
  name: string;
  endpoint: string;
  source: string;
  rows: WireRow[];
}

export interface WireRow {
  area: string;
  path: string;
  requirement: string;
  expected: string;
  observed: string;
  status: "matched" | "different" | "mixed" | "unassessed";
  checked: number;
  missing: number;
  source: string;
  samples: { probeId: string; turn: number; twin?: boolean; ok: boolean; detail?: string }[];
  impact: string;
  next: string;
}

export type Rule = Pick<WireRow, "area" | "path" | "requirement" | "expected"> & { source?: string; proof?: boolean };
export type Guard = (value: unknown) => boolean;
export interface Shape { test: Guard; expected: string; show?: (value: unknown) => string | undefined }
export type Emit = (rule: Rule, state: number, path: string, value?: unknown, shape?: Shape) => void;
export type Presence = "required" | "optional" | "ifNonNull";

/** 跨校验器与适配器共享的原生协议事实（角色枚举、推理档位、数值与数组边界） */
export const PROTOCOL_ROLES = {
  openai_chat: PROTOCOL_META.openai_chat.roles,
  anthropic_messages: PROTOCOL_META.anthropic_messages.roles,
  openai_responses: PROTOCOL_META.openai_responses.roles,
  gemini_generate: PROTOCOL_META.gemini_generate.roles,
} as const;

export { ALL_EFFORTS };

export const PROTOCOL_EFFORTS = {
  openai_chat: PROTOCOL_META.openai_chat.efforts,
  openai_responses: PROTOCOL_META.openai_responses.efforts,
  anthropic_messages: PROTOCOL_META.anthropic_messages.efforts,
  gemini_generate: PROTOCOL_META.gemini_generate.efforts,
} as const;

export const PARAM_LIMITS = {
  temperatureMax: mapProtocols((_, m) => m.temperatureMax) as Record<Protocol, number>,
  topP: [0, 1] as const,
  topKMin: 1,
  penalty: [-2, 2] as const,
  stopMax: {
    openai_chat: 4,
    gemini_generate: 5,
  } as const,
  cacheControlMax: 4,
} as const;

export const catalog = mapProtocols((_, m) => ({
  name: m.name,
  endpoint: m.endpoint,
  source: m.catalogUrl ?? m.docUrl,
}));

const openai = "https://developers.openai.com/api/docs/guides/";
const claude = "https://platform.claude.com/docs/en/build-with-claude/";
const gemini = "https://ai.google.dev/gemini-api/docs/";
const chatStream = "https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events";
const responsesStream = "https://developers.openai.com/api/reference/resources/responses/streaming-events";
const messagesStream = claude + "streaming";
const geminiStream = "https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent";

export const REQUIRED = "必需";
const WHEN_USED = "条件必需";
const OPTIONAL = "可选";
const EXAMPLE = "一种原生形式";
function row(area: string, path: string, requirement: string, expected: string, source?: string, proof?: boolean): Rule {
  return { area, path, requirement, expected, source, proof };
}
const request = (path: string, requirement: string, expected: string, proof = false, source?: string) =>
  row("请求", path, requirement, expected, source, proof);
const response = (path: string, requirement: string, expected: string, source?: string) =>
  row("响应", path, requirement, expected, source);
const stream = (path: string, requirement: string, expected: string, source: string) =>
  row("流式", path, requirement, expected, source);

export const bodyRule = request("请求体", REQUIRED, "JSON 对象。", true);
export const contentType = row("请求头", "Content-Type", WHEN_USED, "发送 JSON 时为 application/json。");
const eventType = (source: string) => stream("Content-Type", WHEN_USED, "SSE 响应为 text/event-stream。", source);
export const openaiAuth = row("请求头", "Authorization", REQUIRED, "Bearer 鉴权。已脱敏记录只能确认请求头存在。", "https://platform.openai.com/docs/api-reference/authentication");
const openaiSpec = "https://github.com/openai/openai-openapi/blob/4f17927eb7dc9208b17cfeacf0a125a649850ebc/openapi.yaml";
const openaiError = (statuses: string, binding: string) => row("错误", "error.{type,message,code,param}", WHEN_USED,
  `原生创建端点的 ${statuses} 有 JSON ErrorResponse 契约。error.type 和 error.message 为字符串。error.code 和 error.param 两个键必须存在，值可为字符串或 null。`, openaiSpec + binding);
export const chatHttpError = openaiError("HTTP 400/401/404/429/500/503（401 也允许 text/plain）", "#L2606-L2650");
export const responsesHttpError = openaiError("HTTP 400/404/429/503", "#L21674-L21690");

export const chat = {
  model: request("model", REQUIRED, "模型名字符串。", true),
  messages: request("messages[].{role,content}", REQUIRED, "消息对象数组。文本可用字符串或带类型的内容数组。助手携带 tool_calls 或旧式 function_call 时可以省略正文。", true),
  function: request("tools[type=function].function.{name,parameters}", WHEN_USED, "函数定义放在 function 对象内。name 为字符串，无入参的函数可以省略 parameters。", true, openai + "function-calling"),
  format: request("response_format.json_schema.{name,schema}", EXAMPLE, "type=json_schema 时，配置位于 json_schema 对象。另支持 json_object 等格式。", true, openai + "structured-outputs"),
  search: request("web_search_options", EXAMPLE, "支持搜索的 Chat 模型可接收搜索配置对象。", false, openai + "tools-web-search"),
  reasoning: request("reasoning_effort", OPTIONAL, "由支持的模型接收的推理强度字符串。", false, openai + "reasoning"),
  logprobs: request("logprobs / top_logprobs", WHEN_USED, "logprobs 为布尔值。top_logprobs 为 0 到 20 的整数，需同时启用 logprobs=true。", true),
  streamRequest: request("stream / stream_options.include_usage", OPTIONAL, "stream=true 开启 SSE。只有流式请求可设置 stream_options，include_usage 为布尔值。", false, chatStream),
  envelope: response("{object,id,model,created,choices}", WHEN_USED, "非流式成功响应的 object 为 chat.completion，choices 为对象数组。"),
  choice: response("choices[].{index,finish_reason,message.role}", WHEN_USED, "每个候选有数字索引、结束原因及 assistant 消息。"),
  text: response("choices[].message.content", REQUIRED, "非流式 message 必须有 content 键。值可为字符串或 null，工具调用及拒答也允许 null。"),
  refusal: response("choices[].message.refusal / choices[].finish_reason", EXAMPLE, "拒答可返回 refusal 字符串。内容过滤或长度截断可体现在 finish_reason。"),
  call: response("choices[].message.tool_calls[].function.arguments", WHEN_USED, "函数调用含 id 和 function.name。arguments 在 JSON 外层是字符串。旧式 function_call 和 custom 调用使用各自结构。", openai + "function-calling"),
  citations: response("choices[].message.annotations[].url_citation", OPTIONAL, "搜索引文出现时，url_citation 对象包含 URL、标题及起止位置。", openai + "tools-web-search"),
  usage: response("usage.{prompt_tokens,completion_tokens,total_tokens}", OPTIONAL, "同步响应可返回整数 token 计数。", chatStream),
  reasoningTokens: response("usage.completion_tokens_details.reasoning_tokens", OPTIONAL, "支持时报告推理 token 数，协议不要求返回推理正文。", openai + "reasoning"),
  sse: eventType(chatStream),
  chunk: stream("{object,id,model,created,choices}", WHEN_USED, "数据帧为 chat.completion.chunk，候选下使用 delta。用量帧的 choices 可为空。", chatStream),
  delta: stream("choices[].delta.{content,refusal,tool_calls}", WHEN_USED, "文本和拒答片段为字符串。工具片段以 index 定位，arguments 片段为字符串。", chatStream),
  end: stream("choices[].finish_reason / data: [DONE]", WHEN_USED, "候选结束时给出 finish_reason。正常 SSE 流以 [DONE] 收尾。", chatStream),
  streamUsage: stream("stream_options.include_usage → choices: [] + usage", WHEN_USED, "请求 include_usage=true 并正常收到 [DONE] 时，紧接 [DONE] 前有且仅有一个非 null 的 usage 帧，choices 必须为空数组。其他数据帧的 usage 为 null。", chatStream),
};

export const responses = {
  model: request("model", OPTIONAL, "显式指定时为模型名字符串。", true),
  input: request("input", EXAMPLE, "可用字符串或输入项数组。也支持通过 prompt 等引用提供输入。", true),
  function: request("tools[type=function].{name,parameters}", WHEN_USED, "函数名称直接放在 tool 项上。parameters 可省略、设为 null 或传入 JSON Schema 对象。", true, openai + "function-calling"),
  callResult: request("input[type=function_call_output].{call_id,output}", WHEN_USED, "工具结果的 output 为字符串或内容项数组。提供 call_id 时用于对应先前的调用。", true, openai + "function-calling"),
  format: request("text.format.{type,name,schema}", EXAMPLE, "在 text.format 中选择 json_schema。正常返回的 JSON 仍经 output_text 承载。", true, openai + "structured-outputs"),
  search: request("tools[type=web_search|web_search_preview]", EXAMPLE, "在 tools 中声明服务端搜索。声明后模型仍可选择是否搜索。", false, openai + "tools-web-search"),
  reasoning: request("reasoning.{effort,summary}", OPTIONAL, "支持的模型可配置推理强度或请求推理摘要。", false, openai + "reasoning"),
  streamRequest: request("stream", OPTIONAL, "stream=true 开启 SSE。", false, responsesStream),
  envelope: response("{object,id,model,created_at,output}", WHEN_USED, "Response 对象的 object 为 response。output 为按 type 区分的原生输出项数组。"),
  status: response("status / incomplete_details.reason", OPTIONAL, "status 可表明完成、未完成、失败或后台进度。未完成时可附原因。"),
  message: response("output[type=message].{id,role,status,content}", WHEN_USED, "消息项有 id、assistant 角色、状态和内容数组。"),
  text: response("output[].content[type=output_text].text", WHEN_USED, "原始 JSON 文本在 output_text 内容项中。Python、JavaScript SDK 的顶层 output_text 来自聚合后的内容。"),
  refusal: response("output[].content[type=refusal].refusal", WHEN_USED, "出现 refusal 项时有拒答字符串。"),
  call: response("output[type=function_call].{name,call_id,arguments}", WHEN_USED, "函数调用含 name、call_id 和字符串 arguments。item id 与 call_id 是不同字段。", openai + "function-calling"),
  searchCall: response("output[type=web_search_call].{id,status,action}", WHEN_USED, "搜索执行时可返回 web_search_call 项。较新结构也可附搜索动作。", openai + "tools-web-search"),
  citations: response("output[].content[type=output_text].annotations[type=url_citation]", OPTIONAL, "数组可以为空，也可包含文件等其他类型的引用。出现 url_citation 时需提供 URL、标题及起止位置。", openai + "tools-web-search"),
  thoughts: response("output[type=reasoning].{id,summary,encrypted_content}", WHEN_USED, "出现推理项时有 id 和 summary 数组，摘要可为空。加密内容是条件字段。", openai + "reasoning"),
  usage: response("usage.{input_tokens,output_tokens,total_tokens}", OPTIONAL, "Response 或其终止快照可返回整数 token 计数。"),
  failed: row("错误", "status=failed → error.{code,message}", WHEN_USED, "失败的 Response 快照使用 error.code 和 error.message 字符串。此结构与 HTTP ErrorResponse 独立。", openaiSpec + "#L72930-L72957"),
  sse: eventType(responsesStream),
  event: stream("data.type / data.sequence_number", WHEN_USED, "原生事件提供 type 字符串及整数 sequence_number。协议事件名可与 data.type 对照。", responsesStream),
  end: stream("response.completed | response.incomplete | response.failed", WHEN_USED, "终止事件携带 response 快照。中途也可以收到独立的 error 事件。", responsesStream),
  delta: stream("response.output_text.delta / response.refusal.delta / response.function_call_arguments.delta", WHEN_USED, "这些增量事件的 delta 为字符串。", responsesStream),
  streamError: stream("error.{code,message,param,sequence_number}", WHEN_USED, "独立 SSE 错误事件使用顶层 type=error、message、sequence_number、code 和 param，后两者可以为 null。", responsesStream),
};

export const messages = {
  auth: row("请求头", "x-api-key / Authorization", REQUIRED, "支持 x-api-key 或 Bearer 鉴权。已脱敏记录只能确认请求头存在。", "https://platform.claude.com/docs/en/api/migration-2026-10-21#sdk-proxy-x-api-key"),
  version: row("请求头", "anthropic-version", REQUIRED, "按版本指南发送 anthropic-version 字符串。SDK 会替客户端填入默认版本。", "https://platform.claude.com/docs/en/api/versioning"),
  model: request("model", REQUIRED, "模型名字符串。", true),
  tokens: request("max_tokens", REQUIRED, "输出 token 上限为非负整数。预热提示缓存时允许使用 0。", true),
  messages: request("messages[].{role,content} / system", REQUIRED, "消息内容为字符串或内容块数组。系统指令可用顶层 system，较新版本在对话内另支持 system 消息。", true),
  function: request("tools[].{name,input_schema}", WHEN_USED, "客户端自定义工具需声明 name 和 input_schema 对象。服务端及版本化内置工具使用各自带 type 的定义。", true, "https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools"),
  format: request("output_config.format.{type,schema}", EXAMPLE, "以 type=json_schema 和 schema 对象请求结构化文本。", true, claude + "structured-outputs"),
  reasoning: request("thinking / output_config.effort", OPTIONAL, "按模型支持设置 thinking 和推理强度。", false, claude + "thinking"),
  search: request("tools[type=web_search_*]", EXAMPLE, "通过带版本的 web_search 定义启用服务端搜索。", false, "https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool"),
  streamRequest: request("stream", OPTIONAL, "stream=true 开启 SSE。", false, messagesStream),
  envelope: response("{type,id,model,role,content}", WHEN_USED, "type=message，role=assistant。非流式响应使用 content 块。SSE 的 message_start 包含初始 Message。"),
  stop: response("stop_reason / stop_details", WHEN_USED, "完整消息有 stop_reason。SSE 初始值可为 null，拒答等终态可附带 stop_details。", claude + "handling-stop-reasons"),
  text: response("content[type=text].text", WHEN_USED, "text 块内的 text 为字符串。", messagesStream),
  call: response("content[type=tool_use].{id,name,input}", WHEN_USED, "客户端工具调用含 id、name 及 JSON 对象 input。", "https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls"),
  citations: response("content[type=text].citations / content[type=web_search_tool_result]", OPTIONAL, "已搜索或启用引文时可返回搜索结果块和位置引文。", claude + "citations"),
  thoughts: response("content[type=thinking|redacted_thinking]", WHEN_USED, "thinking 块带文本和签名。redacted_thinking 块使用 data。", claude + "thinking"),
  usage: response("usage.{input_tokens,output_tokens}", WHEN_USED, "Message 及 message_start 的 usage 含输入和输出 token 整数计数。"),
  error: row("错误", "{type:error,error:{type,message}}", WHEN_USED, "HTTP 或 SSE 错误体为 type=error，内层 error 含类型和消息。HTTP 响应可能另附 request_id。", "https://platform.claude.com/docs/en/api/errors"),
  sse: eventType(messagesStream),
  event: stream("event / data.type", WHEN_USED, "SSE 的 event 名和 JSON 内的 type 一致。允许 ping 及新版事件。", messagesStream),
  end: stream("message_start → message_delta → message_stop", WHEN_USED, "正常 SSE 流从 message_start 开始，以 message_stop 结束。", messagesStream),
  delta: stream("content_block_delta.delta.{text,partial_json,thinking,signature}", WHEN_USED, "文本、局部 JSON 和推理增量按 delta.type 使用相应字符串字段。", messagesStream),
  streamUsage: stream("message_delta.usage.output_tokens", WHEN_USED, "message_delta.usage 包含累计输出 token。", messagesStream),
};

export const google = {
  auth: row("请求头", "x-goog-api-key / key / Authorization", REQUIRED, "可用 x-goog-api-key、请求 URL 的 key 参数或 OAuth Bearer 鉴权。", gemini + "api-key"),
  contents: request("contents[].parts", REQUIRED, "contents 是 Content 对象数组，每条消息由 parts 组成。role 可省略。", true),
  function: request("tools[].functionDeclarations[].{name,parameters,parametersJsonSchema}", WHEN_USED, "函数声明须有名称和描述。parameters 和 parametersJsonSchema 择一使用。无参数时两者可省略。", true, gemini + "function-calling"),
  format: request("generationConfig.{responseMimeType,responseJsonSchema,responseSchema,responseFormat.text}", EXAMPLE, "可用 application/json 配 responseJsonSchema 或 responseSchema。也可用 responseFormat.text 配置 JSON。", false, gemini + "structured-output"),
  reasoning: request("generationConfig.thinkingConfig", OPTIONAL, "支持的模型可用 thinkingBudget 或 thinkingLevel 设置推理，includeThoughts 请求摘要。", false, gemini + "thinking"),
  search: request("tools[].googleSearch", EXAMPLE, "通过 googleSearch 工具对象启用 Google 搜索接地。", false, gemini + "google-search"),
  candidates: response("candidates[] / promptFeedback.blockReason", WHEN_USED, "成功响应使用 candidates 数组。输入被拦截时可返回 promptFeedback.blockReason 且不返回候选。"),
  text: response("candidates[].content.parts[].text", WHEN_USED, "文本以 Part 的 text 字段返回。Part 也可能是图片、调用或其他类型。"),
  finish: response("candidates[].finishReason", OPTIONAL, "结束原因可表明正常结束、长度截断或安全拦截。尚未结束的帧可不含此字段。"),
  call: response("candidates[].content.parts[].functionCall.{name,args}", WHEN_USED, "返回函数调用时 name 为字符串。若提供 args，类型是 JSON 对象。id 可省略。", gemini + "function-calling"),
  citations: response("candidates[].groundingMetadata.{groundingChunks,groundingSupports}", OPTIONAL, "搜索接地时可附来源和文本支持关系。", gemini + "google-search"),
  thoughts: response("candidates[].content.parts[].{thought,thoughtSignature}", OPTIONAL, "可用 thought=true 标记摘要。thoughtSignature 是不透明字符串，是否返回取决于模型和场景。", gemini + "thought-signatures"),
  usage: response("usageMetadata.{promptTokenCount,candidatesTokenCount,totalTokenCount}", OPTIONAL, "返回用量元数据时，已给出的 token 计数字段为整数。拦截时可以没有候选 token。"),
  error: row("错误", "error.{code,status,message,details}", WHEN_USED, "Google 错误体含整数 code、状态字符串和消息。details 为可选数组。", gemini + "api-errors#error-schema"),
  sse: eventType(geminiStream),
  chunk: stream("data: GenerateContentResponse", WHEN_USED, "SSE 帧承载 GenerateContentResponse。可以单独返回输入反馈或用量。", geminiStream),
  end: stream("candidates[].finishReason / EOF", WHEN_USED, "候选结束时给出 finishReason。SSE 在连接结束时收尾。输入被拦截时可以没有候选。", geminiStream),
};

export const sections: Record<Protocol, readonly Rule[]> = {
  openai_chat: [contentType, openaiAuth, bodyRule, ...Object.values(chat), chatHttpError],
  openai_responses: [contentType, openaiAuth, bodyRule, ...Object.values(responses), responsesHttpError],
  anthropic_messages: [contentType, bodyRule, ...Object.values(messages)],
  gemini_generate: [contentType, bodyRule, ...Object.values(google)],
};

// 每条规则每个已保存的往返计一次，重复字段或 SSE 帧共享该样本。
export const MATCH = 1;
export const MISSING = 2;
export const WRONG = 4;
export const DIFF = MISSING | WRONG;
export const string = (v: unknown): v is string => typeof v === "string";
export const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const text: Shape = { test: string, expected: "字符串" };
export const textOrNull: Shape = { test: (v) => v === null || string(v), expected: "字符串或 null" };
export const object: Shape = { test: isObj, expected: "对象" };
export const array: Shape = { test: Array.isArray, expected: "数组" };
export const objectOrArray: Shape = { test: (v) => isObj(v) || Array.isArray(v), expected: "对象或数组" };
export const boolean: Shape = { test: (v) => typeof v === "boolean", expected: "布尔值" };
export const int: Shape = { test: integer, expected: "整数", show: (v) => integer(v) ? String(v) : undefined };
export const number: Shape = { test: finite, expected: "数字", show: (v) => finite(v) ? String(v) : undefined };
export const tokens: Shape = { ...int, test: (v) => integer(v) && v >= 0, expected: "非负整数" };
export const topLogprobs: Shape = { ...int, test: (v) => integer(v) && v >= 0 && v <= 20, expected: "0 到 20 的整数" };
export const jsonSchema: Shape = { test: (v) => isObj(v) || typeof v === "boolean", expected: "JSON Schema 对象或布尔值" };
export const equals = (...values: string[]): Shape => ({
  test: (v) => string(v) && values.includes(v),
  expected: values.join("、"),
  show: (v) => string(v) && values.includes(v) ? v : undefined,
});
export const assistant = equals("assistant");
export const toolCallTypes = equals("function", "custom");
export const summaryText = equals("summary_text");
export const chatRoles = equals(...PROTOCOL_ROLES.openai_chat);
export const claudeRoles = equals(...PROTOCOL_ROLES.anthropic_messages);
export const responsesRoles = equals(...PROTOCOL_ROLES.openai_responses);
export const geminiRoles = equals(...PROTOCOL_ROLES.gemini_generate);
export const textOrParts: Shape = { test: (v) => string(v) || Array.isArray(v), expected: "字符串或内容数组" };
export const assistantContent: Shape = { test: (v) => v === null || string(v) || Array.isArray(v), expected: "字符串、内容数组或 null" };
export const chatCompletion = equals("chat.completion");
export const chatChunk = equals("chat.completion.chunk");
export const finishReason = equals("stop", "length", "tool_calls", "content_filter", "function_call");
export const responseObject = equals("response");
export const responseStatus = equals("completed", "failed", "in_progress", "cancelled", "queued", "incomplete");
export const itemStatus = equals("completed", "in_progress", "incomplete");
export const claudeMessage = equals("message");
export const errorType = equals("error");
export const searchName = equals("web_search");
export const claudeStop = equals("end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "model_context_window_exceeded");
