// Gemini 原生 generateContent 适配器（Google AI Studio / generativelanguage.googleapis.com）。
// 基线要点：functionCall.args 是对象，id 可选；签名 thoughtSignature 挂在 part 上；
// 没有工具专用的 finishReason（有工具调用时也是 STOP）；SSE 没有 event: 行也没有 [DONE]。
import { resultText, type Resolver } from "../sim.ts";
import type { Finish, Obj, ResponseIR, SemanticRequest, SemanticTool, SseEvent } from "../types.ts";
import { clone, compressTokens, flipLastChar, isObj, truncate, tryJson } from "../util.ts";
import { type Adapter, charLen, errorIR, makeToolCall, textOf, usageMetrics } from "./common.ts";

const FINISH: Record<string, Finish> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
  IMAGE_SAFETY: "content_filter",
};

function renderTools(tools: SemanticTool[]): any[] {
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        // 文档里 parameters（OpenAPI 子集）与 parametersJsonSchema 互斥；这里用后者，保留完整 JSON Schema
        parametersJsonSchema: t.parameters,
      })),
    },
  ];
}

const partsText = (parts: Obj[] | undefined, thought: boolean) =>
  (parts ?? []).filter((p) => typeof p.text === "string" && !!p.thought === thought).map((p) => p.text).join("");

export const geminiGenerate: Adapter = {
  protocol: "gemini_generate",
  pathFor: (model, stream) => `/v1beta/models/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,

  authHeaders: (key) => ({ "x-goog-api-key": key }),

  renderTools,

  render(req: SemanticRequest, model: string): Obj {
    void model;
    const sysParts = [req.system, ...req.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.content)].filter(Boolean) as string[];
    const body: Obj = {
      contents: req.messages.filter((m) => m.role === "user" || m.role === "assistant").map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
    };
    if (sysParts.length) body.systemInstruction = { parts: [{ text: sysParts.join("\n\n") }] };
    const tools = [...(req.tools?.length ? renderTools(req.tools) : []), ...(req.raw_tools?.gemini_generate ?? [])];
    if (tools.length) body.tools = tools;
    if (req.tool_choice) {
      const fcc: Obj =
        typeof req.tool_choice === "string"
          ? { mode: { auto: "AUTO", none: "NONE", required: "ANY" }[req.tool_choice] }
          : { mode: "ANY", allowedFunctionNames: [req.tool_choice.name] };
      body.toolConfig = { functionCallingConfig: fcc };
    }
    const gc: Obj = {};
    if (req.max_tokens) gc.maxOutputTokens = req.max_tokens;
    if (req.temperature !== undefined) gc.temperature = req.temperature;
    if (req.top_p !== undefined) gc.topP = req.top_p;
    if (req.stop) gc.stopSequences = req.stop;
    if (req.response_format) {
      gc.responseMimeType = "application/json";
      gc.responseJsonSchema = req.response_format.schema;
    }
    if (req.reasoning) {
      const r = req.reasoning;
      const tc: Obj = {};
      if (r.mode === "off") tc.thinkingBudget = 0;
      else if (r.budget) tc.thinkingBudget = r.budget;
      else if (r.effort) tc.thinkingLevel = r.effort;
      if (r.mode !== "off" && (r.summary || r.effort || r.budget || r.mode === "on")) tc.includeThoughts = true;
      if (Object.keys(tc).length) gc.thinkingConfig = tc;
    }
    if (Object.keys(gc).length) body.generationConfig = gc;
    if (req.stream) body.__stream = true;
    return body;
  },

  parse(status, body): ResponseIR {
    if (status < 200 || status >= 300 || !isObj(body)) return errorIR("gemini_generate", status, body);
    const cand: Obj = body.candidates?.[0] ?? {};
    const parts: Obj[] = cand.content?.parts ?? [];
    const tool_calls = parts
      .filter((p) => isObj(p.functionCall))
      .map((p) => makeToolCall(p.functionCall.id, p.functionCall.name, p.functionCall.args ?? {}, { signature: p.thoughtSignature }));
    const server_tools: string[] = [];
    if (parts.some((p) => p.executableCode || p.codeExecutionResult)) server_tools.push("code_execution");
    const gm: Obj = cand.groundingMetadata ?? {};
    if ((gm.webSearchQueries?.length ?? 0) > 0 || (gm.groundingChunks?.length ?? 0) > 0) server_tools.push("googleSearch");
    if (cand.urlContextMetadata?.urlMetadata?.length) server_tools.push("url_context");
    const reasoningChars = charLen(partsText(parts, true));
    const rawFinish: string | undefined = cand.finishReason ?? (body.promptFeedback?.blockReason ? "SAFETY" : undefined);
    let finish: Finish | undefined = rawFinish ? (FINISH[rawFinish] ?? "other") : undefined;
    if (finish === "stop" && tool_calls.length) finish = "tool_call";
    return {
      protocol: "gemini_generate",
      status,
      ok: true,
      text: partsText(parts, false),
      reasoning_present: reasoningChars > 0,
      reasoning_field: parts.some((p) => p.thought) ? "thought_part" : undefined,
      reasoning_chars: reasoningChars,
      tool_calls,
      server_tools,
      citations: Array.isArray(gm.groundingChunks) ? gm.groundingChunks.length : 0,
      finish,
      finish_raw: rawFinish,
      usage: body.usageMetadata,
      metrics: usageMetrics("gemini_generate", body.usageMetadata),
      body,
    };
  },

  parseStream(status, events: SseEvent[]): ResponseIR {
    const v: string[] = [];
    const w: string[] = [];
    const toks: string[] = [];
    const parts: Obj[] = [];
    let usage: Obj | undefined;
    let finishRaw: string | undefined;
    let grounding: Obj | undefined;
    let head: Obj = {};
    let done = false;
    let afterFinish = 0;

    for (const ev of events) {
      if (ev.data === "[DONE]") {
        done = true;
        toks.push("D");
        v.push("[DONE] sentinel is not part of Gemini SSE");
        continue;
      }
      if (ev.event) w.push(`unexpected SSE event line "${ev.event}" (Gemini frames carry data only)`);
      const p = tryJson(ev.data);
      if (!p.ok) {
        v.push(`non-JSON data line: ${truncate(ev.data, 60)}`);
        continue;
      }
      const c = p.value;
      if (isObj(c.error)) {
        toks.push("E");
        v.push(`error object inside stream: ${truncate(JSON.stringify(c.error), 120)}`);
        continue;
      }
      head = { modelVersion: c.modelVersion ?? head.modelVersion, responseId: c.responseId ?? head.responseId };
      if (finishRaw) afterFinish++;
      const cand: Obj = c.candidates?.[0] ?? {};
      for (const part of cand.content?.parts ?? []) {
        if (typeof part.text === "string") {
          const last = parts.at(-1);
          const kind = part.thought ? "Th" : "T";
          // 相邻同类文本 part 合并（流式分片）
          if (last && typeof last.text === "string" && !!last.thought === !!part.thought && !part.thoughtSignature && !last.thoughtSignature) last.text += part.text;
          else parts.push(clone(part));
          if (part.text.length) toks.push(kind);
          if (part.thoughtSignature) toks.push("sig");
        } else if (isObj(part.functionCall)) {
          if (!isObj(part.functionCall.args) && part.functionCall.args !== undefined) v.push(`functionCall "${part.functionCall.name}" args is ${typeof part.functionCall.args}, expected object`);
          if (!part.functionCall.name) v.push("functionCall without name");
          parts.push(clone(part));
          toks.push("FC");
        } else {
          parts.push(clone(part));
          toks.push("P");
        }
      }
      if (cand.groundingMetadata) grounding = cand.groundingMetadata;
      if (cand.finishReason) {
        if (finishRaw) v.push("finishReason emitted more than once");
        finishRaw = cand.finishReason;
        toks.push("F");
      }
      if (isObj(c.usageMetadata)) {
        usage = c.usageMetadata;
        toks.push("U");
      }
    }
    if (!finishRaw) v.push("no finishReason in stream");
    if (afterFinish > 0) w.push(`${afterFinish} chunk(s) after the finishReason chunk`);
    const body = {
      ...head,
      candidates: [{ content: { role: "model", parts }, finishReason: finishRaw, index: 0, ...(grounding ? { groundingMetadata: grounding } : {}) }],
      usageMetadata: usage,
    };
    const ir = geminiGenerate.parse(status, body);
    ir.stream = { grammar: compressTokens(toks), violations: v, warnings: w, events: events.length, done_sentinel: done, usage_chunks: usage ? 1 : 0 };
    return ir;
  },

  nextTurn(prev, ir, resolve: Resolver, opts = {}) {
    const body = clone(prev);
    const modelParts: Obj[] = clone(ir.body?.candidates?.[0]?.content?.parts ?? []);
    let applied = false;
    for (const p of modelParts) {
      if (!p.thoughtSignature) continue;
      if (opts.mutate === "tamper_signature") p.thoughtSignature = flipLastChar(p.thoughtSignature);
      if (opts.mutate === "drop_signature") delete p.thoughtSignature;
      if (opts.mutate === "empty_signature") p.thoughtSignature = "";
      applied = !!opts.mutate;
    }
    const frs = modelParts
      .filter((p) => isObj(p.functionCall))
      .map((p) => {
        const fc = p.functionCall;
        const r = resolve({ id: fc.id, name: fc.name, arguments_raw: fc.args, arguments_type: "object", arguments: isObj(fc.args) ? fc.args : undefined, arguments_valid: isObj(fc.args) });
        const response = r.is_error ? { error: resultText(r) } : isObj(r.content) ? r.content : { result: r.content };
        return { functionResponse: { ...(fc.id ? { id: fc.id } : {}), name: fc.name, response } };
      });
    if (opts.reverse) frs.reverse();
    body.contents = [...(body.contents ?? []), { role: "model", parts: modelParts }, { role: "user", parts: frs }];
    return { body, applied };
  },

  appendUser(prev, ir, text) {
    const body = clone(prev);
    body.contents = [...(body.contents ?? []), { role: "model", parts: clone(ir.body?.candidates?.[0]?.content?.parts ?? []) }, { role: "user", parts: [{ text }] }];
    return body;
  },

  setTools(prev, tools) {
    const body = clone(prev);
    const keep: Obj[] = (body.tools ?? []).filter((t: Obj) => !t.functionDeclarations);
    body.tools = [...renderTools(tools), ...keep];
    return body;
  },

  setSystem(prev, text) {
    const body = clone(prev);
    body.systemInstruction = { parts: [{ text }] };
    return body;
  },

  summarize(body) {
    const contents: Obj[] = Array.isArray(body.contents) ? body.contents : [];
    const toolsArr: Obj[] = Array.isArray(body.tools) ? body.tools : [];
    const decls: Obj[] = toolsArr.flatMap((t) => (Array.isArray(t.functionDeclarations) ? t.functionDeclarations : []));
    const fcc = body.toolConfig?.functionCallingConfig;
    let tool_choice: string | undefined;
    if (fcc?.mode === "NONE") tool_choice = "none";
    else if (fcc?.mode === "ANY" || fcc?.mode === "VALIDATED") tool_choice = fcc.allowedFunctionNames?.length === 1 ? `name:${fcc.allowedFunctionNames[0]}` : "required";
    else if (fcc?.mode === "AUTO") tool_choice = "auto";
    const gc: Obj = body.generationConfig ?? {};
    const tc: Obj | undefined = gc.thinkingConfig;
    const resultCount = contents.reduce((n, c) => n + (Array.isArray(c.parts) ? c.parts.filter((p: Obj) => p.functionResponse).length : 0), 0);
    let lastUser = "";
    for (let i = contents.length - 1; i >= 0; i--) {
      if (contents[i].role === "user") {
        const t = partsText(contents[i].parts, false);
        if (t) {
          lastUser = t;
          break;
        }
      }
    }
    return {
      system: body.systemInstruction ? textOf(body.systemInstruction.parts) : undefined,
      max_tokens: gc.maxOutputTokens,
      tools: decls.map((d) => ({ name: d.name, strict: undefined, schema: d.parametersJsonSchema ?? d.parameters })),
      raw_tool_types: toolsArr.flatMap((t) => Object.keys(t).filter((k) => k !== "functionDeclarations")),
      tool_choice,
      parallel_single: false,
      rf_schema: gc.responseJsonSchema ?? gc.responseSchema,
      rf_strict: undefined,
      has_tool_results: resultCount > 0,
      tool_result_count: resultCount,
      message_count: contents.length,
      last_user_text: lastUser,
      cache_control: !!body.cachedContent,
      reasoning: tc ? { effort: tc.thinkingLevel, off: tc.thinkingBudget === 0 || undefined, budget: tc.thinkingBudget > 0 ? tc.thinkingBudget : undefined } : undefined,
      stop: gc.stopSequences,
      temperature: gc.temperature,
    };
  },
};
