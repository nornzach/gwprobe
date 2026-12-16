import type { Obj } from "../types.ts";
import { isObj } from "../util.ts";
import {
  MATCH, MISSING, WRONG,
  array, assistant, boolean, chat, chatChunk, chatCompletion, chatRoles,
  finishReason, int, integer, object, string, text, textOrNull, tokens, toolCallTypes, topLogprobs,
  type Emit,
} from "../wire_catalog.ts";
import { chatCall, citation, content, counts, decodedJson, display, field, hasWireBody, items, type StreamContext } from "./common.ts";

export function inspectChatRequest(body: Obj, emit: Emit): void {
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
}

export function inspectChatResponse(body: Obj, emit: Emit): void {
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

export function inspectChatStream(events: readonly unknown[], ctx: StreamContext, emit: Emit): void {
  const { interrupted, usageCoverage, errorsOnly, requestBody } = ctx;
  const finished = new Map<number, boolean>();
  let doneCount = 0;
  let doneAt = -1;
  let failed = false;
  let lastChunk: Obj | undefined;
  let lastChunkIndex = -1;
  let badChatFinish: unknown;
  let nonNullUsage = 0;
  let usageWithChoices = 0;
  let usageWithoutChoicesArray = 0;
  let omittedUsage = 0;
  const usageRequested = isObj(requestBody) && requestBody.stream_options?.include_usage === true;

  for (const [i, event] of events.entries()) {
    const data = isObj(event) ? event.data : undefined;
    const eventName = isObj(event) ? event.event : undefined;
    if (data === "[DONE]") {
      doneCount++;
      doneAt = i;
      continue;
    }
    const value = string(data) ? decodedJson(data) : undefined;
    const type = isObj(value) ? value.type : undefined;
    const error = eventName === "error" || type === "error" || isObj(value) && value.error != null;
    if (error) failed = true;
    if (errorsOnly) continue;
    // Chat 的 HTTP ErrorResponse 未绑定 SSE 错误帧。
    if (error) continue;
    if (!isObj(value)) { field(emit, chat.chunk, "data", value, object); continue; }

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
  }
  if (errorsOnly) return;

  let incomplete = 0;
  for (const complete of finished.values()) if (!complete) incomplete++;
  const complete = !interrupted && !failed && doneCount === 1 && doneAt === events.length - 1;
  if (!failed && !interrupted) {
    field(emit, chat.end, "data.choices[].finish_reason", badChatFinish, finishReason, "optional");
    emit(chat.end, doneCount === 0 || finished.size === 0 || incomplete ? MISSING : complete ? MATCH : WRONG,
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
}
