// 探针与目标的加载。探针是声明式 YAML：新增一个差异点只需加一个文件。
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parse, stringify } from "yaml";
import { type Cost, type Obj, type OracleKind, PROTOCOLS, type Probe, type Protocol, type SemanticTool, type Target } from "./types.ts";
import { sanitizeTargetPricing } from "./cost.ts";
import { hasGen, resolveGens } from "./gen.ts";
import { clone, deepMerge, isObj, subst } from "./util.ts";

export { subst };

const ORACLES: OracleKind[] = ["shape", "baseline_diff", "should_fail", "stat", "timing"];
const COST_ORDER: Cost[] = ["zero", "low", "high"];

export const costAllowed = (c: Cost, max: Cost) => COST_ORDER.indexOf(c) <= COST_ORDER.indexOf(max);

function listYaml(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith("_")) continue; // _tools 等辅助目录不是探针
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listYaml(p));
    else if (/\.ya?ml$/.test(name)) out.push(p);
  }
  return out;
}

/** probes/_tools/<name>.yaml：可复用的工具集（tools_ref 引用） */
export function loadToolsets(dir: string): Record<string, SemanticTool[]> {
  const td = join(dir, "_tools");
  const out: Record<string, SemanticTool[]> = {};
  if (!existsSync(td)) return out;
  for (const f of readdirSync(td).filter((f) => /\.ya?ml$/.test(f))) {
    const raw = parse(readFileSync(join(td, f), "utf8"));
    if (!isObj(raw) || !Array.isArray(raw.tools)) throw new Error(`_tools/${f}: expected a top-level "tools" list`);
    out[f.replace(/\.ya?ml$/, "")] = raw.tools;
  }
  return out;
}

/** 一个探针目录（核心 probes/ 或某个包的 probes/）。toolsets 与 seen 在目录之间共享，保证 id 全局唯一 */
function loadProbeDir(dir: string, toolsets: Record<string, SemanticTool[]>, seen: Set<string>, pack?: string): Probe[] {
  const probes: Probe[] = [];
  for (const file of listYaml(dir)) {
    const raw = parse(readFileSync(file, "utf8"));
    const where = relative(process.cwd(), file);
    if (!isObj(raw)) throw new Error(`${where}: probe must be a mapping`);
    // 模板展开：expand 里每一项生成一个探针
    const variants: Obj[] = Array.isArray(raw.expand)
      ? raw.expand.map((item: Obj) => {
          const { expand: _e, ...tpl } = raw;
          const vars = { ...(item.vars ?? {}), key: item.key };
          const merged = subst(tpl, vars);
          if (!item.override) return merged;
          const { extra, raw: rawOverride, ...settings } = subst(item.override, vars);
          const variant = deepMerge(merged, settings);
          if (extra === null) delete variant.extra;
          else if (extra !== undefined) variant.extra = deepMerge(merged.extra ?? {}, extra, true);
          if (rawOverride === null) delete variant.raw;
          else if (rawOverride !== undefined) variant.raw = deepMerge(merged.raw ?? {}, rawOverride, true);
          return variant;
        })
      : [raw];
    for (let p of variants) {
      for (const k of ["id", "title", "request"]) if (!(k in p)) throw new Error(`${where}: missing "${k}"`);
      if (seen.has(p.id)) throw new Error(`${where}: duplicate probe id ${p.id}`);
      seen.add(p.id);
      // 边界搜索探针保留 $gen / ${n}，每次试验时才展开；其余探针在加载时就展开成具体值
      if (!p.limit && hasGen(p)) p = resolveGens(p);
      const protocols: Protocol[] = p.protocols ?? [...PROTOCOLS];
      for (const x of protocols) if (!PROTOCOLS.includes(x)) throw new Error(`${where}: unknown protocol ${x}`);
      const oracle: OracleKind[] = p.oracle ?? ["shape"];
      for (const o of oracle) if (!ORACLES.includes(o)) throw new Error(`${where}: unknown oracle ${o}`);
      const msgs = p.request.messages;
      if (!p.raw && !p.http && !hasGen(msgs) && (!Array.isArray(msgs) || !msgs.length)) throw new Error(`${where}: request.messages must be a non-empty list`);
      if (p.http && typeof p.http.path !== "string") throw new Error(`${where}: http.path is required`);
      if (p.limit && !(p.limit.min >= 0 && p.limit.max > p.limit.min)) throw new Error(`${where}: limit needs min >= 0 and max > min`);
      if (p.request.tools_ref) {
        const ts = toolsets[p.request.tools_ref];
        if (!ts) throw new Error(`${where}: unknown tools_ref "${p.request.tools_ref}" (have: ${Object.keys(toolsets).join(", ") || "none"})`);
        p.request.tools = [...(p.request.tools ?? []), ...clone(ts)];
        delete p.request.tools_ref;
      }
      if (p.raw && (!isObj(p.raw.body) || !PROTOCOLS.includes(p.raw.protocol))) throw new Error(`${where}: raw needs protocol and body`);
      if (p.compare && !p.compare.against) throw new Error(`${where}: compare.against is required`);
      if (p.classify !== undefined && !["schema", "tool_name", "sampling_conflict"].includes(p.classify)) {
        throw new Error(`${where}: unknown classify "${p.classify}"`);
      }
      probes.push({ group: "", cost: "low", ...p, protocols, oracle, file: where, ...(pack ? { pack } : {}) } as Probe);
    }
  }
  return probes;
}

/** 核心探针目录 + 各个包（packs/<name>/probes）。包只需要放进目录，不需要注册 */
export function loadProbes(dir: string, packs: { name: string; probesDir?: string }[] = []): Probe[] {
  const seen = new Set<string>();
  const toolsets = loadToolsets(dir);
  const probes = loadProbeDir(dir, toolsets, seen);
  for (const pk of packs) {
    if (!pk.probesDir) continue;
    const packToolsets = { ...toolsets, ...loadToolsets(pk.probesDir) };
    probes.push(...loadProbeDir(pk.probesDir, packToolsets, seen, pk.name));
  }
  return probes.sort((a, b) => a.id.localeCompare(b.id));
}

/** targets.yaml 的原始内容（不解析 key），供控制台编辑 */
export function readTargetsRaw(file: string): Record<string, any> {
  if (!existsSync(file)) return {};
  const raw = parse(readFileSync(file, "utf8"));
  return isObj(raw) && isObj(raw.targets) ? raw.targets : {};
}

export function writeTargetsRaw(file: string, targets: Record<string, any>): void {
  const header = "# 由 gwprobe 控制台维护。key 不写在这里，放在 .env（通过 api_key_env 引用）。\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, header + stringify({ targets }), { mode: 0o600 });
}

/** 在 .env 中设置（或替换）一个变量，并同步到当前进程 */
export function setEnvVar(file: string, name: string, value: string): void {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error(`invalid env var name ${name}`);
  if (/[\r\n]/.test(value)) throw new Error("value must be a single line");
  mkdirSync(dirname(file), { recursive: true });
  const encoded = /[#\s"']/.test(value) ? JSON.stringify(value) : value;
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const matcher = new RegExp(`^\\s*(?:export\\s+)?${name}=`);
  const i = lines.findIndex((l) => matcher.test(l));
  if (i >= 0) lines[i] = `${name}=${encoded}`;
  else lines.splice(lines.length && lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${name}=${encoded}`);
  writeFileSync(file, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
  process.env[name] = value;
}

export function loadTargets(file: string, warn = true): Record<string, Target> {
  if (!existsSync(file)) return {};
  const raw = parse(readFileSync(file, "utf8"));
  if (raw == null) return {};
  if (!isObj(raw) || !isObj(raw.targets)) throw new Error(`${file}: expected a top-level "targets" mapping`);
  const out: Record<string, Target> = {};
  for (const [name, t] of Object.entries(raw.targets)) {
    if (!isObj(t) || typeof t.base_url !== "string") throw new Error(`target ${name}: base_url is required`);
    const api_key = t.api_key ?? (t.api_key_env ? process.env[t.api_key_env] : undefined);
    if (!api_key && warn) {
      console.error(`warning: target ${name} has no api key (${t.api_key_env ? `env ${t.api_key_env} is empty` : "set api_key or api_key_env"})`);
    }
    const pricing = sanitizeTargetPricing(t.pricing);
    out[name] = {
      name,
      base_url: t.base_url,
      api_key,
      protocols: t.protocols ?? Object.keys(t.models ?? {}),
      models: t.models ?? {},
      ...(pricing ? { pricing } : {}),
      headers: t.headers,
      paths: t.paths,
      anthropic_version: t.anthropic_version,
      upstream_mock: t.upstream_mock,
      timeout_ms: t.timeout_ms,
      claims: t.claims,
    };
  }
  return out;
}
