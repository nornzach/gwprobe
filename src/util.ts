import { randomBytes } from "node:crypto";
import type { Obj } from "./types.ts";

/** 无效鉴权探针使用的固定 key；mock 上游见到它会返回 401 */
export const INVALID_KEY = "sk-gwprobe-invalid-key-0000000000";
/** 注入到用户消息里的剧本标记，能穿过任何协议转换 */
export const MOCK_MARKER_RE = /\[\[mock:([a-z0-9_]+)#([a-z0-9]+)\]\]/i;
export const mockMarker = (script: string, run: string) => `[[mock:${script}#${run}]]`;

export function isObj(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

export function clone<T>(x: T): T {
  return x === undefined ? x : structuredClone(x);
}

export function randHex(bytes = 8): string {
  return randomBytes(bytes).toString("hex");
}

export function tryJson(s: string): { ok: true; value: any } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

export function truncate(s: string, n = 200): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeMarkdown(value: unknown): string {
  const text = String(value ?? "").replace(/[\r\n\t]/g, " ").trim();
  return escapeHtml(text.replace(/[\\`*_[\]{}()#!~$]/g, (c) => `\\${c}`))
    .replace(/^[-+=]|^\d+\.(?=\s|$)|\bwww\.|\b(?:https?|mailto):|[|@]/gi, (s) =>
      s.slice(0, -1) + `&#${s.charCodeAt(s.length - 1)};`);
}

/** Template overrides can remove a default with null. Wire patches preserve JSON null verbatim. */
export function deepMerge(base: Obj, patch: Obj, preserveNull = false): Obj {
  const out: Obj = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null && !preserveNull) delete out[k];
    else if (isObj(v) && isObj(out[k])) out[k] = deepMerge(out[k], v, preserveNull);
    else out[k] = clone(v);
  }
  return out;
}

const SECRET_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "api-key",
  "proxy-authorization",
  "cookie",
]);

export function redactHeaders(h: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    const val = Array.isArray(v) ? v.join(", ") : v;
    out[k.toLowerCase()] = SECRET_HEADERS.has(k.toLowerCase()) ? "***" : val;
  }
  return out;
}

export function jsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** 形状签名：JSON 路径 → 出现过的类型集合。数组元素折叠为 path[] */
export function shapeOf(v: unknown, path = "$", out = new Map<string, Set<string>>()): Map<string, Set<string>> {
  const t = jsonType(v);
  let s = out.get(path);
  if (!s) out.set(path, (s = new Set()));
  s.add(t);
  if (t === "array") for (const x of v as unknown[]) shapeOf(x, path + "[]", out);
  // 值为 undefined 的键等同于不存在（JSON 序列化会丢掉它；否则"快照基线 vs 实时目标"会凭空多出 / 少掉一个字段）
  else if (t === "object") for (const [k, x] of Object.entries(v as Obj)) if (x !== undefined) shapeOf(x, `${path}.${k}`, out);
  return out;
}

/** 叶子值展开：路径 → JSON 字符串。用于同协议请求改写的逐字段比较 */
export function flattenLeaves(v: unknown, path = "$", out = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(v)) {
    if (v.length === 0) out.set(path, "[]");
    v.forEach((x, i) => flattenLeaves(x, `${path}[${i}]`, out));
  } else if (isObj(v)) {
    if (Object.keys(v).length === 0) out.set(path, "{}");
    for (const [k, x] of Object.entries(v)) if (x !== undefined) flattenLeaves(x, `${path}.${k}`, out);
  } else {
    out.set(path, JSON.stringify(v));
  }
  return out;
}

/** id 的"形状类"：只保留字母前缀，如 toolu_* / call_* */
export function idClass(id: unknown): string {
  if (typeof id !== "string") return `<${jsonType(id)}>`;
  const m = /^([A-Za-z]+[_-])/.exec(id);
  return m ? `${m[1]}*` : "<no-prefix>";
}

export function flipLastChar(s: string): string {
  if (!s) return "x";
  return s.slice(0, -1) + (s.at(-1) === "A" ? "B" : "A");
}

/** 连续相同的 token 折叠为 X+，得到可比较的事件语法串 */
export function compressTokens(toks: string[]): string {
  const out: string[] = [];
  let prev: string | undefined;
  let n = 0;
  const flush = () => {
    if (prev !== undefined) out.push(n > 1 ? `${prev}+` : prev);
  };
  for (const t of toks) {
    if (t === prev) n++;
    else {
      flush();
      prev = t;
      n = 1;
    }
  }
  flush();
  return out.join(" ");
}

/** 键排序后的 JSON，用于语义相等比较 */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + (path.startsWith("/") ? path : "/" + path);
}

/** 把文本切成 n 段（用于 mock 流式分片） */
export function splitParts(s: string, n: number): string[] {
  const chars = Array.from(s);
  if (chars.length <= 1 || n <= 1) return [s];
  const size = Math.ceil(chars.length / n);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

/** 点号路径取值：a.b.c，数组下标用数字 */
export function getPath(o: unknown, path: string): unknown {
  let cur: any = o;
  for (const k of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[k];
  }
  return cur;
}

/** 稳定的伪随机整数（用于模拟工具的确定性输出） */
export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** 递归替换 ${var}：整串恰好是 ${var} 时替换为任意类型的值（数字保持数字），否则做字符串插值 */
export function subst(v: any, vars: Obj): any {
  if (typeof v === "string") {
    const m = /^\$\{(\w+)\}$/.exec(v);
    if (m) return m[1] in vars ? clone(vars[m[1]]) : v;
    return v.replace(/\$\{(\w+)\}/g, (all, k) => (k in vars ? (typeof vars[k] === "string" ? vars[k] : JSON.stringify(vars[k])) : all));
  }
  if (Array.isArray(v)) return v.map((x) => subst(x, vars));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, vars)]));
  return v;
}

/** 与 getPath 相同，但路径里的 `*` 匹配数组的每个元素；返回所有命中的值（用于"任意一个 part 满足"这类判定） */
export function getPathAll(o: unknown, path: string): unknown[] {
  let level: unknown[] = [o];
  for (const k of path.split(".")) {
    const next: unknown[] = [];
    for (const cur of level) {
      if (cur === null || cur === undefined) continue;
      if (k === "*") {
        if (Array.isArray(cur)) next.push(...cur);
      } else next.push((cur as any)[k]);
    }
    level = next;
  }
  return level.filter((v) => v !== undefined);
}
