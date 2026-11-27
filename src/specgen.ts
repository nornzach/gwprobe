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
  /** 这个探针触碰的 spec 叶子键（不带 vendor 前缀；渲染时加上）。字段：`Owner.field`；枚举：`Owner.field=value` */
  covers?: string[];
}

// 硬跳过：发射会破坏请求本身（model 决定模型、stream 改变响应形态、max_tokens 模板自带）。其余字段只跳过发射、仍递归
const SKIP_COMMON = new Set(["model", "stream", "stream_options", "max_tokens", "betas"]);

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
  // Discovery 没有 required 标记：父对象形状 = 叶子字段本身（其余字段留空），覆盖信息在 covers 键里。
  // top=true 表示这个根就是 wire 顶层（GenerateContentRequest）：根部标量裸值、下钻不包装；其余根（generationConfig 等）总是包装。
  const walk = (schemaName: string, wirePath: string, wrap: (inner: unknown) => unknown, lineage: Set<string>, depth: number, skip: Set<string>, top = false): void => {
    if (depth > 6) return;
    for (const [name, prop] of Object.entries<any>(schemas[schemaName]?.properties ?? {})) {
      if (depth === 0 && skip.has(name)) continue;
      const path = wirePath || name;
      if (prop?.readOnly || /output only/i.test(String(deref(prop)?.description ?? "").slice(0, 120))) continue;
      const cur = deref(prop);
      if (!cur) continue;
      // 结构化字段：对象或有属性；数组的元素是对象
      let struct: string | undefined;
      if (prop.$ref && schemas[prop.$ref]?.properties) struct = prop.$ref;
      else if (cur.type === "array" && cur.items?.$ref && schemas[cur.items.$ref]?.properties) struct = cur.items.$ref;
      const isArr = cur.type === "array";
      const bare = top && depth === 0;
      if (struct && !lineage.has(struct)) {
        walk(struct, path, (iv: unknown) => (bare ? iv : wrap({ [name]: isArr ? [iv] : iv })), new Set([...lineage, schemaName]), depth + 1, new Set(), false);
        continue;
      }
      const v = sample(prop);
      if (v === undefined) continue;
      emit(path, bare ? v : wrap({ [name]: v }), `${schemaName}.${name}`);
      for (const e of enumsOf(prop)) {
        // 与 py walker 一致：第一个值也发射变体探针
        const ev = isArr ? [e] : e;
        emit(path, bare ? ev : wrap({ [name]: ev }), `${schemaName}.${name}=${e}`, e);
      }
    }
  };
  walk("GenerateContentRequest", "", (x) => x, new Set(), 0, new Set(["model", "generationConfig", "toolConfig"]), true);
  walk("GenerationConfig", "generationConfig", (x) => x, new Set(), 0, new Set(["responseSchema", "responseJsonSchema", "_responseJsonSchema"]));
  walk("ToolConfig", "toolConfig", (x) => x, new Set(), 0, new Set());
  return out;
}

// ---------- Anthropic SDK（Python TypedDict） ----------

interface PyClass {
  fields: { name: string; ann: string; required: boolean }[];
}
const balanced = (s: string) => (s.match(/[[(]/g)?.length ?? 0) <= (s.match(/[\])]/g)?.length ?? 0);

// 注意：SDK 里 Source/Content 这类裸别名在多个文件重复定义且内容不同（image 的 Source 是三个图片源，document 的 Source 是文档源）。
// 类与别名各按"文件级 + 全局"两层索引：注解解析优先用所在类的本文件别名，避免互相覆盖。
interface PyIndex {
  classes: Map<string, PyClass>;
  aliases: Map<string, string>;
  /** class 名 → 定义它的文件名（无扩展名） */
  classFile: Map<string, string>;
  /** `文件/别名` → 表达式 */
  fileAliases: Map<string, string>;
}

function loadPy(dirs: string[]): PyIndex {
  const classes = new Map<string, PyClass>();
  const aliases = new Map<string, string>();
  const classFile = new Map<string, string>();
  const fileAliases = new Map<string, string>();
  for (const d of dirs) {
    for (const f of readdirSync(d).filter((n) => n.endsWith(".py"))) {
      const fileKey = `${d}/${f.replace(/\.py$/, "")}`;
      const src = readFileSync(join(d, f), "utf8").replace(/"""[\s\S]*?"""/g, '""');
      const lines = src.split("\n");
      let cur: PyClass | null = null;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const cm = /^class (\w+)\(/.exec(line);
        if (cm) {
          cur = { fields: [] };
          classes.set(cm[1]!, cur);
          classFile.set(cm[1]!, fileKey);
          continue;
        }
        const am = /^(\w+)\s*:\s*TypeAlias\s*=\s*(.*)$/.exec(line);
        if (am) {
          let e = am[2]!;
          while (!balanced(e) && i + 1 < lines.length) e += ` ${lines[++i]!.trim()}`;
          aliases.set(am[1]!, e);
          fileAliases.set(`${fileKey}/${am[1]!}`, e);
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
  return { classes, aliases, classFile, fileAliases };
}

function pySampler(sdkDirs: string[]) {
  const idx = loadPy(sdkDirs);
  const { classes, aliases } = idx;
  const unwrap = (a: string) => a.replace(/^Required\[(.*)\]$/, "$1");
  const literals = (a: string) => [...a.matchAll(/Literal\[([^\]]*)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)].map((x) => x[1] ?? x[2] ?? ""));
  /** 别名解析：fromClass 所在文件里有同名别名时优先（image 的 Source ≠ document 的 Source） */
  const aliasOf = (name: string, fromClass?: string): string | undefined => {
    if (fromClass) {
      const local = idx.fileAliases.get(`${idx.classFile.get(fromClass)}/${name}`);
      if (local) return local;
    }
    return aliases.get(name);
  };
  const sample = (ann: string, depth = 0, fromClass?: string): unknown => {
    const a = unwrap(ann).trim();
    if (depth > 4) return undefined;
    const lits = literals(a);
    if (lits.length && /^(Optional\[)?Literal\[/.test(a)) return lits[0];
    if (/^Optional\[(.*)\]$/.test(a)) return sample(/^Optional\[(.*)\]$/.exec(a)![1]!, depth + 1, fromClass);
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
        const v = sample(p, depth + 1, fromClass);
        if (v !== undefined) return v;
      }
      return undefined;
    }
    if (/^(Iterable|List|Sequence|SequenceNotStr)\[(.*)\]$/.test(a)) {
      const inner = /^[A-Za-z]+\[(.*)\]$/.exec(a)![1]!;
      const v = sample(inner, depth + 1, fromClass);
      return v === undefined ? [] : [v];
    }
    if (a === "str") return "gwprobe";
    if (a === "int") return 1;
    if (a === "float") return 0.5;
    if (a === "bool") return true;
    if (/^Dict\[|^object$|^Dict$/.test(a)) return {};
    const al = aliasOf(a, fromClass);
    if (al) return sample(al, depth + 1, fromClass);
    const c = classes.get(a);
    if (c) {
      const o: Obj = {};
      for (const f of c.fields) if (f.required) o[f.name] = sample(f.ann, depth + 1, a);
      return o;
    }
    return undefined;
  };
  return { classes, aliases, sample, literals, unwrap, aliasOf };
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

// 沿 TypedDict 递归生成接受度探针：每个字段（含嵌套）一个探针；嵌套叶子的探针值按"叶子所在的精确成员类"构造，
// 联合类型歧义被消解（下钻进每个成员类时，父结构用该成员类自己的必填形状）。wrap 续传把外层包装累积下去。
export function anthropicFields(sdkDirs: string[], root = "MessageCreateParamsBase"): { fields: AutoField[]; betas: string[] } {
  const { classes, aliases, sample, literals, unwrap, aliasOf } = pySampler(sdkDirs);
  if (!classes.get(root)) throw new Error(`class ${root} not found in ${sdkDirs.join(", ")}`);
  const out: AutoField[] = [];
  const emitted = new Set<string>();
  const identsOf = (s: string) => [...new Set([...s.matchAll(/\b([A-Z][A-Za-z0-9_]+)\b/g)].map((m) => m[1]!))];
  // 注解 → 成员类名（递归解别名，剥掉外层容器与 Required/Optional）
  const classesOf = (ann: string, depth = 0, fromClass?: string): string[] => {
    if (depth > 6) return [];
    const a = unwrap(ann).trim().replace(/^Optional\[(.*)\]$/, "$1");
    const out: string[] = [];
    for (const id of identsOf(a)) {
      if (classes.has(id)) out.push(id);
      else {
        const al = aliasOf(id, fromClass);
        if (al) out.push(...classesOf(al, depth + 1, fromClass));
      }
    }
    const uniq = [...new Set(out)];
    return uniq.filter((n) => n.startsWith("Beta") || !uniq.includes(`Beta${n}`));
  };
  // Literal 可能藏在别名里（SequenceNotStr[SafetyPolicy] 之类）：解析别名后再取字面量
  const resolveLits = (ann: string, d = 0, fromClass?: string): string[] => {
    if (d > 4) return [];
    const direct = literals(ann);
    if (direct.length) return direct;
    const out: string[] = [];
    for (const id of identsOf(ann)) {
      const al = aliasOf(id, fromClass);
      if (al) out.push(...resolveLits(al, d + 1, fromClass));
    }
    return [...new Set(out)];
  };
  // 别名递归展开后的数组性判断：content: BetaMessageContentParam 这类别名内部才有 Iterable[...]
  const expandAliases = (ann: string, d = 0, fromClass?: string): string => {
    if (d > 5) return ann;
    return ann.replace(/\b([A-Z][A-Za-z0-9_]+)\b/g, (m) => {
      const al = aliasOf(m, fromClass);
      return al ? ` ${expandAliases(al, d + 1, fromClass)} ` : m;
    });
  };
  const CONTAINER = /\b(Iterable|List|Sequence|SequenceNotStr)\[/;
  // 目标类在展开式里是否出现在容器内（下钻成员用）；无目标类时退化为"是否有容器"（标量叶子用）
  const arrFor = (ann: string, clsTarget?: string, fromClass?: string): boolean => {
    const ex = expandAliases(unwrap(ann).trim().replace(/^Optional\[(.*)\]$/, "$1"), 0, fromClass);
    const cont = ex.search(CONTAINER);
    if (cont < 0) return false;
    if (!clsTarget) return true;
    const pos = ex.indexOf(clsTarget);
    return pos < 0 ? true : pos > cont;
  };
  const sampleAs = (clsName: string): Obj => {
    const o: Obj = {};
    for (const cf of classes.get(clsName)?.fields ?? []) if (cf.required) o[cf.name] = sample(cf.ann, 1, clsName);
    return o;
  };
  // 请求面是 GA + beta 的并集：SDK 里 beta 字段在 Beta<root> 子类中，合并进 root 再下钻（beta 同名字段优先）
  const betaRoot = classes.get(`Beta${root}`);
  if (betaRoot) {
    const gaFields = classes.get(root)?.fields ?? [];
    const betaNames = new Set(betaRoot.fields.map((f) => f.name));
    classes.set(root, { fields: [...betaRoot.fields, ...gaFields.filter((f) => !betaNames.has(f.name))] });
  }
  const SKIP_TYPE_VARIANT = (clsName: string, fname: string) => fname === "type" && classes.get(clsName)?.fields.some((x) => x.name === "type" && literals(x.ann).length === 1);
  const emit = (path: string, val: unknown, cover: string, variant?: string) => {
    const dk = `${cover}|${variant ?? ""}`;
    if (emitted.has(dk)) return;
    emitted.add(dk);
    const f: AutoField = { path, value: val, covers: [cover] };
    if (variant !== undefined) f.variant = variant;
    out.push(f);
  };
  /** 递归下降。wrap 把"叶子所在类的对象如何变成 wire 值"一路传下去；lineage 防循环。
      深度 0 特殊：标量叶子直接是 wire 值（不包进 root）；下钻时 root 不参与包装（c1 的对象本身就是 wire 值）。 */
  const walk = (clsName: string, wirePath: string, wrap: (inner: unknown) => unknown, lineage: Set<string>, depth: number): void => {
    const cls = classes.get(clsName);
    if (!cls || depth > 6) return;
    for (const f of cls.fields) {
      if (depth === 0 && (SKIP_COMMON.has(f.name) || ["response_format", "text", "instructions", "functions", "function_call", "prompt"].includes(f.name))) continue;
      const path = wirePath || f.name;
      const members = classesOf(f.ann, 0, clsName);
      // 递归进结构化字段：叶子 probes 在递归里发射
      const inner = members.filter((m) => !lineage.has(m));
      if (inner.length) {
        for (const mc of inner) {
          const arr = arrFor(f.ann, mc, clsName);
          const step = depth === 0
            ? (iv: unknown) => (arr ? [iv] : iv)
            : (iv: unknown) => wrap(pin(clsName, f, arr ? [iv] : iv));
          walk(mc, path, step, new Set([...lineage, clsName]), depth + 1);
          // 判别字段的枚举叶子：使用这个成员类就必须带它的 type 字面量，结构探针本身就是该枚举取值的覆盖
          const tf = classes.get(mc)?.fields.find((x) => x.name === "type");
          const tv = tf ? literals(tf.ann) : [];
          if (tv.length === 1) emit(path, step(sampleAs(mc)), `${mc}.type=${tv[0]}`, tv[0]);
        }
        continue; // 结构字段本身的"被接受"由其叶子的探针承担
      }
      // 标量 / 自由对象 / 纯枚举：根部是裸值（root 即 wire 顶层），深处是 pin 链包出来的对象
      const v = sample(f.ann, 1, clsName);
      if (v === undefined) continue;
      emit(path, depth === 0 ? v : wrap(pin(clsName, f, v)), `${clsName}.${f.name}`);
      if (SKIP_TYPE_VARIANT(clsName, f.name)) continue;
      const lits = resolveLits(f.ann, 0, clsName);
      const isArr = arrFor(f.ann, undefined, clsName);
      for (const e of lits) {
        if (e === null || e === undefined) continue;
        const ev = isArr ? [e] : e;
        // 第一个值也要变体探针：基础探针的 sample 可能因 union 选了别的成员而不是合法形状，变体才是精确覆盖
        emit(path, depth === 0 ? ev : wrap(pin(clsName, f, ev)), `${clsName}.${f.name}=${e}`, e);
      }
    }
  };
  const pin = (clsName: string, f: { name: string }, val: unknown): Obj => {
    const o: Obj = {};
    // 必填形状排除字段自身：pin 会用目标值覆盖它，带上 sample 的旧值只会掩盖 union 成员选择错误
    for (const cf of classes.get(clsName)?.fields ?? []) if (cf.required && cf.name !== f.name) o[cf.name] = sample(cf.ann, 1, clsName);
    o[f.name] = val;
    return o;
  };
  walk(root, "", (x) => x as Obj, new Set(), 0);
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
    // key 与标题用 covers 叶子键区分（嵌套探针的 wire 路径经常相同，区分度在叶子上）
    const cover = f.covers?.[0] ?? f.path;
    let key = slug(f.variant && !cover.endsWith(`=${f.variant}`) ? `${cover}-${f.variant}` : cover);
    if (seen.has(key)) key = `${key}-${seen.size}`;
    seen.add(key);
    const title = `${opts.protocol} 接受 ${cover}`;
    const covers = f.covers?.length ? f.covers.map((c) => `${opts.vendor}|${c}`) : undefined;
    // header:<名> 表示这是请求头而不是 body 字段（例如 anthropic-beta）；空 path 表示在 body 顶层深合并
    const hdr = f.path.startsWith("header:") ? f.path.slice(7) : undefined;
    const body = hdr ? undefined : f.path ? setPath({}, f.path, f.value) : (f.value as Obj);
    expand.push({ key, override: { title, ...(covers ? { covers } : {}), ...(hdr ? { headers: { [opts.protocol]: { [hdr]: String(f.value) } } } : { extra: { [opts.protocol]: body } }) } });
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
