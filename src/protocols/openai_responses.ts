// OpenAI Responses 适配器。
// 基线要点：function_call item 有 fc_ 的 id 和独立的 call_id；结果用 function_call_output 按 call_id 回传；
// 流式事件以 type 判别，带递增 sequence_number，以 response.completed/incomplete/failed 结束。
import { resultText, type Resolver } from "../sim.ts";
import type { Finish, Obj, ResponseIR, SemanticRequest, SemanticTool, SseEvent } from "../types.ts";
import { clone, compressTokens, flipLastChar, isObj, truncate, tryJson } from "../util.ts";
import { type Adapter, charLen, errorIR, lastUserText, makeToolCall, normalizeChoice, textOf, usageMetrics } from "./common.ts";

const TERMINAL = new Set(["response.completed", "response.incomplete", "response.failed"]);
/** 服务端执行的内置工具 item 类型 */
const SERVER_ITEM = /^(web_search_call|file_search_call|code_interpreter_call|computer_call|image_generation_call|mcp_call|mcp_list_tools|local_shell_call|tool_search_call)$/;
/** 回放时需要带回去的 item 类型 */
const REPLAY_ITEM = /^(message|reasoning|function_call|custom_tool_call)$/;

const SHORT: Record<string, string> = {
  "response.created": "created",
  "response.in_progress": "inprog",
  "response.output_item.added": "item+",
  "response.output_item.done": "item.",
  "response.content_part.added": "part+",
  "response.content_part.done": "part.",
  "response.output_text.delta": "txt",
  "response.output_text.done": "txt.",
  "response.function_call_arguments.delta": "fa",
  "response.function_call_arguments.done": "fa.",
  "response.reasoning_summary_text.delta": "rs",
  "response.completed": "completed",
  "response.incomplete": "incomplete",
  "response.failed": "failed",
};

function renderTools(tools: SemanticTool[]): any[] {
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    parameters: t.parameters,
    // 注意：Responses 省略 strict 时会尝试转 strict 并静默回退，这里只在探针显式指定时才发送
    ...(t.strict !== undefined ? { strict: t.strict } : {}),
  }));
}

export const openaiResponses: Adapter = {
  protocol: "openai_responses",
  pathFor: () => "/v1/responses",

  authHeaders: (key) => ({ authorization: `Bearer ${key}` }),

  renderTools,

  render(req: SemanticRequest, model: string): Obj {
    const body: Obj = {
      model,
      input: req.messages.map((m) =>
        req.responses_typed ? { type: "message", role: m.role, content: [{ type: m.role === "assistant" ? "output_text" : "input_text", text: m.content }] } : { role: m.role, content: m.content },
      ),
    };
    if (req.system) body.instructions = req.system;
    if (req.max_tokens) body.max_output_tokens = req.max_tokens;
    const tools = [...(req.tools?.length ? renderTools(req.tools) : []), ...(req.raw_tools?.openai_responses ?? [])];
    if (tools.length) body.tools = tools;
    if (req.tool_choice) {
      body.tool_choice = typeof req.tool_choice === "string" ? req.tool_choice : { type: "function", name: req.tool_choice.name };
    }
    if (req.parallel_tool_calls !== undefined) body.parallel_tool_calls = req.parallel_tool_calls;
    if (req.response_format) {
      const rf = req.response_format;
      body.text = { format: { type: "json_schema", name: rf.name, schema: rf.schema, strict: rf.strict ?? true } };
    }
    if (req.reasoning) {
      const r = req.reasoning;
      const reasoning: Obj = {};
      if (r.mode === "off") reasoning.effort = "none";
      else if (r.effort) reasoning.effort = r.effort;
      if (r.summary) reasoning.summary = "auto";
      if (Object.keys(reasoning).length) body.reasoning = reasoning;
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.top_p !== undefined) body.top_p = req.top_p;
    if (req.stream) body.stream = true;
    return body;
  },

  parse(status, body): ResponseIR {
    if (status < 200 || status >= 300 || !isObj(body)) return errorIR("openai_responses", status, body);
    let text = "";
    let reasoning = false;
    let reasoningChars = 0;
    let refusal = false;
    let citations = 0;
    const server_tools: string[] = [];
    const tool_calls = [];
    for (const item of Array.isArray(body.output) ? body.output : []) {
      if (item.type === "message") {
        for (const c of item.content ?? []) {
          if (c.type === "output_text") {
            text += c.text ?? "";
            if (Array.isArray(c.annotations)) citations += c.annotations.filter((a: Obj) => a.type === "url_citation" || a.type === "file_citation").length;
          }
          if (c.type === "refusal") refusal = true;
        }
      } else if (item.type === "reasoning") {
        reasoning = true;
        reasoningChars += charLen(item.summary) + charLen(item.content);
      } else if (item.type === "function_call") {
        tool_calls.push(makeToolCall(item.call_id, item.name, item.arguments, { item_id: item.id }));
      } else if (item.type === "custom_tool_call") {
        tool_calls.push(makeToolCall(item.call_id, item.name, item.input, { item_id: item.id, custom: true }));
      } else if (SERVER_ITEM.test(item.type ?? "")) server_tools.push(item.type);
    }
    let finish: Finish = "other";
    if (body.status === "completed") finish = refusal ? "refusal" : tool_calls.length ? "tool_call" : "stop";
    else if (body.status === "incomplete") {
      const r = body.incomplete_details?.reason;
      finish = r === "max_output_tokens" ? "length" : r === "content_filter" ? "content_filter" : "other";
    }
    return {
      protocol: "openai_responses",
      status,
      ok: true,
      text,
      reasoning_present: reasoning,
      reasoning_field: reasoning ? "reasoning_item" : undefined,
      reasoning_chars: reasoningChars,
      tool_calls,
      server_tools,
      citations,
      finish,
      finish_raw: body.status,
      usage: body.usage,
      metrics: usageMetrics("openai_responses", body.usage),
      body,
    };
  },

  parseStream(status, events: SseEvent[]): ResponseIR {
    const v: string[] = [];
    const w: string[] = [];
    const toks: string[] = [];
    let created = false;
    let terminal: Obj | undefined;
    let lastSeq = -1;
    let missingSeq = 0;
    let done = false;
    const foreignSeen = new Set<string>();
    const items = new Map<number, Obj>();
    const argBuf = new Map<string, string>();
    const doneArgs = new Map<string, string>();

    for (const ev of events) {
      if (ev.data === "[DONE]") {
        done = true;
        toks.push("D");
        // UNVERIFIED：调研未确认官方 Responses 流是否绝不发 [DONE]，先记为警告
        w.push("[DONE] sentinel after a Responses stream");
        continue;
      }
      const p = tryJson(ev.data);
      if (!p.ok) {
        v.push(`non-JSON data line: ${truncate(ev.data, 60)}`);
        continue;
      }
      const d = p.value;
      const t: string = d.type;
      // 官方 Responses 流的事件类型都以 "response." 开头（外加 "error"）。别的（codex.rate_limits、responsesapi.*……）是上游内部遥测，
      // 网关原样透传意味着把上游账号信息（套餐、用量、重置时间、turn-state 令牌）暴露给了每个终端用户。
      if (typeof t === "string" && !t.startsWith("response.") && t !== "error") {
        if (!foreignSeen.has(t)) {
          foreignSeen.add(t);
          v.push(`foreign event "${t}" leaked into the Responses stream (upstream-internal telemetry${/rate_limit|plan_type|account|credit/i.test(JSON.stringify(d)) ? "; carries upstream account / quota information" : ""})`);
        }
        continue;
      }
      if (ev.event && ev.event !== t) v.push(`event line "${ev.event}" does not match data.type "${t}"`);
      if (typeof d.sequence_number !== "number") missingSeq++;
      else {
        if (d.sequence_number <= lastSeq) v.push(`sequence_number not increasing at ${t}`);
        lastSeq = d.sequence_number;
      }
      if (terminal) v.push(`event after terminal event: ${t}`);
      toks.push(SHORT[t] ?? t.replace(/^response\./, ""));
      switch (t) {
        case "response.created":
          if (created || toks.length > 1) v.push("response.created is not the first event");
          created = true;
          break;
        case "response.output_item.added":
          items.set(d.output_index, clone(d.item));
          if (d.item?.type === "function_call" && d.item.arguments !== "") {
            w.push("function_call output_item.added carries non-empty arguments");
          }
          break;
        case "response.function_call_arguments.delta":
          argBuf.set(d.item_id, (argBuf.get(d.item_id) ?? "") + (d.delta ?? ""));
          break;
        case "response.function_call_arguments.done": {
          const acc = argBuf.get(d.item_id);
          if (typeof d.item_id === "string" && typeof d.arguments === "string") doneArgs.set(d.item_id, d.arguments);
          if (acc !== undefined && acc !== d.arguments) v.push("function_call_arguments deltas do not concatenate to .done arguments");
          break;
        }
        case "response.output_item.done": {
          const before = items.get(d.output_index);
          if (before?.type === "function_call" && d.item?.type === "function_call") {
            for (const k of ["call_id", "name", "id"] as const) {
              if (before[k] && d.item[k] && before[k] !== d.item[k]) v.push(`function_call ${k} changed between output_item.added and .done: ${truncate(String(before[k]), 40)} → ${truncate(String(d.item[k]), 40)}`);
            }
          }
          items.set(d.output_index, clone(d.item));
          break;
        }
        case "error":
          v.push(`error event in stream: ${truncate(JSON.stringify(d), 120)}`);
          break;
        default:
          if (TERMINAL.has(t)) terminal = d.response;
      }
    }

    if (!created) v.push("no response.created event");
    if (!terminal) v.push("no terminal response.completed / incomplete / failed event");
    if (missingSeq) w.push(`${missingSeq} events without sequence_number`);

    let body: Obj = terminal ?? { status: "completed", output: [] };
    const streamed = [...items.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
    if ((!Array.isArray(body.output) || body.output.length === 0) && streamed.length) {
      if (terminal) w.push("terminal response has empty output; rebuilt from output_item events");
      body = { ...body, output: streamed };
    }
    for (const item of Array.isArray(body.output) ? body.output : []) {
      if (item?.type === "function_call" && typeof item.id === "string" && doneArgs.has(item.id)) {
        const expectedArgs = doneArgs.get(item.id)!;
        if (expectedArgs.length > 0 && (!item.arguments || item.arguments === "")) {
          v.push(`function_call "${item.name ?? item.id}" arguments from .done event were dropped in final output`);
        }
      }
    }
    const ir = openaiResponses.parse(status, body);
    ir.stream = { grammar: compressTokens(toks), violations: v, warnings: w, events: events.length, done_sentinel: done, usage_chunks: 0, ...(foreignSeen.size ? { foreign_events: [...foreignSeen].sort() } : {}) };
    return ir;
  },

  nextTurn(prev, ir, resolve: Resolver, opts = {}) {
    const body = clone(prev);
    const out: Obj[] = clone(ir.body?.output ?? []);
    let applied = false;
    for (const item of out) {
      if (item.type !== "reasoning" || !item.encrypted_content) continue;
      if (opts.mutate === "tamper_signature") item.encrypted_content = flipLastChar(item.encrypted_content);
      if (opts.mutate === "drop_signature") delete item.encrypted_content;
      applied = !!opts.mutate;
    }
    const outputs: Obj[] = out
      .filter((i) => i.type === "function_call" || i.type === "custom_tool_call")
      .map((i) => {
        const custom = i.type === "custom_tool_call";
        const r = resolve({ id: i.call_id, name: i.name, arguments_raw: custom ? i.input : i.arguments, arguments_type: "string", arguments: tryJson(String(custom ? "" : i.arguments)).ok ? JSON.parse(i.arguments) : undefined, arguments_valid: !custom, custom });
        const text = resultText(r);
        return { type: custom ? "custom_tool_call_output" : "function_call_output", call_id: i.call_id, output: opts.tool_output === "array" ? [{ type: "input_text", text }] : text };
      });
    if (opts.reverse) outputs.reverse();
    if (opts.chain === "previous_response_id" && ir.body?.id) {
      // 链式续写：只发新的输入，历史由服务端按 previous_response_id 还原
      const next: Obj = { ...body, previous_response_id: ir.body.id, input: outputs };
      delete next.instructions;
      return { body: next, applied };
    }
    const input: Obj[] = Array.isArray(body.input) ? body.input : [{ role: "user", content: String(body.input ?? "") }];
    body.input = [...input, ...out.filter((i) => REPLAY_ITEM.test(i.type ?? "")), ...outputs];
    return { body, applied };
  },

  appendUser(prev, ir, text) {
    const body = clone(prev);
    const out: Obj[] = clone(ir.body?.output ?? []);
    if (body.previous_response_id && ir.body?.id) {
      body.previous_response_id = ir.body.id;
      body.input = [{ role: "user", content: text }];
      return body;
    }
    const input: Obj[] = Array.isArray(body.input) ? body.input : [{ role: "user", content: String(body.input ?? "") }];
    body.input = [...input, ...out.filter((i) => REPLAY_ITEM.test(i.type ?? "")), { role: "user", content: text }];
    return body;
  },

  setTools(prev, tools) {
    const body = clone(prev);
    body.tools = renderTools(tools);
    return body;
  },

  setSystem(prev, text) {
    const body = clone(prev);
    body.instructions = text;
    return body;
  },

  summarize(body) {
    const input: Obj[] = Array.isArray(body.input) ? body.input : [];
    const sys = [
      ...(body.instructions ? [String(body.instructions)] : []),
      ...input.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content) ?? ""),
    ];
    const toolsArr: Obj[] = Array.isArray(body.tools) ? body.tools : [];
    const effort = body.reasoning?.effort;
    const outputs = input.filter((i) => i.type === "function_call_output" || i.type === "custom_tool_call_output").length;
    return {
      system: sys.length ? sys.join("\n") : undefined,
      max_tokens: body.max_output_tokens,
      tools: toolsArr.filter((t) => t.type === "function").map((t) => ({ name: t.name, strict: t.strict, schema: t.parameters })),
      raw_tool_types: toolsArr.filter((t) => t.type !== "function").map((t) => t.type),
      tool_choice: normalizeChoice(body.tool_choice),
      parallel_single: body.parallel_tool_calls === false,
      rf_schema: body.text?.format?.schema,
      rf_strict: body.text?.format?.strict,
      has_tool_results: outputs > 0,
      tool_result_count: outputs,
      message_count: input.length,
      last_user_text: lastUserText(input, (m) => textOf(m.content)),
      cache_control: false,
      reasoning: body.reasoning ? { effort: effort === "none" ? undefined : typeof effort === "number" ? String(effort) : effort, off: effort === "none" || undefined } : undefined,
      stop: undefined,
      temperature: body.temperature,
    };
  },
};
