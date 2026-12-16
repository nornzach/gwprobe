// 包（pack）：一个目录 = 一组能力的全部测试资产。放进 packs/ 就被发现，不需要在任何地方注册。
//
//   packs/<name>/
//     pack.yaml        可选：name / description / vendor
//     probes/**.yaml   探针（可用 $gen、limit、http、signals、capability）
//     capabilities/    能力清单（capabilities/*.yaml）
//     profiles/        来源档案（profiles/*.yaml）
//     plugin.mjs       可选：export default (api) => { api.registerGenerator(...); api.registerOp(...) }
//
// 新模型代际出了新能力 = 在对应厂商的包里加几个 YAML；只有 YAML 表达不了的新"形态"才需要 plugin.mjs。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { registerGenerator } from "./gen.ts";
import { registerScript } from "./mock/scripts.ts";
import { registerOracleCheck } from "./oracle.ts";
import { registerOp } from "./profiles.ts";
import { registerSignalExtractor } from "./signals.ts";
import { isObj } from "./util.ts";

export interface Pack {
  name: string;
  dir: string;
  description?: string;
  vendor?: string;
  probesDir?: string;
  capabilitiesDir?: string;
  profilesDir?: string;
  plugin?: string;
}

export interface PluginApi {
  registerGenerator: typeof registerGenerator;
  registerOp: typeof registerOp;
  registerScript: typeof registerScript;
  registerSignalExtractor: typeof registerSignalExtractor;
  registerOracleCheck: typeof registerOracleCheck;
}

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

export function packRoots(extra: string[] = []): string[] {
  const env = (process.env.GWPROBE_PACKS ?? "").split(delimiter).filter(Boolean);
  return [...new Set(["packs", ...env, ...extra])];
}

export function discoverPacks(roots: string[]): Pack[] {
  const out: Pack[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!isDir(root)) continue;
    for (const n of readdirSync(root).sort()) {
      const dir = resolve(root, n);
      if (!isDir(dir) || n.startsWith("_") || n.startsWith(".")) continue;
      let meta: Record<string, any> = {};
      const mf = join(dir, "pack.yaml");
      if (existsSync(mf)) {
        const raw = parse(readFileSync(mf, "utf8"));
        if (isObj(raw)) meta = raw;
      }
      const name = String(meta.name ?? n);
      if (seen.has(name)) throw new Error(`duplicate pack name "${name}" (${dir})`);
      seen.add(name);
      const sub = (d: string) => (isDir(join(dir, d)) ? join(dir, d) : undefined);
      out.push({
        name,
        dir,
        description: meta.description,
        vendor: meta.vendor,
        probesDir: sub("probes"),
        capabilitiesDir: sub("capabilities"),
        profilesDir: sub("profiles"),
        plugin: existsSync(join(dir, "plugin.mjs")) ? join(dir, "plugin.mjs") : undefined,
      });
    }
  }
  return out;
}

const loadedPlugins = new Set<string>();

/** 在加载探针之前调用（幂等）：插件可注册生成器、比较算子、mock 剧本、信号抽取器与预言机检查 */
export async function loadPlugins(packs: Pack[]): Promise<void> {
  const api: PluginApi = { registerGenerator, registerOp, registerScript, registerSignalExtractor, registerOracleCheck };
  for (const p of packs) {
    if (!p.plugin) continue;
    const abs = resolve(p.plugin);
    if (loadedPlugins.has(abs)) continue;
    const mod = await import(pathToFileURL(abs).href);
    if (typeof mod.default !== "function") throw new Error(`${p.plugin}: default export must be a function (api) => void`);
    await mod.default(api);
    loadedPlugins.add(abs);
  }
}

export function filterPacks(all: Pack[], only?: string, exclude?: string): Pack[] {
  let out = all;
  if (only) {
    const names = only.split(",");
    for (const n of names) if (!all.some((p) => p.name === n)) throw new Error(`unknown pack "${n}" (have: ${all.map((p) => p.name).join(", ") || "none"})`);
    out = out.filter((p) => names.includes(p.name));
  }
  if (exclude) out = out.filter((p) => !exclude.split(",").includes(p.name));
  return out;
}
