// 从官方 spec 自动生成"字段接受度探针"：每个顶层请求字段一个，每个标量枚举值一个。
//
// 它回答的问题很窄：这个目标是否接受（或原样转发）这个字段/取值——与直连基线对照，就能看出网关是否把它拒掉、丢掉或改写。
// 它不证明字段"生效"（那需要语义探针），但它保证 vendor 新增的任何顶层字段都至少有一个探针碰到它：
// 官方 spec 更新后重新运行 `gwprobe spec-gen`，新字段自动出现在 packs/auto/ 里，不需要改任何核心代码。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import type { Obj } from "./types.ts";
import { readdirSync } from "node:fs";

export interface AutoField {
  /** 点号路径，如 frequency_penalty 或 generationConfig.topK */
  path: string;
  value: unknown;
  /** 枚举变体的取值；基础探针为 undefined */
  variant?: string;
  note?: string;
}

const SKIP_COMMON = new Set(["model", "messages", "input", "contents", "stream", "stream_options", "max_tokens", "betas", "metadata"]);

// ---------- OpenAPI（OpenAI） ----------

class OpenApi {
  spec: Obj;
  schemas: Obj;
  constructor(spec: Obj) {
    this.spec = spec;
    this.schemas = spec.components?.schemas ?? {};
  }
  deref(s: any, depth = 0): any {
    let cur = s;
    while (cur?.$ref && depth++ < 12) cur = this.schemas[cur.$ref.split("/").pop()!];
    return cur;
  }
  /** 合并 allOf，返回扁平的 properties / required */
  flatten(s: any, depth = 0): { props: Obj; required: Set<string> } {
    const out = { props: {} as Obj, required: new Set<string>() };
    const cur = this.deref(s);
    if (!cur || depth > 8) return out;
    for (const k of ["allOf"]) for (const sub of cur[k] ?? []) {
      const f = this.flatten(sub, depth + 1);
      Object.assign(out.props, f.props);
      f.required.forEach((r) => out.required.add(r));
    }
    Object.assign(out.props, cur.properties ?? {});
    for (const r of cur.required ?? []) out.required.add(r);
    return out;
  }
  sample(s: any, depth = 0): unknown {
    const cur = this.deref(s);
    if (!cur || depth > 4) return undefined;
    if (cur.const !== undefined) return cur.const;
    if (Array.isArray(cur.enum) && cur.enum.length) return cur.enum.find((v: unknown) => v !== null) ?? cur.enum[0];
    for (const k of ["anyOf", "oneOf"]) {
      if (Array.isArray(cur[k])) {
        const alt = cur[k].find((x: any) => this.deref(x)?.type !== "null") ?? cur[k][0];
        return this.sample(alt, depth + 1);
      }
    }
    if (Array.isArray(cur.allOf) || cur.properties) {
      const { props, required } = this.flatten(cur);
      const o: Obj = {};
      for (const [k, v] of Object.entries(props)) if (required.has(k)) o[k] = this.sample(v, depth + 1);
      return o;
    }
    switch (cur.type) {
      case "string":
        if (cur.format === "date-time") return "2026-01-01T00:00:00Z";
        return typeof cur.example === "string" ? cur.example : "gwprobe".padEnd(cur.minLength ?? 0, "x");
      case "integer": {
        const lo = cur.minimum ?? 0;
        const hi = cur.maximum ?? Infinity;
        return Math.min(Math.max(lo, 1), hi);
      }
      case "number": {
        const lo = cur.minimum ?? 0;
        const hi = cur.maximum ?? Infinity;
        return Math.min(Math.max(lo, 0.5), hi);
      }
      case "boolean":
        return true;
      case "array": {
        const item = this.sample(cur.items, depth + 1);
        return item === undefined ? [] : [item];
      }
      case "object":
        return {};
    }
    return undefined;
  }
  /** 标量枚举值（顶层字段自己的枚举，含 anyOf 里的字符串枚举） */
  enums(s: any): string[] {
    const cur = this.deref(s);
    if (!cur) return [];
    const out: string[] = [];
    if (Array.isArray(cur.enum)) out.push(...cur.enum.filter((v: unknown) => typeof v === "string"));
    for (const k of ["anyOf", "oneOf"]) for (const alt of cur[k] ?? []) {
      const a = this.deref(alt);
      if (Array.isArray(a?.enum)) out.push(...a.enum.filter((v: unknown) => typeof v === "string"));
    }
    return [...new Set(out)];
  }
}

export function openaiFields(specFile: string, endpoint: string): AutoField[] {
  const api = new OpenApi(parseYaml(readFileSync(specFile, "utf8")));
  const body = api.spec.paths?.[endpoint]?.post?.requestBody?.content?.["application/json"]?.schema;
  if (!body) throw new Error(`endpoint ${endpoint} not found in ${specFile}`);
  const { props } = api.flatten(body);
  const out: AutoField[] = [];
  for (const [name, schema] of Object.entries(props)) {
    if (SKIP_COMMON.has(name) || name === "tools" || name === "tool_choice" || name === "response_format" || name === "text" || name === "instructions") continue;
    const v = api.sample(schema);
    if (v === undefined) continue;
    out.push({ path: name, value: v });
    for (const e of api.enums(schema).slice(0, 24)) if (e !== v) out.push({ path: name, value: e, variant: e });
  }
  return out;
}

// ---------- Google Discovery（Gemini） ----------

export function geminiFields(specFile: string): AutoField[] {
  const doc = JSON.parse(readFileSync(specFile, "utf8")) as Obj;
  const schemas: Obj = doc.schemas ?? {};
  const deref = (s: any) => (s?.$ref ? schemas[s.$ref] : s);
  const sample = (s: any, depth = 0): unknown => {
    const cur = deref(s);
    if (!cur || depth > 4) return undefined;
    if (Array.isArray(cur.enum) && cur.enum.length) return cur.enum.find((v: string) => !/UNSPECIFIED/.test(v)) ?? cur.enum[0];
    switch (cur.type) {
      case "string":
        return cur.format === "google-duration" ? "1s" : cur.format === "google-datetime" ? "2026-01-01T00:00:00Z" : "gwprobe";
      case "integer":
        return 1;
      case "number":
        return 0.5;
      case "boolean":
        return true;
      case "array": {
        const it = sample(cur.items, depth + 1);
        return it === undefined ? [] : [it];
      }
      case "object":
        // Discovery 文档没有 required 标记：对象一律给空对象，只测"字段名是否被接受"
        return {};
    }
    return undefined;
  };
  const out: AutoField[] = [];
  const enumsOf = (s: any): string[] => {
    const cur = deref(s);
    return Array.isArray(cur?.enum) ? cur.enum.filter((v: string) => !/UNSPECIFIED/.test(v)) : [];
  };
  const visit = (schemaName: string, prefix: string, skip: Set<string>) => {
    for (const [name, prop] of Object.entries<any>(schemas[schemaName]?.properties ?? {})) {
      if (skip.has(name)) continue;
      const path = prefix ? `${prefix}.${name}` : name;
      if (prop?.readOnly || /output only/i.test(String(deref(prop)?.description ?? "").slice(0, 120))) continue;
      const v = sample(prop);
      if (v === undefined) continue;
      out.push({ path, value: v });
      for (const e of enumsOf(prop).slice(0, 24)) if (e !== v) out.push({ path, value: e, variant: e });
    }
  };
  visit("GenerateContentRequest", "", new Set(["model", "contents", "generationConfig", "tools", "toolConfig", "systemInstruction"]));
  visit("GenerationConfig", "generationConfig", new Set(["responseSchema", "responseJsonSchema", "_responseJsonSchema"]));
  visit("ToolConfig", "toolConfig", new Set());
  return out;
}

// ---------- Anthropic SDK（Python TypedDict） ----------

interface PyClass {
  fields: { name: string; ann: string; required: boolean }[];
}
const balanced = (s: string) => (s.match(/[[(]/g)?.length ?? 0) <= (s.match(/[\])]/g)?.length ?? 0);

function loadPy(dirs: string[]): { classes: Map<string, PyClass>; aliases: Map<string, string> } {
  const classes = new Map<string, PyClass>();
  const aliases = new Map<string, string>();
  for (const d of dirs) {
    for (const f of readdirSync(d).filter((n) => n.endsWith(".py"))) {
      const src = readFileSync(join(d, f), "utf8").replace(/"""[\s\S]*?"""/g, '""');
      const lines = src.split("\n");
      let cur: PyClass | null = null;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const cm = /^class (\w+)\(/.exec(line);
        if (cm) {
          cur = { fields: [] };
          classes.set(cm[1]!, cur);
          continue;
        }
        const am = /^(\w+)\s*:\s*TypeAlias\s*=\s*(.*)$/.exec(line);
        if (am) {
          let e = am[2]!;
          while (!balanced(e) && i + 1 < lines.length) e += ` ${lines[++i]!.trim()}`;
          aliases.set(am[1]!, e);
          cur = null;
          continue;
        }
        if (cur && /^\S/.test(line) && line.trim()) cur = null;
        const fm = /^    (\w+):\s*(.*)$/.exec(line);
        if (cur && fm) {
          let a = fm[2]!;
          while (!balanced(a) && i + 1 < lines.length) a += ` ${lines[++i]!.trim()}`;
          cur.fields.push({ name: fm[1]!, ann: a, required: /^Required\[/.test(a) });
        }
      }
    }
  }
  return { classes, aliases };
}

function pySampler(sdkDirs: string[]) {
  const { classes, aliases } = loadPy(sdkDirs);
  const unwrap = (a: string) => a.replace(/^Required\[(.*)\]$/, "$1");
  const literals = (a: string) => [...a.matchAll(/Literal\[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)].map((x) => x[1] ?? x[2] ?? ""));
  const sample = (ann: string, depth = 0): unknown => {
    const a = unwrap(ann).trim();
    if (depth > 4) return undefined;
    const lits = literals(a);
    if (lits.length && /^(Optional\[)?Literal\[/.test(a)) return lits[0];
    if (/^Optional\[(.*)\]$/.test(a)) return sample(/^Optional\[(.*)\]$/.exec(a)![1]!, depth + 1);
    const un = /^Union\[(.*)\]$/.exec(a);
    if (un) {
      // 取第一个能展开的成员（按顶层逗号切分）
      let d = 0, cur = "";
      const parts: string[] = [];
      for (const c of un[1]!) {
        if (c === "[") d++;
        if (c === "]") d--;
        if (c === "," && d === 0) { parts.push(cur.trim()); cur = ""; } else cur += c;
      }
      parts.push(cur.trim());
      for (const p of parts) {
        const v = sample(p, depth + 1);
        if (v !== undefined) return v;
      }
      return undefined;
    }
    if (/^(Iterable|List|Sequence|SequenceNotStr)\[(.*)\]$/.test(a)) {
      const inner = /^[A-Za-z]+\[(.*)\]$/.exec(a)![1]!;
      const v = sample(inner, depth + 1);
      return v === undefined ? [] : [v];
    }
    if (a === "str") return "gwprobe";
    if (a === "int") return 1;
    if (a === "float") return 0.5;
    if (a === "bool") return true;
    if (/^Dict\[|^object$|^Dict$/.test(a)) return {};
    if (aliases.has(a)) return sample(aliases.get(a)!, depth + 1);
    const c = classes.get(a);
    if (c) {
      const o: Obj = {};
      for (const f of c.fields) if (f.required) o[f.name] = sample(f.ann, depth + 1);
      return o;
    }
    return undefined;
  };
  return { classes, aliases, sample, literals, unwrap };
}

/** 联合类型（如 ToolUnionParam）的每个成员各生成一个只含必填字段的样例 */
export function unionVariants(sdkDirs: string[], alias: string): { name: string; value: Obj }[] {
  const { classes, aliases, sample } = pySampler(sdkDirs);
  const out: { name: string; value: Obj }[] = [];
  const expr = aliases.get(alias);
  if (!expr) throw new Error(`alias ${alias} not found`);
  for (const id of [...new Set([...expr.matchAll(/\b([A-Z][A-Za-z0-9_]+)\b/g)].map((m) => m[1]!))]) {
    const c = classes.get(id);
    if (!c) continue;
    const o: Obj = {};
    for (const f of c.fields) if (f.required) o[f.name] = sample(f.ann, 1);
    if (typeof o.type === "string") out.push({ name: id, value: o });
  }
  return out;
}

export function anthropicFields(sdkDirs: string[], root = "MessageCreateParamsBase"): { fields: AutoField[]; betas: string[] } {
  const { classes, aliases, sample, literals, unwrap } = pySampler(sdkDirs);
  const rootCls = classes.get(root);
  if (!rootCls) throw new Error(`class ${root} not found in ${sdkDirs.join(", ")}`);
  const out: AutoField[] = [];
  for (const f of rootCls.fields) {
    if (SKIP_COMMON.has(f.name) || ["system", "tools", "tool_choice", "response_format", "text", "instructions", "functions", "function_call", "prompt"].includes(f.name)) continue;
    const v = sample(f.ann);
    if (v === undefined) continue;
    out.push({ path: f.name, value: v });
    // 枚举变体：字段自己的 Literal，或联合里各个 TypedDict 的 type 字面量（thinking.type 之类）
    for (const e of literals(f.ann).slice(0, 24)) if (e !== v) out.push({ path: f.name, value: e, variant: e });
    const alias = aliases.get(unwrap(f.ann).replace(/^Optional\[(.*)\]$/, "$1"));
    if (alias) {
      for (const id of [...alias.matchAll(/\b([A-Z][A-Za-z0-9_]+)\b/g)].map((m) => m[1]!)) {
        const c = classes.get(id);
        if (!c) continue;
        const o: Obj = {};
        for (const cf of c.fields) if (cf.required) o[cf.name] = sample(cf.ann, 1);
        const t = o.type;
        if (typeof t === "string" && JSON.stringify(o) !== JSON.stringify(v)) out.push({ path: f.name, value: o, variant: t });
      }
    }
  }
  // beta 头名：AnthropicBetaParam 的字面量
  const beta = aliases.get("AnthropicBetaParam") ?? "";
  return { fields: out, betas: [...new Set(literals(beta))] };
}

// ---------- 输出 ----------

const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");

function setPath(root: Obj, path: string, value: unknown): Obj {
  const parts = path.split(".");
  let cur = root;
  parts.slice(0, -1).forEach((p) => (cur = (cur[p] ??= {}) as Obj));
  cur[parts.at(-1)!] = value;
  return root;
}

/** 生成一个 `expand:` 探针模板（一个文件 = 一个协议的全部字段探针） */
export function renderProbeFile(opts: { prefix: string; protocol: string; vendor: string; spec: string; fields: AutoField[]; content?: string; note?: string }): string {
  const seen = new Set<string>();
  const expand: Obj[] = [];
  for (const f of opts.fields) {
    let key = slug(f.variant ? `${f.path}-${f.variant}` : f.path);
    if (seen.has(key)) key = `${key}-${seen.size}`;
    seen.add(key);
    const title = `${opts.protocol} 接受 ${f.path}${f.variant ? `=${f.variant}` : ""}`;
    // header:<名> 表示这是请求头而不是 body 字段（例如 anthropic-beta）
    const hdr = f.path.startsWith("header:") ? f.path.slice(7) : undefined;
    expand.push({ key, override: hdr ? { title, headers: { [opts.protocol]: { [hdr]: String(f.value) } } } : { title, extra: { [opts.protocol]: setPath({}, f.path, f.value) } } });
  }
  const tpl = {
    id: `AUTO-${opts.prefix}-\${key}`,
    group: "AUTO",
    title: "auto",
    description: `由 gwprobe spec-gen 从 ${opts.spec} 自动生成：只检查目标是否接受/转发这个字段（与直连基线对照即可看出被拒、被丢、被改写）。不证明字段生效。${opts.note ?? ""}`,
    cost: "low",
    oracle: ["baseline_diff"],
    protocols: [opts.protocol],
    request: { messages: [{ role: "user", content: opts.content ?? "Reply with the single word OK." }], max_tokens: 16 },
    expand,
  };
  return `# 自动生成（gwprobe spec-gen）。不要手改：重新运行会覆盖。字段来自 ${opts.spec}。\n${stringify(tpl, { lineWidth: 0 })}`;
}

/** Gemini 的内置工具 = Tool 结构里除 functionDeclarations 外的每个属性 */
export function geminiToolNames(specFile: string): string[] {
  const doc = JSON.parse(readFileSync(specFile, "utf8")) as Obj;
  return Object.keys(doc.schemas?.Tool?.properties ?? {}).filter((k) => k !== "functionDeclarations");
}

/** 每个工具类型一个探针：raw_tools 原样塞进 tools 数组 */
export function renderToolProbeFile(opts: { prefix: string; protocol: string; spec: string; tools: { key: string; tool: Obj }[]; note?: string }): string {
  const tpl = {
    id: `AUTO-tool-${opts.prefix}-\${key}`,
    group: "AUTO",
    title: "auto",
    description: `由 gwprobe spec-gen 从 ${opts.spec} 自动生成：声明这一种工具类型，看目标是接受、丢弃还是拒绝（与基线对照）。不证明工具真的执行。${opts.note ?? ""}`,
    cost: "low",
    oracle: ["baseline_diff"],
    protocols: [opts.protocol],
    request: { messages: [{ role: "user", content: "Reply with the single word OK." }], max_tokens: 16 },
    expand: opts.tools.map((t) => ({ key: slug(t.key), override: { title: `${opts.protocol} 接受工具类型 ${t.key}`, request: { raw_tools: { [opts.protocol]: [t.tool] } } } })),
  };
  return `# 自动生成（gwprobe spec-gen）。不要手改。\n${stringify(tpl, { lineWidth: 0 })}`;
}
