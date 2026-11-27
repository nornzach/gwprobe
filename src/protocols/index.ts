import type { Protocol } from "../types.ts";
import { anthropicMessages } from "./anthropic_messages.ts";
import type { Adapter } from "./common.ts";
import { geminiGenerate } from "./gemini_generate.ts";
import { openaiChat } from "./openai_chat.ts";
import { openaiResponses } from "./openai_responses.ts";

export const ADAPTERS: Record<Protocol, Adapter> = {
  openai_chat: openaiChat,
  anthropic_messages: anthropicMessages,
  openai_responses: openaiResponses,
  gemini_generate: geminiGenerate,
};

/** 每个入站协议"应该"返回的错误信封 */
export const EXPECTED_ENVELOPE: Record<Protocol, string> = {
  openai_chat: "openai",
  anthropic_messages: "anthropic",
  openai_responses: "openai",
  gemini_generate: "google",
};

/** wire 上工具参数的规定类型 */
export const ARGUMENTS_WIRE_TYPE: Record<Protocol, string> = {
  openai_chat: "string",
  anthropic_messages: "object",
  openai_responses: "string",
  gemini_generate: "object",
};

/** 请求体里是否要求流式（Gemini 的流式不在 body 里，用内部标记 __stream） */
export function wantsStream(body: Record<string, any>): boolean {
  return body.stream === true || body.__stream === true;
}

export type { Adapter, RequestSummary } from "./common.ts";
