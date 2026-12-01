import type { Obj } from "../types.ts";
import { isObj } from "../util.ts";
import {
  MATCH, MISSING, WRONG,
  array, boolean, geminiRoles, google, integer, jsonSchema, object, string, text, tokens,
  type Emit,
} from "../wire_catalog.ts";
import { decodedJson, field, g, inspectError, items, type StreamContext } from "./common.ts";

const isBlocked = (value: unknown): boolean => string(value) && !!value && value !== "BLOCK_REASON_UNSPECIFIED";
const gemFinished = (value: unknown): boolean => string(value) && !!value && value !== "FINISH_REASON_UNSPECIFIED";

export function inspectGeminiRequest(body: Obj, emit: Emit): void {
  items(emit, google.contents, "contents", body.contents, (item, path) => {
    field(emit, google.contents, `${path}.role`, item.role, geminiRoles, "ifNonNull");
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
}

export function inspectGeminiResponse(body: Obj, emit: Emit, partial: boolean, onCandidate?: (candidate: Obj, finish: unknown, index: number) => void): void {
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

export function inspectGeminiStream(events: readonly unknown[], ctx: StreamContext, emit: Emit): void {
  const { interrupted, errorsOnly } = ctx;
  const finished = new Map<number, boolean>();
  let failed = false;
  let blocked = false;

  for (const event of events) {
    const data = isObj(event) ? event.data : undefined;
    const eventName = isObj(event) ? event.event : undefined;
    if (data === "[DONE]") {
      if (!errorsOnly) emit(google.chunk, WRONG, "收到未在此协议定义的 [DONE] 数据帧");
      continue;
    }
    const value = string(data) ? decodedJson(data) : undefined;
    const type = isObj(value) ? value.type : undefined;
    const error = eventName === "error" || type === "error" || isObj(value) && value.error != null;
    if (error) failed = true;
    if (errorsOnly && !error) continue;
    if (error) {
      inspectError(google.error, value, emit);
      continue;
    }
    if (!isObj(value)) { field(emit, google.chunk, "data", value, object); continue; }

    field(emit, google.chunk, "data", value, object);
    blocked ||= isBlocked(g(g(value, "promptFeedback", "prompt_feedback"), "blockReason", "block_reason"));
    inspectGeminiResponse(value, emit, true, (candidate, finish, position) => {
      // 同一候选跨帧按 index 关联，索引省略时保留数组位置。
      const index = integer(candidate.index) ? candidate.index : position;
      finished.set(index, !!finished.get(index) || gemFinished(finish));
    });
  }
  if (!errorsOnly && !interrupted && !failed) {
    let incomplete = 0;
    for (const complete of finished.values()) if (!complete) incomplete++;
    emit(google.end, blocked || finished.size > 0 && !incomplete ? MATCH : MISSING,
      `读到 EOF。${finished.size} 个候选中 ${incomplete} 个没有有效 finishReason${blocked ? "。收到 promptFeedback.blockReason 拦截反馈" : ""}`);
  }
}
