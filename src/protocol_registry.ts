// 协议元数据单一事实源：集中维护各入站协议的名称、端点、文档、角色/推理枚举与字段路径，
// 供 wire_catalog、probe_describe、protocols/index 与 signals 共同派生，避免信息散落。
import type { Protocol } from "./types.ts";

export const ALL_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface ProtocolMeta {
  name: string;
  endpoint: string;
  docUrl: string;
  catalogUrl?: string;
  toolDocUrl: string;
  envelope: "openai" | "anthropic" | "google";
  argumentsWireType: "string" | "object";
  roles: readonly string[];
  efforts: readonly string[];
  temperatureMax: number;
  responseIdField: "id" | "responseId";
  finishPath: string;
  textPath: string;
  searchPath: string;
  toolCallSpec: string;
}

const OAI = "https://developers.openai.com/api/docs/guides/";
const CLAUDE = "https://platform.claude.com/docs/en/";
const GEM = "https://aistudio.google.com/docs/";

export const PROTOCOL_META = {
  openai_chat: {
    name: "OpenAI Chat Completions",
    endpoint: "POST /v1/chat/completions",
    docUrl: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
    toolDocUrl: OAI + "function-calling",
    envelope: "openai",
    argumentsWireType: "string",
    roles: ["developer", "system", "user", "assistant", "tool", "function"],
    efforts: ALL_EFFORTS,
    temperatureMax: 2,
    responseIdField: "id",
    finishPath: "choices[].finish_reason",
    textPath: "choices[].message.content",
    searchPath: "choices[].message.annotations[].url_citation",
    toolCallSpec: "choices[].message.tool_calls[] 的 function.arguments 是 JSON 字符串",
  },
  openai_responses: {
    name: "OpenAI Responses",
    endpoint: "POST /v1/responses",
    docUrl: "https://developers.openai.com/api/reference/resources/responses/methods/create",
    toolDocUrl: OAI + "function-calling",
    envelope: "openai",
    argumentsWireType: "string",
    roles: ["system", "developer", "user", "assistant"],
    efforts: ALL_EFFORTS,
    temperatureMax: 2,
    responseIdField: "id",
    finishPath: "status",
    textPath: "output[].content[] 中的 output_text",
    searchPath: "output[] 的 web_search_call 和 output_text.annotations 中的 url_citation",
    toolCallSpec: "output[] 的 function_call 带 call_id、name 和 JSON 字符串 arguments",
  },
  anthropic_messages: {
    name: "Anthropic Messages",
    endpoint: "POST /v1/messages",
    docUrl: CLAUDE + "api/messages",
    catalogUrl: CLAUDE + "api/messages#create-a-message",
    toolDocUrl: CLAUDE + "agents-and-tools/tool-use/handle-tool-calls",
    envelope: "anthropic",
    argumentsWireType: "object",
    roles: ["system", "user", "assistant"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
    temperatureMax: 1,
    responseIdField: "id",
    finishPath: "stop_reason",
    textPath: "content[] 中的 text 块",
    searchPath: "content[] 的 server_tool_use、web_search_tool_result 以及文本块中的 citations",
    toolCallSpec: "content[] 的 tool_use 带 id、name 和对象 input",
  },
  gemini_generate: {
    name: "Gemini GenerateContent",
    endpoint: "POST /v1beta/models/{model}:generateContent · POST /v1beta/models/{model}:streamGenerateContent?alt=sse",
    docUrl: "https://aistudio.google.com/api-reference/generate-content/generate-content",
    catalogUrl: "https://ai.google.dev/api/generate-content",
    toolDocUrl: GEM + "function-calling",
    envelope: "google",
    argumentsWireType: "object",
    roles: ["user", "model"],
    efforts: ["minimal", "low", "medium", "high", "xhigh"],
    temperatureMax: 2,
    responseIdField: "responseId",
    finishPath: "candidates[].finishReason",
    textPath: "candidates[].content.parts[].text",
    searchPath: "candidates[].groundingMetadata 的 groundingChunks 和 groundingSupports",
    toolCallSpec: "candidates[].content.parts[] 的 functionCall 带 name，参数以 args 对象表示",
  },
} as const satisfies Record<Protocol, ProtocolMeta>;

export function mapProtocols<T>(fn: (protocol: Protocol, meta: ProtocolMeta) => T): Record<Protocol, T> {
  return {
    openai_chat: fn("openai_chat", PROTOCOL_META.openai_chat),
    anthropic_messages: fn("anthropic_messages", PROTOCOL_META.anthropic_messages),
    openai_responses: fn("openai_responses", PROTOCOL_META.openai_responses),
    gemini_generate: fn("gemini_generate", PROTOCOL_META.gemini_generate),
  };
}
