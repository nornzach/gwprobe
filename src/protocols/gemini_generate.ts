// Gemini 原生 generateContent 适配器（Google AI Studio / generativelanguage.googleapis.com）。
// 基线要点：functionCall.args 是对象，id 可选；签名 thoughtSignature 挂在 part 上；
// 没有工具专用的 finishReason（有工具调用时也是 STOP）；SSE 没有 event: 行也没有 [DONE]。
import { resultText, type Resolver } from "../sim.ts";
import type { CandidateIR, Finish, Obj, ResponseIR, SemanticRequest, SemanticTool, SseEvent } from "../types.ts";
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
  (parts ?? []).filter((p) => isObj(p) && typeof p.text === "string" && !!p.thought === thought).map((p) => p.text).join("");

function parseCandidate(cand: Obj, index: number): CandidateIR {
  const safeCand = isObj(cand) ? cand : {};
  const parts: Obj[] = (Array.isArray(safeCand.content?.parts) ? safeCand.content.parts : []).filter(isObj);
  const tool_calls = parts.filter((p) => isObj(p.functionCall)).map((p) =>
    makeToolCall(p.functionCall.id, p.functionCall.name, p.functionCall.args ?? {}, { signature: p.thoughtSignature }));
  const server_tools: string[] = [];
  if (parts.some((p) => p.executableCode || p.codeExecutionResult)) server_tools.push("code_execution");
  const gm = safeCand.groundingMetadata ?? {};
  if (gm.webSearchQueries?.length || gm.groundingChunks?.some((c: Obj) => c?.web)) server_tools.push("googleSearch");
  if (safeCand.urlContextMetadata?.urlMetadata?.length) server_tools.push("url_context");
  const reasoning_chars = charLen(partsText(parts, true));
  const raw: string | undefined = safeCand.finishReason;
  if (parts.some((p) => p.toolCall?.toolType === "GOOGLE_SEARCH_WEB") && !server_tools.includes("googleSearch")) server_tools.push("googleSearch");
  const finish = raw ? FINISH[raw] ?? "other" : undefined;
  return {
    index: safeCand.index ?? index, text: partsText(parts, false), tool_calls, server_tools,
    reasoning_present: reasoning_chars > 0, reasoning_chars, reasoning_field: parts.some((p) => p.thought) ? "thought_part" : undefined,
    citations: gm.groundingSupports?.length ?? 0,
    finish: finish === "stop" && tool_calls.length ? "tool_call" : finish, finish_raw: raw,
  };
}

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
    if (req.max_tokens !== undefined) gc.maxOutputTokens = req.max_tokens;
    if (req.temperature !== undefined) gc.temperature = req.temperature;
    if (req.top_p !== undefined) gc.topP = req.top_p;
    if (req.top_k !== undefined) gc.topK = req.top_k;
    if (req.presence_penalty !== undefined) gc.presencePenalty = req.presence_penalty;
    if (req.frequency_penalty !== undefined) gc.frequencyPenalty = req.frequency_penalty;
    if (req.seed !== undefined) gc.seed = req.seed;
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
      else if (r.effort) tc.thinkingLevel = /^(minimal|low|medium|high|xhigh)$/.test(r.effort) ? r.effort.toUpperCase() : r.effort;
      if (r.mode !== "off" && (r.summary || r.effort || r.budget || r.mode === "on")) tc.includeThoughts = true;
      if (Object.keys(tc).length) gc.thinkingConfig = tc;
    }
    if (Object.keys(gc).length) body.generationConfig = gc;
    if (req.stream) body.__stream = true;
    return body;
  },

  parse(status, body): ResponseIR {
    if (status < 200 || status >= 300 || !isObj(body)) return errorIR("gemini_generate", status, body);
    if (isObj(body.error)) return errorIR("gemini_generate", status, body);
    const candidates: CandidateIR[] = Array.isArray(body.candidates) ? body.candidates.map(parseCandidate) : [];
    const primary = candidates.find((c) => c.index === 0) ?? candidates[0] ?? parseCandidate({}, 0);
    if (!candidates.length && body.promptFeedback?.blockReason) {
      primary.finish = "content_filter";
      primary.finish_raw = body.promptFeedback.blockReason;
    }
    return {
      protocol: "gemini_generate", status, ok: true, ...primary, candidates,
      usage: body.usageMetadata,
      metrics: usageMetrics("gemini_generate", body.usageMetadata),
      body,
    };
  },

  parseStream(status, events: SseEvent[]): ResponseIR {
    const v: string[] = [];
    const w: string[] = [];
    const toks: string[] = [];
    const body: Obj = {};
    const candidates = new Map<number, Obj>();
    let usageChunks = 0;
    let done = false;

    for (const ev of events) {
      if (ev.data === "[DONE]") {
        done = true;
        toks.push("D");
        v.push("[DONE] sentinel is not part of Gemini SSE");
        continue;
      }
      if (ev.event) w.push(`unexpected SSE event line "${ev.event}" (Gemini frames carry data only)`);
      const p = tryJson(ev.data);
      if (!p.ok || !isObj(p.value)) {
        v.push(`non-JSON data line: ${truncate(ev.data, 60)}`);
        continue;
      }
      const c = p.value;
      if (isObj(c.error)) {
        toks.push("E");
        v.push(`error object inside stream: ${truncate(JSON.stringify(c.error), 120)}`);
        body.error = c.error;
        break;
      }
      const { candidates: frameCandidates, usageMetadata, ...meta } = c;
      Object.assign(body, meta);
      for (const [pos, cand] of (Array.isArray(frameCandidates) ? frameCandidates : []).entries()) {
        if (!isObj(cand)) { v.push("non-object candidate in stream"); continue; }
        const index = cand.index ?? pos;
        if (!Number.isSafeInteger(index) || index < 0) { v.push("invalid candidate.index"); continue; }
        let state = candidates.get(index);
        if (!state) { state = { index }; candidates.set(index, state); }
        const { groundingMetadata, content, ...info } = cand;
        const isTerminalFinish = (r: unknown): r is string => typeof r === "string" && !!r && r !== "FINISH_REASON_UNSPECIFIED";
        if (isTerminalFinish(state.finishReason) && (content?.parts?.length || isTerminalFinish(cand.finishReason))) v.push(`candidate[${index}] data after finishReason`);
        if (!isTerminalFinish(info.finishReason)) delete info.finishReason;
        Object.assign(state, info);
        if (groundingMetadata) {
          const grounding = state.groundingMetadata ??= {};
          for (const [k, value] of Object.entries(groundingMetadata)) {
            if (Array.isArray(value)) (grounding[k] ??= []).push(...value);
            else grounding[k] = value;
          }
        }
        if (isTerminalFinish(cand.finishReason)) toks.push("F");
        if (!content) continue;
        state.content ??= { role: "model", parts: [] };
        if (content.role) state.content.role = content.role;
        const parts: Obj[] = state.content.parts;
        for (const [partIndex, part] of (Array.isArray(content.parts) ? content.parts as Obj[] : []).entries()) {
          if (!isObj(part)) { v.push("non-object part in stream"); continue; }
          if (typeof part.text === "string") {
            const last = parts.at(-1);
            const kind = part.thought ? "Th" : "T";
            // Only join plain text fragments across frames. Parts in the same frame have their own indices.
            if (partIndex === 0 && !groundingMetadata?.groundingSupports?.some((s: Obj) => s.segment?.partIndex === parts.length) && last && typeof last.text === "string" && !!last.thought === !!part.thought && !part.thoughtSignature && !last.thoughtSignature && Object.keys(part).every((k) => k === "text" || k === "thought")) last.text += part.text;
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
      }
      if (isObj(usageMetadata)) {
        body.usageMetadata = { ...body.usageMetadata, ...usageMetadata };
        usageChunks++;
        toks.push("U");
      }
    }
    for (const [index, cand] of candidates) if (!cand.finishReason) v.push(`no finishReason for candidate[${index}]`);
    if (!candidates.size && !body.promptFeedback?.blockReason) v.push("no finishReason in stream");
    if (candidates.size) body.candidates = [...candidates.values()].sort((a, b) => a.index - b.index);
    const ir = geminiGenerate.parse(status, body);
    ir.stream = { grammar: compressTokens(toks), violations: v, warnings: w, events: events.length, done_sentinel: done, usage_chunks: usageChunks };
    return ir;
  },

  nextTurn(prev, ir, resolve: Resolver, opts = {}) {
    const body = clone(prev);
    const candidates: Obj[] = ir.body?.candidates ?? [];
    const modelParts: Obj[] = clone((candidates.find((c) => c.index === 0) ?? candidates[0])?.content?.parts ?? []);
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
        const argsObj = fc.args === undefined ? {} : isObj(fc.args) ? fc.args : undefined;
        const r = resolve({ id: fc.id, name: fc.name, arguments_raw: fc.args ?? {}, arguments_type: "object", arguments: argsObj, arguments_valid: argsObj !== undefined });
        const response = r.is_error ? { error: resultText(r) } : isObj(r.content) ? r.content : { result: r.content };
        return { functionResponse: { ...(fc.id ? { id: fc.id } : {}), name: fc.name, response } };
      });
    if (opts.reverse && frs.every((p) => p.functionResponse.id)) frs.reverse();
    body.contents = [...(body.contents ?? []), { role: "model", parts: modelParts }, { role: "user", parts: frs }];
    return { body, applied };
  },

  appendUser(prev, ir, text) {
    const body = clone(prev);
    const candidates: Obj[] = ir.body?.candidates ?? [];
    const parts = (candidates.find((c) => c.index === 0) ?? candidates[0])?.content?.parts ?? [];
    body.contents = [...(body.contents ?? []), { role: "model", parts: clone(parts) }, { role: "user", parts: [{ text }] }];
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
    else if (fcc?.mode === "VALIDATED") tool_choice = "validated";
    else if (fcc?.mode === "ANY") tool_choice = fcc.allowedFunctionNames?.length === 1 ? `name:${fcc.allowedFunctionNames[0]}` : "required";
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
      tool_allowed_names: Array.isArray(fcc?.allowedFunctionNames) ? [...fcc.allowedFunctionNames].sort() : undefined,
      parallel_single: false,
      rf_schema: gc.responseFormat?.text?.schema ?? gc.responseJsonSchema ?? gc.responseSchema,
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
