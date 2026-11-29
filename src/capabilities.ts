// 能力清单（capabilities/*.yaml）与覆盖 / 一致性检查。
//
// 清单回答"这个厂商在哪一代模型引入了什么、哪些部署面支持"，探针回答"我们有没有测它"。
// 两者通过探针里的 capability: <id> 连接；coverage 命令列出没有任何探针的能力，lint 命令检查引用是否悬空。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import type { Profile } from "./profiles.ts";
import type { Probe } from "./types.ts";
import { isObj } from "./util.ts";

export interface Capability {
  id: string;
  title?: string;
  vendor: string;
  surface?: string;
  /** 引入它的模型代际 / 日期 */
  since?: string;
  status?: "ga" | "beta" | "preview" | "deprecated";
  beta_header?: string | null;
  request_fields?: string[];
  /** 各部署面的可用性：ga | beta | no | unknown */
  availability?: Record<string, string>;
  source?: string;
  notes?: string;
  /** 额外手动关联的探针 id（也可以只在探针里写 capability:） */
  probes?: string[];
  /** 为什么只有接受度探针、写不出语义探针（缺什么前提）：覆盖报表会把它和"还没写"区分开 */
  semantic_blocked?: string;
  /** 明确不需要测试的理由（例如纯服务端计费项） */
  not_testable?: string;
  file?: string;
}

export function loadCapabilities(dirs: string[]): Capability[] {
  const out: Capability[] = [];
  const seen = new Set<string>();
  // links：{能力 id: [探针 id 或前缀*]}，让"已有探针 ↔ 能力"的关联集中放一处，不必逐个改探针文件
  const links: Record<string, string[]> = {};
  const visit = (p: string) => {
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) {
      for (const n of readdirSync(p).sort()) visit(join(p, n));
      return;
    }
    if (!/\.ya?ml$/.test(p)) return;
    const raw = parse(readFileSync(p, "utf8"));
    if (isObj(raw?.links)) for (const [k, v] of Object.entries(raw.links)) links[k] = [...(links[k] ?? []), ...(Array.isArray(v) ? (v as string[]) : [String(v)])];
    const list = Array.isArray(raw?.capabilities) ? raw.capabilities : [];
    for (const c of list) {
      if (!isObj(c) || typeof c.id !== "string" || typeof c.vendor !== "string") throw new Error(`${p}: each capability needs id and vendor`);
      if (seen.has(c.id)) throw new Error(`${p}: duplicate capability id ${c.id}`);
      seen.add(c.id);
      out.push({ ...(c as unknown as Capability), file: p });
    }
  };
  for (const d of dirs) visit(d);
  for (const c of out) if (links[c.id]) c.probes = [...(c.probes ?? []), ...links[c.id]!];
  const unknown = Object.keys(links).filter((id) => !seen.has(id));
  if (unknown.length) throw new Error(`links refer to unknown capabilities: ${unknown.join(", ")}`);
  return out;
}

/** 探针 id 匹配：精确，或含 * 的通配 */
export const matchesProbe = (pattern: string, id: string) => (pattern.includes("*") ? new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(id) : pattern === id);

const asList = (x: string | string[] | undefined): string[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

export interface CoverageRow {
  capability: Capability;
  probes: string[];
  /** accept_only：仅请求存在、成功/失败或 HTTP 状态；covered 至少有一个行为/内容断言。 */
  state: "covered" | "accept_only" | "uncovered" | "not_testable";
}

export function capabilityCoverage(caps: Capability[], probes: Probe[]): CoverageRow[] {
  return caps.map((c) => {
    const ids = new Set<string>();
    let semantic = false;
    for (const p of probes) {
      if (!asList(p.capability).includes(c.id) && !(c.probes ?? []).some((pat) => matchesProbe(pat, p.id))) continue;
      ids.add(p.id);
      const checks = [p.expect, p.expect_first, p.expect_each, ...Object.values(p.expect_by_protocol ?? {})];
      semantic ||= !!(p.limit || p.classify || p.twin || p.compare || checks.some((e) => e && Object.keys(e).some((k) => k !== "ok" && k !== "status")));
    }
    const known = [...ids];
    return { capability: c, probes: known, state: c.not_testable ? "not_testable" : semantic ? "covered" : known.length ? "accept_only" : "uncovered" };
  });
}

export interface LintIssue {
  level: "error" | "warn";
  where: string;
  message: string;
}

/** 协议前缀的自动信号命名空间 */
const AUTO_SIGNAL = /^(\*|openai_chat|anthropic_messages|openai_responses|gemini_generate)\.(hdr|resp|err|stream)\./;

export function lint(probes: Probe[], caps: Capability[], profiles: Profile[]): LintIssue[] {
  const issues: LintIssue[] = [];
  const capIds = new Set(caps.map((c) => c.id));
  const probeIds = new Set(probes.map((p) => p.id));
  const produced = new Set<string>();
  for (const p of probes) {
    for (const s of p.signals ?? []) produced.add(s.id);
    if (p.limit) produced.add(`limit.${p.limit.signal ?? p.id}`);
    if (p.expect_limit && !p.limit) issues.push({ level: "error", where: p.id, message: "expect_limit without limit" });
    if (p.limit && p.cost === "zero") issues.push({ level: "warn", where: p.id, message: "limit probes send many requests; cost should not be 'zero'" });
    for (const c of asList(p.capability)) if (!capIds.has(c)) issues.push({ level: "error", where: p.id, message: `unknown capability "${c}"` });
  }
  if (produced.has("anchor.tok.base")) {
    for (const sig of [...produced]) {
      const m = /^anchor\.tok\.([a-z0-9_-]+)$/.exec(sig);
      if (m && m[1] !== "base") {
        produced.add(`anchor.tok_delta.${m[1]}`);
        for (const proto of ["openai_chat", "anthropic_messages", "openai_responses", "gemini_generate"]) {
          produced.add(`anchor.tok_delta.${proto}.${m[1]}`);
        }
      }
    }
  }
  for (const c of caps) {
    for (const pat of c.probes ?? []) if (![...probeIds].some((id) => matchesProbe(pat, id))) issues.push({ level: "error", where: c.id, message: `capability links "${pat}" which matches no probe` });
  }
  for (const pr of profiles) {
    for (const r of pr.rules) {
      const base = r.signal.replace(/\.(bounded|reject_message)$/, "");
      if (AUTO_SIGNAL.test(r.signal) || produced.has(r.signal) || produced.has(base)) continue;
      issues.push({ level: "warn", where: pr.id, message: `rule signal "${r.signal}" is produced by no probe (dead rule)` });
    }
  }
  return issues;
}
