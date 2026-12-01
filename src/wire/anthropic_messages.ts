import type { Obj } from "../types.ts";
import { isObj } from "../util.ts";
import {
  MATCH, MISSING, WRONG,
  array, assistant, boolean, claudeMessage, claudeRoles, claudeStop, int, messages,
  object, objectOrArray, searchName, string, text, tokens,
  type Emit,
} from "../wire_catalog.ts";
import { content, counts, decodedJson, field, inspectError, items, type StreamContext } from "./common.ts";

const messageDeltaFields: Readonly<Record<string, string>> = {
  text_delta: "text", input_json_delta: "partial_json", thinking_delta: "thinking", signature_delta: "signature",
};

export function inspectMessagesRequest(body: Obj, emit: Emit): void {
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

export function inspectMessagesResponse(body: Obj, path: string, emit: Emit, partial: boolean): void {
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

export function inspectMessagesStream(events: readonly unknown[], ctx: StreamContext, emit: Emit): void {
  const { interrupted, errorsOnly } = ctx;
  let failed = false;
  let started = 0;
  let stopped = 0;
  let stopReason: unknown;
  let messageDelta = 0;

  for (const event of events) {
    const data = isObj(event) ? event.data : undefined;
    const eventName = isObj(event) ? event.event : undefined;
    if (data === "[DONE]") {
      if (!errorsOnly) emit(messages.event, WRONG, "收到未在此协议定义的 [DONE] 数据帧");
      continue;
    }
    const value = string(data) ? decodedJson(data) : undefined;
    const type = isObj(value) ? value.type : undefined;
    const error = eventName === "error" || type === "error" || isObj(value) && value.error != null;
    if (error) failed = true;
    if (errorsOnly && !error) continue;
    if (error) {
      inspectError(messages.error, value, emit);
      if (errorsOnly) continue;
    }
    if (!isObj(value)) { field(emit, messages.event, "data", value, object); continue; }

    if (!errorsOnly) {
      field(emit, messages.event, "data.type", type, text);
      if (eventName === undefined) emit(messages.event, MISSING, "未出现 SSE event 名，Claude 事件需要显式命名");
      else if (eventName !== type) emit(messages.event, WRONG, "SSE event 名与 data.type 不一致");
    }
    if (error) continue;
    if (type === "message_start") {
      if (started || messageDelta || stopped) emit(messages.end, WRONG, "message_start 重复或出现在 message_delta / message_stop 之后");
      started++;
      if (field(emit, messages.envelope, "message_start.message", value.message, object)) inspectMessagesResponse(value.message, "message_start.message.", emit, true);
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
  }
  if (!errorsOnly && !interrupted && !failed) {
    const state = !started || !messageDelta || !stopped ? MISSING : started !== 1 || stopped !== 1 ? WRONG : MATCH;
    emit(messages.end, state, `message_start ${started} 个，message_delta ${messageDelta} 个，message_stop ${stopped} 个`);
    if (stopped) field(emit, messages.stop, "message_delta.delta.stop_reason", stopReason, claudeStop);
  }
}
