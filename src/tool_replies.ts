import type { Obj, Protocol } from "./types.ts";
import { isObj, tryJson } from "./util.ts";

/** Match result payloads to a native function call without relying on delivery order. */
export function toolReplies(protocol: Protocol, body: Obj): { name?: string; args?: Obj; output: unknown }[] {
  const calls = new Map<string, { name?: string; args?: Obj }>();
  const replies: { name?: string; args?: Obj; output: unknown }[] = [];
  const decode = (value: unknown) => {
    if (Array.isArray(value)) {
      const texts = value.filter((x) => isObj(x) && typeof x.text === "string").map((x) => x.text as string);
      if (texts.length) {
        const joined = texts.join("");
        const parsed = tryJson(joined);
        return parsed.ok ? parsed.value : joined;
      }
      return value;
    }
    if (typeof value !== "string") return value;
    const parsed = tryJson(value);
    return parsed.ok ? parsed.value : value;
  };
  const call = (id: unknown, name: string | undefined, raw: unknown) => {
    if (typeof id !== "string") return;
    const args = decode(raw);
    calls.set(id, { name, args: isObj(args) ? args : undefined });
  };
  const reply = (id: string, output: unknown) => {
    const source = calls.get(id);
    if (source) replies.push({ ...source, output: decode(output) });
  };
  if (protocol === "openai_responses") {
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (item.type === "function_call") call(item.call_id, item.name, item.arguments);
      if (item.type === "function_call_output") reply(item.call_id, item.output);
    }
  } else if (protocol === "gemini_generate") {
    const contents: Obj[] = Array.isArray(body.contents) ? body.contents : [];
    for (const [turn, content] of contents.entries()) {
      let callIndex = 0, resultIndex = 0;
      for (const part of Array.isArray(content.parts) ? content.parts : []) {
        const fc = part.functionCall;
        const fr = part.functionResponse;
        if (fc) call(fc.id ?? `${turn}:${callIndex++}`, fc.name, fc.args);
        if (fr) reply(fr.id ?? `${turn - 1}:${resultIndex++}`, fr.response);
      }
    }
  } else {
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      if (protocol === "openai_chat") {
        for (const tc of Array.isArray(message.tool_calls) ? message.tool_calls : []) call(tc.id, tc.function?.name, tc.function?.arguments);
        if (message.role === "tool") reply(message.tool_call_id, message.content);
      } else for (const b of Array.isArray(message.content) ? message.content : []) {
        if (b.type === "tool_use") call(b.id, b.name, b.input);
        if (b.type === "tool_result") reply(b.tool_use_id, b.content);
      }
    }
  }
  return replies;
}
