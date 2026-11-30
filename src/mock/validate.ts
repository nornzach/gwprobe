// mock 作为"严格协议校验器"：按官方规则检查网关发来的上游请求。
// error = 真实上游会 400 的问题；warn = 可疑但未证实会被拒。标 UNVERIFIED 的规则尚未实测。
import { checkAnthropicStrict, checkOpenAIStrict, type Violation } from "../schema_rules.ts";
import { ALL_EFFORTS, PARAM_LIMITS, PROTOCOL_EFFORTS, PROTOCOL_ROLES } from "../wire_catalog.ts";
import type { Obj, Protocol } from "../types.ts";
import { isObj } from "../util.ts";

/** 只属于 OpenAI 的字段，出现在 Anthropic 请求里会被拒（Extra inputs are not permitted） */
const OPENAI_ONLY = [
  "parallel_tool_calls",
  "response_format",
  "max_completion_tokens",
  "n",
  "frequency_penalty",
  "presence_penalty",
  "logprobs",
  "top_logprobs",
  "stream_options",
  "seed",
  "logit_bias",
  "reasoning_effort",
];
/** 只属于 Chat Completions 的字段，出现在 Responses 请求里会被拒 */
const CHAT_ONLY = ["messages", "response_format", "max_completion_tokens", "max_tokens"];

export function validateRequest(protocol: Protocol, body: Obj): Violation[] {
  const out: Violation[] = [];
  const E = (msg: string) => out.push({ level: "error", msg });
  const W = (msg: string) => out.push({ level: "warn", msg });
  const prefixed = (vs: Violation[], p: string) => vs.forEach((v) => out.push({ level: v.level, msg: `${p}: ${v.msg}` }));
  if (!body.model && protocol !== "gemini_generate") E("model is required");
  if (protocol === "openai_chat") chat(body, E, W, prefixed);
  else if (protocol === "anthropic_messages") anthropic(body, E, W, prefixed);
  else if (protocol === "gemini_generate") gemini(body, E, W, prefixed);
  else responses(body, E, W, prefixed);
  return out;
}

const EFFORTS: readonly string[] = ALL_EFFORTS;

type Fn = (m: string) => void;
type Pre = (vs: Violation[], p: string) => void;

function chat(b: Obj, E: Fn, W: Fn, pre: Pre) {
  const msgs: Obj[] = Array.isArray(b.messages) ? b.messages : [];
  if (!msgs.length) E("messages must be a non-empty array");
  const CHAT_ROLES: ReadonlySet<string> = new Set(PROTOCOL_ROLES.openai_chat);
  msgs.forEach((m, i) => {
    if (typeof m?.role !== "string" || !CHAT_ROLES.has(m.role)) E(`messages[${i}].role: invalid value "${m?.role}"`);
  });
  (Array.isArray(b.tools) ? b.tools : []).forEach((t: Obj, i: number) => {
    if (t.type !== "function" && t.type !== "custom") E(`tools[${i}].type must be "function" or "custom"`);
    if (t.type !== "function") return;
    const f = t.function ?? {};
    if (!f.name) E(`tools[${i}].function.name is required`);
    else if (!/^[a-zA-Z0-9_-]{1,64}$/.test(f.name)) W(`tools[${i}].function.name "${f.name}" fails ^[a-zA-Z0-9_-]{1,64}$ (UNVERIFIED rule)`);
    if (f.strict === true) pre(checkOpenAIStrict(f.parameters), `tools[${i}] (strict)`);
  });
  const rf = b.response_format;
  if (isObj(rf) && rf.type === "json_schema" && rf.json_schema?.strict === true) pre(checkOpenAIStrict(rf.json_schema.schema), "response_format");
  if (b.stream_options && !b.stream) E("stream_options is only allowed when stream is true");
  if (b.reasoning_effort !== undefined && !EFFORTS.includes(b.reasoning_effort)) E(`Invalid value: reasoning_effort "${b.reasoning_effort}"`);
  if (typeof b.n === "number" && b.n < 1) E("n must be ≥ 1");
  if (typeof b.max_tokens === "number" && b.max_tokens < 1) E("max_tokens must be ≥ 1");
  if (typeof b.max_completion_tokens === "number" && b.max_completion_tokens < 1) E("max_completion_tokens must be ≥ 1");
  if (typeof b.temperature === "number" && (b.temperature < 0 || b.temperature > PARAM_LIMITS.temperatureMax.openai_chat)) E(`temperature must be between 0 and ${PARAM_LIMITS.temperatureMax.openai_chat}`);
  if (typeof b.top_p === "number" && (b.top_p < PARAM_LIMITS.topP[0] || b.top_p > PARAM_LIMITS.topP[1])) E("top_p must be between 0 and 1");
  if (typeof b.presence_penalty === "number" && (b.presence_penalty < PARAM_LIMITS.penalty[0] || b.presence_penalty > PARAM_LIMITS.penalty[1])) E("presence_penalty must be between -2 and 2");
  if (typeof b.frequency_penalty === "number" && (b.frequency_penalty < PARAM_LIMITS.penalty[0] || b.frequency_penalty > PARAM_LIMITS.penalty[1])) E("frequency_penalty must be between -2 and 2");
  if (Array.isArray(b.stop) && b.stop.length > PARAM_LIMITS.stopMax.openai_chat) E(`stop array may contain at most ${PARAM_LIMITS.stopMax.openai_chat} sequences`);
  if (b.max_tokens !== undefined && b.max_completion_tokens !== undefined) W("both max_tokens and max_completion_tokens are set");
  // tool 消息必须紧跟在带 tool_calls 的 assistant 之后，并逐一对应
  let pending = new Set<string>();
  msgs.forEach((m, i) => {
    if (m.role === "tool") {
      if (!pending.has(m.tool_call_id)) E(`messages[${i}]: tool_call_id "${m.tool_call_id}" does not answer a preceding tool call`);
      pending.delete(m.tool_call_id);
      return;
    }
    if (pending.size) E(`messages[${i}]: tool calls ${[...pending].join(", ")} must be answered by tool messages first`);
    pending = new Set(m.role === "assistant" ? (m.tool_calls ?? []).map((tc: Obj) => tc.id) : []);
  });
  if (pending.size) E(`tool calls ${[...pending].join(", ")} at the end of messages have no tool responses`);
}

function anthropic(b: Obj, E: Fn, W: Fn, pre: Pre) {
  if (typeof b.max_tokens !== "number") E("max_tokens: Field required");
  else if (b.max_tokens < 1) E("max_tokens: Input should be greater than or equal to 1");
  const msgs: Obj[] = Array.isArray(b.messages) ? b.messages : [];
  if (!msgs.length) E("messages must be a non-empty array");
  const ANT_ROLES: ReadonlySet<string> = new Set(PROTOCOL_ROLES.anthropic_messages);
  msgs.forEach((m, i) => {
    if (typeof m?.role !== "string" || !ANT_ROLES.has(m.role)) E(`messages.${i}.role: Input should be 'user', 'assistant' or 'system'`);
  });
  for (const f of OPENAI_ONLY) if (f in b) E(`${f}: Extra inputs are not permitted`);
  if ("disable_parallel_tool_use" in b) E("disable_parallel_tool_use: Extra inputs are not permitted (it belongs inside tool_choice)");
  (Array.isArray(b.tools) ? b.tools : []).forEach((t: Obj, i: number) => {
    if (t.type && t.type !== "custom") {
      // 版本化的内置工具：type 与 name 必须配套
      const fam = /^(web_search|web_fetch|code_execution|bash|text_editor|computer|memory)/.exec(t.type)?.[1];
      if (fam && fam !== "text_editor" && fam !== "computer" && t.name && !String(t.name).startsWith(fam === "code_execution" ? "code_execution" : fam)) W(`tools.${i}: name "${t.name}" does not match tool type "${t.type}"`);
      return;
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(t.name ?? "")) E(`tools.${i}.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'`);
    if (t.input_schema?.type !== "object") E(`tools.${i}.input_schema.type: Input should be 'object'`);
    if (t.strict === true) pre(checkAnthropicStrict(t.input_schema), `tools.${i} (strict)`);
  });
  const schema = b.output_config?.format?.schema;
  if (schema) pre(checkAnthropicStrict(schema), "output_config.format.schema");
  const ccCount = (JSON.stringify([b.system, b.tools, b.messages]).match(/"cache_control"/g) ?? []).length;
  if (ccCount > PARAM_LIMITS.cacheControlMax) E(`A maximum of ${PARAM_LIMITS.cacheControlMax} blocks with cache_control may be provided. Found ${ccCount}.`);
  if (b.output_format) W("legacy output_format requires the structured-outputs-2025-11-13 beta header");
  if (isObj(b.tool_choice) && !["auto", "any", "tool", "none"].includes(b.tool_choice.type)) E(`tool_choice.type "${b.tool_choice.type}" is invalid`);
  if (isObj(b.tool_choice) && b.tool_choice.type === "none" && "disable_parallel_tool_use" in b.tool_choice) {
    E("tool_choice.none.disable_parallel_tool_use: Extra inputs are not permitted");
  }
  const th = b.thinking;
  if (th !== undefined) {
    if (!["enabled", "disabled", "adaptive"].includes(th?.type)) E(`thinking.type: Input should be 'enabled', 'disabled' or 'adaptive'`);
    if (th?.type === "enabled") {
      if (typeof th.budget_tokens !== "number" || th.budget_tokens < 1024) E("thinking.enabled.budget_tokens: Input should be greater than or equal to 1024");
      else if (typeof b.max_tokens === "number" && th.budget_tokens >= b.max_tokens) E("`max_tokens` must be greater than `thinking.budget_tokens`");
      if (isObj(b.tool_choice) && (b.tool_choice.type === "any" || b.tool_choice.type === "tool")) E("Thinking may not be enabled when tool_choice forces tool use.");
      if (typeof b.temperature === "number" && b.temperature !== 1) E("`temperature` may only be set to 1 when thinking is enabled");
    }
  }
  if (b.output_config?.effort !== undefined && !EFFORTS.includes(b.output_config.effort)) E(`output_config.effort: invalid value "${b.output_config.effort}"`);
  if (typeof b.temperature === "number" && (b.temperature < 0 || b.temperature > PARAM_LIMITS.temperatureMax.anthropic_messages)) E(`temperature: Input should be less than or equal to ${PARAM_LIMITS.temperatureMax.anthropic_messages}`);
  if (typeof b.top_p === "number" && (b.top_p < PARAM_LIMITS.topP[0] || b.top_p > PARAM_LIMITS.topP[1])) E("top_p: Input should be between 0 and 1");
  if (typeof b.top_k === "number" && (!Number.isInteger(b.top_k) || b.top_k < PARAM_LIMITS.topKMin)) E(`top_k: Input should be an integer greater than or equal to ${PARAM_LIMITS.topKMin}`);
  // tool_result 必须出现在紧随其后的 user 消息里，且排在最前
  msgs.forEach((m, i) => {
    if (m.role !== "assistant" || !Array.isArray(m.content)) return;
    const ids = m.content.filter((c: Obj) => c.type === "tool_use").map((c: Obj) => c.id);
    if (!ids.length || i === msgs.length - 1) return;
    const next = msgs[i + 1];
    const content: Obj[] = Array.isArray(next.content) ? next.content : [];
    const answered = content.filter((c) => c.type === "tool_result").map((c) => c.tool_use_id);
    const missing = ids.filter((id: string) => !answered.includes(id));
    if (next.role !== "user" || missing.length) {
      E(`messages.${i + 1}: \`tool_use\` ids were found without \`tool_result\` blocks immediately after: ${missing.join(", ")}`);
    }
    const types = content.map((c) => c.type);
    const firstOther = types.findIndex((t) => t !== "tool_result");
    if (firstOther >= 0 && types.lastIndexOf("tool_result") > firstOther) {
      E(`messages.${i + 1}: tool_result blocks must come before any other content`);
    }
  });
}

function responses(b: Obj, E: Fn, W: Fn, pre: Pre) {
  if (b.input === undefined && !b.previous_response_id) E("input is required");
  for (const f of CHAT_ONLY) if (f in b) E(`Unsupported parameter: '${f}'`);
  if (isObj(b.stream_options) && "include_usage" in b.stream_options) E("Unknown parameter: 'stream_options.include_usage'");
  (Array.isArray(b.tools) ? b.tools : []).forEach((t: Obj, i: number) => {
    if (t.type !== "function") return;
    if (!t.name) E(`tools[${i}].name is required`);
    if (t.strict === true) pre(checkOpenAIStrict(t.parameters), `tools[${i}] (strict)`);
  });
  if (b.reasoning?.effort !== undefined && !EFFORTS.includes(b.reasoning.effort)) E(`Invalid value: reasoning.effort "${b.reasoning.effort}"`);
  if (typeof b.max_output_tokens === "number" && b.max_output_tokens < 1) E("max_output_tokens must be ≥ 1");
  if (typeof b.temperature === "number" && (b.temperature < 0 || b.temperature > PARAM_LIMITS.temperatureMax.openai_responses)) E(`temperature must be between 0 and ${PARAM_LIMITS.temperatureMax.openai_responses}`);
  if (typeof b.top_p === "number" && (b.top_p < PARAM_LIMITS.topP[0] || b.top_p > PARAM_LIMITS.topP[1])) E("top_p must be between 0 and 1");
  const fmt = b.text?.format;
  if (isObj(fmt) && fmt.type === "json_schema" && fmt.strict === true) pre(checkOpenAIStrict(fmt.schema), "text.format");
  const input: Obj[] = Array.isArray(b.input) ? b.input : [];
  const RESP_ROLES: ReadonlySet<string> = new Set(PROTOCOL_ROLES.openai_responses);
  input.forEach((x, i) => {
    if (isObj(x) && (x.type === undefined || x.type === "message") && (typeof x.role !== "string" || !RESP_ROLES.has(x.role))) {
      E(`input[${i}].role: invalid value "${x.role}"`);
    }
  });
  const calls = new Set(input.filter((x) => x.type === "function_call" || x.type === "custom_tool_call").map((x) => x.call_id));
  // 链式续写时历史在服务端，这里看不到前一轮的 function_call
  for (const o of b.previous_response_id ? [] : input.filter((x) => x.type === "function_call_output" || x.type === "custom_tool_call_output")) {
    if (!calls.has(o.call_id)) E(`No tool call found for function call output with call_id ${o.call_id}`);
  }
  if (input.some((x) => x.type === "function_call") && !input.some((x) => x.type === "function_call_output")) {
    W("function_call items replayed without function_call_output");
  }
}


function gemini(b: Obj, E: Fn, W: Fn, pre: Pre) {
  const contents: Obj[] = Array.isArray(b.contents) ? b.contents : [];
  if (!contents.length) E("contents is required");
  for (const key of ["tools", "safetySettings"]) if (key in b && !Array.isArray(b[key])) E(`${key} must be an array`);
  for (const f of ["messages", "model", "max_tokens", "tool_choice"]) if (f in b) E(`Invalid JSON payload received. Unknown name "${f}": Cannot find field.`);
  const GEM_ROLES: ReadonlySet<string> = new Set(PROTOCOL_ROLES.gemini_generate);
  contents.forEach((c, i) => {
    if (c.role !== undefined && (typeof c.role !== "string" || !GEM_ROLES.has(c.role))) E(`contents[${i}].role: must be "user" or "model"`);
    if (!Array.isArray(c.parts) || !c.parts.length) E(`contents[${i}].parts must not be empty`);
  });
  (Array.isArray(b.tools) ? b.tools : []).forEach((t: Obj, ti: number) => {
    for (const [di, d] of (Array.isArray(t.functionDeclarations) ? t.functionDeclarations : []).entries()) {
      if (!/^[A-Za-z0-9_:.-]{1,128}$/.test(d.name ?? "")) E(`tools[${ti}].functionDeclarations[${di}].name: invalid function name "${d.name}"`);
      if (d.parameters !== undefined && d.parametersJsonSchema !== undefined) E(`tools[${ti}].functionDeclarations[${di}]: parameters and parametersJsonSchema are mutually exclusive`);
      if (d.parametersJsonSchema?.type === "object" && d.parametersJsonSchema.strict) W("strict is not a Gemini field");
    }
  });
  const gc: Obj = b.generationConfig ?? {};
  if (typeof gc.maxOutputTokens === "number" && gc.maxOutputTokens < 1) E("generationConfig.maxOutputTokens must be >= 1");
  if (typeof gc.temperature === "number" && (gc.temperature < 0 || gc.temperature > PARAM_LIMITS.temperatureMax.gemini_generate)) E(`generationConfig.temperature must be between 0 and ${PARAM_LIMITS.temperatureMax.gemini_generate}`);
  if (typeof gc.topP === "number" && (gc.topP < PARAM_LIMITS.topP[0] || gc.topP > PARAM_LIMITS.topP[1])) E("generationConfig.topP must be between 0 and 1");
  if (typeof gc.topK === "number" && (!Number.isInteger(gc.topK) || gc.topK < PARAM_LIMITS.topKMin)) E(`generationConfig.topK must be an integer >= ${PARAM_LIMITS.topKMin}`);
  if (typeof gc.presencePenalty === "number" && (gc.presencePenalty < PARAM_LIMITS.penalty[0] || gc.presencePenalty > PARAM_LIMITS.penalty[1])) E("generationConfig.presencePenalty must be between -2 and 2");
  if (typeof gc.frequencyPenalty === "number" && (gc.frequencyPenalty < PARAM_LIMITS.penalty[0] || gc.frequencyPenalty > PARAM_LIMITS.penalty[1])) E("generationConfig.frequencyPenalty must be between -2 and 2");
  if (Array.isArray(gc.stopSequences) && gc.stopSequences.length > PARAM_LIMITS.stopMax.gemini_generate) E(`generationConfig.stopSequences may contain at most ${PARAM_LIMITS.stopMax.gemini_generate} sequences`);
  if (gc.responseSchema !== undefined && gc.responseJsonSchema !== undefined) E("responseSchema and responseJsonSchema are mutually exclusive");
  if (gc.responseJsonSchema !== undefined && gc.responseMimeType !== "application/json") E("responseJsonSchema requires responseMimeType application/json");
  const lvl = gc.thinkingConfig?.thinkingLevel;
  // discovery 文档的枚举是大写（MINIMAL…XHIGH）；SDK 示例里常见小写，两种都接受
  if (lvl !== undefined && !(PROTOCOL_EFFORTS.gemini_generate as readonly string[]).includes(String(lvl).toLowerCase())) E(`generationConfig.thinkingConfig.thinkingLevel: invalid value "${lvl}"`);
  const mode = b.toolConfig?.functionCallingConfig?.mode;
  if (mode !== undefined && !["AUTO", "ANY", "NONE", "VALIDATED"].includes(mode)) E(`toolConfig.functionCallingConfig.mode: invalid value "${mode}"`);
  // functionResponse 必须紧跟含 functionCall 的 model 内容，且数量对得上
  contents.forEach((c, i) => {
    const frs = (Array.isArray(c.parts) ? c.parts : []).filter((p: Obj) => p.functionResponse);
    if (!frs.length) return;
    const prev = contents[i - 1];
    const calls = (Array.isArray(prev?.parts) ? prev.parts : []).filter((p: Obj) => p.functionCall);
    if (prev?.role !== "model" || !calls.length) E(`contents[${i}]: functionResponse must immediately follow a model turn with functionCall`);
    else if (calls.length !== frs.length) E(`Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn (${calls.length} vs ${frs.length}).`);
    if (calls.length && calls.every((p) => typeof p.functionCall.id === "string")) {
      const pending = new Map(calls.map((p) => [p.functionCall.id, p.functionCall.name]));
      for (const p of frs) {
        const { id, name } = p.functionResponse;
        if (!pending.has(id) || pending.get(id) !== name) E(`contents[${i}]: functionResponse id/name does not match a pending functionCall`);
        pending.delete(id);
      }
    }
    for (const p of frs) if (!isObj(p.functionResponse.response)) E(`contents[${i}]: functionResponse.response must be an object`);
  });
  void pre;
}
