// Anthropic Messages 适配器。
// 基线要点：tool_use.input 是对象；disable_parallel_tool_use 在 tool_choice 内；
// SSE 每个事件都有 event: 行，事件序列 message_start → (content_block_start delta* stop)+ → message_delta → message_stop，没有 [DONE]。
import { resultText, type Resolver } from "../sim.ts";
import type { Finish, Obj, ResponseIR, SemanticRequest, SemanticTool, SseEvent } from "../types.ts";
import { clone, compressTokens, flipLastChar, isObj, truncate, tryJson } from "../util.ts";
import { type Adapter, charLen, errorIR, lastUserText, makeToolCall, normalizeChoice, textOf, usageMetrics } from "./common.ts";

const FINISH: Record<string, Finish> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_call",
  refusal: "refusal",
  pause_turn: "pause",
};

function renderTools(tools: SemanticTool[]): any[] {
  return tools.map((t) => ({
    name: t.name,
    ...(t.description ? { description: t.description } : {}),
    input_schema: t.parameters,
    ...(t.strict !== undefined ? { strict: t.strict } : {}),
  }));
}

export const anthropicMessages: Adapter = {
  protocol: "anthropic_messages",
  pathFor: () => "/v1/messages",

  authHeaders: (key, target) => ({
    "x-api-key": key,
    "anthropic-version": target?.anthropic_version ?? "2023-06-01",
  }),

  renderTools,

  render(req: SemanticRequest, model: string): Obj {
    // system / developer 消息并入 system（Anthropic 只有一个顶层 system）
    const sysParts = [req.system, ...req.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.content)].filter(Boolean) as string[];
    const body: Obj = {
      model,
      max_tokens: req.max_tokens ?? 1024,
      messages: req.messages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => ({ role: m.role, content: m.content })),
    };
    if (sysParts.length) {
      const text = sysParts.join("\n\n");
      body.system = req.cache_system ? [{ type: "text", text, cache_control: { type: "ephemeral" } }] : text;
    }
    const tools = [...(req.tools?.length ? renderTools(req.tools) : []), ...(req.raw_tools?.anthropic_messages ?? [])];
    if (tools.length) body.tools = tools;
    let tc: Obj | undefined;
    if (req.tool_choice) {
      tc =
        typeof req.tool_choice === "string"
          ? { type: { auto: "auto", none: "none", required: "any" }[req.tool_choice] }
          : { type: "tool", name: req.tool_choice.name };
    }
    if (req.parallel_tool_calls === false && tc?.type !== "none") {
      tc ??= { type: "auto" };
      tc.disable_parallel_tool_use = true;
    }
    if (tc) body.tool_choice = tc;
    const oc: Obj = {};
    if (req.response_format) oc.format = { type: "json_schema", schema: req.response_format.schema };
    if (req.reasoning) {
      const r = req.reasoning;
      if (r.mode === "off") body.thinking = { type: "disabled" };
      else if (r.budget) body.thinking = { type: "enabled", budget_tokens: r.budget };
      else if (r.mode === "on" || r.effort) body.thinking = { type: "adaptive" };
      if (r.effort && r.mode !== "off") oc.effort = r.effort;
    }
    if (Object.keys(oc).length) body.output_config = oc;
    if (req.stop) body.stop_sequences = req.stop;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.top_p !== undefined) body.top_p = req.top_p;
    if (req.top_k !== undefined) body.top_k = req.top_k;
    if (req.stream) body.stream = true;
    return body;
  },

  parse(status, body): ResponseIR {
    if (status < 200 || status >= 300 || !isObj(body) || isObj(body.error)) return errorIR("anthropic_messages", status, body);
    let text = "";
    let reasoning = false;
    let reasoningChars = 0;
    let citations = 0;
    const server_tools: string[] = [];
    const tool_calls = [];
    for (const b of Array.isArray(body.content) ? body.content : []) {
      if (!isObj(b)) continue;
      if (b.type === "text") {
        text += b.text ?? "";
        if (Array.isArray(b.citations)) citations += b.citations.length;
      } else if (b.type === "thinking" || b.type === "redacted_thinking") {
        reasoning = true;
        reasoningChars += charLen(b.thinking ?? "") || (typeof b.data === "string" ? b.data.length : 0);
      } else if (b.type === "tool_use") tool_calls.push(makeToolCall(b.id, b.name, b.input));
      else if (b.type === "server_tool_use" || b.type === "mcp_tool_use") server_tools.push(String(b.name ?? b.type));
    }
    return {
      protocol: "anthropic_messages",
      status,
      ok: true,
      text,
      reasoning_present: reasoning,
      reasoning_field: reasoning ? "thinking" : undefined,
      reasoning_chars: reasoningChars,
      tool_calls,
      server_tools,
      citations,
      finish: body.stop_reason ? (FINISH[body.stop_reason] ?? "other") : undefined,
      finish_raw: body.stop_reason ?? undefined,
      usage: body.usage,
      metrics: usageMetrics("anthropic_messages", body.usage),
      body,
    };
  },

  parseStream(status, events: SseEvent[]): ResponseIR {
    const v: string[] = [];
    const w: string[] = [];
    const toks: string[] = [];
    let msg: Obj | undefined;
    const blocks: Obj[] = [];
    const partial = new Map<number, string>();
    const open = new Set<number>();
    let sawDelta = false;
    let sawStop = false;
    let done = false;
    let streamError: Obj | undefined;
    let noEventLine = 0;
    const badJson: number[] = [];

    for (const ev of events) {
      if (ev.data === "[DONE]") {
        done = true;
        toks.push("D");
        v.push("[DONE] sentinel is not part of Anthropic SSE");
        continue;
      }
      const p = tryJson(ev.data);
      if (!p.ok || !isObj(p.value) || typeof p.value.type !== "string") {
        v.push(`non-JSON data line: ${truncate(ev.data, 60)}`);
        continue;
      }
      const d = p.value;
      const t: string = d.type;
      if (!ev.event) noEventLine++;
      else if (ev.event !== t) v.push(`event line "${ev.event}" does not match data.type "${t}"`);
      if (sawStop && t !== "ping") v.push(`event after message_stop: ${t}`);
      switch (t) {
        case "message_start":
          if (msg) v.push("duplicate message_start");
          if (toks.some((x) => x !== "ping")) v.push("message_start is not the first event");
          msg = clone(d.message ?? {});
          toks.push("ms");
          break;
        case "content_block_start": {
          const i = d.index;
          if (!Number.isSafeInteger(i) || i < 0 || i > 10_000) { v.push(`invalid content_block_start index ${String(i)}`); break; }
          if (!msg) v.push("content_block_start before message_start");
          if (blocks[i]) v.push(`duplicate content_block_start for index ${i}`);
          if (i !== blocks.length) v.push(`content block index ${i} is not sequential`);
          blocks[i] = clone(d.content_block ?? {});
          open.add(i);
          if (blocks[i].type === "tool_use" || blocks[i].type === "server_tool_use" || blocks[i].type === "mcp_tool_use") {
            partial.set(i, "");
            if (isObj(blocks[i].input) && Object.keys(blocks[i].input).length) {
              w.push(`tool_use[${i}] content_block_start carries non-empty input`);
            }
          }
          toks.push(`cbs:${blocks[i].type}`);
          break;
        }
        case "content_block_delta": {
          const i = d.index;
          const b = blocks[i];
          const dt = d.delta?.type;
          toks.push(`cbd:${dt}`);
          if (!b || !open.has(i)) {
            v.push(`content_block_delta for unopened block ${i}`);
            break;
          }
          if (dt === "text_delta") {
            if (b.type !== "text") v.push(`block[${i}] (${b.type}) received incompatible delta "${dt}"`);
            b.text = (b.text ?? "") + (d.delta.text ?? "");
          } else if (dt === "input_json_delta") {
            if (b.type !== "tool_use" && b.type !== "server_tool_use" && b.type !== "mcp_tool_use") v.push(`block[${i}] (${b.type}) received incompatible delta "${dt}"`);
            partial.set(i, (partial.get(i) ?? "") + (d.delta.partial_json ?? ""));
          } else if (dt === "thinking_delta") {
            if (b.type !== "thinking") v.push(`block[${i}] (${b.type}) received incompatible delta "${dt}"`);
            b.thinking = (b.thinking ?? "") + (d.delta.thinking ?? "");
          } else if (dt === "signature_delta") {
            if (b.type !== "thinking") v.push(`block[${i}] (${b.type}) received incompatible delta "${dt}"`);
            b.signature = (b.signature ?? "") + (d.delta.signature ?? "");
          } else if (dt === "citations_delta") {
            if (b.type !== "text") v.push(`block[${i}] (${b.type}) received incompatible delta "${dt}"`);
            (b.citations ??= []).push(d.delta.citation);
          } else {
            w.push(`unknown content_block_delta type "${String(dt)}" on block[${i}]`);
          }
          break;
        }
        case "content_block_stop": {
          const i = d.index;
          if (!open.has(i)) v.push(`content_block_stop for block ${i} that is not open`);
          open.delete(i);
          if (blocks[i]?.type === "tool_use" || blocks[i]?.type === "server_tool_use" || blocks[i]?.type === "mcp_tool_use") {
            const s = partial.get(i) ?? "";
            if (s === "") blocks[i].input = isObj(blocks[i].input) ? blocks[i].input : {};
            else {
              const pj = tryJson(s);
              if (pj.ok) blocks[i].input = pj.value;
              else {
                badJson.push(i);
                blocks[i].input = s;
              }
            }
          }
          toks.push("cbst");
          break;
        }
        case "message_delta":
          sawDelta = true;
          if (msg) {
            if (isObj(d.delta)) Object.assign(msg, d.delta);
            if (d.context_management !== undefined) msg.context_management = d.context_management;
            if (isObj(d.usage)) msg.usage = { ...(msg.usage ?? {}), ...d.usage };
          }
          toks.push("md");
          break;
        case "message_stop":
          sawStop = true;
          toks.push("mstop");
          break;
        case "ping":
          toks.push("ping");
          break;
        case "error":
          toks.push("err");
          streamError = isObj(d.error) ? d : { type: "error", error: { type: typeof d.error === "string" ? d.error : "stream_error", message: d.message ?? JSON.stringify(d) } };
          v.push(`error event in stream: ${streamError.error?.type ?? "error"}`);
          break;
        default:
          toks.push(`?${t}`);
          w.push(`unknown event type ${t}`);
      }
    }

    if (msg?.stop_reason !== "max_tokens") for (const i of badJson) v.push(`tool_use[${i}] partial_json does not concatenate to valid JSON`);
    if (!msg) v.push("no message_start");
    if (open.size) v.push(`content blocks never closed: ${[...open].join(",")}`);
    if (!sawDelta) v.push("no message_delta");
    if (!sawStop) v.push("no message_stop");
    if (msg && !msg.stop_reason) v.push("stop_reason never set");
    if (events.length && noEventLine === events.length) v.push("SSE frames have no `event:` lines");

    const body = { ...(msg ?? {}), content: blocks.filter(Boolean) };
    const ir = anthropicMessages.parse(status, streamError ?? body);
    ir.stream = { grammar: compressTokens(toks), violations: v, warnings: w, events: events.length, done_sentinel: done, usage_chunks: 0 };
    return ir;
  },

  nextTurn(prev, ir, resolve: Resolver, opts = {}) {
    const body = clone(prev);
    const content: Obj[] = clone(ir.body?.content ?? []);
    let applied = false;
    for (const b of content) {
      if (b.type !== "thinking" || !b.signature) continue;
      if (opts.mutate === "tamper_signature") b.signature = flipLastChar(b.signature);
      if (opts.mutate === "drop_signature") delete b.signature;
      if (opts.mutate === "empty_signature") b.signature = "";
      applied = !!opts.mutate;
    }
    const blocks = content
      .filter((b) => b.type === "tool_use")
      .map((b) => {
        const r = resolve({ id: b.id, name: b.name, arguments_raw: b.input, arguments_type: "object", arguments: isObj(b.input) ? b.input : undefined, arguments_valid: isObj(b.input) });
        return { type: "tool_result", tool_use_id: b.id, content: resultText(r), ...(r.is_error ? { is_error: true } : {}) };
      });
    if (opts.reverse) blocks.reverse();
    body.messages = [...(body.messages ?? []), { role: "assistant", content }];
    if (blocks.length) body.messages.push({ role: "user", content: blocks });
    return { body, applied };
  },

  appendUser(prev, ir, text) {
    const body = clone(prev);
    body.messages = [...(body.messages ?? []), { role: "assistant", content: clone(ir.body?.content ?? []) }, { role: "user", content: text }];
    return body;
  },

  setTools(prev, tools) {
    const body = clone(prev);
    body.tools = renderTools(tools);
    return body;
  },

  setSystem(prev, text) {
    const body = clone(prev);
    body.system = Array.isArray(body.system) ? [{ ...body.system[0], text }] : text;
    return body;
  },

  summarize(body) {
    const msgs: Obj[] = Array.isArray(body.messages) ? body.messages : [];
    const toolsArr: Obj[] = Array.isArray(body.tools) ? body.tools : [];
    const isCustom = (t: Obj) => !t.type || t.type === "custom";
    const th = body.thinking;
    const effort = body.output_config?.effort;
    const toolResultCount = msgs.reduce((n, m) => n + (m.role === "user" && Array.isArray(m.content) ? m.content.filter((b: Obj) => b.type === "tool_result").length : 0), 0);
    return {
      system: body.system === undefined ? undefined : textOf(body.system),
      max_tokens: body.max_tokens,
      tools: toolsArr.filter(isCustom).map((t) => ({ name: t.name, strict: t.strict, schema: t.input_schema })),
      raw_tool_types: toolsArr.filter((t) => !isCustom(t)).map((t) => t.type),
      tool_choice: normalizeChoice(body.tool_choice),
      parallel_single: body.tool_choice?.disable_parallel_tool_use === true,
      rf_schema: body.output_config?.format?.schema ?? body.output_format?.schema,
      rf_strict: undefined,
      has_tool_results: toolResultCount > 0,
      tool_result_count: toolResultCount,
      message_count: msgs.length,
      last_user_text: lastUserText(msgs, (m) => (typeof m.content === "string" ? m.content : textOf(m.content?.filter?.((b: Obj) => b.type === "text")))),
      cache_control: JSON.stringify(body.system ?? "").includes('"cache_control"') || JSON.stringify(msgs).includes('"cache_control"'),
      reasoning: th || effort ? { effort, off: th?.type === "disabled" || undefined, budget: th?.budget_tokens } : undefined,
      stop: body.stop_sequences,
      temperature: body.temperature,
    };
  },
};
