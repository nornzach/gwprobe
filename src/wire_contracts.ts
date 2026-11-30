import { SseParser } from "./sse.ts";
import type { Exchange, Obj, Probe, ProbeRun, Protocol, SseEvent } from "./types.ts";
import { isObj, tryJson } from "./util.ts";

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

const catalog = {
  openai_chat: {
    name: "OpenAI Chat Completions",
    endpoint: "POST /v1/chat/completions",
    source: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
  },
  openai_responses: {
    name: "OpenAI Responses",
    endpoint: "POST /v1/responses",
    source: "https://developers.openai.com/api/reference/resources/responses/methods/create",
  },
  anthropic_messages: {
    name: "Anthropic Messages",
    endpoint: "POST /v1/messages",
    source: "https://platform.claude.com/docs/en/api/messages#create-a-message",
  },
  gemini_generate: {
    name: "Gemini GenerateContent",
    endpoint: "POST /v1beta/models/{model}:generateContent · POST /v1beta/models/{model}:streamGenerateContent?alt=sse",
    source: "https://ai.google.dev/api/generate-content",
  },
};
const openai = "https://developers.openai.com/api/docs/guides/";
const claude = "https://platform.claude.com/docs/en/build-with-claude/";
const gemini = "https://ai.google.dev/gemini-api/docs/";
const chatStream = "https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events";
const responsesStream = "https://developers.openai.com/api/reference/resources/responses/streaming-events";
const messagesStream = claude + "streaming";
const geminiStream = "https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent";

const REQUIRED = "必需";
const WHEN_USED = "条件必需";
const OPTIONAL = "可选";
const EXAMPLE = "一种原生形式";
type Rule = Pick<WireRow, "area" | "path" | "requirement" | "expected"> & { source?: string; proof?: boolean };
function row(area: string, path: string, requirement: string, expected: string, source?: string, proof?: boolean): Rule {
  return { area, path, requirement, expected, source, proof };
}
const request = (path: string, requirement: string, expected: string, proof = false, source?: string) =>
  row("请求", path, requirement, expected, source, proof);
const response = (path: string, requirement: string, expected: string, source?: string) =>
  row("响应", path, requirement, expected, source);
const stream = (path: string, requirement: string, expected: string, source: string) =>
  row("流式", path, requirement, expected, source);

const bodyRule = request("请求体", REQUIRED, "JSON 对象。", true);
const contentType = row("请求头", "Content-Type", WHEN_USED, "发送 JSON 时为 application/json。");
const eventType = (source: string) => stream("Content-Type", WHEN_USED, "SSE 响应为 text/event-stream。", source);
const openaiAuth = row("请求头", "Authorization", REQUIRED, "Bearer 鉴权。已脱敏记录只能确认请求头存在。", "https://platform.openai.com/docs/api-reference/authentication");
const openaiSpec = "https://github.com/openai/openai-openapi/blob/4f17927eb7dc9208b17cfeacf0a125a649850ebc/openapi.yaml";
const openaiError = (statuses: string, binding: string) => row("错误", "error.{type,message,code,param}", WHEN_USED,
  `原生创建端点的 ${statuses} 有 JSON ErrorResponse 契约。error.type 和 error.message 为字符串。error.code 和 error.param 两个键必须存在，值可为字符串或 null。`, openaiSpec + binding);
const chatHttpError = openaiError("HTTP 400/401/404/429/500/503（401 也允许 text/plain）", "#L2606-L2650");
const responsesHttpError = openaiError("HTTP 400/404/429/503", "#L21674-L21690");

const chat = {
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

const responses = {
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

const messages = {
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

const google = {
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

const sections: Record<Protocol, readonly Rule[]> = {
  openai_chat: [contentType, openaiAuth, bodyRule, ...Object.values(chat), chatHttpError],
  openai_responses: [contentType, openaiAuth, bodyRule, ...Object.values(responses), responsesHttpError],
  anthropic_messages: [contentType, bodyRule, ...Object.values(messages)],
  gemini_generate: [contentType, bodyRule, ...Object.values(google)],
};

// 每条规则每个已保存的往返计一次，重复字段或 SSE 帧共享该样本。
const MATCH = 1;
const MISSING = 2;
const WRONG = 4;
const DIFF = MISSING | WRONG;
type Guard = (value: unknown) => boolean;
interface Shape { test: Guard; expected: string; show?: (value: unknown) => string | undefined }
type Emit = (rule: Rule, state: number, path: string, value?: unknown, shape?: Shape) => void;
type Presence = "required" | "optional" | "ifNonNull";
const string = (v: unknown): v is string => typeof v === "string";
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const text: Shape = { test: string, expected: "字符串" };
const textOrNull: Shape = { test: (v) => v === null || string(v), expected: "字符串或 null" };
const object: Shape = { test: isObj, expected: "对象" };
const array: Shape = { test: Array.isArray, expected: "数组" };
const objectOrArray: Shape = { test: (v) => isObj(v) || Array.isArray(v), expected: "对象或数组" };
const boolean: Shape = { test: (v) => typeof v === "boolean", expected: "布尔值" };
const int: Shape = { test: integer, expected: "整数", show: (v) => integer(v) ? String(v) : undefined };
const number: Shape = { test: finite, expected: "数字", show: (v) => finite(v) ? String(v) : undefined };
const tokens: Shape = { ...int, test: (v) => integer(v) && v >= 0, expected: "非负整数" };
const topLogprobs: Shape = { ...int, test: (v) => integer(v) && v >= 0 && v <= 20, expected: "0 到 20 的整数" };
const jsonSchema: Shape = { test: (v) => isObj(v) || typeof v === "boolean", expected: "JSON Schema 对象或布尔值" };
const equals = (...values: string[]): Shape => ({ test: (v) => string(v) && values.includes(v), expected: values.join("、"),
  show: (v) => string(v) && values.includes(v) ? v : undefined });
const assistant = equals("assistant");
const toolCallTypes = equals("function", "custom");
const summaryText = equals("summary_text");
export const PROTOCOL_ROLES = {
  openai_chat: ["developer", "system", "user", "assistant", "tool", "function"],
  anthropic_messages: ["system", "user", "assistant"],
  openai_responses: ["system", "developer", "user", "assistant"],
  gemini_generate: ["user", "model"],
} as const;

const chatRoles = equals(...PROTOCOL_ROLES.openai_chat);
const claudeRoles = equals(...PROTOCOL_ROLES.anthropic_messages);
const textOrParts: Shape = { test: (v) => string(v) || Array.isArray(v), expected: "字符串或内容数组" };
const assistantContent: Shape = { test: (v) => v === null || string(v) || Array.isArray(v), expected: "字符串、内容数组或 null" };
const chatCompletion = equals("chat.completion");
const chatChunk = equals("chat.completion.chunk");
const finishReason = equals("stop", "length", "tool_calls", "content_filter", "function_call");
const responseObject = equals("response");
const responseStatus = equals("completed", "failed", "in_progress", "cancelled", "queued", "incomplete");
const itemStatus = equals("completed", "in_progress", "incomplete");
const claudeMessage = equals("message");
const errorType = equals("error");
const searchName = equals("web_search");
const claudeStop = equals("end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "model_context_window_exceeded");

function field(emit: Emit, rule: Rule, path: string, value: unknown, shape: Shape, presence: Presence = "required"): boolean {
  if (presence === "optional" && value === undefined || presence === "ifNonNull" && value == null) return false;
  const state = value === undefined ? MISSING : shape.test(value) ? MATCH : WRONG;
  emit(rule, state, path, value, shape);
  return state === MATCH;
}

function items(emit: Emit, rule: Rule, path: string, value: unknown, visit: (item: Obj, path: string) => void, presence: Presence = "required"): void {
  if (!field(emit, rule, path, value, array, presence) || !Array.isArray(value)) return;
  for (const item of value) {
    if (isObj(item)) visit(item, `${path}[]`);
    else field(emit, rule, `${path}[]`, item, object);
  }
}

function content(emit: Emit, rule: Rule, path: string, value: unknown, allowedNull = false): void {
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
function g(body: unknown, camel: string, snake: string): unknown {
  return isObj(body) ? (Object.hasOwn(body, camel) ? body[camel] : body[snake]) : undefined;
}

function hasWireBody(body: unknown): boolean {
  return body !== undefined && !(isObj(body) && typeof body.__omitted_bytes === "number" && Object.keys(body).length === 1);
}

function inspectRequest(protocol: Protocol, body: unknown, emit: Emit): void {
  if (!hasWireBody(body)) return;
  field(emit, bodyRule, "请求体", body, object);
  if (!isObj(body)) return;
  switch (protocol) {
    case "openai_chat": {
      field(emit, chat.model, "model", body.model, text);
      items(emit, chat.messages, "messages", body.messages, (message, path) => {
        field(emit, chat.messages, `${path}.role`, message.role, chatRoles);
        const hasCall = message.role === "assistant" && (Array.isArray(message.tool_calls) || isObj(message.function_call));
        if (message.content !== undefined || !hasCall) content(emit, chat.messages, `${path}.content`, message.content, message.role === "assistant" || message.role === "function");
      });
      if (body.tools != null && !Array.isArray(body.tools)) field(emit, chat.function, "tools", body.tools, array);
      if (Array.isArray(body.tools)) for (const tool of body.tools) {
        if (!isObj(tool)) { field(emit, chat.function, "tools[]", tool, object); continue; }
        if (!string(tool.type)) field(emit, chat.function, "tools[].type", tool.type, text);
        if (tool.type === "function" && field(emit, chat.function, "tools[type=function].function", tool.function, object)) {
          field(emit, chat.function, "tools[type=function].function.name", tool.function.name, text);
          field(emit, chat.function, "tools[type=function].function.parameters", tool.function.parameters, object, "optional");
        }
      }
      const format: unknown = body.response_format?.json_schema;
      if (body.response_format?.type === "json_schema" && field(emit, chat.format, "response_format.json_schema", format, object) && isObj(format)) {
        field(emit, chat.format, "response_format.json_schema.name", format.name, text);
        field(emit, chat.format, "response_format.json_schema.schema", format.schema, object, "optional");
      }
      field(emit, chat.search, "web_search_options", body.web_search_options, object, "ifNonNull");
      field(emit, chat.reasoning, "reasoning_effort", body.reasoning_effort, text, "ifNonNull");
      field(emit, chat.logprobs, "logprobs", body.logprobs, boolean, "ifNonNull");
      if (body.top_logprobs != null) {
        field(emit, chat.logprobs, "top_logprobs", body.top_logprobs, topLogprobs);
        if (body.logprobs !== true) emit(chat.logprobs, WRONG, "top_logprobs 需要同时设置 logprobs=true");
      }
      field(emit, chat.streamRequest, "stream", body.stream, boolean, "ifNonNull");
      if (field(emit, chat.streamRequest, "stream_options", body.stream_options, object, "ifNonNull")) {
        field(emit, chat.streamRequest, "stream_options.include_usage", body.stream_options.include_usage, boolean, "optional");
        if (body.stream !== true) emit(chat.streamRequest, WRONG, "只有 stream=true 才能设置 stream_options");
      }
      break;
    }
    case "openai_responses": {
      field(emit, responses.model, "model", body.model, text, "ifNonNull");
      if (string(body.input)) field(emit, responses.input, "input", body.input, text);
      else items(emit, responses.input, "input", body.input, (item) => {
        if (item.type !== "function_call_output") return;
        field(emit, responses.callResult, "input[type=function_call_output].call_id", item.call_id, textOrNull, "optional");
        content(emit, responses.callResult, "input[type=function_call_output].output", item.output);
      }, "optional");
      if (body.tools != null && !Array.isArray(body.tools)) field(emit, responses.function, "tools", body.tools, array);
      if (Array.isArray(body.tools)) for (const tool of body.tools) {
        if (!isObj(tool)) { field(emit, responses.function, "tools[]", tool, object); continue; }
        if (!string(tool.type)) field(emit, responses.function, "tools[].type", tool.type, text);
        if (tool.type === "function") {
          field(emit, responses.function, "tools[type=function].name", tool.name, text);
          field(emit, responses.function, "tools[type=function].parameters", tool.parameters, object, "ifNonNull");
        }
        if (tool.type === "web_search" || tool.type === "web_search_preview") emit(responses.search, MATCH, `tools 包含 type=${tool.type}`);
      }
      const format = body.text?.format;
      if (format?.type === "json_schema") {
        field(emit, responses.format, "text.format.name", format.name, text);
        field(emit, responses.format, "text.format.schema", format.schema, object);
      }
      if (field(emit, responses.reasoning, "reasoning", body.reasoning, object, "ifNonNull")) {
        field(emit, responses.reasoning, "reasoning.effort", body.reasoning.effort, text, "ifNonNull");
        field(emit, responses.reasoning, "reasoning.summary", body.reasoning.summary, text, "ifNonNull");
      }
      field(emit, responses.streamRequest, "stream", body.stream, boolean, "ifNonNull");
      break;
    }
    case "anthropic_messages":
      field(emit, messages.model, "model", body.model, text);
      field(emit, messages.tokens, "max_tokens", body.max_tokens, tokens);
      items(emit, messages.messages, "messages", body.messages, (message, path) => {
        field(emit, messages.messages, `${path}.role`, message.role, claudeRoles);
        // 部分 beta system 消息只携带配置，省略 content。
        if (message.role !== "system" || message.content != null) content(emit, messages.messages, `${path}.content`, message.content);
      });
      if (body.system != null) content(emit, messages.messages, "system", body.system);
      if (body.tools != null && !Array.isArray(body.tools)) field(emit, messages.function, "tools", body.tools, array);
      if (Array.isArray(body.tools)) for (const tool of body.tools) {
        if (!isObj(tool)) { field(emit, messages.function, "tools[]", tool, object); continue; }
        if (tool.type === "custom" || tool.type === undefined) {
          field(emit, messages.function, "tools[].name", tool.name, text);
          field(emit, messages.function, "tools[].input_schema", tool.input_schema, object);
        } else if (string(tool.type) && tool.type.startsWith("web_search_")) {
          field(emit, messages.search, "tools[type=web_search_*].name", tool.name, searchName);
        }
      }
      if (body.output_config?.format?.type === "json_schema") field(emit, messages.format, "output_config.format.schema", body.output_config.format.schema, object);
      field(emit, messages.reasoning, "thinking", body.thinking, object, "ifNonNull");
      field(emit, messages.reasoning, "output_config.effort", body.output_config?.effort, text, "ifNonNull");
      field(emit, messages.streamRequest, "stream", body.stream, boolean, "ifNonNull");
      break;
    case "gemini_generate": {
      items(emit, google.contents, "contents", body.contents, (item, path) => {
        field(emit, google.contents, `${path}.role`, item.role, text, "ifNonNull");
        items(emit, google.contents, `${path}.parts`, item.parts, (part, partPath) => field(emit, google.contents, `${partPath}.text`, part.text, text, "ifNonNull"));
      });
      if (body.tools != null && !Array.isArray(body.tools)) field(emit, google.function, "tools", body.tools, array);
      if (Array.isArray(body.tools)) for (const tool of body.tools) {
        if (!isObj(tool)) { field(emit, google.function, "tools[]", tool, object); continue; }
        items(emit, google.function, "tools[].functionDeclarations", g(tool, "functionDeclarations", "function_declarations"), (decl, path) => {
          const schema = g(decl, "parametersJsonSchema", "parameters_json_schema");
          field(emit, google.function, `${path}.name`, decl.name, text);
          field(emit, google.function, `${path}.description`, decl.description, text);
          field(emit, google.function, `${path}.parameters`, decl.parameters, object, "ifNonNull");
          field(emit, google.function, `${path}.parametersJsonSchema`, schema, jsonSchema, "ifNonNull");
          if (decl.parameters != null && schema != null) emit(google.function, WRONG, "同一个函数同时声明了 parameters 和 parametersJsonSchema，应只保留其中一种");
        }, "ifNonNull");
        field(emit, google.search, "tools[].googleSearch", g(tool, "googleSearch", "google_search"), object, "ifNonNull");
      }
      const config = g(body, "generationConfig", "generation_config");
      const format = g(config, "responseFormat", "response_format");
      field(emit, google.format, "generationConfig.responseMimeType", g(config, "responseMimeType", "response_mime_type"), text, "ifNonNull");
      field(emit, google.format, "generationConfig.responseSchema", g(config, "responseSchema", "response_schema"), object, "ifNonNull");
      field(emit, google.format, "generationConfig.responseJsonSchema", g(config, "responseJsonSchema", "response_json_schema"), jsonSchema, "ifNonNull");
      if (field(emit, google.format, "generationConfig.responseFormat", format, object, "ifNonNull") && isObj(format) &&
        field(emit, google.format, "generationConfig.responseFormat.text", format.text, object, "ifNonNull")) {
        field(emit, google.format, "generationConfig.responseFormat.text.mimeType", g(format.text, "mimeType", "mime_type"), text, "ifNonNull");
        field(emit, google.format, "generationConfig.responseFormat.text.schema", format.text.schema, jsonSchema, "ifNonNull");
      }
      field(emit, google.reasoning, "generationConfig.thinkingConfig", g(config, "thinkingConfig", "thinking_config"), object, "ifNonNull");
      break;
    }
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

function header(headers: unknown, key: string): unknown {
  if (!isObj(headers)) return undefined;
  if (Object.hasOwn(headers, key)) return headers[key];
  for (const candidate in headers) if (Object.hasOwn(headers, candidate) && candidate.toLowerCase() === key) return headers[candidate];
  return undefined;
}

function httpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : undefined;
}

function validMethod(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const method = value.toUpperCase();
  return /^(GET|POST|HEAD|DELETE|PUT|PATCH|OPTIONS)$/.test(method) ? method : undefined;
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

const mime = (v: unknown): string | undefined => string(v) ? v.split(";", 1)[0]?.trim().toLowerCase() : undefined;
const mimeValues: Readonly<Record<string, true>> = { "application/json": true, "text/plain": true, "text/html": true, "text/event-stream": true, "application/x-ndjson": true };
const showMime = (v: unknown): string | undefined => { const type = mime(v); return type && Object.hasOwn(mimeValues, type) ? type : undefined; };
const jsonMime: Shape = { test: (v) => mime(v) === "application/json", expected: "application/json", show: showMime };
const sseMime: Shape = { test: (v) => mime(v) === "text/event-stream", expected: "text/event-stream", show: showMime };
const bearer: Shape = { test: (v) => v === "***" || string(v) && /^Bearer\s+\S+$/i.test(v), expected: "Bearer 鉴权头" };
const credential: Shape = { test: (v) => string(v) && v.trim().length > 0, expected: "非空鉴权值" };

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

function counts(emit: Emit, rule: Rule, usage: unknown, input: string, output: string, total = false, prefix = "usage"): void {
  if (field(emit, rule, prefix, usage, object) && isObj(usage)) {
    field(emit, rule, `${prefix}.${input}`, usage[input], tokens);
    field(emit, rule, `${prefix}.${output}`, usage[output], tokens);
    if (total) field(emit, rule, `${prefix}.total_tokens`, usage.total_tokens, tokens);
  }
}

function inspectError(rule: Rule, body: unknown, emit: Emit, status?: number): void {
  if (status !== undefined) emit(rule, MATCH, `HTTP ${status}`);
  if (!isObj(body)) { field(emit, rule, "响应体", body, object); return; }
  if (rule === messages.error) field(emit, rule, "type", body.type, errorType);
  if (!field(emit, rule, "error", body.error, object)) return;
  const error: Obj = body.error;
  field(emit, rule, "error.message", error.message, text);
  if (rule === google.error) {
    field(emit, rule, "error.code", error.code, int);
    if (status !== undefined && integer(error.code) && error.code !== status) emit(rule, WRONG, `error.code=${error.code}，应与 HTTP ${status} 相同`);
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

function httpErrorRule(protocol: Protocol, status: number, contentType: unknown, url?: URL): Rule | undefined {
  if (!integer(status) || status < 400 || status > 599) return;
  if (protocol === "anthropic_messages") return messages.error;
  if (protocol === "gemini_generate") return google.error;
  const path = url?.pathname;
  if (protocol === "openai_chat" && path && /\/v1\/chat\/completions\/?$/.test(path) &&
    (status === 400 || status === 401 && mime(contentType) !== "text/plain" || status === 404 || status === 429 || status === 500 || status === 503)) return chatHttpError;
  if (protocol === "openai_responses" && path && /\/v1\/responses\/?$/.test(path) &&
    (status === 400 || status === 404 || status === 429 || status === 503)) return responsesHttpError;
  return undefined;
}

function inspectHttpError(protocol: Protocol, body: unknown, status: number, contentType: unknown, url: URL | undefined, emit: Emit): boolean {
  const rule = httpErrorRule(protocol, status, contentType, url);
  // MIME 已为 JSON，或确实保存了 JSON 容器。空的路由 404 和代理 HTML 不足以确认 API 错误体。
  if (!rule || body === undefined || !jsonMime.test(contentType) && !isObj(body) && !Array.isArray(body)) return false;
  inspectError(rule, body, emit, status);
  if (contentType !== undefined) field(emit, rule, "Content-Type", contentType, jsonMime);
  return true;
}

/** HTTP 错误形状只在该 API 状态绑定结构且留有可以检查的响应体时核对。 */
export function errorIssues(protocol: Protocol, body: unknown, status: number, contentType: unknown, url?: string): string[] {
  const issues = new Set<string>();
  inspectHttpError(protocol, body, status, contentType, httpUrl(url), (_rule, state, path, value, shape) => {
    if (state & DIFF) issues.add(describeField(path, value, shape, state));
  });
  return Array.from(issues);
}

function citation(emit: Emit, rule: Rule, path: string, mark: Obj): void {
  field(emit, rule, `${path}.url`, mark.url, text);
  field(emit, rule, `${path}.title`, mark.title, text);
  field(emit, rule, `${path}.start_index`, mark.start_index, int);
  field(emit, rule, `${path}.end_index`, mark.end_index, int);
}

function chatCall(emit: Emit, rule: Rule, path: string, call: Obj, kind: "function" | "custom", presence: Presence): void {
  const setting = call[kind];
  if (field(emit, rule, `${path}.${kind}`, setting, object, presence)) {
    field(emit, rule, `${path}.${kind}.name`, setting.name, text, presence);
    const argument = kind === "function" ? "arguments" : "input";
    field(emit, rule, `${path}.${kind}.${argument}`, setting[argument], text, presence);
  }
}

function inspectChat(body: Obj, emit: Emit): void {
  field(emit, chat.envelope, "object", body.object, chatCompletion);
  field(emit, chat.envelope, "id", body.id, text);
  field(emit, chat.envelope, "model", body.model, text);
  field(emit, chat.envelope, "created", body.created, int);
  items(emit, chat.envelope, "choices", body.choices, (choice, path) => {
    field(emit, chat.choice, `${path}.index`, choice.index, int);
    field(emit, chat.choice, `${path}.finish_reason`, choice.finish_reason, finishReason);
    if (!field(emit, chat.choice, `${path}.message`, choice.message, object)) return;
    const msg: Obj = choice.message;
    field(emit, chat.choice, `${path}.message.role`, msg.role, assistant);
    field(emit, chat.text, `${path}.message.content`, msg.content, textOrNull);
    field(emit, chat.refusal, `${path}.message.refusal`, msg.refusal, text, "ifNonNull");
    if (choice.finish_reason === "length" || choice.finish_reason === "content_filter") emit(chat.refusal, MATCH, `${path}.finish_reason=${choice.finish_reason}`);
    const callPath = `${path}.message.tool_calls`;
    if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length || choice.finish_reason === "tool_calls") {
      items(emit, chat.call, callPath, msg.tool_calls, (call, key) => {
        field(emit, chat.call, `${key}.id`, call.id, text);
        if (call.type === "function" || call.type === "custom") chatCall(emit, chat.call, key, call, call.type, "required");
        else field(emit, chat.call, `${key}.type`, call.type, toolCallTypes);
      }, choice.finish_reason === "tool_calls" ? "required" : "ifNonNull");
    }
    if (choice.finish_reason === "tool_calls" && Array.isArray(msg.tool_calls) && !msg.tool_calls.length) {
      emit(chat.call, WRONG, "finish_reason=tool_calls，但 choices[].message.tool_calls 为空数组");
    }
    if (field(emit, chat.call, `${path}.message.function_call`, msg.function_call, object, choice.finish_reason === "function_call" ? "required" : "ifNonNull")) {
      field(emit, chat.call, `${path}.message.function_call.name`, msg.function_call.name, text);
      field(emit, chat.call, `${path}.message.function_call.arguments`, msg.function_call.arguments, text);
    }
    const annotations = msg.annotations;
    if (Array.isArray(annotations)) for (const ann of annotations) {
      const key = `${path}.message.annotations[]`;
      if (!isObj(ann)) field(emit, chat.citations, key, ann, object);
      else if (ann.type === "url_citation" && field(emit, chat.citations, `${key}.url_citation`, ann.url_citation, object)) {
        citation(emit, chat.citations, `${key}.url_citation`, ann.url_citation);
      } else if (ann.type !== "url_citation") field(emit, chat.citations, `${key}.type`, ann.type, text);
    } else field(emit, chat.citations, `${path}.message.annotations`, annotations, array, "ifNonNull");
  });
  if (body.usage != null) counts(emit, chat.usage, body.usage, "prompt_tokens", "completion_tokens", true);
  field(emit, chat.reasoningTokens, "usage.completion_tokens_details.reasoning_tokens", body.usage?.completion_tokens_details?.reasoning_tokens, tokens, "ifNonNull");
}

function inspectResponses(body: Obj, emit: Emit, failed = false, errorsOnly = false): void {
  const error: unknown = body.error;
  if (failed || body.status === "failed" || error != null) {
    if (field(emit, responses.failed, "error", error, object) && isObj(error)) {
      field(emit, responses.failed, "error.code", error.code, text);
      field(emit, responses.failed, "error.message", error.message, text);
      field(emit, responses.failed, "error.type", error.type, textOrNull, "optional");
      field(emit, responses.failed, "error.param", error.param, textOrNull, "optional");
    }
    return;
  }
  if (errorsOnly) return;
  field(emit, responses.status, "status", body.status, responseStatus, "optional");
  if (field(emit, responses.status, "incomplete_details", body.incomplete_details, object, "ifNonNull")) {
    field(emit, responses.status, "incomplete_details.reason", body.incomplete_details.reason, text, "optional");
  }
  field(emit, responses.envelope, "object", body.object, responseObject);
  field(emit, responses.envelope, "id", body.id, text);
  field(emit, responses.envelope, "model", body.model, text);
  field(emit, responses.envelope, "created_at", body.created_at, number);
  items(emit, responses.envelope, "output", body.output, (item, path) => {
    field(emit, responses.envelope, `${path}.type`, item.type, text);
    switch (item.type) {
      case "message":
        field(emit, responses.message, "output[type=message].id", item.id, text);
        field(emit, responses.message, "output[type=message].role", item.role, assistant);
        field(emit, responses.message, "output[type=message].status", item.status, itemStatus);
        items(emit, responses.message, "output[type=message].content", item.content, (part, key) => {
          field(emit, responses.message, `${key}.type`, part.type, text);
          if (part.type === "output_text") {
            field(emit, responses.text, "output[].content[type=output_text].text", part.text, text);
            if (Array.isArray(part.annotations)) for (const ann of part.annotations) {
              const path = "output[].content[type=output_text].annotations[]";
              if (!isObj(ann)) field(emit, responses.citations, path, ann, object);
              else if (ann.type === "url_citation") citation(emit, responses.citations, path, ann);
            } else field(emit, responses.citations, "output[].content[type=output_text].annotations", part.annotations, array, "ifNonNull");
          } else if (part.type === "refusal") field(emit, responses.refusal, "output[].content[type=refusal].refusal", part.refusal, text);
        });
        break;
      case "function_call":
        field(emit, responses.call, "output[type=function_call].name", item.name, text);
        field(emit, responses.call, "output[type=function_call].call_id", item.call_id, text);
        field(emit, responses.call, "output[type=function_call].arguments", item.arguments, text);
        field(emit, responses.call, "output[type=function_call].id", item.id, text, "optional");
        break;
      case "web_search_call":
        field(emit, responses.searchCall, "output[type=web_search_call].id", item.id, text);
        field(emit, responses.searchCall, "output[type=web_search_call].status", item.status, text);
        field(emit, responses.searchCall, "output[type=web_search_call].action", item.action, object, "optional");
        break;
      case "reasoning":
        field(emit, responses.thoughts, "output[type=reasoning].id", item.id, text);
        items(emit, responses.thoughts, "output[type=reasoning].summary", item.summary, (part, key) => {
          field(emit, responses.thoughts, `${key}.type`, part.type, summaryText);
          field(emit, responses.thoughts, `${key}.text`, part.text, text);
        });
        field(emit, responses.thoughts, "output[type=reasoning].encrypted_content", item.encrypted_content, textOrNull, "optional");
        break;
    }
  });
  if (body.usage != null) counts(emit, responses.usage, body.usage, "input_tokens", "output_tokens", true);
}

function inspectMessageBlock(block: Obj, path: string, emit: Emit, partial: boolean): void {
  switch (block.type) {
    case "text":
      field(emit, messages.text, `${path}.text`, block.text, text);
      if (!Array.isArray(block.citations) || block.citations.length) {
        items(emit, messages.citations, `${path}.citations`, block.citations, (mar, key) => field(emit, messages.citations, `${key}.type`, mar.type, text), "ifNonNull");
      }
      break;
    case "tool_use":
      field(emit, messages.call, `${path}.id`, block.id, text);
      field(emit, messages.call, `${path}.name`, block.name, text);
      field(emit, messages.call, `${path}.input`, block.input, object);
      break;
    case "thinking":
      field(emit, messages.thoughts, `${path}.thinking`, block.thinking, text);
      field(emit, messages.thoughts, `${path}.signature`, block.signature, text, partial ? "optional" : "required");
      break;
    case "redacted_thinking":
      field(emit, messages.thoughts, `${path}.data`, block.data, text);
      break;
    case "web_search_tool_result":
      field(emit, messages.citations, `${path}.tool_use_id`, block.tool_use_id, text);
      field(emit, messages.citations, `${path}.content`, block.content, objectOrArray);
      break;
  }
}

function inspectMessage(body: Obj, path: string, emit: Emit, partial: boolean): void {
  field(emit, messages.envelope, `${path}type`, body.type, claudeMessage);
  field(emit, messages.envelope, `${path}role`, body.role, assistant);
  field(emit, messages.envelope, `${path}id`, body.id, text);
  field(emit, messages.envelope, `${path}model`, body.model, text);
  items(emit, messages.envelope, `${path}content`, body.content, (block, key) => {
    field(emit, messages.envelope, `${key}.type`, block.type, text);
    inspectMessageBlock(block, key, emit, partial);
  });
  if (!partial) {
    field(emit, messages.stop, "stop_reason", body.stop_reason, claudeStop);
    field(emit, messages.stop, "stop_details", body.stop_details, object, "ifNonNull");
  }
  counts(emit, messages.usage, body.usage, "input_tokens", "output_tokens", false, `${path}usage`);
}

const isBlocked = (value: unknown): boolean => string(value) && !!value && value !== "BLOCK_REASON_UNSPECIFIED";
const gemFinished = (value: unknown): boolean => string(value) && !!value && value !== "FINISH_REASON_UNSPECIFIED";
function inspectGemini(body: Obj, emit: Emit, partial: boolean, onCandidate?: (candidate: Obj, finish: unknown, index: number) => void): void {
  const feedback = g(body, "promptFeedback", "prompt_feedback");
  const blocked = g(feedback, "blockReason", "block_reason");
  const usage = g(body, "usageMetadata", "usage_metadata");
  field(emit, google.candidates, "promptFeedback", feedback, object, "ifNonNull");
  field(emit, google.candidates, "promptFeedback.blockReason", blocked, text, "ifNonNull");
  let index = 0;
  items(emit, google.candidates, "candidates", body.candidates, (candidate, path) => {
    const finish = g(candidate, "finishReason", "finish_reason");
    onCandidate?.(candidate, finish, index++);
    field(emit, google.finish, `${path}.finishReason`, finish, text, "ifNonNull");
    const content: unknown = candidate.content;
    if (isObj(content)) {
      if (!Array.isArray(content.parts)) field(emit, google.text, `${path}.content.parts`, content.parts, array, "ifNonNull");
      else for (const part of content.parts) {
        const key = `${path}.content.parts[]`;
        if (!isObj(part)) { field(emit, google.text, key, part, object); continue; }
        field(emit, google.text, `${key}.text`, part.text, text, "ifNonNull");
        const call = g(part, "functionCall", "function_call");
        if (field(emit, google.call, `${key}.functionCall`, call, object, "ifNonNull") && isObj(call)) {
          field(emit, google.call, `${key}.functionCall.name`, call.name, text);
          field(emit, google.call, `${key}.functionCall.args`, call.args, object, "ifNonNull");
          field(emit, google.call, `${key}.functionCall.id`, call.id, text, "ifNonNull");
        }
        field(emit, google.thoughts, `${key}.thought`, part.thought, boolean, "ifNonNull");
        field(emit, google.thoughts, `${key}.thoughtSignature`, g(part, "thoughtSignature", "thought_signature"), text, "ifNonNull");
      }
    } else if (content != null) field(emit, google.text, `${path}.content`, content, object);
    const grounding = g(candidate, "groundingMetadata", "grounding_metadata");
    if (field(emit, google.citations, `${path}.groundingMetadata`, grounding, object, "ifNonNull")) {
      field(emit, google.citations, `${path}.groundingMetadata.groundingChunks`, g(grounding, "groundingChunks", "grounding_chunks"), array, "ifNonNull");
      field(emit, google.citations, `${path}.groundingMetadata.groundingSupports`, g(grounding, "groundingSupports", "grounding_supports"), array, "ifNonNull");
    }
  }, partial || isBlocked(blocked) ? "optional" : "required");
  if (field(emit, google.usage, "usageMetadata", usage, object, "ifNonNull")) {
    field(emit, google.usage, "usageMetadata.promptTokenCount", g(usage, "promptTokenCount", "prompt_token_count"), tokens, "ifNonNull");
    field(emit, google.usage, "usageMetadata.candidatesTokenCount", g(usage, "candidatesTokenCount", "candidates_token_count"), tokens, "ifNonNull");
    field(emit, google.usage, "usageMetadata.totalTokenCount", g(usage, "totalTokenCount", "total_token_count"), tokens, "ifNonNull");
  }
}

const responsesTerminal: Readonly<Record<string, true>> = { "response.completed": true, "response.incomplete": true, "response.failed": true };
const responsesDelta: Readonly<Record<string, true>> = { "response.output_text.delta": true, "response.refusal.delta": true, "response.function_call_arguments.delta": true };
const messageDeltaFields: Readonly<Record<string, string>> = {
  text_delta: "text", input_json_delta: "partial_json", thinking_delta: "thinking", signature_delta: "signature",
};
type UsageCoverage = { interrupted: number; unrequested: number; unknown: number };

function inspectStream(protocol: Protocol, events: readonly unknown[], requestBody: unknown, interrupted: boolean, emit: Emit, usageCoverage: UsageCoverage, errorsOnly: boolean): void {
  const finished = new Map<number, boolean>();
  let doneCount = 0;
  let doneAt = -1;
  let failed = false;
  let started = 0;
  let stopped = 0;
  let stopReason: unknown;
  let messageDelta = 0;
  let blocked = false;
  let terminal = 0;
  let lastChunk: Obj | undefined;
  let lastChunkIndex = -1;
  let badChatFinish: unknown;
  let nonNullUsage = 0;
  let usageWithChoices = 0;
  let usageWithoutChoicesArray = 0;
  let omittedUsage = 0;
  const frameRule = protocol === "openai_chat" ? chat.chunk : protocol === "openai_responses" ? responses.event : protocol === "anthropic_messages" ? messages.event : google.chunk;
  const usageRequested = isObj(requestBody) && requestBody.stream_options?.include_usage === true;
  for (const [i, event] of events.entries()) {
    const data = isObj(event) ? event.data : undefined;
    const eventName = isObj(event) ? event.event : undefined;
    if (data === "[DONE]") {
      doneCount++;
      doneAt = i;
      if (!errorsOnly && (protocol === "anthropic_messages" || protocol === "gemini_generate")) emit(frameRule, WRONG, "收到未在此协议定义的 [DONE] 数据帧");
      continue;
    }
    const value = string(data) ? decodedJson(data) : undefined;
    const type = isObj(value) ? value.type : undefined;
    const error = eventName === "error" || type === "error" || isObj(value) && value.error != null;
    const failedResponse = protocol === "openai_responses" && type === "response.failed";
    if (error) failed = true;
    if (errorsOnly && !error && !failedResponse) continue;
    if (error) {
      if (protocol === "anthropic_messages") inspectError(messages.error, value, emit);
      else if (protocol === "gemini_generate") inspectError(google.error, value, emit);
      else if (protocol === "openai_responses" && (type === "error" || eventName === "error")) {
        if (isObj(value)) {
          field(emit, responses.streamError, "data.type", type, errorType);
          field(emit, responses.streamError, "data.message", value.message, text);
          field(emit, responses.streamError, "data.code", value.code, textOrNull);
          field(emit, responses.streamError, "data.param", value.param, textOrNull);
          field(emit, responses.streamError, "data.sequence_number", value.sequence_number, int);
        } else field(emit, responses.streamError, "data", value, object);
      }
      // Chat 的 HTTP ErrorResponse 未绑定 SSE 错误帧。
      if (protocol !== "anthropic_messages" || errorsOnly) continue;
    }
    if (!isObj(value)) { field(emit, frameRule, "data", value, object); continue; }
    if (protocol === "openai_chat") {
      lastChunk = value;
      lastChunkIndex = i;
      if (value.usage != null) {
        nonNullUsage++;
        if (!Array.isArray(value.choices)) usageWithoutChoicesArray++;
        else if (value.choices.length) usageWithChoices++;
        field(emit, chat.reasoningTokens, "usage.completion_tokens_details.reasoning_tokens", value.usage?.completion_tokens_details?.reasoning_tokens, tokens, "ifNonNull");
      } else if (value.usage === undefined) omittedUsage++;
      field(emit, chat.chunk, "data.object", value.object, chatChunk);
      field(emit, chat.chunk, "data.id", value.id, text);
      field(emit, chat.chunk, "data.model", value.model, text);
      field(emit, chat.chunk, "data.created", value.created, int);
      items(emit, chat.chunk, "data.choices", value.choices, (choice, path) => {
        const { index, finish_reason: reason, delta } = choice;
        if (integer(index)) finished.set(index, !!finished.get(index) || finishReason.test(reason));
        if (reason === "error") failed = true;
        else if (reason != null && !finishReason.test(reason)) badChatFinish ??= reason;
        field(emit, chat.chunk, `${path}.index`, index, int);
        if (!field(emit, chat.chunk, `${path}.delta`, delta, object)) return;
        field(emit, chat.delta, `${path}.delta.content`, delta.content, text, "ifNonNull");
        field(emit, chat.delta, `${path}.delta.refusal`, delta.refusal, text, "ifNonNull");
        items(emit, chat.delta, `${path}.delta.tool_calls`, delta.tool_calls, (call, key) => {
          field(emit, chat.delta, `${key}.index`, call.index, int);
          field(emit, chat.delta, `${key}.id`, call.id, text, "optional");
          chatCall(emit, chat.delta, key, call, call.type === "custom" || isObj(call.custom) ? "custom" : "function", "optional");
        }, "ifNonNull");
        if (field(emit, chat.delta, `${path}.delta.function_call`, delta.function_call, object, "ifNonNull")) {
          field(emit, chat.delta, `${path}.delta.function_call.name`, delta.function_call.name, text, "optional");
          field(emit, chat.delta, `${path}.delta.function_call.arguments`, delta.function_call.arguments, text, "optional");
        }
      });
    } else if (protocol === "openai_responses") {
      if (!errorsOnly) {
        field(emit, responses.event, "data.type", type, text);
        field(emit, responses.event, "data.sequence_number", value.sequence_number, int);
        if (eventName !== undefined && eventName !== "message" && eventName !== type) emit(responses.event, WRONG, "SSE event 名与 data.type 不一致");
      }
      if (!errorsOnly && string(type) && Object.hasOwn(responsesDelta, type)) field(emit, responses.delta, `${type}.delta`, value.delta, text);
      if (string(type) && Object.hasOwn(responsesTerminal, type)) {
        terminal++;
        if (!errorsOnly) emit(responses.end, MATCH, `收到终止事件 ${type}`);
        const rule = errorsOnly ? responses.failed : responses.end;
        if (field(emit, rule, `${type}.response`, value.response, object)) inspectResponses(value.response, emit, failedResponse, errorsOnly);
      }
    } else if (protocol === "anthropic_messages") {
      if (!errorsOnly) {
        field(emit, messages.event, "data.type", type, text);
        if (eventName === undefined) emit(messages.event, MISSING, "未出现 SSE event 名，Claude 事件需要显式命名");
        else if (eventName !== type) emit(messages.event, WRONG, "SSE event 名与 data.type 不一致");
      }
      if (error) continue;
      if (type === "message_start") {
        if (started || messageDelta || stopped) emit(messages.end, WRONG, "message_start 重复或出现在 message_delta / message_stop 之后");
        started++;
        if (field(emit, messages.envelope, "message_start.message", value.message, object)) inspectMessage(value.message, "message_start.message.", emit, true);
      } else if (type === "message_delta") {
        if (!started || stopped) emit(messages.end, WRONG, "message_delta 应位于 message_start 与 message_stop 之间");
        messageDelta++;
        if (value.delta?.stop_reason != null) stopReason = value.delta.stop_reason;
        field(emit, messages.stop, "message_delta.delta.stop_details", value.delta?.stop_details, object, "ifNonNull");
        field(emit, messages.streamUsage, "message_delta.usage.output_tokens", value.usage?.output_tokens, tokens);
      } else if (type === "message_stop") {
        if (stopped || !started || !messageDelta) emit(messages.end, WRONG, "message_stop 重复，或此前没有 message_start / message_delta");
        stopped++;
      } else if (type === "content_block_start") {
        field(emit, messages.event, "content_block_start.index", value.index, int);
        if (field(emit, messages.event, "content_block_start.content_block", value.content_block, object)) {
          field(emit, messages.event, "content_block_start.content_block.type", value.content_block.type, text);
          inspectMessageBlock(value.content_block, "content_block_start.content_block", emit, true);
        }
      } else if (type === "content_block_delta") {
        const delta: unknown = value.delta;
        field(emit, messages.delta, "content_block_delta.index", value.index, int);
        if (field(emit, messages.delta, "content_block_delta.delta", delta, object) && isObj(delta)) {
          field(emit, messages.delta, "content_block_delta.delta.type", delta.type, text);
          if (string(delta.type) && Object.hasOwn(messageDeltaFields, delta.type)) {
            const key = messageDeltaFields[delta.type]!;
            field(emit, messages.delta, `content_block_delta.delta.${key}`, delta[key], text);
          }
          if (delta.type === "citations_delta") field(emit, messages.citations, "content_block_delta.delta.citation", delta.citation, object);
        }
      }
    } else {
      field(emit, google.chunk, "data", value, object);
      blocked ||= isBlocked(g(g(value, "promptFeedback", "prompt_feedback"), "blockReason", "block_reason"));
      inspectGemini(value, emit, true, (candidate, finish, position) => {
        // 同一候选跨帧按 index 关联，索引省略时保留数组位置。
        const index = integer(candidate.index) ? candidate.index : position;
        finished.set(index, !!finished.get(index) || gemFinished(finish));
      });
    }
  }
  if (errorsOnly) return;
  let incomplete = 0;
  for (const complete of finished.values()) if (!complete) incomplete++;
  if (protocol === "openai_chat") {
    const complete = !interrupted && !failed && doneCount === 1 && doneAt === events.length - 1;
    if (!failed && !interrupted) {
      field(emit, chat.end, "data.choices[].finish_reason", badChatFinish, finishReason, "optional");
      emit(chat.end, doneCount === 0 || incomplete ? MISSING : complete ? MATCH : WRONG,
        `已记录 ${doneCount} 个 [DONE]，${finished.size} 个候选中 ${incomplete} 个没有有效 finish_reason。预期 [DONE] 只出现一次且位于数据末尾`);
    }
    if (usageRequested && complete) {
      const last = lastChunk?.usage;
      const choices = lastChunk?.choices;
      const lastHasUsage = last != null && lastChunkIndex === doneAt - 1;
      const final = !lastHasUsage ? "没有非 null usage" : Array.isArray(choices) && choices.length === 0 ? "有 choices=[]（空数组）" : `的 choices ${display(choices)}`;
      const summary = `include_usage=true。${nonNullUsage} 个帧的 usage 非 null，其中 ${usageWithChoices} 个同时带有非空 choices${usageWithoutChoicesArray ? `，另有 ${usageWithoutChoicesArray} 个未提供 choices 数组` : ""}。[DONE] 前一帧${final}`;
      emit(chat.streamUsage, nonNullUsage === 0 ? MISSING : nonNullUsage !== 1 || !lastHasUsage || !Array.isArray(choices) || choices.length > 0 ? WRONG : MATCH, summary);
      if (lastHasUsage) counts(emit, chat.streamUsage, last, "prompt_tokens", "completion_tokens", true, "末帧 usage");
      if (omittedUsage) emit(chat.streamUsage, MISSING, `${omittedUsage} 个数据帧没有 usage 键，开启 include_usage 后中间帧应显式给出 null`);
    } else if (usageRequested) usageCoverage.interrupted++;
    else if (!hasWireBody(requestBody)) usageCoverage.unknown++;
    else usageCoverage.unrequested++;
  } else if (protocol === "openai_responses") {
    if (!interrupted && !failed && !terminal) emit(responses.end, MISSING, "已保存的数据中没有 response.completed、response.incomplete 或 response.failed 终止事件");
  } else if (protocol === "anthropic_messages") {
    if (!interrupted && !failed) {
      const state = !started || !messageDelta || !stopped ? MISSING : started !== 1 || stopped !== 1 ? WRONG : MATCH;
      emit(messages.end, state, `message_start ${started} 个，message_delta ${messageDelta} 个，message_stop ${stopped} 个`);
      if (stopped) field(emit, messages.stop, "message_delta.delta.stop_reason", stopReason, claudeStop);
    }
  } else if (!interrupted && !failed) {
    emit(google.end, blocked || finished.size > 0 && !incomplete ? MATCH : MISSING,
      `读到 EOF。${finished.size} 个候选中 ${incomplete} 个没有有效 finishReason${blocked ? "。收到 promptFeedback.blockReason 拦截反馈" : ""}`);
  }
}

function decodedJson(raw: string): unknown {
  const parsed = tryJson(raw);
  return parsed.ok ? parsed.value : raw;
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
  if (probe.auth === "invalid" || probe.capability === "identity.error_wording" ||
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
  if (status >= 400) {
    coverage.error++;
    // 辅助端点没有生成端点的 OpenAI 路径绑定。Claude 错误格式覆盖 API，Gemini 引用只覆盖生成。
    const rule = aux && (protocol !== "anthropic_messages" || !error) ? undefined : httpErrorRule(protocol, status, type, url);
    if (events && !aux) inspectStream(protocol, events, requestBody, interrupted, emit, coverage.usage, true);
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
    if (events) inspectStream(protocol, events, requestBody, interrupted, emit, coverage.usage, true);
    else if (nativeFailure && isObj(json)) inspectResponses(json, emit, false, true);
    return;
  }
  if (geminiStreamRoute && url?.searchParams.get("alt") !== "sse" && !sse && !events?.length) {
    if (Array.isArray(json)) {
      coverage.jsonStreams++;
      items(emit, google.candidates, "流式 JSON 响应", json, (body) => inspectGemini(body, emit, true));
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
      inspectStream(protocol, events, requestBody, interrupted, emit, coverage.usage, false);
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
  if (protocol === "openai_chat") inspectChat(json, emit);
  else if (protocol === "openai_responses") inspectResponses(json, emit);
  else if (protocol === "anthropic_messages") inspectMessage(json, "", emit, false);
  else inspectGemini(json, emit, false);
}

function display(value: unknown): string {
  if (value === undefined) return "未出现";
  if (value === null) return "为 null";
  if (typeof value === "boolean") return `为 ${value}`;
  if (typeof value === "number") return integer(value) ? "是整数" : "是数字";
  if (string(value)) return value.length ? "是字符串" : "是空字符串";
  if (Array.isArray(value)) return `是数组（${value.length} 项）`;
  return isObj(value) ? "是对象" : "无法读取类型";
}

function describeField(path: string, value: unknown, shape: Shape | undefined, state: number): string {
  if (!shape) return path;
  const show = shape.show?.(value);
  return `${path}${show === undefined ? ` ${display(value)}` : `=${show}`}${state & DIFF ? `，应为${shape.expected}` : ""}`;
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
