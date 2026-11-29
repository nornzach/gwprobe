// 官方机器可读 spec → "请求面"清单（字段 + 枚举值），再与现有探针语料对照，得到"没有被任何探针碰到的面"。
//
// 三种来源，抽取成同一种叶子：
//   openai    OpenAPI 3（openai-openapi 仓库），取全部 POST/PUT/PATCH 的 requestBody，$ref 解引用
//   gemini    Google Discovery 文档，取每个 method 的 request，$ref 按名字解引用
//   anthropic 官方 Python SDK 的 TypedDict（Anthropic 没有公开 OpenAPI；SDK 类型由其内部 spec 生成），
//             从 MessageCreateParams 起沿类型名展开，Literal[...] 即枚举
//
// 叶子键 = `<所属结构名>.<字段名>`（枚举再加 `=<值>`），而不是完整路径：$ref 会把同一结构复制到很多路径，
// 按所属结构去重才不会爆炸，也更稳定（vendor 新增一个字段 = 新增一个叶子）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface Leaf {
  vendor: "openai" | "gemini" | "anthropic";
  owner: string; // 所属结构名
  name: string; // 字段名；枚举叶子为 值
  kind: "field" | "enum";
  field?: string; // 枚举叶子所属的字段名
  surfaces: string[]; // 可到达它的端点/方法
}

type Dict = Record<string, any>;

interface Walker {
  leaves: Map<string, Leaf>;
  vendor: Leaf["vendor"];
}

function addLeaf(w: Walker, surface: string, owner: string, name: string, kind: Leaf["kind"], field?: string): void {
  const key = `${owner}.${kind === "enum" ? `${field}=${name}` : name}`;
  const hit = w.leaves.get(key);
  if (hit) {
    if (!hit.surfaces.includes(surface)) hit.surfaces.push(surface);
    return;
  }
  w.leaves.set(key, { vendor: w.vendor, owner, name, kind, field, surfaces: [surface] });
}

// ---------- OpenAPI / Discovery（JSON Schema 风格）共用的递归 ----------

function walkSchema(
  w: Walker,
  schemas: Dict,
  refName: (ref: string) => string,
  schema: any,
  owner: string,
  surface: string,
  seen: Set<string>,
  depth = 0,
): void {
  if (!schema || typeof schema !== "object" || depth > 24) return;
  if (schema.$ref) {
    const n = refName(schema.$ref);
    const key = `${surface}|${n}`;
    if (seen.has(key)) return;
    seen.add(key);
    walkSchema(w, schemas, refName, schemas[n], n, surface, seen, depth + 1);
    return;
  }
  for (const k of ["allOf", "anyOf", "oneOf"]) {
    if (Array.isArray(schema[k])) for (const s of schema[k]) walkSchema(w, schemas, refName, s, owner, surface, seen, depth + 1);
  }
  if (schema.items) walkSchema(w, schemas, refName, schema.items, owner, surface, seen, depth + 1);
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    walkSchema(w, schemas, refName, schema.additionalProperties, owner, surface, seen, depth + 1);
  }
  const props = schema.properties as Dict | undefined;
  if (props) {
    for (const [p, ps] of Object.entries<any>(props)) {
      addLeaf(w, surface, owner, p, "field");
      // 内联结构用 owner.p 作为所属；$ref 在递归里改成被引用结构的名字
      const child = ps?.$ref ? ps : ps;
      collectEnums(w, schemas, refName, child, owner, p, surface);
      walkSchema(w, schemas, refName, child, `${owner}.${p}`, surface, seen, depth + 1);
    }
  }
  if (Array.isArray(schema.enum)) {
    // 顶层枚举（无属性名）：挂在 owner 自身
    for (const v of schema.enum) if (v !== null) addLeaf(w, surface, owner, String(v), "enum", "(self)");
  }
}

// 字段上的枚举（含 items / anyOf / $ref 到纯枚举类型）
function collectEnums(w: Walker, schemas: Dict, refName: (r: string) => string, s: any, owner: string, field: string, surface: string, depth = 0): void {
  if (!s || typeof s !== "object" || depth > 6) return;
  if (s.$ref) {
    const target = schemas[refName(s.$ref)];
    if (target && !target.properties) collectEnums(w, schemas, refName, target, owner, field, surface, depth + 1);
    return;
  }
  if (Array.isArray(s.enum)) for (const v of s.enum) if (v !== null) addLeaf(w, surface, owner, String(v), "enum", field);
  if (s.const !== undefined) addLeaf(w, surface, owner, String(s.const), "enum", field);
  if (s.items) collectEnums(w, schemas, refName, s.items, owner, field, surface, depth + 1);
  for (const k of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(s[k])) for (const x of s[k]) collectEnums(w, schemas, refName, x, owner, field, surface, depth + 1);
  }
}

export function extractOpenAI(file: string): Leaf[] {
  const spec = parseYaml(readFileSync(file, "utf8")) as Dict;
  const schemas: Dict = spec.components?.schemas ?? {};
  const w: Walker = { leaves: new Map(), vendor: "openai" };
  const refName = (r: string) => r.split("/").pop()!;
  for (const [path, item] of Object.entries<any>(spec.paths ?? {})) {
    for (const method of ["post", "put", "patch"]) {
      const op = item?.[method];
      const content = op?.requestBody?.content;
      if (!content) continue;
      const surface = `${method.toUpperCase()} ${path}`;
      for (const media of Object.values<any>(content)) {
        const s = media?.schema;
        if (!s) continue;
        const name = s.$ref ? refName(s.$ref) : `${op.operationId ?? path}.body`;
        walkSchema(w, schemas, refName, s.$ref ? s : s, name, surface, new Set());
      }
    }
  }
  return [...w.leaves.values()];
}

export function extractGemini(file: string): Leaf[] {
  const doc = JSON.parse(readFileSync(file, "utf8")) as Dict;
  const schemas: Dict = doc.schemas ?? {};
  const w: Walker = { leaves: new Map(), vendor: "gemini" };
  const refName = (r: string) => r;
  const visitResources = (res: Dict, prefix: string) => {
    for (const [rn, r] of Object.entries<any>(res ?? {})) {
      for (const [mn, m] of Object.entries<any>(r.methods ?? {})) {
        const surface = `${m.httpMethod} ${prefix}${rn}.${mn}`;
        if (m.request?.$ref) {
          walkSchema(w, schemas, refName, m.request, m.request.$ref, surface, new Set());
        }
        // 查询参数也是请求面（例如 key、alt、pageSize）
        for (const [pn, p] of Object.entries<any>(m.parameters ?? {})) {
          addLeaf(w, surface, `${mn}.query`, pn, "field");
          if (Array.isArray(p.enum)) for (const v of p.enum) addLeaf(w, surface, `${mn}.query`, String(v), "enum", pn);
        }
      }
      visitResources(r.resources ?? {}, `${prefix}${rn}.`);
    }
  };
  visitResources(doc.resources ?? {}, "");
  return [...w.leaves.values()];
}

// ---------- Anthropic：解析 Python TypedDict ----------

interface PyType {
  kind: "class" | "alias";
  name: string;
  fields: { name: string; ann: string }[]; // class
  bases?: string[]; // class 继承的父类名
  expr: string; // alias
}

const IGNORE_PY_BASES = new Set(["TypedDict", "Required", "NotRequired", "Generic", "Protocol", "object"]);

function listPy(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => n.endsWith(".py"))
    .map((n) => join(dir, n));
}

function stripDocstrings(src: string): string {
  return src.replace(/"""[\s\S]*?"""/g, '""').replace(/'''[\s\S]*?'''/g, "''");
}

function balanced(s: string): boolean {
  let d = 0;
  for (const c of s) {
    if (c === "[" || c === "(") d++;
    else if (c === "]" || c === ")") d--;
  }
  return d <= 0;
}

function parsePyFile(src: string, into: Map<string, PyType>): void {
  const lines = stripDocstrings(src).split("\n");
  let cur: PyType | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const cm = /^class (\w+)\(([^)]*)\):/.exec(line);
    if (cm) {
      const bases = cm[2]!
        .split(",")
        .map((b) => b.replace(/\[.*$/, "").trim())
        .filter((b) => b && !IGNORE_PY_BASES.has(b));
      cur = { kind: "class", name: cm[1]!, fields: [], bases, expr: "" };
      into.set(cur.name, cur);
      continue;
    }
    const am = /^(\w+)\s*:\s*TypeAlias\s*=\s*(.*)$/.exec(line);
    if (am) {
      let expr = am[2]!;
      while (!balanced(expr) && i + 1 < lines.length) expr += ` ${lines[++i]!.trim()}`;
      into.set(am[1]!, { kind: "alias", name: am[1]!, fields: [], expr });
      cur = null;
      continue;
    }
    if (cur && /^\S/.test(line) && line.trim() !== "") cur = null;
    const fm = /^    (\w+):\s*(.*)$/.exec(line);
    if (cur && fm) {
      let ann = fm[2]!;
      while (!balanced(ann) && i + 1 < lines.length) ann += ` ${lines[++i]!.trim()}`;
      cur.fields.push({ name: fm[1]!, ann });
    }
  }
}

const literalsOf = (s: string): string[] => {
  const out: string[] = [];
  for (const m of s.matchAll(/Literal\[([^\]]*)\]/g)) {
    for (const v of m[1]!.matchAll(/"([^"]*)"|'([^']*)'/g)) out.push(v[1] ?? v[2] ?? "");
  }
  return out;
};
const identsOf = (s: string): string[] => [...new Set([...s.matchAll(/\b([A-Z][A-Za-z0-9_]+)\b/g)].map((m) => m[1]!))];

// dirs 按顺序解析，后者覆盖前者（beta 目录里有同名的 MessageCreateParamsBase）
export function extractAnthropic(dirs: string[], roots: string[], vendor: Leaf["vendor"] = "anthropic"): Leaf[] {
  const index = new Map<string, PyType>();
  const scopes = new Map<PyType, Map<string, PyType>>();
  for (const d of dirs) for (const f of listPy(d)) {
    const local = new Map<string, PyType>();
    parsePyFile(readFileSync(f, "utf8"), local);
    for (const [name, type] of local) { scopes.set(type, local); index.set(name, type); }
  }
  const w: Walker = { leaves: new Map(), vendor };
  const seen = new Map<string, Set<PyType>>();
  const visitType = (name: string, surface: string, scope = index, parentOwner?: string, parentField?: string) => {
    const t = scope.get(name) ?? index.get(name);
    if (!t) return;
    const key = t.kind === "alias" ? `${surface}|${parentOwner}.${parentField}` : surface;
    const visited = seen.get(key) ?? new Set<PyType>();
    if (visited.has(t)) return;
    visited.add(t);
    seen.set(key, visited);
    const local = scopes.get(t);
    if (t.kind === "alias") {
      // 别名（联合或字面量集合）：字面量挂到引用它的字段上，类成员继续展开
      for (const v of literalsOf(t.expr)) addLeaf(w, surface, parentOwner ?? name, v, "enum", parentField ?? "(self)");
      for (const id of identsOf(t.expr)) visitType(id, surface, local, parentOwner, parentField);
      return;
    }
    for (const base of t.bases ?? []) visitType(base, surface, local);
    for (const f of t.fields) {
      addLeaf(w, surface, name, f.name, "field");
      for (const v of literalsOf(f.ann)) addLeaf(w, surface, name, v, "enum", f.name);
      for (const id of identsOf(f.ann)) visitType(id, surface, local, name, f.name);
    }
  };
  for (const r of roots) visitType(r, r);
  return [...w.leaves.values()];
}

// ---------- 语料与覆盖 ----------

export function loadCorpus(dirs: string[], extraFiles: string[] = []): string {
  const parts: string[] = [];
  const visit = (p: string) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) for (const n of readdirSync(p)) visit(join(p, n));
    else if (/\.(ya?ml|ts|json|mjs)$/.test(p) && !/node_modules|spec\.ts$/.test(p)) parts.push(readFileSync(p, "utf8"));
  };
  for (const d of dirs) visit(d);
  for (const f of extraFiles) visit(f);
  return parts.join("\n");
}

/** 从探针 YAML 提取显式 covers 叶子键（spec-gen 生成的探针带着它们）。
    覆盖判定分两层：exact = 叶子键出现在某个探针的 covers 里（确定）；name = 只有名字匹配（弱证据，会高估） */
export function extractCovers(dirs: string[]): Set<string> {
  const out = new Set<string>();
  const visit = (p: string) => {
    let st;
    try {
      st = statSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) for (const n of readdirSync(p)) visit(join(p, n));
    else if (/\.ya?ml$/.test(p) && !/node_modules/.test(p)) {
      try {
        const raw = parseYaml(readFileSync(p, "utf8"));
        const collect = (obj: any) => {
          if (Array.isArray(obj?.covers)) for (const c of obj.covers) if (typeof c === "string") out.add(c);
        };
        collect(raw);
        if (Array.isArray(raw?.expand)) for (const item of raw.expand) {
          collect(item);
          collect(item?.override);
        }
      } catch { /* 非探针 YAML（pack.yaml、capabilities 等）跳过 */ }
    }
  };
  for (const d of dirs) visit(d);
  return out;
}

export function isCovered(corpus: string, leaf: Leaf): boolean {
  const token = leaf.name;
  if (!token) return true;
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 单词边界：字母数字下划线连成一个 token；允许被引号/冒号/点/空白包围
  return new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`).test(corpus);
}

export interface CoverageRow {
  vendor: string;
  owner: string;
  name: string;
  kind: string;
  field?: string;
  surfaces: string[];
  covered: boolean;
  /** exact = 探针显式 covers 了这个叶子键（确定）；name = 只有名字匹配（弱证据，会高估）；none = 未覆盖 */
  mode: "exact" | "name" | "none";
}

export function coverage(leaves: Leaf[], corpus: string, exactKeys: Set<string> = new Set()): CoverageRow[] {
  const memo = new Map<string, boolean>();
  return leaves.map((l) => {
    const exact = exactKeys.has(leafKey({ vendor: l.vendor, owner: l.owner, name: l.name, kind: l.kind, field: l.field }));
    const k = l.name;
    let nm = memo.get(k);
    if (nm === undefined) {
      nm = isCovered(corpus, l);
      memo.set(k, nm);
    }
    const mode = exact ? "exact" : nm ? "name" : "none";
    return { vendor: l.vendor, owner: l.owner, name: l.name, kind: l.kind, field: l.field, surfaces: l.surfaces, covered: exact, mode };
  });
}

// ---------- 报告 / 忽略清单 / 基线快照 ----------

export interface IgnoreRule {
  vendor?: string;
  /** 所属结构名，支持 * 通配 */
  owner?: string;
  /** 字段名或枚举值，支持 * 通配 */
  name?: string;
  /** 枚举叶子所属的字段名，支持 * 通配（用于按字段排除枚举，如 model 的名单） */
  field?: string;
  reason: string;
}

const glob = (pat: string | undefined, s: string) => !pat || new RegExp(`^${pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(s);

export function ignored(rules: IgnoreRule[], r: CoverageRow): string | undefined {
  return rules.find((x) => glob(x.vendor, r.vendor) && glob(x.owner, r.owner) && glob(x.name, r.name) && (!x.field || glob(x.field, r.field ?? "")))?.reason;
}

/** 核心请求面：网关/中转最常见的端点。其余（微调、助手、向量库、实时……）归为 extended */
const CORE_SURFACE = /(CompletionCreateParamsBase|ResponseCreateParamsBase|\/chat\/completions|\/responses|\/embeddings|\/completions|\/moderations|\/images|\/audio|\/batches|\/files|\/conversations|\/models|generateContent|streamGenerateContent|countTokens|embedContent|batchEmbedContents|cachedContents|batches|messages|count_tokens)/i;

export const leafKey = (r: Pick<CoverageRow, "vendor" | "owner" | "name" | "kind" | "field">) => `${r.vendor}|${r.owner}.${r.kind === "enum" ? `${r.field}=${r.name}` : r.name}`;

export interface SpecDiff {
  generated: string;
  totals: Record<string, { fields: number; fields_covered: number; fields_exact: number; enums: number; enums_covered: number; enums_exact: number }>;
  uncovered: (CoverageRow & { tier: "core" | "extended"; key: string })[];
  ignored: number;
  excluded: (CoverageRow & { key: string; reason: string })[];
}

/** 结构性噪音：不是行为面的叶子，默认排除（spec_ignore.yaml 之外的内置规则）。
    model 字段的枚举值是"模型名单"（SDK 便利性字面量），不是行为枚举；响应侧结构（Candidate 等）不是请求面。 */
export const NOISE_RULES: IgnoreRule[] = [
  { vendor: "*", owner: "*", field: "model", reason: "model 字段的枚举值是模型名单（SDK 便利性字面量），不是行为枚举" },
  { vendor: "*", owner: "Candidate*", reason: "响应侧结构，不属于请求面" },
  { vendor: "gemini", owner: "*", name: "*_UNSPECIFIED", reason: "UNSPECIFIED 是 proto 枚举的零值占位，不是行为取值" },
  { vendor: "gemini", owner: "*", name: "UNSPECIFIED", reason: "proto 枚举零值占位的另一种写法（裸词）" },
  { vendor: "gemini", owner: "GenerateContentResponse*", reason: "响应侧结构，不属于请求面" },
  { vendor: "gemini", owner: "ModelStatus*", reason: "响应侧/模型管理结构，非 generate 请求面" },
];

export function specDiff(rows: CoverageRow[], rules: IgnoreRule[]): SpecDiff {
  const totals: SpecDiff["totals"] = {};
  const uncovered: SpecDiff["uncovered"] = [];
  const exclusions = [...rules, ...NOISE_RULES];
  const excluded: SpecDiff["excluded"] = [];
  for (const r of rows) {
    const t = (totals[r.vendor] ??= { fields: 0, fields_covered: 0, fields_exact: 0, enums: 0, enums_covered: 0, enums_exact: 0 });
    const reason = ignored(exclusions, r);
    if (reason) {
      excluded.push({ ...r, key: leafKey(r), reason });
      continue;
    }
    if (r.kind === "field") {
      t.fields++;
      if (r.covered) t.fields_covered++;
      if (r.mode === "exact") t.fields_exact++;
    } else {
      t.enums++;
      if (r.covered) t.enums_covered++;
      if (r.mode === "exact") t.enums_exact++;
    }
    if (!r.covered) uncovered.push({ ...r, tier: r.surfaces.some((s) => CORE_SURFACE.test(s)) ? "core" : "extended", key: leafKey(r) });
  }
  return { generated: new Date().toISOString(), totals, uncovered, ignored: excluded.length, excluded };
}

export function renderSpecDiff(d: SpecDiff, opts: { tier?: "core" | "all"; maxPerOwner?: number } = {}): string {
  const L: string[] = ["# 请求面覆盖审计（官方 spec → 现有探针）", "", `生成时间 ${d.generated}。exact 仅表示探针声明了字段或枚举键。仅有文本命中的 name 行保留为缺口。接受度和行为需看运行证据。`, "", "| 厂商 | 字段声明 / 字段 | 枚举声明 / 枚举 |", "|---|---|---|"];
  for (const [v, t] of Object.entries(d.totals)) L.push(`| ${v} | ${t.fields_exact} / ${t.fields} | ${t.enums_exact} / ${t.enums} |`);
  L.push("", `已排除 ${d.ignored} 个叶子；逐项键和理由写入 spec-diff.json 的 excluded。`);
  const max = opts.maxPerOwner ?? 16;
  for (const vendor of Object.keys(d.totals)) {
    for (const tier of opts.tier === "all" ? (["core", "extended"] as const) : (["core"] as const)) {
      const rows = d.uncovered.filter((r) => r.vendor === vendor && r.tier === tier);
      if (!rows.length) continue;
      L.push("", `## ${vendor} · ${tier === "core" ? "核心端点" : "扩展端点"} · 未覆盖 ${rows.length}`, "");
      const by = new Map<string, CoverageRow[]>();
      for (const r of rows) (by.get(r.owner) ?? by.set(r.owner, []).get(r.owner)!).push(r);
      for (const [owner, rs] of [...by.entries()].sort((a, b) => b[1].length - a[1].length)) {
        const names = rs.map((r) => (r.kind === "enum" ? `${r.field}=${r.name}` : r.name));
        L.push(`- \`${owner}\`：${names.slice(0, max).join(", ")}${names.length > max ? ` …(+${names.length - max})` : ""}`);
      }
    }
  }
  return L.join("\n");
}
