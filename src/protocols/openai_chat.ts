// OpenAI Chat Completions 适配器。
// 基线要点：arguments 是 JSON 字符串；流式 tool_calls 只有 index 必有，id/name 只出现在首片；
// include_usage 时 [DONE] 前有一个 choices:[] 的 usage chunk。
import { resultText, type Resolver } from "../sim.ts";
import type { CandidateIR, Finish, Obj, ResponseIR, SemanticRequest, SemanticTool, SseEvent } from "../types.ts";
import { clone, compressTokens, flipLastChar, isObj, truncate, tryJson } from "../util.ts";
import { allowedNames, type Adapter, charLen, errorIR, lastUserText, makeToolCall, normalizeChoice, textOf, usageMetrics } from "./common.ts";

const FINISH: Record<string, Finish> = {
  stop: "stop",
  length: "length",
  tool_calls: "tool_call",
  function_call: "tool_call",
  content_filter: "content_filter",
};

const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_details"];

function renderTools(tools: SemanticTool[]): any[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.parameters,
      ...(t.strict !== undefined ? { strict: t.strict } : {}),
    },
  }));
}

function parseChoice(ch: Obj, fallbackIndex: number): CandidateIR {
  const msg = ch.message ?? {};
  const reasoning_field = REASONING_FIELDS.find((f) => charLen(msg[f]) > 0) ?? REASONING_FIELDS.find((f) => msg[f] != null);
  const reasoning_chars = reasoning_field ? charLen(msg[reasoning_field]) : 0;
  const tool_calls = (Array.isArray(msg.tool_calls) && msg.tool_calls.length
    ? msg.tool_calls
    : isObj(msg.function_call)
      ? [{ id: undefined, type: "function", function: msg.function_call }]
      : []).map((tc: Obj) =>
    tc.type === "custom" || (tc.custom && !tc.function)
      ? makeToolCall(tc.id, tc.custom?.name, tc.custom?.input, { custom: true })
      : makeToolCall(tc.id, tc.function?.name, tc.function?.arguments, { signature: tc.extra_content?.google?.thought_signature }),
  );
  const citations = Array.isArray(msg.annotations) ? msg.annotations.filter((a: Obj) => a?.type === "url_citation").length : 0;
  return {
    index: ch.index ?? fallbackIndex, text: textOf(msg.content) ?? "", tool_calls,
    reasoning_present: reasoning_chars > 0, reasoning_field, reasoning_chars,
    server_tools: citations ? ["web_search"] : [], citations,
    finish: msg.refusal ? "refusal" : ch.finish_reason ? FINISH[ch.finish_reason] ?? "other" : undefined,
    finish_raw: ch.finish_reason ?? undefined,
  };
}

export const openaiChat: Adapter = {
  protocol: "openai_chat",
  pathFor: () => "/v1/chat/completions",

  authHeaders: (key) => ({ authorization: `Bearer ${key}` }),

  renderTools,

  render(req: SemanticRequest, model: string): Obj {
    const messages: Obj[] = [];
    if (req.system) messages.push({ role: "system", content: req.system });
    for (const m of req.messages) messages.push({ role: m.role, content: m.content });
    const body: Obj = { model, messages };
    // 官方当前字段；部分网关只认 max_tokens，这本身就是一个可观测差异
    if (req.max_tokens !== undefined) body[req.max_tokens_field ?? "max_completion_tokens"] = req.max_tokens;
    const tools = [...(req.tools?.length ? renderTools(req.tools) : []), ...(req.raw_tools?.openai_chat ?? [])];
    if (tools.length) body.tools = tools;
    if (req.tool_choice) {
      body.tool_choice =
        typeof req.tool_choice === "string"
          ? req.tool_choice
          : { type: "function", function: { name: req.tool_choice.name } };
    }
    if (req.parallel_tool_calls !== undefined) body.parallel_tool_calls = req.parallel_tool_calls;
    if (req.response_format) {
      const rf = req.response_format;
      body.response_format = { type: "json_schema", json_schema: { name: rf.name, schema: rf.schema, strict: rf.strict ?? true } };
    }
    if (req.reasoning) {
      if (req.reasoning.mode === "off") body.reasoning_effort = "none";
      else if (req.reasoning.effort) body.reasoning_effort = req.reasoning.effort;
    }
    if (req.stop) body.stop = req.stop;
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.top_p !== undefined) body.top_p = req.top_p;
    if (req.presence_penalty !== undefined) body.presence_penalty = req.presence_penalty;
    if (req.frequency_penalty !== undefined) body.frequency_penalty = req.frequency_penalty;
    if (req.seed !== undefined) body.seed = req.seed;
    if (req.stream) {
      body.stream = true;
      if (req.include_usage) body.stream_options = { include_usage: true };
    }
    return body;
  },

  parse(status, body): ResponseIR {
    if (status < 200 || status >= 300 || !isObj(body)) return errorIR("openai_chat", status, body);
    if (isObj(body.error)) return errorIR("openai_chat", status, body);
    const candidates: CandidateIR[] = Array.isArray(body.choices) ? body.choices.map(parseChoice) : [];
    const primary = candidates.find((c) => c.index === 0) ?? candidates[0] ?? parseChoice({}, 0);
    return {
      protocol: "openai_chat", status, ok: true, ...primary, candidates,
      usage: body.usage ?? undefined,
      metrics: usageMetrics("openai_chat", body.usage),
      body,
    };
  },

  parseStream(status, events: SseEvent[]): ResponseIR {
    const v: string[] = [];
    const w: string[] = [];
    const toks: string[] = [];
    type Call = { id?: string; name?: string; args: string; custom: boolean; sig?: string };
    const choicesByIndex = new Map<number, { message: Obj; calls: Map<number, Call>; legacyFn?: { name?: string; args: string }; finish?: string; logprobs?: Obj }>();
    let done = false;
    let usage: Obj | undefined;
    let usageChunks = 0;
    let head: Obj = {};
    let streamError: Obj | undefined;
    let idWarned = false;

    for (const ev of events) {
      if (done) v.push("data received after [DONE]");
      if (ev.data === "[DONE]") {
        done = true;
        toks.push("D");
        continue;
      }
      if (ev.event) {
        v.push(`unexpected SSE event line "${ev.event}" in Chat Completions stream`);
      }
      const p = tryJson(ev.data);
      if (!p.ok || !isObj(p.value)) {
        v.push(`non-JSON data line: ${truncate(ev.data, 60)}`);
        continue;
      }
      const c = p.value;
      if (typeof c.type === "string" && /^(ping|message_start|message_delta|message_stop|content_block_start|content_block_delta|content_block_stop)$/.test(c.type)) {
        v.push(`foreign Anthropic event "${c.type}" leaked into Chat Completions stream`);
        continue;
      }
      if (isObj(c.error)) {
        toks.push("E");
        v.push(`error object inside stream: ${truncate(JSON.stringify(c.error), 120)}`);
        streamError = c.error;
        break;
      }
      if (!head.id) head = { id: c.id, created: c.created, model: c.model, system_fingerprint: c.system_fingerprint };
      else if (typeof c.id === "string" && c.id !== head.id && !idWarned) {
        idWarned = true;
        w.push(`chunk id changed mid-stream (${truncate(String(head.id), 24)} → ${truncate(c.id, 24)}): the gateway mixed chunks from different upstream responses, or rewrote ids per chunk`);
      }
      if (c.object && c.object !== "chat.completion.chunk") v.push(`chunk object is "${c.object}"`);
      const choices: Obj[] = Array.isArray(c.choices) ? c.choices : [];
      if (isObj(c.usage)) {
        usage = c.usage;
        usageChunks++;
        toks.push("U");
        if (choices.length) w.push("usage arrived on a chunk with non-empty choices");
      }
      for (const chc of choices) {
        const index = chc.index ?? (choices.length === 1 ? 0 : undefined);
        if (!Number.isSafeInteger(index) || index < 0) { v.push("invalid choice.index"); continue; }
        let state = choicesByIndex.get(index);
        if (!state) {
          state = { message: { role: "assistant", content: null }, calls: new Map() };
          choicesByIndex.set(index, state);
        }
        const { message, calls } = state;
        if (state.finish) v.push(`choice[${index}] delta after finish_reason`);
        if (isObj(chc.logprobs)) {
          const logprobs = state.logprobs ??= {};
          for (const [key, value] of Object.entries(chc.logprobs)) {
            if (Array.isArray(value)) (logprobs[key] ??= []).push(...value);
            else if (!(key in logprobs)) logprobs[key] = value;
          }
        }
        const d = chc.delta ?? {};
        if (d.role) toks.push("R");
        if (Array.isArray(d.annotations)) (message.annotations ??= []).push(...d.annotations);
        if (typeof d.refusal === "string") message.refusal = (message.refusal ?? "") + d.refusal;
        if (isObj(d.audio)) {
          const audio = message.audio ??= {};
          for (const [key, value] of Object.entries(d.audio)) {
            if ((key === "data" || key === "transcript") && typeof value === "string") audio[key] = (audio[key] ?? "") + value;
            else if (value !== null && value !== undefined) audio[key] = value;
          }
        }
        if (typeof d.content === "string" && d.content.length) {
          message.content = (message.content ?? "") + d.content;
          toks.push("T");
        } else if (Array.isArray(d.content)) {
          const piece = textOf(d.content);
          if (piece) {
            message.content = (message.content ?? "") + piece;
            toks.push("T");
          }
        }
        for (const f of REASONING_FIELDS) {
          if (typeof d[f] === "string") message[f] = (message[f] ?? "") + d[f];
          if (f === "reasoning_details" && Array.isArray(d[f]) && d[f].length) {
            const reasoningDetails: Obj[] = message.reasoning_details ??= [];
            for (const item of d[f]) {
              if (!isObj(item)) continue;
              const prev = reasoningDetails.at(-1);
              if (
                prev &&
                prev.type === item.type &&
                prev.id === item.id &&
                prev.index === item.index &&
                !item.signature &&
                !item.data &&
                !prev.signature &&
                !prev.data
              ) {
                if (typeof item.text === "string" && typeof prev.text === "string") { prev.text += item.text; continue; }
                if (typeof item.summary === "string" && typeof prev.summary === "string") { prev.summary += item.summary; continue; }
              }
              reasoningDetails.push(clone(item));
            }
            if (message.content) w.push("reasoning delta arrived after answer text");
            toks.push("Th");
          } else if (typeof d[f] === "string" && d[f].length) {
            if (message.content) w.push("reasoning delta arrived after answer text");
            toks.push("Th");
          }
        }
        for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
          if (typeof tc.index !== "number") {
            v.push("tool_call delta without index");
            continue;
          }
          let cur = calls.get(tc.index);
          if (!cur) {
            cur = { args: "", custom: tc.type === "custom" || !!tc.custom };
            calls.set(tc.index, cur);
            toks.push(`S${tc.index}`);
            if (!tc.id) v.push(`tool_call[${tc.index}] first delta has no id`);
            if (!(tc.function?.name ?? tc.custom?.name)) v.push(`tool_call[${tc.index}] first delta has no name`);
          } else {
            if (tc.id && cur.id && tc.id !== cur.id) v.push(`tool_call[${tc.index}] id changed mid-stream`);
            else if (tc.id) w.push(`tool_call[${tc.index}] id repeated on a later delta`);
            const name = tc.function?.name ?? tc.custom?.name;
            if (name && cur.name && name !== cur.name) v.push(`tool_call[${tc.index}] name changed mid-stream`);
          }
          if (tc.id && !cur.id) cur.id = tc.id;
          const tcName = tc.function?.name ?? tc.custom?.name;
          if (tcName && !cur.name) cur.name = tcName;
          cur.sig ??= tc.extra_content?.google?.thought_signature;
          const a = cur.custom ? tc.custom?.input : tc.function?.arguments;
          if (typeof a === "string") {
            if (a.length) toks.push(`A${tc.index}`);
            cur.args += a;
          } else if (a !== undefined && a !== null) {
            v.push(`tool_call[${tc.index}] arguments delta is ${typeof a}, expected string`);
          }
        }
        if (isObj(d.function_call)) {
          if (!state.legacyFn) {
            state.legacyFn = { args: "" };
            toks.push("Sfc");
          }
          if (typeof d.function_call.name === "string" && d.function_call.name) {
            if (state.legacyFn.name && state.legacyFn.name !== d.function_call.name) v.push("function_call name changed mid-stream");
            if (!state.legacyFn.name) state.legacyFn.name = d.function_call.name;
          }
          if (typeof d.function_call.arguments === "string") {
            if (d.function_call.arguments.length) toks.push("Afc");
            state.legacyFn.args += d.function_call.arguments;
          } else if (d.function_call.arguments !== undefined && d.function_call.arguments !== null) {
            v.push(`function_call arguments delta is ${typeof d.function_call.arguments}, expected string`);
          }
        }
        if (chc.finish_reason) {
          state.finish = chc.finish_reason;
          toks.push("F");
          if (chc.finish_reason === "error") v.push("mid-stream error signalled via finish_reason=error");
        }
      }
    }

    if (!done) v.push("missing [DONE] sentinel");
    if (!choicesByIndex.size) v.push("no finish_reason in stream");
    if (usageChunks > 1) v.push(`${usageChunks} usage chunks (expected at most 1)`);
    const choices = [...choicesByIndex].sort(([a], [b]) => a - b).map(([index, { message, calls, legacyFn, finish, logprobs }]) => {
      if (!finish) v.push(`no finish_reason for choice[${index}]`);
      if (calls.size) message.tool_calls = [...calls].sort(([a], [b]) => a - b).map(([i, c], position) => {
        if (i !== position) v.push(`tool_call indices not contiguous from 0 in choice[${index}]`);
        if (c.custom) return { id: c.id, type: "custom", custom: { name: c.name, input: c.args } };
        if (c.args !== "" && !tryJson(c.args).ok && finish !== "length") v.push(`tool_call[${i}] concatenated arguments are not valid JSON`);
        return { id: c.id, type: "function", function: { name: c.name, arguments: c.args }, ...(c.sig ? { extra_content: { google: { thought_signature: c.sig } } } : {}) };
      });
      else if (legacyFn) {
        if (!legacyFn.name) v.push("function_call delta has no name");
        if (legacyFn.args !== "" && !tryJson(legacyFn.args).ok && finish !== "length") v.push("function_call concatenated arguments are not valid JSON");
        message.function_call = { name: legacyFn.name, arguments: legacyFn.args };
      }
      return { index, message, finish_reason: finish ?? null, ...(logprobs && { logprobs }) };
    });
    const body = { ...head, object: "chat.completion", choices, usage, ...(streamError && { error: streamError }) };
    const ir = openaiChat.parse(status, body);
    ir.stream = { grammar: compressTokens(toks), violations: v, warnings: w, events: events.length, done_sentinel: done, usage_chunks: usageChunks };
    return ir;
  },

  nextTurn(prev, ir, resolve: Resolver, opts = {}) {
    const body = clone(prev);
    const choices: Obj[] = ir.body?.choices ?? [];
    const msg: Obj = clone((choices.find((c) => c.index === 0) ?? choices[0])?.message ?? {});
    const m: Obj = { role: "assistant", content: msg.content ?? null };
    const rf = ir.reasoning_field ?? "reasoning_content";
    const rtext = typeof msg[rf] === "string" ? msg[rf] : "";
    switch (opts.reasoning_replay ?? "real") {
      case "real":
        if (msg.reasoning_content) m.reasoning_content = msg.reasoning_content;
        if (typeof msg.reasoning === "string" && msg.reasoning) m.reasoning = msg.reasoning;
        if (Array.isArray(msg.reasoning_details) && msg.reasoning_details.length) m.reasoning_details = clone(msg.reasoning_details);
        break;
      case "empty":
        m.reasoning_content = "";
        break;
      case "as_text":
        if (rtext) m.content = `<thinking>${rtext}</thinking>${typeof m.content === "string" ? m.content : ""}`;
        break;
      default:
        break;
    }
    let applied = false;
    if (Array.isArray(m.reasoning_details) && opts.mutate) {
      for (const rd of m.reasoning_details) {
        if (!isObj(rd)) continue;
        if (typeof rd.signature === "string" && rd.signature) {
          if (opts.mutate === "tamper_signature") { rd.signature = flipLastChar(rd.signature); applied = true; }
          else if (opts.mutate === "drop_signature") { delete rd.signature; applied = true; }
          else if (opts.mutate === "empty_signature") { rd.signature = ""; applied = true; }
        } else if (typeof rd.data === "string" && rd.data) {
          if (opts.mutate === "tamper_signature") { rd.data = flipLastChar(rd.data); applied = true; }
          else if (opts.mutate === "drop_signature") { delete rd.data; applied = true; }
          else if (opts.mutate === "empty_signature") { rd.data = ""; applied = true; }
        }
      }
    }
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (hasToolCalls) {
      m.tool_calls = msg.tool_calls;
      for (const tc of m.tool_calls) {
        const g = tc.extra_content?.google;
        if (!g?.thought_signature) continue;
        if (opts.mutate === "tamper_signature") { g.thought_signature = flipLastChar(g.thought_signature); applied = true; }
        else if (opts.mutate === "drop_signature") { delete tc.extra_content; applied = true; }
        else if (opts.mutate === "empty_signature") { g.thought_signature = ""; applied = true; }
      }
    } else if (isObj(msg.function_call)) {
      m.function_call = clone(msg.function_call);
    }
    body.messages = [...(body.messages ?? []), m];
    const results = ir.tool_calls.map((call) => {
      const r = resolve(call);
      const content = r.is_error && !isObj(r.content) ? JSON.stringify({ error: resultText(r) }) : resultText(r);
      if (!hasToolCalls && isObj(msg.function_call)) {
        return { role: "function", name: call.name || msg.function_call.name, content };
      }
      return { role: "tool", tool_call_id: call.id, ...(opts.tool_result_name ? { name: call.name } : {}), content };
    });
    if (opts.reverse) results.reverse();
    body.messages.push(...results);
    return { body, applied };
  },

  appendUser(prev, ir, text) {
    const body = clone(prev);
    const choices: Obj[] = ir.body?.choices ?? [];
    const msg: Obj = (choices.find((c) => c.index === 0) ?? choices[0])?.message ?? {};
    const m: Obj = { role: "assistant", content: msg.content ?? "" };
    if (msg.reasoning_content) m.reasoning_content = msg.reasoning_content;
    if (typeof msg.reasoning === "string" && msg.reasoning) m.reasoning = msg.reasoning;
    if (Array.isArray(msg.reasoning_details) && msg.reasoning_details.length) m.reasoning_details = clone(msg.reasoning_details);
    body.messages = [...(body.messages ?? []), m, { role: "user", content: text }];
    return body;
  },

  setTools(prev, tools) {
    const body = clone(prev);
    body.tools = renderTools(tools);
    return body;
  },

  setSystem(prev, text) {
    const body = clone(prev);
    const msgs: Obj[] = body.messages ?? [];
    const i = msgs.findIndex((m) => m.role === "system");
    if (i >= 0) msgs[i] = { role: "system", content: text };
    else msgs.unshift({ role: "system", content: text });
    body.messages = msgs;
    return body;
  },

  summarize(body) {
    const msgs: Obj[] = Array.isArray(body.messages) ? body.messages : [];
    const sys = msgs.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content) ?? "");
    // 各家"方言"：reasoning_effort / reasoning.effort / thinking.{type,effort} / chat_template_kwargs / enable_thinking / thinking:"none"
    const ctk: Obj = body.chat_template_kwargs ?? body.chat_template_args ?? {};
    const effort: string | undefined = [body.reasoning_effort, body.reasoning?.effort, body.thinking?.effort, ctk.reasoning_effort, typeof body.thinking === "string" ? body.thinking : undefined].find((x) => typeof x === "string");
    const off = effort === "none" || body.thinking?.type === "disabled" || body.thinking === "none" || body.enable_thinking === false || ctk.enable_thinking === false || ctk.thinking === false || body.reasoning?.enabled === false;
    const hasReasoning = effort !== undefined || off || body.thinking !== undefined || body.enable_thinking !== undefined || Object.keys(ctk).length > 0 || body.reasoning !== undefined;
    const toolsArr: Obj[] = Array.isArray(body.tools) ? body.tools : [];
    return {
      system: sys.length ? sys.join("\n") : undefined,
      max_tokens: body.max_completion_tokens ?? body.max_tokens,
      tools: toolsArr.filter((t) => t.type === "function" || t.function).map((t) => ({ name: t.function?.name ?? t.name, strict: t.function?.strict, schema: t.function?.parameters })),
      raw_tool_types: [...toolsArr.filter((t) => t.type && t.type !== "function").map((t) => t.type), ...(body.web_search_options !== undefined ? ["web_search_options"] : [])],
      tool_choice: normalizeChoice(body.tool_choice),
      tool_allowed_names: allowedNames(body.tool_choice),
      parallel_single: body.parallel_tool_calls === false,
      rf_schema: body.response_format?.json_schema?.schema,
      rf_strict: body.response_format?.json_schema?.strict,
      has_tool_results: msgs.some((m) => m.role === "tool"),
      tool_result_count: msgs.filter((m) => m.role === "tool").length,
      message_count: msgs.length,
      last_user_text: lastUserText(msgs, (m) => textOf(m.content)),
      cache_control: JSON.stringify(msgs).includes('"cache_control"'),
      reasoning: hasReasoning ? { effort: effort === "none" ? undefined : effort, off: off || undefined } : undefined,
      stop: Array.isArray(body.stop) ? body.stop : typeof body.stop === "string" ? [body.stop] : undefined,
      temperature: body.temperature,
    };
  },
};
