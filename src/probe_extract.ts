import type { Obj, ProbeRun, Protocol, Turn } from "./types.ts";
import { isObj, tryJson } from "./util.ts";

export interface Call { id?: string; name?: string; custom: boolean; valid: boolean; wireTypeOk: boolean }

export const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
export const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
export const owns = (v: unknown, key: string) => isObj(v) && Object.hasOwn(v, key);

export function bodyOf(t?: Turn): Obj | undefined {
  if (isObj(t?.exchange?.json)) return t.exchange.json;
  if (isObj(t?.ir?.body)) return t.ir.body;
  const raw = t?.exchange?.raw;
  if (typeof raw !== "string" || !/^\s*\{/.test(raw)) return;
  const parsed = tryJson(raw);
  return parsed.ok && isObj(parsed.value) ? parsed.value : undefined;
}

export function requestOf(r: ProbeRun, i: number): unknown {
  const ex = r.turns?.[i]?.exchange;
  const b = ex?.request_body !== undefined ? ex.request_body : r.sent_bodies?.[i];
  return owns(b, "__omitted_bytes") ? undefined : b;
}

export const statusOf = (t?: Turn) => t?.exchange?.status ?? t?.ir?.status;
export const failed = (t?: Turn) => {
  const s = statusOf(t);
  return s === undefined || s < 200 || s >= 300 || t?.ir?.ok === false || isObj(bodyOf(t)?.error);
};
export const http = (s?: number) => (s === 0 ? "没有收到 HTTP 响应" : num(s) && s >= 100 && s <= 599 ? `HTTP ${s}` : "未记录 HTTP 状态");

export function alternatives(q: Protocol, b: Obj | undefined): Obj[] {
  return list(q === "openai_chat" ? b?.choices : q === "gemini_generate" ? b?.candidates : undefined);
}

export function nativeText(q: Protocol, t?: Turn): string | undefined {
  const b = bodyOf(t);
  if (!b) return typeof t?.ir?.text === "string" ? t.ir.text : undefined;
  const candidates = alternatives(q, b), primary = candidates.find(c => c.index === 0) ?? candidates[0];
  const parts = q === "openai_responses" ? list(b.output).filter(i => i.type === "message").flatMap(i => list(i.content).filter(c => c.type === "output_text")) : q === "anthropic_messages" ? list(b.content).filter(i => i.type === "text") : q === "gemini_generate" ? list(primary?.content?.parts).filter(i => !i.thought) : undefined;
  if (!parts) {
    const content = primary?.message?.content;
    return typeof content === "string" ? content : undefined;
  }
  return parts.length ? parts.map(i => (typeof i.text === "string" ? i.text : "")).join("") : undefined;
}

export function calls(q: Protocol, t?: Turn): Call[] {
  const b = bodyOf(t), candidates = alternatives(q, b), primary = candidates.find(c => c.index === 0) ?? candidates[0];
  return candidateCalls(q, b, primary, t?.ir?.tool_calls);
}

export function candidateCalls(q: Protocol, b: Obj | undefined, candidate: Obj | undefined, irCalls: unknown): Call[] {
  if (!b) return list(irCalls).map(c => {
    const wireTypeOk = c.custom ? typeof c.arguments_raw === "string" : c.arguments_type === (q.startsWith("openai_") ? "string" : "object");
    return { id: c.id, name: c.name, custom: c.custom === true, wireTypeOk, valid: wireTypeOk && str(c.name) && (q === "gemini_generate" || str(c.id)) && (c.custom || c.arguments_valid === true) };
  });
  const xs = q === "openai_chat" ? list(candidate?.message?.tool_calls) : q === "openai_responses" ? list(b.output).filter(i => i.type === "function_call" || i.type === "custom_tool_call") : q === "anthropic_messages" ? list(b.content).filter(i => i.type === "tool_use") : list(candidate?.content?.parts).map(p => p.functionCall).filter(isObj);
  return xs.map(c => {
    const custom = c.type === "custom_tool_call" || c.type === "custom";
    const name = q === "openai_chat" ? (custom ? c.custom?.name : c.function?.name) : c.name;
    const id = q === "openai_responses" ? c.call_id : c.id;
    const args = q === "openai_chat" ? (custom ? c.custom?.input : c.function?.arguments) : q === "openai_responses" ? (custom ? c.input : c.arguments) : q === "anthropic_messages" ? c.input : c.args;
    const parsed = !custom && q.startsWith("openai_") && typeof args === "string" ? tryJson(args) : undefined;
    const wireTypeOk = custom || q.startsWith("openai_") ? typeof args === "string" : isObj(args) || (q === "gemini_generate" && args === undefined);
    const valid = str(name) && (q === "gemini_generate" || str(id)) && wireTypeOk && (!parsed || parsed.ok && isObj(parsed.value));
    return { id, name, custom, valid, wireTypeOk };
  });
}

export function declaredNames(q: Protocol, b: Obj): string[] {
  const tools = list(b.tools);
  return tools.flatMap(t => (q === "openai_chat" ? [t.function?.name ?? t.custom?.name] : q === "gemini_generate" ? list(t.functionDeclarations ?? t.function_declarations).map(f => f.name) : [t.name])).filter(str);
}

export function matchedReturns(q: Protocol, body: unknown, pending: Call[], customOnly: boolean): number {
  if (!isObj(body)) return 0;
  const byId = new Map<string, Call | undefined>(), anonymous: Call[] = [];
  for (const call of pending) {
    if (str(call.id)) byId.set(call.id, byId.has(call.id) ? undefined : call);
    else if (q === "gemini_generate") anonymous.push(call);
  }
  let matched = 0, index = 0;
  function take(id: unknown, custom = false, name?: unknown) {
    const call = str(id) ? byId.get(id) : anonymous[index++];
    if (str(id)) byId.delete(id); // A result cannot satisfy two parallel calls.
    if (call?.valid && (q === "openai_chat" || custom === call.custom) && (!customOnly || call.custom) && (q !== "gemini_generate" || name === call.name)) matched++;
  }
  const messages = list(q === "openai_responses" ? body.input : q === "gemini_generate" ? body.contents : body.messages);
  // Full replay includes old results. Chained Responses input contains only new outputs and has no call marker.
  const lastCall = messages.findLastIndex(m => q === "openai_responses" ? m.type === "function_call" || m.type === "custom_tool_call" : m.role === (q === "gemini_generate" ? "model" : "assistant"));
  for (let j = lastCall + 1; j < messages.length; j++) {
    const m = messages[j];
    if (q === "openai_responses") {
      if ((m.type === "custom_tool_call_output" || m.type === "function_call_output") && owns(m, "output")) take(m.call_id, m.type === "custom_tool_call_output");
    } else if (q === "openai_chat") {
      if (m.role === "tool" && owns(m, "content")) take(m.tool_call_id);
    } else if (q === "anthropic_messages" && m.role === "user") {
      for (const block of list(m.content)) if (block.type === "tool_result") take(block.tool_use_id);
    } else if (q === "gemini_generate") {
      for (const part of list(m.parts)) if (isObj(part.functionResponse?.response)) take(part.functionResponse.id, false, part.functionResponse.name);
    }
  }
  return matched;
}
