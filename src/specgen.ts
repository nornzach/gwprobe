// 从官方类型生成字段/枚举请求。声明只记录本次构造的类型成员；能否接受由运行时直连基线决定。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import type { Obj } from "./types.ts";
import { makePdf, makePng } from "./gen.ts";
import { isObj } from "./util.ts";

// Tiny decodable fixtures, selected by the MIME type actually sent on the wire.
const MEDIA_DATA: Record<string, string> = {
  "image/jpeg": "/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAABwEBAAAAAAAAAAAAAAAAAAAAARABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAIAAgMBIgACEQADEQD/2gAMAwEAAhEDEQA/AL+AA//Z",
  "image/png": makePng(2, 2).toString("base64"),
  "image/gif": "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "image/webp": "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAIAAgA0JaQAA3AA/vuUAAA=",
  "application/pdf": makePdf(1).toString("base64"),
};

export interface AutoField {
  /** 点号路径，如 frequency_penalty 或 generationConfig.topK */
  path: string;
  value: unknown;
  /** 枚举变体的取值；基础探针为 undefined */
  variant?: string;
  note?: string;
  /** 这个探针触碰的 spec 叶子键（不带 vendor 前缀；渲染时加上）。字段：`Owner.field`；枚举：`Owner.field=value` */
  covers?: string[];
}

// 硬跳过：发射会破坏请求本身（model 决定模型、stream 改变响应形态、max_tokens 模板自带）。其余字段只跳过发射、仍递归
const SKIP_COMMON = new Set(["model", "stream", "stream_options", "max_tokens", "betas"]);
const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: false };
const IMAGE_URI = `data:image/png;base64,${MEDIA_DATA["image/png"]}`;
const PDF_URI = `data:application/pdf;base64,${MEDIA_DATA["application/pdf"]}`;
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
      for (const [k, v] of Object.entries(props)) {
        const field = this.deref(v);
        if (!field?.readOnly && (required.has(k) || k === "type" && (field?.const !== undefined || field?.enum?.length === 1))) o[k] = this.sample(v, depth + 1);
      }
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
  const rootOwner = body.$ref ? body.$ref.split("/").pop()! : `${endpoint}.body`;
  const out: AutoField[] = [];
  const emitted = new Set<string>();
  const emit = (path: string, value: unknown, cover: string, variant?: string) => {
    const dk = `${cover}|${variant ?? ""}`;
    if (emitted.has(dk)) return;
    emitted.add(dk);
    const f: AutoField = { path, value, covers: [cover] };
    if (variant !== undefined) f.variant = variant;
    out.push(f);
  };
  // 与 py walker 相同的续传式下降。owner 命名对齐 spec.ts 的 walkSchema：$ref 结构用自己的名字，内联结构用 父.字段
  const walk = (schema: any, ownerName: string, wirePath: string, wrap: (inner: unknown) => unknown, lineage: Set<string>, depth: number): void => {
    if (!schema || depth > 6) return;
    const { props } = api.flatten(schema);
    for (const [name, prop] of Object.entries<any>(props)) {
      if (depth === 0 && (SKIP_COMMON.has(name) || ["response_format", "text", "instructions"].includes(name))) continue;
      if (prop.readOnly) continue;
      const path = wirePath || name;
      const cur = api.deref(prop);
      if (!cur) continue;
      // 成员结构：对象类型或 anyOf/oneOf 里含对象变体
      const objVariants: { schema: any; owner: string }[] = [];
      const collectStruct = (s: any): void => {
        const d = api.deref(s);
        if (!d) return;
        if (d.properties || Array.isArray(d.allOf)) {
          const refn = s?.$ref ? s.$ref.split("/").pop()! : undefined;
          objVariants.push({ schema: d, owner: refn ?? `${ownerName}.${name}` });
          return;
        }
        for (const k of ["anyOf", "oneOf"]) for (const alt of d[k] ?? []) {
          const a = api.deref(alt);
          if (a?.properties || Array.isArray(a?.allOf)) {
            const refn = alt?.$ref ? alt.$ref.split("/").pop()! : undefined;
            objVariants.push({ schema: a, owner: refn ?? `${ownerName}.${name}` });
          }
        }
      };
      collectStruct(prop);
      const inner = objVariants.filter((v) => !lineage.has(v.owner));
      const isArr = cur.type === "array";
      if (isArr && cur.items) {
        objVariants.length = 0;
        inner.length = 0;
        collectStruct(cur.items);
        for (const v of objVariants) if (!lineage.has(v.owner)) inner.push(v);
      }
      const fl = api.flatten(schema);
      const pin = (val: unknown) => {
        const o: Obj = {};
        for (const [k2, v2] of Object.entries(props)) if (fl.required.has(k2) && k2 !== name) o[k2] = api.sample(v2, 1);
        o[name] = val;
        if (props.type && name !== "type" && !Object.hasOwn(o, "type")) {
          const type = api.deref(props.type);
          if (type?.const !== undefined || type?.enum?.length === 1) o.type = api.sample(type);
        }
        return o;
      };
      if (inner.length) {
        for (const mc of inner) {
          // 根部（depth 0）特殊：c1 的对象本身就是 wire 值
          const step = depth === 0
            ? (iv: unknown) => (isArr ? [iv] : iv)
            : (iv: unknown) => wrap(pin(isArr ? [iv] : iv));
          walk(mc.schema, mc.owner, path, step, new Set([...lineage, ownerName]), depth + 1);
          // 判别字段的枚举叶子：结构带有单值 type/const 时，使用它就是该枚举取值的覆盖
          const mp = api.flatten(mc.schema).props;
          const tp = api.deref(mp?.type);
          const tv = tp?.const ?? (Array.isArray(tp?.enum) && tp.enum.length === 1 ? tp.enum[0] : undefined);
          if (typeof tv === "string") emit(path, step(api.sample(mc.schema, 1)), `${mc.owner}.type=${tv}`, tv);
        }
        continue;
      }
      // 标量 / 自由对象 / 纯枚举
      const v = api.sample(prop, 1);
      if (v === undefined) continue;
      emit(path, depth === 0 ? v : wrap(pin(v)), `${ownerName}.${name}`);
      for (const e of api.enums(prop)) {
        // 与 py walker 一致：第一个值也发射变体探针（基础探针的 sample 形状不保证合法）
        const ev = isArr ? [e] : e;
        emit(path, depth === 0 ? ev : wrap(pin(ev)), `${ownerName}.${name}=${e}`, e);
      }
    }
  };
  walk(body, rootOwner, "", (x) => x, new Set(), 0);
  return out;
}

// ---------- Google Discovery（Gemini） ----------

export function geminiFields(specFile: string): AutoField[] {
  const doc = JSON.parse(readFileSync(specFile, "utf8")) as Obj;
  const schemas: Obj = doc.schemas ?? {};
  const deref = (s: any) => (s?.$ref ? schemas[s.$ref] : s);
  const sample = (s: any, depth = 0): unknown => {
    const cur = deref(s);
    if (!cur || depth > 6) return undefined;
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
        return {};
    }
    return undefined;
  };
  // 数组枚举的取值在 items.enum 里；直接枚举在字段自己
  const enumsOf = (s: any, depth = 0): string[] => {
    const cur = deref(s);
    if (!cur || depth > 3) return [];
    if (Array.isArray(cur.enum)) return cur.enum.filter((v: string) => !/UNSPECIFIED/.test(v));
    if (cur.items) return enumsOf(cur.items, depth + 1);
    return [];
  };
  const out: AutoField[] = [];
  const emitted = new Set<string>();
  const emit = (path: string, value: unknown, cover: string, variant?: string) => {
    const dk = `${cover}|${variant ?? ""}`;
    if (emitted.has(dk)) return;
    emitted.add(dk);
    const f: AutoField = { path, value, covers: [cover] };
    if (variant !== undefined) f.variant = variant;
    out.push(f);
  };
  // Shared Content/Part types must be exercised in contents; systemInstruction accepts only text.
  const defaults: Record<string, Obj> = {
    Content: { role: "user", parts: [{ text: "OK" }] },
    FunctionDeclaration: { name: "lookup" },
    FunctionCall: { name: "lookup", args: {} }, FunctionResponse: { name: "lookup", response: { result: "ok" } },
    SafetySetting: { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    Blob: { mimeType: "image/png", data: MEDIA_DATA["image/png"] },
    FunctionResponseBlob: { mimeType: "image/png", data: MEDIA_DATA["image/png"] },
    FileData: { mimeType: "image/png", fileUri: "files/gwprobe" },
    FileSearch: { fileSearchStoreNames: ["fileSearchStores/gwprobe"] },
    Part: { text: "OK" },
    ExecutableCode: { language: "PYTHON", code: "print(1 + 1)" },
    CodeExecutionResult: { outcome: "OUTCOME_OK", output: "2" },
  };
  const walk = (schemaName: string, wirePath: string, wrap: (inner: unknown) => unknown, lineage: Set<string>, depth: number, skip: Set<string>, top = false): void => {
    if (depth > 6) return;
    for (const [name, prop] of Object.entries<any>(schemas[schemaName]?.properties ?? {})) {
      if (depth === 0 && skip.has(name)) continue;
      const path = wirePath || name;
      if (prop?.readOnly || /^\s*(?:optional\.\s*)?output only\b/i.test(String(prop.description ?? ""))) continue;
      const cur = deref(prop);
      if (!cur) continue;
      // 结构化字段：对象或有属性；数组的元素是对象
      let struct: string | undefined;
      if (prop.$ref && schemas[prop.$ref]?.properties) struct = prop.$ref;
      else if (cur.type === "array" && cur.items?.$ref && schemas[cur.items.$ref]?.properties) struct = cur.items.$ref;
      const isArr = cur.type === "array";
      const bare = top && depth === 0;
      const enclose = (value: unknown): unknown => {
        if (bare) return value;
        const member = { ...defaults[schemaName], [name]: value };
        if (schemaName === "Part" && ["inlineData", "fileData", "functionCall", "functionResponse", "executableCode", "codeExecutionResult", "toolCall", "toolResponse"].includes(name)) delete member.text;
        if (schemaName === "FunctionCallingConfig" && name === "allowedFunctionNames") member.mode = "ANY";
        return wrap(member);
      };
      if (struct && !lineage.has(struct) && Object.keys(schemas[struct].properties).length) {
        walk(struct, path, (inner) => enclose(isArr ? [inner] : inner), new Set([...lineage, schemaName]), depth + 1, new Set());
        continue;
      }
      const v = schemaName === "FunctionCallingConfig" && name === "allowedFunctionNames" ? ["lookup"] : defaults[schemaName]?.[name] ?? sample(prop);
      if (v === undefined) continue;
      emit(path, enclose(v), `${schemaName}.${name}`);
      for (const e of enumsOf(prop)) emit(path, enclose(isArr ? [e] : e), `${schemaName}.${name}=${e}`, e);
    }
  };
  walk("GenerateContentRequest", "", (x) => x, new Set(), 0, new Set(["model", "systemInstruction", "generationConfig", "toolConfig"]), true);
  if (schemas.GenerateContentRequest?.properties?.systemInstruction) emit("systemInstruction", { parts: [{ text: "Reply briefly." }] }, "GenerateContentRequest.systemInstruction");
  walk("GenerationConfig", "generationConfig", (x) => x, new Set(), 0, new Set(["responseSchema", "responseJsonSchema", "_responseJsonSchema"]));
  walk("ToolConfig", "toolConfig", (x) => x, new Set(), 0, new Set());
  return out;
}

// ---------- 官方 Python SDK 类型 ----------

interface PyClass {
  name: string;
  file: string;
  bases: string[];
  fields: { name: string; ann: string; required: boolean }[];
}
const balanced = (s: string) => (s.match(/[[(]/g)?.length ?? 0) <= (s.match(/[\])]/g)?.length ?? 0);

interface PyAlias { ann: string; file: string }
interface PyIndex {
  classes: Map<string, PyClass>;
  aliases: Map<string, PyAlias>;
  localClasses: Map<string, PyClass>;
  localAliases: Map<string, PyAlias>;
  imports: Map<string, [file: string, name: string]>;
}

function pyArgs(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0, quote = "";
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[" || ch === "(") depth++;
    else if (ch === "]" || ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function loadPy(dirs: string[]): PyIndex {
  const classes = new Map<string, PyClass>();
  const aliases = new Map<string, PyAlias>();
  const localClasses = new Map<string, PyClass>();
  const localAliases = new Map<string, PyAlias>();
  const imports = new Map<string, [string, string]>();
  for (const d of dirs) {
    const sourceDir = d.replace(/[/\\]$/, "");
    for (const f of readdirSync(d).filter((n) => n.endsWith(".py"))) {
      const fileKey = join(sourceDir, f.replace(/\.py$/, ""));
      const src = readFileSync(join(d, f), "utf8").replace(/"""[\s\S]*?"""/g, '""');
      const lines = src.split("\n");
      let cur: PyClass | null = null;
      let modelClass = false, allRequired = false;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const im = /^from (\.+)([\w.]+) import (.*)$/.exec(line);
        if (im) {
          let imported = im[3]!;
          while (!balanced(imported) && i + 1 < lines.length) imported += ` ${lines[++i]!.trim()}`;
          const target = join(sourceDir, "../".repeat(im[1]!.length - 1), im[2]!.replaceAll(".", "/"));
          // The vendored OpenAI snapshot stores common SDK files in shared_params.
          const module = target.includes("openai-sdk-types/") ? target.replace("/shared/", "/shared_params/") : target;
          for (const spec of pyArgs(imported.replace(/^\((.*)\)$/, "$1"))) {
            const [name, local = name] = spec.split(/\s+as\s+/);
            if (name && local) imports.set(`${fileKey}/${local}`, [module, name]);
          }
        }
        const cm = /^class (\w+)\(([^)]*)\)/.exec(line);
        if (cm) {
          const name = cm[1]!;
          const bases = pyArgs(cm[2]!);
          modelClass = bases.includes("BaseModel");
          allRequired = bases.includes("TypedDict") && !bases.includes("total=False");
          cur = { name, file: fileKey, bases, fields: [] };
          classes.set(name, cur);
          localClasses.set(`${fileKey}/${name}`, cur);
          continue;
        }
        const am = /^(\w+)\s*:\s*TypeAlias\s*=\s*(.*)$/.exec(line);
        if (am) {
          let e = am[2]!;
          while (!balanced(e) && i + 1 < lines.length) e += ` ${lines[++i]!.trim()}`;
          const alias = { ann: e, file: fileKey };
          aliases.set(am[1]!, alias);
          localAliases.set(`${fileKey}/${am[1]!}`, alias);
          cur = null;
          continue;
        }
        if (cur && /^\S/.test(line) && line.trim()) cur = null;
        const fm = /^    (\w+):\s*(.*)$/.exec(line);
        if (cur && fm) {
          let a = fm[2]!;
          while (!balanced(a) && i + 1 < lines.length) a += ` ${lines[++i]!.trim()}`;
          const defaultAt = a.search(/\s+=\s+/);
          const ann = (defaultAt < 0 ? a : a.slice(0, defaultAt)).replace(/\s+#.*$/, "");
          const requiredAnn = ann.startsWith("Annotated[") ? pyArgs(ann.slice(10, -1))[0] ?? ann : ann;
          cur.fields.push({ name: fm[1]!, ann, required: /^Required\[/.test(requiredAnn) || !/^NotRequired\[/.test(requiredAnn) && (allRequired || modelClass && defaultAt < 0) });
        }
      }
    }
  }
  return { classes, aliases, localClasses, localAliases, imports };
}

function pySampler(sdkDirs: string[]) {
  const { classes, aliases, localClasses, localAliases, imports } = loadPy(sdkDirs);
  const literals = (ann: string): string[] => [...ann.matchAll(/Literal\[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)].map((x) => x[1] ?? x[2] ?? ""));
  const aliasOf = (name: string, file?: string, depth = 0): PyAlias | undefined => {
    if (!file) return aliases.get(name);
    if (depth > 12) return undefined;
    const key = `${file}/${name}`;
    const imported = imports.get(key);
    return localAliases.get(key) ?? (imported ? aliasOf(imported[1], imported[0], depth + 1) : undefined);
  };
  const classOf = (name: string, file?: string, depth = 0): PyClass | undefined => {
    if (!file) return classes.get(name);
    if (depth > 12) return undefined;
    const key = `${file}/${name}`;
    const imported = imports.get(key);
    return localClasses.get(key) ?? (imported ? classOf(imported[1], imported[0], depth + 1) : undefined);
  };
  const fieldsOf = (c: PyClass, depth = 0): PyClass["fields"] => {
    if (depth > 8) return c.fields;
    return [...c.bases.flatMap((b) => {
      const base = classOf(b, c.file);
      return base ? fieldsOf(base, depth + 1) : [];
    }), ...c.fields];
  };
  const array = /^(?:Iterable|List|list|Sequence|SequenceNotStr)$/;
  const members = (ann: string, file: string, depth = 0, arr = false): { cls: PyClass; arr: boolean }[] => {
    if (depth > 16) return [];
    const a = ann.trim();
    const g = /^(\w+)\[(.*)\]$/.exec(a);
    if (g) {
      const args = pyArgs(g[2]!);
      const kind = g[1]!;
      if (kind === "Union") return args.flatMap((arg) => members(arg, file, depth + 1, arr));
      if (["Required", "NotRequired", "Optional", "Annotated"].includes(kind) || array.test(kind)) return members(args[0] ?? "", file, depth + 1, arr || array.test(kind));
      return [];
    }
    const cls = classOf(a, file);
    if (cls) return [{ cls, arr }];
    const alias = aliasOf(a, file);
    return alias ? members(alias.ann, alias.file, depth + 1, arr) : [];
  };
  const literalMembers = (ann: string, file: string, depth = 0, arr = false): { value: string; arr: boolean }[] => {
    if (depth > 16) return [];
    const a = ann.trim();
    const g = /^(\w+)\[(.*)\]$/.exec(a);
    if (g) {
      const args = pyArgs(g[2]!);
      const kind = g[1]!;
      if (kind === "Literal") return literals(a).map((value) => ({ value, arr }));
      if (kind === "Union") return args.flatMap((arg) => literalMembers(arg, file, depth + 1, arr));
      if (["Required", "NotRequired", "Optional", "Annotated"].includes(kind) || array.test(kind)) return literalMembers(args[0] ?? "", file, depth + 1, arr || array.test(kind));
      return [];
    }
    const alias = aliasOf(a, file);
    return alias ? literalMembers(alias.ann, alias.file, depth + 1, arr) : [];
  };
  const sample = (ann: string, file: string, depth = 0): unknown => {
    if (depth > 18) return undefined;
    const a = ann.trim();
    const g = /^(\w+)\[(.*)\]$/.exec(a);
    if (g) {
      const args = pyArgs(g[2]!);
      const kind = g[1]!;
      const first = () => sample(args[0] ?? "", file, depth + 1);
      if (kind === "Literal") {
        const value = args[0] ?? "";
        if (/^["']/.test(value)) return value.slice(1, -1);
        if (value === "True" || value === "False") return value === "True";
        if (value === "None") return null;
        return value && Number.isFinite(Number(value)) ? Number(value) : undefined;
      }
      if (kind === "Union") {
        for (const arg of args) {
          const value = sample(arg, file, depth + 1);
          if (value !== undefined) return value;
        }
        return undefined;
      }
      if (kind === "Optional") return first() ?? null;
      if (["Required", "NotRequired", "Annotated"].includes(kind)) return first();
      if (array.test(kind)) {
        const value = first();
        return value === undefined ? [] : [value];
      }
    }
    if (a === "str") return "gwprobe";
    if (a === "int") return 1;
    if (a === "float") return 0.5;
    if (a === "bool") return true;
    if (/^(?:Dict|dict|Mapping)\[|^(?:object|Dict|dict|Any)$/.test(a)) return {};
    const alias = aliasOf(a, file);
    if (alias) return sample(alias.ann, alias.file, depth + 1);
    const c = classOf(a, file);
    return c ? sampleAs(c, undefined, undefined, depth + 1) : undefined;
  };
  const sampleAs = (c: PyClass, name?: string, value?: unknown, depth = 0): Obj => {
    const fields = fieldsOf(c);
    const o: Obj = {};
    for (const f of fields) {
      if (f.name === name) continue;
      if (f.required || f.name === "type" && literalMembers(f.ann, c.file).length === 1) o[f.name] = sample(f.ann, c.file, depth + 1);
    }
    if (name !== undefined) o[name] = value;
    return o;
  };
  return { classes, aliases, sample, sampleAs, members, literalMembers, fieldsOf };
}

/** 联合类型（如 ToolUnionParam）的每个成员各生成一个只含必填字段的样例 */
export function unionVariants(sdkDirs: string[], alias: string): { name: string; value: Obj }[] {
  const { aliases, members, sampleAs } = pySampler(sdkDirs);
  const out: { name: string; value: Obj }[] = [];
  const expr = aliases.get(alias);
  if (!expr) throw new Error(`alias ${alias} not found`);
  for (const { cls } of members(expr.ann, expr.file)) {
    const value = sampleAs(cls);
    if (typeof value.type === "string") out.push({ name: cls.name, value });
  }
  return out;
}

// 沿 TypedDict 递归生成接受度探针：每个字段（含嵌套）一个探针；嵌套叶子的探针值按"叶子所在的精确成员类"构造，
// 联合类型歧义被消解（下钻进每个成员类时，父结构用该成员类自己的必填形状）。wrap 续传把外层包装累积下去。
export function anthropicFields(sdkDirs: string[], root = "MessageCreateParamsBase"): { fields: AutoField[]; betas: string[] } {
  const { classes, aliases, sample, sampleAs, members, literalMembers, fieldsOf } = pySampler(sdkDirs);
  const rootClass = classes.get(root);
  if (!rootClass) throw new Error(`class ${root} not found in ${sdkDirs.join(", ")}`);
  const out: AutoField[] = [];
  const emitted = new Map<string, { index: number; rank: number }>();
  function fillMedia(node: unknown): void {
    if (!node || typeof node !== "object") return;
    const obj = node as Obj;
    if (obj.type === "base64" && Object.hasOwn(MEDIA_DATA, obj.media_type)) obj.data = MEDIA_DATA[obj.media_type];
    else for (const value of Object.values(obj)) fillMedia(value);
  }
  const discriminator = (cls: PyClass) => {
    const type = fieldsOf(cls).find((f) => f.name === "type");
    return type ? literalMembers(type.ann, cls.file).map((m) => m.value) : [];
  };
  const emit = (path: string, val: unknown, cover: string, variant?: string) => {
    const dk = `${cover}|${variant ?? ""}`;
    // Prefer native request fields to the same leaf inside a replay or a fallback model.
    const first = root === "MessageCreateParamsBase" && path === "messages" && Array.isArray(val) ? val[0]?.content?.[0] : undefined;
    const rank = root !== "MessageCreateParamsBase" || ["tools", "thinking", "output_config"].includes(path) ? 0 : first?.type === "compaction" ? 2 : 1;
    const previous = emitted.get(dk);
    if (previous && previous.rank <= rank) return;
    fillMedia(val);
    const f: AutoField = { path, value: val, covers: [cover] };
    if (variant !== undefined) f.variant = variant;
    if (previous) out[previous.index] = f;
    else out.push(f);
    emitted.set(dk, { index: previous?.index ?? out.length - 1, rank });
  };
  /** 递归下降。wrap 把"叶子所在类的对象如何变成 wire 值"一路传下去；lineage 防循环。
      深度 0 特殊：标量叶子直接是 wire 值（不包进 root）；下钻时 root 不参与包装（c1 的对象本身就是 wire 值）。 */
  const walk = (cls: PyClass, wirePath: string, wrap: (inner: unknown) => unknown, lineage: Set<PyClass>, depth: number): void => {
    if (depth > 6) return;
    const clsName = cls.name;
    for (const f of fieldsOf(cls)) {
      if (depth === 0 && (SKIP_COMMON.has(f.name) || ["response_format", "text", "instructions", "functions", "function_call", "prompt"].includes(f.name))) continue;
      const path = wirePath || f.name;
      const inner = members(f.ann, cls.file).filter((m) => !lineage.has(m.cls));
      if (inner.length) {
        for (const { cls: mc, arr } of inner) {
          const step = depth === 0
            ? (iv: unknown) => (arr ? [iv] : iv)
            : (iv: unknown) => wrap(sampleAs(cls, f.name, arr ? [iv] : iv));
          walk(mc, path, step, new Set([...lineage, cls]), depth + 1);
          const tv = discriminator(mc);
          if (tv.length === 1) emit(path, step({ ...sampleAs(mc), type: tv[0] }), `${mc.name}.type=${tv[0]}`, tv[0]);
        }
        continue; // 结构字段本身的"被接受"由其叶子的探针承担
      }
      // 标量 / 自由对象 / 纯枚举：根部是裸值（root 即 wire 顶层），深处是 pin 链包出来的对象
      const v = sample(f.ann, cls.file);
      if (v === undefined) continue;
      emit(path, depth === 0 ? v : wrap(sampleAs(cls, f.name, v)), `${clsName}.${f.name}`);
      if (f.name === "type" && discriminator(cls).length === 1) continue;
      for (const { value, arr } of literalMembers(f.ann, cls.file)) {
        const ev = arr ? [value] : value;
        emit(path, depth === 0 ? ev : wrap(sampleAs(cls, f.name, ev)), `${clsName}.${f.name}=${value}`, value);
      }
    }
  };
  walk(rootClass, "", (x) => x, new Set(), 0);
  const beta = aliases.get("AnthropicBetaParam");
  return { fields: out, betas: beta ? [...new Set(literalMembers(beta.ann, beta.file).map((m) => m.value))] : [] };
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

// 这些是原生协议的最小搭配。真实资源、服务端签名及访问权限不能用样例补齐。
function completeAutoFixture(protocol: string, body: Obj): Obj {
  const overrides: Obj = {};
  const lookup = "gwprobe";
  const openaiFunction = (name: string) => protocol === "openai_chat"
    ? { type: "function", function: { name, parameters: OBJECT_SCHEMA } }
    : { type: "function", name, parameters: OBJECT_SCHEMA, strict: false };
  const anthFunction = (name: string) => ({ name, input_schema: OBJECT_SCHEMA });

  if (protocol === "anthropic_messages") {
    if (body.output_config?.format?.type === "json_schema" && !body.output_config.format.schema?.type) {
      body.output_config.format.schema = OBJECT_SCHEMA;
    }
    const taskBudget = body.output_config?.task_budget;
    if (taskBudget?.type === "tokens") {
      taskBudget.total = Math.max(20_000, taskBudget.total ?? 20_000);
      overrides.headers = { [protocol]: { "anthropic-beta": "task-budgets-2026-03-13" } };
    }
    if (body.thinking?.type === "enabled") {
      body.thinking.budget_tokens = Math.max(1024, body.thinking.budget_tokens ?? 1024);
      overrides.request = { max_tokens: body.thinking.budget_tokens + 256 };
    }
    if (body.tool_choice && body.tool_choice.type !== "none") body.tools ??= [anthFunction(body.tool_choice.name ?? lookup)];
    for (const t of body.tools ?? []) {
      if ((t.type === "custom" || t.type === undefined) && isObj(t.input_schema)) {
        if (Array.isArray(t.input_schema.required)) {
          t.input_schema.properties ??= {};
          for (const key of t.input_schema.required) t.input_schema.properties[key] ??= { type: "string" };
        }
        if (t.strict) {
          t.input_schema.additionalProperties = false;
          t.input_schema.properties ??= {};
        }
      }
      if (t.type === "web_fetch_20250910") overrides.headers = { [protocol]: { "anthropic-beta": "web-fetch-2025-09-10" } };
    }
    const message = body.messages?.[0];
    const block = Array.isArray(message?.content) ? message.content[0] : undefined;
    if (message) {
      const user = { role: "user", content: "Reply OK." };
      const blockType = block?.type ?? "";
      if (message.role === "system") {
        message.content ??= "Reply briefly.";
        body.messages = [user, message];
      } else if (blockType === "tool_result") {
        const id = block.tool_use_id === "gwprobe" ? "toolu_gwprobe" : block.tool_use_id;
        block.tool_use_id = id;
        body.tools ??= [anthFunction(lookup)];
        message.role = "user";
        body.messages = [user, { role: "assistant", content: [{ type: "tool_use", id, name: lookup, input: {} }] }, message];
      } else if (blockType === "tool_use") {
        if (block.id === "gwprobe") block.id = "toolu_gwprobe";
        body.tools ??= [anthFunction(block.name ?? lookup)];
        message.role = "assistant";
        body.messages = [user, message, { role: "user", content: [{ type: "tool_result", tool_use_id: block.id, content: "OK" }] }];
      } else if (blockType === "compaction") {
        message.role = "assistant";
        body.messages = [message, { ...user, content: "Continue." }];
      } else if (message.role === "assistant" || /^(?:thinking|redacted_thinking|server_tool_use|mcp_tool_use|.*_tool_result)$/.test(blockType)) {
        message.role = "assistant";
        body.messages = [user, message, { ...user, content: "Continue." }];
      }
    }
    const media = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(media);
      if (!isObj(v)) return;
      if (v.type === "image" && v.source?.type === "url") v.source.url = "https://platform.claude.com/docs/images/vision-example.jpg";
      if (v.type === "document" && v.source?.type === "url") v.source.url = "https://assets.anthropic.com/m/1cd9d098ac3e6467/original/Claude-3-Model-Card-October-Addendum.pdf";
      Object.values(v).forEach(media);
    };
    if (body.messages) media(body.messages);
  }

  if (protocol === "openai_chat" || protocol === "openai_responses") {
    const chat = protocol === "openai_chat";
    if (chat && body.top_logprobs != null) body.logprobs = true;
    if (chat && (body.audio || body.modalities?.includes("audio"))) {
      body.modalities = ["text", "audio"];
      body.audio = { format: "wav", voice: "alloy", ...body.audio };
    }
    if (!chat && body.max_output_tokens != null) body.max_output_tokens = Math.max(16, body.max_output_tokens);
    if (body.stream_options && !chat) body.stream = true;
    if (body.function_call && body.function_call !== "none") body.functions ??= [{ name: body.function_call.name ?? lookup, parameters: OBJECT_SCHEMA }];
    if (body.tool_choice && body.tool_choice !== "none") {
      const choice = body.tool_choice;
      if (choice.type === "allowed_tools") {
        const config = chat ? choice.allowed_tools : choice;
        config.tools = [chat ? { type: "function", function: { name: lookup } } : { type: "function", name: lookup }];
        body.tools ??= [openaiFunction(lookup)];
      } else if (choice.type === "custom") {
        const name = choice.name ?? choice.custom?.name ?? lookup;
        body.tools ??= [chat ? { type: "custom", custom: { name } } : { type: "custom", name }];
      } else if (typeof choice === "string" || choice.type === "function") {
        body.tools ??= [openaiFunction(choice.name ?? choice.function?.name ?? lookup)];
      } else if (!chat && ["web_search_preview", "web_search_preview_2025_03_11", "computer", "image_generation", "apply_patch", "shell", "programmatic_tool_calling"].includes(choice.type)) {
        body.tools ??= [{ type: choice.type }];
      } else if (!chat && choice.type === "computer_use_preview") {
        body.tools ??= [{ type: choice.type, display_width: 800, display_height: 600, environment: "browser" }];
      } else if (!chat && choice.type === "code_interpreter") {
        body.tools ??= [{ type: choice.type, container: { type: "auto" } }];
      } else if (!chat && choice.type === "file_search") {
        body.tools ??= [{ type: choice.type, vector_store_ids: ["vs_gwprobe"] }];
      } else if (!chat && choice.type === "mcp") {
        body.tools ??= [{ type: choice.type, server_label: choice.server_label ?? lookup }];
      }
    }
    for (const tool of body.tools ?? []) {
      const fn = chat ? tool.function : tool;
      if (tool.type === "function" && fn) {
        if (fn.strict && !fn.parameters?.type) fn.parameters = OBJECT_SCHEMA;
        if (!chat) { fn.parameters ??= OBJECT_SCHEMA; fn.strict ??= false; }
      }
      if (tool.type === "code_interpreter" && tool.container === "gwprobe") tool.container = { type: "auto" };
    }
    const messages = chat ? body.messages : body.input;
    if (Array.isArray(messages)) {
      for (const m of messages) {
        if (m.function_call?.arguments === "gwprobe") m.function_call.arguments = "{}";
        if (m.type === "function_call" && m.arguments === "gwprobe") m.arguments = "{}";
        for (const tc of m.tool_calls ?? []) if (tc.function?.arguments === "gwprobe") tc.function.arguments = "{}";
        for (const c of Array.isArray(m.content) ? m.content : []) {
          if (c.type === "image_url" && c.image_url) c.image_url.url = IMAGE_URI;
          if (c.type === "input_image" && !c.file_id) c.image_url = IMAGE_URI;
          if (c.type === "file" && c.file && !c.file.file_id) c.file = { filename: "demo.pdf", ...c.file, file_data: PDF_URI };
          if (c.type === "input_file" && !c.file_id && !c.file_url) { c.filename ??= "demo.pdf"; c.file_data = PDF_URI; }
        }
      }
      if (chat) {
        const m = messages[0];
        const prompt = { role: "user", content: "Reply OK." };
        if (m?.role === "tool") {
          body.tools ??= [openaiFunction(lookup)];
          body.messages = [prompt, { role: "assistant", tool_calls: [{ id: m.tool_call_id, type: "function", function: { name: lookup, arguments: "{}" } }] }, m];
        } else if (m?.role === "assistant" && m.tool_calls?.length) {
          body.tools ??= m.tool_calls.map((c: Obj) => c.type === "custom" ? { type: "custom", custom: { name: c.custom?.name ?? lookup } } : openaiFunction(c.function?.name ?? lookup));
          body.messages = [prompt, m, ...m.tool_calls.map((c: Obj) => ({ role: "tool", tool_call_id: c.id, content: "OK" }))];
        } else if (m?.role === "assistant" && m.function_call) {
          body.functions ??= [{ name: m.function_call.name, parameters: OBJECT_SCHEMA }];
          body.messages = [prompt, m, { role: "function", name: m.function_call.name, content: "OK" }];
        } else if (m?.role === "assistant" || ["system", "developer"].includes(m?.role)) {
          if (m.role === "assistant") m.content ??= "OK";
          body.messages = m.role === "assistant" ? [prompt, m, { ...prompt, content: "Continue." }] : [m, prompt];
        } else if (m?.role === "function") {
          body.functions ??= [{ name: m.name, parameters: OBJECT_SCHEMA }];
          body.messages = [prompt, { role: "assistant", function_call: { name: m.name, arguments: "{}" } }, m];
        }
      } else {
        const item = messages[0];
        if (item?.type === "function_call_output") {
          item.call_id ??= "call_gwprobe";
          body.tools ??= [openaiFunction(item.name ?? lookup)];
          body.input = [{ role: "user", content: "Look up a demonstration value." }, { type: "function_call", call_id: item.call_id, name: item.name ?? lookup, arguments: "{}" }, item];
        } else if (item?.type === "custom_tool_call_output") {
          body.tools ??= [{ type: "custom", name: lookup }];
          body.input = [{ role: "user", content: "Look up a demonstration value." }, { type: "custom_tool_call", call_id: item.call_id, name: lookup, input: "OK" }, item];
        }
      }
    }
  }

  if (protocol === "gemini_generate") {
    const describeFunction = (name: string) => ({ name, description: "Look up a demonstration value." });
    const config = body.generationConfig;
    if (config?.logprobs != null) config.responseLogprobs = true;
    if (config?.responseMimeType === "gwprobe") config.responseMimeType = "text/plain";
    if (body.toolConfig?.functionCallingConfig) body.tools = [{ functionDeclarations: [describeFunction("lookup")] }];
    if (Array.isArray(body.contents)) {
      const content = body.contents[0];
      const part = content?.parts?.[0];
      const prompt = { role: "user", parts: [{ text: "Look up a demonstration value." }] };
      if (part?.functionCall) {
        const { name, id } = part.functionCall;
        body.contents = [prompt, { ...content, role: "model" }, { role: "user", parts: [{ functionResponse: { name, id, response: { ok: true } } }] }];
        body.tools ??= [{ functionDeclarations: [describeFunction(name)] }];
      } else if (part?.functionResponse) {
        const { name, id } = part.functionResponse;
        body.contents = [prompt, { role: "model", parts: [{ functionCall: { name, id, args: {} } }] }, content];
        body.tools ??= [{ functionDeclarations: [describeFunction(name)] }];
      } else if (part?.executableCode || part?.codeExecutionResult || part?.toolCall || part?.toolResponse) {
        body.contents = [prompt, { ...content, role: "model" }, { role: "user", parts: [{ text: "Continue." }] }];
      }
    }
    for (const tool of body.tools ?? []) {
      for (const decl of tool.functionDeclarations ?? []) decl.description ??= "Look up a demonstration value.";
      if (Array.isArray(tool.mcpServers)) continue;
      if (isObj(tool.mcpServers)) tool.mcpServers = [tool.mcpServers];
    }
  }
  return overrides;
}

/** 生成一个 `expand:` 探针模板（一个文件 = 一个协议的全部字段探针） */
export function renderProbeFile(opts: { prefix: string; protocol: string; vendor: string; spec: string; fields: AutoField[]; content?: string; note?: string }): string {
  const seen = new Set<string>();
  const expand: Obj[] = [];
  for (const f of opts.fields) {
    // key 与标题用 covers 叶子键区分（嵌套探针的 wire 路径经常相同，区分度在叶子上）
    const cover = f.covers?.[0] ?? f.path;
    let key = slug(f.variant && !cover.endsWith(`=${f.variant}`) ? `${cover}-${f.variant}` : cover);
    if (seen.has(key)) key = `${key}-${seen.size}`;
    seen.add(key);
    const title = `${opts.protocol} 字段探测 ${cover}`;
    const covers = f.covers?.length ? f.covers.map((c) => `${opts.vendor}|${c}`) : undefined;
    // header:<名> 表示这是请求头而不是 body 字段（例如 anthropic-beta）；空 path 表示在 body 顶层深合并
    const hdr = f.path.startsWith("header:") ? f.path.slice(7) : undefined;
    const body = hdr ? undefined : f.path ? setPath({}, f.path, f.value) : (f.value as Obj);
    const settings = body ? { ...completeAutoFixture(opts.protocol, body), extra: { [opts.protocol]: body } }
      : { headers: { [opts.protocol]: { [hdr!]: String(f.value) } } };
    expand.push({ key, override: { title, ...(covers ? { covers } : {}), ...settings } });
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
    expand: opts.tools.map((t) => {
      const body = { tools: [t.tool] };
      const settings = completeAutoFixture(opts.protocol, body);
      return { key: slug(t.key), override: { title: `${opts.protocol} 工具声明 ${t.key}`, ...settings, request: { ...settings.request, raw_tools: { [opts.protocol]: body.tools } } } };
    }),
  };
  return `# 自动生成（gwprobe spec-gen）。不要手改。\n${stringify(tpl, { lineWidth: 0 })}`;
}
