// 工具模拟器：agent 场景里替"工具后端"回结果。全部确定性，同样的调用永远得到同样的结果。
import type { Agent, Followup, Obj, SimSpec, ToolCallIR, ToolResult } from "./types.ts";
import { hash, isObj } from "./util.ts";

export type Resolver = (call: ToolCallIR) => ToolResult;

const CONDITIONS = ["sunny", "rainy", "cloudy", "windy"];

/** 只允许数字、四则运算、括号、小数点和空白的安全求值 */
export function safeCalc(expr: string): number | undefined {
  if (!/^[\d+\-*/().\s%^]+$/.test(expr)) return undefined;
  try {
    const v = Function(`"use strict"; return (${expr.replace(/\^/g, "**")});`)();
    return typeof v === "number" && Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function words(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9一-鿿]+/).filter((w) => w.length > 1);
}

function builtin(name: string, spec: SimSpec, args: Obj, state: Map<string, number>, call: ToolCallIR): ToolResult {
  const d = spec.data ?? {};
  switch (name) {
    case "weather": {
      const city = String(args.city ?? args.location ?? "unknown");
      const h = hash(city.toLowerCase());
      return { content: { city, temperature_c: 8 + (h % 20), condition: CONDITIONS[h % CONDITIONS.length] } };
    }
    case "calculator": {
      const e = String(args.expression ?? args.expr ?? args.input ?? "");
      const v = safeCalc(e);
      return v === undefined ? { content: { error: `cannot evaluate "${e}"` }, is_error: true } : { content: { result: v } };
    }
    case "echo":
      return { content: args };
    case "time":
      return { content: { iso: "2026-11-26T09:30:00Z", timezone: "UTC" } };
    case "kv": {
      const v = (d as Obj)[String(args.key)];
      return v === undefined ? { content: { error: `key not found: ${args.key}` }, is_error: true } : { content: { key: args.key, value: v } };
    }
    case "search": {
      const docs: Obj[] = Array.isArray(d.docs) ? d.docs : [];
      const q = new Set(words(String(args.query ?? args.q ?? "")));
      const scored = docs
        .map((doc) => ({ doc, score: words(`${doc.title} ${doc.text}`).filter((w) => q.has(w)).length }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      return { content: { results: scored.map((x) => ({ id: x.doc.id, title: x.doc.title, url: x.doc.url, snippet: String(x.doc.text).slice(0, 160) })) } };
    }
    case "read_file":
    case "fetch": {
      const files: Obj = d.files ?? d.pages ?? {};
      const key = String(args.path ?? args.file_path ?? args.filePath ?? args.file ?? args.url ?? args.id ?? "");
      const v = files[key];
      return v === undefined ? { content: `error: no such file or page: ${key}`, is_error: true } : { content: String(v) };
    }
    case "list_dir": {
      const files: Obj = d.files ?? {};
      const prefix = String(args.path ?? "");
      return { content: Object.keys(files).filter((k) => k.startsWith(prefix)) };
    }
    case "bash": {
      const cmd = Array.isArray(args.command) ? args.command.join(" ") : String(args.command ?? args.cmd ?? "");
      const cmds: Obj = d.commands ?? {};
      if (cmds[cmd] !== undefined) return { content: String(cmds[cmd]) };
      const m = /^cat\s+(\S+)/.exec(cmd);
      if (m && d.files?.[m[1]] !== undefined) return { content: String(d.files[m[1]]) };
      return { content: "(no output)" };
    }
    case "fail":
      return { content: { error: spec.error ?? "tool failed" }, is_error: true };
    case "flaky": {
      // 第一次失败、之后成功：用来测"工具报错后模型会不会重试"
      const n = (state.get(`flaky:${call.name}`) ?? 0) + 1;
      state.set(`flaky:${call.name}`, n);
      return n === 1 ? { content: { error: "temporary failure, please retry" }, is_error: true } : { content: spec.result ?? { ok: true } };
    }
    case "large_log": {
      const code = String(d.code ?? "ERR-9427-OMEGA");
      const lines = Number(d.lines ?? 360);
      const rows = Array.from({ length: lines }, (_, i) => `[INFO] step-${String(i + 1).padStart(3, "0")} compiled module_${i + 1}.ts cleanly (0 warnings, 14ms)`);
      rows.push(`[FATAL] build aborted with final_error_code=${code}`);
      return { content: rows.join("\n") };
    }
    default:
      return { content: { error: `unknown builtin ${name}` }, is_error: true };
  }
}

export function makeResolver(agent: Agent | undefined, followup?: Followup): Resolver {
  const state = new Map<string, number>();
  const legacy = followup?.tool_results ?? {};
  return (call) => {
    const args = call.arguments ?? {};
    const spec: SimSpec | undefined = agent?.sim?.[call.name ?? ""] ?? agent?.sim?.["*"];
    if (spec) {
      if (spec.builtin) return builtin(spec.builtin, spec, args, state, call);
      if (spec.error !== undefined) return { content: { error: spec.error }, is_error: true };
      if (spec.result !== undefined) return { content: spec.result };
    }
    const v = (call.name && legacy[call.name]) ?? legacy["*"];
    if (v !== undefined) return { content: v };
    // 没有任何模拟配置时的兜底，保证循环能继续
    return { content: { ok: true } };
  };
}

/** 把工具结果序列化成各协议通用的字符串 */
export function resultText(r: ToolResult): string {
  return typeof r.content === "string" ? r.content : JSON.stringify(r.content);
}

export function isSimSpec(x: unknown): x is SimSpec {
  return isObj(x);
}
