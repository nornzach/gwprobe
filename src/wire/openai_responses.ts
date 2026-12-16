import type { Obj } from "../types.ts";
import { isObj } from "../util.ts";
import {
  MATCH, MISSING, WRONG,
  array, assistant, boolean, errorType, int, itemStatus, number, object,
  responseObject, responseStatus, responses, responsesRoles, string, summaryText, text, textOrNull,
  type Emit,
} from "../wire_catalog.ts";
import { citation, content, counts, decodedJson, field, items, type StreamContext } from "./common.ts";

const responsesTerminal: Readonly<Record<string, true>> = { "response.completed": true, "response.incomplete": true, "response.failed": true };
const responsesDelta: Readonly<Record<string, true>> = { "response.output_text.delta": true, "response.refusal.delta": true, "response.function_call_arguments.delta": true };

export function inspectResponsesRequest(body: Obj, emit: Emit): void {
  field(emit, responses.model, "model", body.model, text, "ifNonNull");
  if (string(body.input)) field(emit, responses.input, "input", body.input, text);
  else items(emit, responses.input, "input", body.input, (item, path) => {
    if (item.role !== undefined || item.type === "message") field(emit, responses.input, `${path}.role`, item.role, responsesRoles);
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
}

export function inspectResponsesResponse(body: Obj, emit: Emit, failed = false, errorsOnly = false): void {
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
              const annPath = "output[].content[type=output_text].annotations[]";
              if (!isObj(ann)) field(emit, responses.citations, annPath, ann, object);
              else if (ann.type === "url_citation") citation(emit, responses.citations, annPath, ann);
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

export function inspectResponsesStream(events: readonly unknown[], ctx: StreamContext, emit: Emit): void {
  const { interrupted, errorsOnly } = ctx;
  let failed = false;
  let terminal = 0;

  for (const event of events) {
    const data = isObj(event) ? event.data : undefined;
    const eventName = isObj(event) ? event.event : undefined;
    if (data === "[DONE]") continue;
    const value = string(data) ? decodedJson(data) : undefined;
    const type = isObj(value) ? value.type : undefined;
    const error = eventName === "error" || type === "error" || isObj(value) && value.error != null;
    const failedResponse = type === "response.failed";
    if (error) failed = true;
    if (errorsOnly && !error && !failedResponse) continue;
    if (error) {
      if (type === "error" || eventName === "error" || (isObj(value) && value.error != null)) {
        if (isObj(value)) {
          const errSrc = isObj(value.error) ? value.error : value;
          field(emit, responses.streamError, "data.type", type, errorType);
          field(emit, responses.streamError, "data.message", errSrc.message, text);
          field(emit, responses.streamError, "data.code", errSrc.code, textOrNull);
          field(emit, responses.streamError, "data.param", errSrc.param, textOrNull);
          field(emit, responses.streamError, "data.sequence_number", value.sequence_number, int);
        } else field(emit, responses.streamError, "data", value, object);
      }
      continue;
    }
    if (!isObj(value)) { field(emit, responses.event, "data", value, object); continue; }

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
      if (field(emit, rule, `${type}.response`, value.response, object)) inspectResponsesResponse(value.response, emit, failedResponse, errorsOnly);
    }
  }
  if (!errorsOnly && !interrupted && !failed && !terminal) {
    emit(responses.end, MISSING, "已保存的数据中没有 response.completed、response.incomplete 或 response.failed 终止事件");
  }
}
