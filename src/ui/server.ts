// Web 控制台后端：只监听本机。提供目标/探针配置、任务执行（SSE 进度）、历史报告与基线快照。
// key 只写入本地 .env，从不回传给浏览器。所有写操作要求自定义头 x-gwprobe，用来挡跨站请求。
import { createHash, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPlugins, type Pack } from "../packs.ts";
import { estimateCliEvalCost, estimateSuiteCost, sanitizePricing, sanitizeTargetPricing } from "../cost.ts";
import { caseWalkthrough } from "../case_walkthrough.ts";
import { effectiveFindings, reviewProbe } from "../probe_assessment.ts";
import { isGroupTestableSchemaProbe } from "../group_test.ts";
import { buildAgentReadiness, buildAuditLedger, buildCredibility, buildEvidenceBreakdown, buildLimitsComparison, buildTargetStats, confirmedFindings } from "../insights.ts";
import { PRESET_LIST } from "../presets.ts";
import { loadProfiles } from "../profiles.ts";
import { loadProbes, loadTargets, readTargetsRaw, setEnvVar, writeTargetsRaw } from "../config.ts";
import { renderHtml, renderMarkdown, type ReportData, summarizeRun, worstSeverity, writeReport } from "../report.ts";
import { buildCustomerReport } from "../customer_report.ts";
import { customerCss, customerHtml, customerMarkdown, customerPage, customerSummaryMarkdown } from "../customer_render.ts";
import { probeSkipReason } from "../runner.ts";
import { planFor, runSelfcheck, runSuite, selfcheckTargets, type SuiteEvent, type SuiteOptions } from "../suite.ts";
import { type Finding, PROTOCOLS, type Probe, type Protocol, type Target } from "../types.ts";
import { isObj } from "../util.ts";
import { EVAL_AGENTS, EVAL_SCENARIOS, runAgentEval, type AgentEvalResult } from "./agent_eval.ts";

export interface UiOptions {
  port: number;
  host: string;
  targetsFile: string;
  probesDir: string;
  /** 自动发现的包（探针来自各包的 probes 目录） */
  packs?: Pack[];
  /** 来源档案目录；给定后每次运行都输出来源归属 */
  profileDirs?: string[];
  outDir?: string;
  baselinesDir?: string;
  envFile?: string;
  evalDir?: string;
  evalVmDir?: string;
}

interface Job {
  id: string;
  kind: "run" | "selfcheck" | "agent_eval";
  status: "running" | "done" | "error" | "cancelled";
  events: object[];
  listeners: Set<http.ServerResponse>;
  controller: AbortController;
  report?: string;
  error?: string;
  index?: number;
  total?: number;
}

type PreparedJob = { kind: "run" | "selfcheck"; suite: SuiteOptions } | {
  kind: "agent_eval";
  agent: keyof typeof EVAL_AGENTS;
  protocol: Protocol;
  scenario: keyof typeof EVAL_SCENARIOS;
  level: string;
  target: Target;
};

const STATIC_DIR = fileURLToPath(new URL(".", import.meta.url));
function resolveWebDistDir(): string | undefined {
  for (const candidate of [join(STATIC_DIR, "..", "ui-web"), join(STATIC_DIR, "..", "..", "dist", "ui-web")]) {
    if (existsSync(join(candidate, "index.html"))) return resolve(candidate);
  }
  return undefined;
}
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const FORBIDDEN_NAMES = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const MAX_PROBE_MODELS_BYTES = 2 * 1024 * 1024;

function isSafeName(name: string): boolean {
  return SAFE_NAME.test(name) && !FORBIDDEN_NAMES.has(name) && !name.includes("..");
}

function safeChildDir(root: string, name: string): string {
  if (!isSafeName(name)) throw Object.assign(new Error("名称不合法"), { status: 400 });
  const base = resolve(root);
  const target = resolve(base, name);
  if (!target.startsWith(base + sep)) throw Object.assign(new Error("路径越界"), { status: 400 });
  return target;
}

async function readLimitedResponseText(res: Response, maxBytes: number): Promise<string | undefined> {
  if (!res.body) {
    const txt = await res.text();
    return Buffer.byteLength(txt) > maxBytes ? undefined : txt;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let total = 0;
  let out = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      out += dec.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return out + dec.decode();
}

function countFindings(fs: Iterable<Finding>) {
  const c: Record<string, number> = { S1: 0, S2: 0, S3: 0, S4: 0, inconclusive: 0 };
  for (const f of fs) c[f.label === "INCONCLUSIVE" ? "inconclusive" : f.severity]++;
  return c;
}

/** SSE 里只发紧凑摘要，完整数据在任务结束后按报告名拉取 */
function compactEvent(e: SuiteEvent, probes: ReadonlyMap<string, Probe>): object {
  if (e.type !== "run") return e;
  const r = e.run;
  const findings = effectiveFindings(probes.get(r.probe_id), r, e.findings);
  return {
    type: "run",
    phase: e.phase,
    index: e.index,
    total: e.total,
    probe_id: r.probe_id,
    target: r.target,
    protocol: r.protocol,
    skipped: r.skipped,
    summary: r.skipped ? undefined : summarizeRun(r),
    worst: worstSeverity(findings),
    verdict: reviewProbe(probes.get(r.probe_id), r, e.findings).verdict,
    counts: countFindings(findings),
    findings: findings.map((f) => ({ severity: f.severity, label: f.label, message: f.message })),
  };
}

function scopeTarget(target: Target) {
  const url = target.base_url ? new URL(target.base_url) : undefined;
  return { name: target.name, url: url ? url.origin + url.pathname : undefined, models: target.models, mock: !!target.upstream_mock };
}

function probeScope(job: SuiteOptions, selfcheck: boolean) {
  const plan = planFor(job.probes, job.protocols);
  const entries = job.probes.map((probe) => ({
    id: probe.id, title: probe.title, group: probe.group, description: probe.description, cost: probe.cost, oracle: probe.oracle,
    pack: probe.pack, scope: probe.scope,
    expect: probe.expect, expect_first: probe.expect_first, expect_each: probe.expect_each,
    expect_by_protocol: probe.expect_by_protocol && Object.fromEntries(Object.entries(probe.expect_by_protocol).filter(([protocol]) => job.protocols.includes(protocol as Protocol))),
    expect_rate: probe.expect_rate, compare: probe.compare, classify: probe.classify,
    reference: !selfcheck && probe.reference || undefined,
    limit: probe.limit, expect_limit: probe.expect_limit,
    turns: probe.agent ? probe.agent.max_turns ?? 8 : probe.followup ? 2 : 1,
    samples: Math.max(1, probe.samples ?? 1), twin: !!probe.twin,
    batched: !!job.groupTest && isGroupTestableSchemaProbe(probe),
    protocols: probe.protocols.filter((protocol) => job.protocols.includes(protocol)),
    target: 0, baseline: 0, skipped: 0,
  }));
  const byId = new Map(entries.map((p) => [p.id, p]));
  const live = job.baseline && "target" in job.baseline ? job.baseline.target : undefined;
  const snapshot = job.baseline && "dir" in job.baseline ? job.baseline.dir : undefined;
  const snapshotFiles = snapshot ? new Set(readdirSync(snapshot)) : undefined;
  const counts = { target: 0, baseline: 0, skipped: 0, fixed_requests: 0, adaptive_runs: 0 };
  const routes = [...(live ? [{ phase: "baseline" as const, name: live }] : []), ...job.targetNames.map((name) => ({ phase: "target" as const, name }))]
    .flatMap(({ phase, name }) => {
      const target = job.targets[name];
      const info = scopeTarget(target);
      const byProtocol = new Map<Protocol, { protocol: Protocol; runs: number; skips: Record<string, number>; skipped: number }>();
      for (const { probe, protocol } of plan) {
        let route = byProtocol.get(protocol);
        if (!route) {
          route = { protocol, runs: 0, skips: {}, skipped: 0 };
          byProtocol.set(protocol, route);
        }
        const entry = byId.get(probe.id)!;
        const reason = probeSkipReason(probe, target, protocol);
        if (reason) {
          route.skips[reason] = (route.skips[reason] ?? 0) + 1;
          route.skipped++;
          entry.skipped++;
          counts.skipped++;
        } else {
          route.runs++;
          entry[phase]++;
          counts[phase]++;
          if (entry.limit || entry.batched || entry.turns > 1) counts.adaptive_runs++;
          else counts.fixed_requests += probe.http ? 1 : entry.samples + Number(entry.twin);
        }
      }
      return [...byProtocol.values()].map((route) => ({ phase, ...info, ...route, model: info.models[route.protocol] }));
    });
  return {
    counts, entries, routes,
    snapshot: snapshotFiles && { name: snapshot!.split(/[\\/]/).at(-1), matches: plan.filter(({ probe, protocol }) => snapshotFiles.has(`${probe.id}.${protocol}.json`)).length, pairs: plan.length },
    concurrency: job.concurrency ?? 4, group_test: !!job.groupTest,
  };
}

function loadEnvFile(file: string): void {
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    process.env[key] = val;
  }
}

export function normalizeBaseUrl(raw: string): { base_url: string; detected_protocol?: Protocol } {
  let u = raw.trim().replace(/\/+$/, "");
  let detected_protocol: Protocol | undefined;
  const rules: [RegExp, Protocol | undefined][] = [
    [/\/v1\/chat\/completions$/i, "openai_chat"],
    [/\/v1\/responses$/i, "openai_responses"],
    [/\/v1\/messages$/i, "anthropic_messages"],
    [/\/v1$/i, undefined],
  ];
  for (const [re, proto] of rules) {
    if (re.test(u)) {
      u = u.replace(re, "").replace(/\/+$/, "");
      if (proto) detected_protocol = proto;
      break;
    }
  }
  return { base_url: u, ...(detected_protocol ? { detected_protocol } : {}) };
}

export async function startUi(o: UiOptions): Promise<{ url: string; close(): Promise<void> }> {
  const outDir = resolve(o.outDir ?? "out");
  const baselinesDir = resolve(o.baselinesDir ?? "baselines");
  const envFile = resolve(o.envFile ?? ".env");
  const evalDir = resolve(o.evalDir ?? "eval");
  const vmDir = o.evalVmDir && resolve(o.evalVmDir);
  // results.json 可达数十 MB；证据下钻每次点击都重新解析会卡住抽屉，按 mtime+size 缓存最近一份。
  let jobSeq = 0;
  const reportCache = new Map<string, ReportData>();
  const overviewCache = new Map<string, string>();
  const reportKey = (file: string) => {
    const st = statSync(file);
    return `${file}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
  };
  const loadReport = (file: string): ReportData => {
    const key = reportKey(file);
    const hit = reportCache.get(key);
    if (hit) {
      reportCache.delete(key);
      reportCache.set(key, hit);
      return hit;
    }
    const data = JSON.parse(readFileSync(file, "utf8")) as ReportData;
    reportCache.set(key, data);
    overviewCache.delete(key);
    while (reportCache.size > 3) reportCache.delete(reportCache.keys().next().value as string);
    return data;
  };
  const sendBig = (req: http.IncomingMessage, res: http.ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}) => {
    const gzip = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")) && body.length > 32768;
    const payload = gzip ? gzipSync(body) : Buffer.from(body);
    res.writeHead(status, { ...SEC_HEADERS, "content-type": type, "cache-control": "no-store", "accept-ranges": "none", ...(gzip ? { "content-encoding": "gzip" } : {}), ...extra });
    res.end(payload);
  };
  const canRunAgent = ["127.0.0.1", "::1", "localhost"].includes(o.host) && (vmDir
    ? ["gwprobe-eval-vm", "kernel", "root.squashfs"].every((file) => existsSync(join(vmDir, file)))
    : existsSync(join(evalDir, "Dockerfile")));
  loadEnvFile(envFile);
  if (o.packs?.length) await loadPlugins(o.packs);
  const jobs = new Map<string, Job>();
  let active: Job | undefined;

  const SEC_HEADERS: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
  const boundLoopback = LOOPBACK_HOSTS.has(o.host);
  const hostNameOf = (rawHost: string | undefined): string => {
    if (!rawHost) return "";
    if (rawHost.startsWith("[")) return rawHost.slice(1, rawHost.indexOf("]") > 0 ? rawHost.indexOf("]") : undefined).toLowerCase();
    return rawHost.split(":")[0]!.toLowerCase();
  };

  const fsSafeMessage = (e: any): string => {
    const code = e?.code;
    if (code === "ENAMETOOLONG") return "名称过长。";
    if (code === "EACCES" || code === "EPERM") return "没有权限写入该目录。";
    if (code === "ENOSPC") return "磁盘空间不足。";
    if (code === "ENOENT") return "目录或文件不存在。";
    return e instanceof Error ? e.message : String(e);
  };
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { ...SEC_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const MAX_BODY_BYTES = 2 * 1024 * 1024;
  const readBody = async (req: http.IncomingMessage): Promise<any> => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const c of req) {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > MAX_BODY_BYTES) throw Object.assign(new Error("request body too large (max 2 MiB)"), { status: 413 });
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw Object.assign(new Error("请求体不是合法的 JSON"), { status: 400 });
    }
  };

  const CACHE_TTL_MS = 5000;
  const MAX_JOBS = 40;
  let probesCache: { at: number; list: Probe[] } | undefined;
  function getProbes(): Probe[] {
    const now = Date.now();
    if (!probesCache || now - probesCache.at > CACHE_TTL_MS) {
      probesCache = { at: now, list: loadProbes(o.probesDir, o.packs ?? []) };
    }
    return probesCache.list;
  }

  function configPayload() {
    const raw = readTargetsRaw(o.targetsFile);
    const resolved = loadTargets(o.targetsFile, false);
    const targets = Object.entries(raw).map(([name, t]) => ({
      name,
      base_url: t.base_url,
      protocols: resolved[name]?.protocols ?? [],
      models: t.models ?? {},
      pricing: sanitizeTargetPricing(t.pricing) ?? {},
      paths: t.paths ?? {},
      api_key_env: t.api_key_env,
      anthropic_version: t.anthropic_version,
      upstream_mock: t.upstream_mock,
      key_set: !!resolved[name]?.api_key,
      key_inline: !!t.api_key,
    }));
    const allProbes = getProbes();
    const probes = allProbes.map((p) => ({
      id: p.id,
      group: p.group,
      title: p.title,
      description: p.description,
      protocols: p.protocols,
      oracle: p.oracle,
      cost: p.cost,
      mock_script: p.mock_script,
      turns: p.agent ? (p.agent.max_turns ?? 8) : p.followup ? 2 : 1,
      samples: p.samples ?? 1,
      mock_only: !!p.mock_only,
      classify: p.classify,
      pack: p.pack,
      scope: p.scope,
      limit: !!p.limit,
      file: p.file,
    }));
    const presets = PRESET_LIST.map((ps) => ({
      id: ps.id,
      title: ps.title,
      description: ps.description,
      protocols: ps.protocols,
      probes: allProbes.filter((p) => (ps.allowHighCost || p.cost !== "high") && ps.match(p)).map((p) => p.id),
    }));
    return { targets, probes, protocols: PROTOCOLS, presets, data_dir: outDir,
      agent_eval: canRunAgent ? EVAL_SCENARIOS : undefined,
      agent_eval_agents: EVAL_AGENTS,
      agent_eval_runtime: canRunAgent ? vmDir ? "vm" : "docker" : undefined };
  }

  function listReports() {
    if (!existsSync(outDir)) return [];
    return readdirSync(outDir)
      .filter((n) => existsSync(join(outDir, n, "meta.json")) || existsSync(join(outDir, n, "results.json")) || existsSync(join(outDir, n, "agent-eval.json")))
      .map((name) => {
        try {
          const agentFile = join(outDir, name, "agent-eval.json");
          if (existsSync(agentFile)) {
            const result = JSON.parse(readFileSync(agentFile, "utf8")) as AgentEvalResult;
            return { name, started: result.started, finished: result.finished, agent_eval: result };
          }
          const metaFile = join(outDir, name, "meta.json");
          if (existsSync(metaFile)) {
            const meta = JSON.parse(readFileSync(metaFile, "utf8")) as { started: string; finished: string; targets: string[]; baseline?: string; runs: number; cancelled?: boolean };
            return { name, ...meta };
          }
          const file = join(outDir, name, "results.json");
          // 旧报告可能没有 meta.json：一次性解析（走 loadReport 缓存）并补写，保证首屏计数/目标/基线按钮正确，而不是先显示 0。
          const d = loadReport(file);
          const meta = { started: d.started, finished: d.finished, targets: d.targets, runs: d.runs.length, ...(d.cancelled ? { cancelled: true } : {}) };
          writeFileSync(metaFile, JSON.stringify(meta, null, 2), { mode: 0o600 });
          return { name, ...meta };
        } catch {
          return undefined;
        }
      })
      .filter(Boolean)
      .sort((a, b) => (b!.started ?? "").localeCompare(a!.started ?? ""));
  }

  function listBaselines() {
    if (!existsSync(baselinesDir)) return [];
    return readdirSync(baselinesDir)
      .filter((n) => existsSync(join(baselinesDir, n, "index.json")))
      .map((name) => {
        try {
          return { name, path: join(baselinesDir, name), ...JSON.parse(readFileSync(join(baselinesDir, name, "index.json"), "utf8")) };
        } catch {
          return undefined;
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(b!.created ?? "").localeCompare(String(a!.created ?? "")));
  }

  function emit(job: Job, ev: object) {
    job.events.push(ev);
    const line = `data: ${JSON.stringify(ev)}\n\n`;
    for (const l of [...job.listeners]) {
      if (l.destroyed || l.writableEnded) {
        job.listeners.delete(l);
        continue;
      }
      try {
        l.write(line);
      } catch {
        job.listeners.delete(l);
      }
    }
  }

  function launchJob(kind: Job["kind"], work: (job: Job) => Promise<void>): Job {
    for (const [oldId, oldJob] of jobs) {
      if (jobs.size < MAX_JOBS) break;
      if (oldJob.status !== "running") jobs.delete(oldId);
    }
    const job: Job = { id: `${stamp()}-${++jobSeq}`, kind, status: "running", events: [], listeners: new Set(), controller: new AbortController() };
    jobs.set(job.id, job);
    active = job;
    void work(job).catch((error) => {
      if (job.controller.signal.aborted) {
        job.status = "cancelled";
        emit(job, { type: "done", status: job.status });
      } else {
        job.status = "error";
        job.error = error instanceof Error ? error.message : String(error);
        emit(job, { type: "error", message: job.error });
      }
    }).finally(() => {
      for (const listener of job.listeners) listener.end();
      job.listeners.clear();
      if (job.events.length > 240) job.events = [job.events[0]!, ...job.events.slice(-200)];
    });
    return job;
  }

  function prepareJob(body: any): PreparedJob {
    const kind = body.kind === "agent_eval" ? "agent_eval" : body.kind === "selfcheck" ? "selfcheck" : "run";
    const protocols: Protocol[] = [...new Set<Protocol>((Array.isArray(body.protocols) && body.protocols.length ? body.protocols : PROTOCOLS)
      .filter((p: Protocol) => PROTOCOLS.includes(p)))];
    const savedTargets = kind === "selfcheck" ? {} : loadTargets(o.targetsFile, false);
    const allTargets: Record<string, Target> = { ...savedTargets };
    let targetNames = Array.isArray(body.targets) ? [...new Set<string>(body.targets)] : [];

    if (kind !== "selfcheck" && isObj(body.inline_target)) {
      const it = body.inline_target;
      if (typeof it.base_url !== "string" || !/^https?:\/\//i.test(it.base_url.trim())) {
        throw Object.assign(new Error("base_url 必须以 http(s):// 开头"), { status: 400 });
      }
      const { base_url } = normalizeBaseUrl(it.base_url);
      if (!URL.canParse(base_url)) throw Object.assign(new Error("Base URL 格式不合法"), { status: 400 });
      let name = typeof it.name === "string" ? it.name.trim() : "";
      if (!isSafeName(name)) {
        try {
          name = new URL(base_url).hostname.replace(/[^A-Za-z0-9._-]/g, "-") || "quick-target";
        } catch {
          name = "quick-target";
        }
      }
      const stem = name;
      for (let n = 2; Object.hasOwn(allTargets, name); n++) name = `${stem}-${n}`;
      const models: Partial<Record<Protocol, string>> = {};
      const defaultModel = typeof it.model === "string" ? it.model.trim() : "";
      for (const p of protocols) {
        const m = typeof it.models?.[p] === "string" ? it.models[p].trim() : defaultModel;
        if (m) models[p] = m;
      }
      const enabled = protocols.filter((p) => !!models[p]);
      if (!enabled.length) throw Object.assign(new Error("请填写 Model ID"), { status: 400 });
      let inlinePricing = sanitizeTargetPricing(it.pricing);
      if (!inlinePricing) {
        const flatPricing = sanitizePricing(it.pricing);
        if (flatPricing) inlinePricing = Object.fromEntries(enabled.map((p) => [p, flatPricing]));
      }
    const rawPaths = isObj(it.paths)
      ? Object.fromEntries(Object.entries(it.paths).filter(([k, v]) => PROTOCOLS.includes(k as Protocol) && typeof v === "string" && v.trim()))
      : undefined;
      allTargets[name] = {
        name,
        base_url,
        ...(typeof it.api_key === "string" && it.api_key.trim() ? { api_key: it.api_key.trim() } : {}),
        protocols: enabled,
        models,
        ...(inlinePricing ? { pricing: inlinePricing } : {}),
        ...(rawPaths && Object.keys(rawPaths).length ? { paths: rawPaths } : {}),
        ...(typeof it.anthropic_version === "string" && it.anthropic_version.trim() ? { anthropic_version: it.anthropic_version.trim() } : {}),
      };
      targetNames = [name];
    }

    if (kind !== "selfcheck" && isObj(body.pricing_overrides)) {
      for (const [tName, rawProtoMap] of Object.entries(body.pricing_overrides)) {
        const existing = allTargets[tName];
        if (!existing) continue;
        const overridePricing = sanitizeTargetPricing(rawProtoMap);
        if (!overridePricing) continue;
        allTargets[tName] = {
          ...existing,
          pricing: { ...(existing.pricing ?? {}), ...overridePricing },
        };
      }
    }

    if (kind === "agent_eval") {
      if (!canRunAgent) throw Object.assign(new Error("真实 CLI 评测需要本机控制台和评测运行环境"), { status: 400 });
      const agent = typeof body.agent === "string" && Object.hasOwn(EVAL_AGENTS, body.agent) ? body.agent as keyof typeof EVAL_AGENTS : undefined;
      const scenario = body.scenario ?? "config-port";
      const level = typeof body.level === "string" && body.level ? body.level : "default";
      if (!agent) throw Object.assign(new Error("请选择支持的 CLI"), { status: 400 });
      if (typeof scenario !== "string" || !Object.hasOwn(EVAL_SCENARIOS, scenario)) throw Object.assign(new Error("未知的 CLI 评测场景"), { status: 400 });
      if (!(EVAL_AGENTS[agent].levels as readonly string[]).includes(level)) throw Object.assign(new Error("该客户端不支持此 Thinking 等级"), { status: 400 });
      const { protocol } = EVAL_AGENTS[agent];
      const target = targetNames.length === 1 && Object.hasOwn(allTargets, targetNames[0]) ? allTargets[targetNames[0]] : undefined;
      if (!target?.protocols.includes(protocol) || !target.models[protocol]) throw Object.assign(new Error(`请选择一个配置了 ${protocol} 模型的目标`), { status: 400 });
      return { kind, agent, protocol, scenario: scenario as keyof typeof EVAL_SCENARIOS, level, target } as const;
    }
    if (!protocols.length) throw Object.assign(new Error("请选择协议"), { status: 400 });
    if (kind === "run" && !targetNames.length) throw Object.assign(new Error("至少选择一个目标"), { status: 400 });
    for (const name of targetNames) if (!Object.hasOwn(allTargets, name)) throw Object.assign(new Error(`目标 ${name} 已不存在`), { status: 400 });
    if (kind === "run" && Array.isArray(body.probes) && body.probes.length === 0) throw Object.assign(new Error("没有选中任何探针"), { status: 400 });
    const ids = new Set<string>(Array.isArray(body.probes) ? body.probes : []);
    const probes = getProbes().filter((p) => !ids.size || ids.has(p.id));
    if (!probes.length) throw Object.assign(new Error("没有选中任何探针"), { status: 400 });
    let baseline: SuiteOptions["baseline"];
    if (kind === "run" && body.baseline) {
      if (!Object.hasOwn(savedTargets, body.baseline)) throw Object.assign(new Error("实时基线目标已不存在"), { status: 400 });
      baseline = { target: String(body.baseline) };
    } else if (kind === "run" && body.baseline_dir) {
      const name = String(body.baseline_dir);
      const dir = safeChildDir(baselinesDir, name);
      if (!existsSync(join(dir, "index.json"))) throw Object.assign(new Error("基线快照已不存在"), { status: 400 });
      baseline = { dir };
    }
    const concurrency = Number(body.concurrency);
    const suite = kind === "selfcheck" ? { ...selfcheckTargets(""), probes, protocols } : {
      targets: allTargets, targetNames, baseline, probes, protocols,
      concurrency: Number.isFinite(concurrency) && concurrency >= 1 ? Math.min(Math.floor(concurrency), 16) : undefined,
      groupTest: !!body.group_test,
    };
    return { kind, suite } as const;
  }

  function previewJob(job: PreparedJob) {
    const scope = job.kind === "agent_eval" ? {
      kind: job.kind, protocol: job.protocol, agent: EVAL_AGENTS[job.agent].title, scenario: job.scenario, level: job.level,
      task: EVAL_SCENARIOS[job.scenario], target: scopeTarget(job.target), runtime: vmDir ? "vm" : "docker",
      cost_estimate: estimateCliEvalCost(job.scenario, job.target, job.protocol),
    } : {
      kind: job.kind,
      ...probeScope(job.suite, job.kind === "selfcheck"),
      cost_estimate: estimateSuiteCost(job.suite, job.kind === "selfcheck"),
    };
    return { ...scope, revision: createHash("sha256").update(JSON.stringify(scope)).digest("hex") };
  }

  function startJob(body: any): Job {
    if (active?.status === "running") throw Object.assign(new Error("已有任务在运行"), { status: 409 });
    const job = prepareJob(body);
    const { kind } = job;
    if (body.revision !== undefined) {
      const current = previewJob(job);
      if (current.revision !== body.revision) throw Object.assign(new Error("测试范围已变化，请重新预览"), { status: 409 });
      if ("counts" in current && current.counts.target === 0) throw Object.assign(new Error("当前选择没有可执行的目标项"), { status: 400 });
    }
    if (kind === "agent_eval") {
      return launchJob(kind, async (task) => {
        const { target, agent, scenario, level } = job;
        const data = await runAgentEval(evalDir, { target, agent, scenario, level }, task.controller.signal, (message) => emit(task, { type: "stage", message }), vmDir);
        task.report = `${task.id}-${agent}-${data.runtime}`;
        const dir = join(outDir, task.report);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "agent-eval.json"), JSON.stringify(data, null, 2), { mode: 0o600 });
        task.status = "done";
        emit(task, { type: "done", status: task.status, report: task.report, verdict: data.status });
      });
    }
    const { suite } = job;
    return launchJob(kind, async (job) => {
      const probes = new Map(suite.probes.map(p => [p.id, p]));
      const onEvent = (e: SuiteEvent) => {
        const c = compactEvent(e, probes) as { type?: string; index?: number; total?: number };
        if (c.type === "run") { job.index = c.index; job.total = c.total; }
        emit(job, c);
      };
      const data = await (kind === "selfcheck"
        ? runSelfcheck(suite.probes, suite.protocols, onEvent, job.controller.signal)
        : runSuite({ ...suite, profiles: loadProfiles(o.profileDirs ?? []), onEvent, signal: job.controller.signal }));
      const name = `${job.id}-${kind === "selfcheck" ? "selfcheck" : suite.targetNames.join("+")}`.replace(/[^A-Za-z0-9._+-]/g, "_").slice(0, 120);
      writeReport(join(outDir, name), data);
      job.report = name;
      job.status = data.cancelled ? "cancelled" : "done";
      emit(job, { type: "done", status: job.status, report: name, counts: countFindings(confirmedFindings(data)), final: { index: job.index ?? 0, total: job.total ?? 0 } });
    });
  }

  function saveTarget(name: string, body: any) {
    if (!isSafeName(name)) throw Object.assign(new Error("目标名只能包含字母、数字、. _ -（且不能以符号开头或含 ..）"), { status: 400 });
    const rawUrl = typeof body.base_url === "string" ? body.base_url.trim() : "";
    if (!/^https?:\/\//i.test(rawUrl) || !URL.canParse(rawUrl)) throw Object.assign(new Error("base_url 必须是合法的 http(s):// 地址"), { status: 400 });
    const protocols = (Array.isArray(body.protocols) ? body.protocols : []).filter((p: Protocol) => PROTOCOLS.includes(p));
    const clean = (m: unknown) => (isObj(m) ? Object.fromEntries(Object.entries(m).filter(([k, v]) => PROTOCOLS.includes(k as Protocol) && typeof v === "string" && v.trim())) : {});
    const all = readTargetsRaw(o.targetsFile);
    const prev = all[name] ?? {};
    const envName = (typeof body.api_key_env === "string" && body.api_key_env.trim()) || prev.api_key_env || `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
    // 先校验 env 变量名再落盘：否则 YAML 已写入而 .env 失败，留下半保存的目标。
    if (!/^[A-Z_][A-Z0-9_]*$/.test(envName)) throw Object.assign(new Error(`key 环境变量名 ${envName} 不合法：需以大写字母或下划线开头，仅含大写字母、数字、下划线。`), { status: 400 });
    const t: Record<string, unknown> = { base_url: normalizeBaseUrl(rawUrl).base_url, api_key_env: envName, protocols, models: clean(body.models) };
    if (prev.headers) t.headers = prev.headers;
    if (prev.timeout_ms !== undefined) t.timeout_ms = prev.timeout_ms;
    if (prev.claims) t.claims = prev.claims;
    const pricing = sanitizeTargetPricing(body.pricing);
    if (pricing) t.pricing = pricing;
    const paths = clean(body.paths);
    if (Object.keys(paths).length) t.paths = paths;
    if (body.anthropic_version) t.anthropic_version = String(body.anthropic_version);
    if (body.upstream_mock_url) t.upstream_mock = { journal_url: String(body.upstream_mock_url) };
    const trimmedKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
    if (prev.api_key && !trimmedKey) t.api_key = prev.api_key; // 例如 mock 的写死 key
    if (trimmedKey) {
      try {
        setEnvVar(envFile, envName, trimmedKey);
      } catch (err) {
        throw Object.assign(new Error(err instanceof Error ? err.message : String(err)), { status: 400 });
      }
    }
    all[name] = t;
    writeTargetsRaw(o.targetsFile, all);
  }

  function saveBaseline(reportName: string, target: string, name: string) {
    const reportDir = safeChildDir(outDir, reportName);
    const dir = safeChildDir(baselinesDir, name);
    const d = loadReport(join(reportDir, "results.json"));
    const runs = d.runs.filter((r) => r.target === target);
    if (!runs.length) throw Object.assign(new Error(`报告里没有目标 ${target} 的结果`), { status: 400 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 快照必须恰好等于本次运行：清掉旧探针记录，否则少跑的探针会残留在基线里。
    for (const f of readdirSync(dir)) if (f.endsWith(".json")) unlinkSync(join(dir, f));
    for (const r of runs) writeFileSync(join(dir, `${r.probe_id}.${r.protocol}.json`), JSON.stringify(r, null, 2), { mode: 0o600 });
    writeFileSync(join(dir, "index.json"), JSON.stringify({ target, created: d.finished, from_report: reportName, runs: runs.length }, null, 2), { mode: 0o600 });
  }

  const server = http.createServer(async (req, res) => {
    let m = req.method ?? "GET";
    const isHead = m === "HEAD";
    if (isHead) {
      m = "GET";
      const end = res.end.bind(res);
      res.end = (() => end()) as typeof res.end;
    }
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://ui");
      } catch {
        return send(res, 400, { error: "bad request url" });
      }
      const p = url.pathname;
      const reqHost = hostNameOf(req.headers.host);
      if (boundLoopback && reqHost && !LOOPBACK_HOSTS.has(reqHost)) {
        return send(res, 403, { error: "forbidden host header" });
      }
      if (typeof req.headers.origin === "string" && req.headers.origin) {
        let originHost = "";
        try { originHost = new URL(req.headers.origin).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch {}
        const allowed = boundLoopback ? LOOPBACK_HOSTS.has(originHost) : Boolean(reqHost && originHost === reqHost);
        if (!allowed) return send(res, 403, { error: "cross-origin request blocked" });
      }
      if (m !== "GET" && req.headers["x-gwprobe"] !== "1") return send(res, 403, { error: "missing x-gwprobe header" });

      // 静态页面：优先托管现代化编译产物 dist/ui-web，兼容回退到旧版静态文件
      if (m === "GET" && p === "/customer.css") {
        res.writeHead(200, { ...SEC_HEADERS, "content-type": MIME[".css"], "cache-control": "no-store" });
        return res.end(customerCss);
      }
      const webDir = resolveWebDistDir();
      if (m === "GET" && webDir) {
        if (p === "/" || p === "/index.html") {
          const indexFile = join(webDir, "index.html");
          res.writeHead(200, { ...SEC_HEADERS, "content-type": MIME[".html"], "cache-control": "no-store" });
          return res.end(readFileSync(indexFile));
        }
        if (p.startsWith("/assets/") || /^\/[^/]+\.(svg|png|ico|json|js|css|woff2)$/.test(p)) {
          const rel = p.slice(1);
          const candidate = resolve(webDir, rel);
          if (candidate.startsWith(webDir + sep) && existsSync(candidate) && statSync(candidate).isFile()) {
            const isHashed = p.startsWith("/assets/");
            res.writeHead(200, {
              ...SEC_HEADERS,
              "content-type": MIME[extname(candidate)] ?? "application/octet-stream",
              "cache-control": isHashed ? "public, max-age=31536000, immutable" : "no-store",
            });
            return res.end(readFileSync(candidate));
          }
        }
      }
      if (m === "GET" && (p === "/" || p === "/legacy" || /^\/(app\.js|app\.css|theme\.css|case_explorer\.js|ui_utils\.js|ui_targets\.js|ui_run\.js|ui_results\.js|ui_drawer\.js)$/.test(p))) {
        const file = join(STATIC_DIR, p === "/" || p === "/legacy" ? "index.html" : p.slice(1));
        res.writeHead(200, { ...SEC_HEADERS, "content-type": MIME[extname(file)] ?? "text/plain", "cache-control": "no-store" });
        return res.end(readFileSync(file));
      }

      if (m === "GET" && p === "/api/config") return send(res, 200, configPayload());

      if (m === "POST" && p === "/api/probe-models") {
        const b = await readBody(req);
        if (typeof b.base_url !== "string" || !/^https?:\/\//i.test(b.base_url.trim())) {
          return send(res, 200, { ok: false, error: "base_url 必须以 http(s):// 开头" });
        }
        const { base_url, detected_protocol } = normalizeBaseUrl(b.base_url);
        const proto: Protocol | undefined = PROTOCOLS.includes(b.protocol) ? b.protocol : detected_protocol;
        const key = typeof b.api_key === "string" ? b.api_key.trim() : "";
        const urlEndpoint = proto === "gemini_generate" ? `${base_url}/v1beta/models` : `${base_url}/v1/models`;
        const headers: Record<string, string> = { accept: "application/json" };
        if (key) {
          if (proto === "gemini_generate") headers["x-goog-api-key"] = key;
          else {
            headers.authorization = `Bearer ${key}`;
            headers["x-api-key"] = key;
            headers["anthropic-version"] = "2023-06-01";
          }
        }
        try {
          // 禁用自动跨源重定向，防止 Undici 将 x-api-key / x-goog-api-key 泄漏给第三方跳转域名
          const upstream = await fetch(urlEndpoint, { headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
          if (upstream.status >= 300 && upstream.status < 400) {
            return send(res, 200, {
              ok: false,
              status: upstream.status,
              error: `上游返回重定向 HTTP ${upstream.status}，出于密钥安全未自动跟随`,
              normalized_base_url: base_url,
              detected_protocol,
            });
          }
          const rawText = await readLimitedResponseText(upstream, MAX_PROBE_MODELS_BYTES);
          if (rawText === undefined) {
            return send(res, 200, {
              ok: false,
              status: upstream.status,
              error: "模型列表响应过大（超过 2 MiB）",
              normalized_base_url: base_url,
              detected_protocol,
            });
          }
          let json: any;
          try { json = JSON.parse(rawText); } catch { json = undefined; }
          if (!upstream.ok) {
            return send(res, 200, {
              ok: false,
              status: upstream.status,
              error: json?.error?.message || `HTTP ${upstream.status}`,
              normalized_base_url: base_url,
              detected_protocol,
            });
          }
          const ids = new Set<string>();
          const model_pricing: Record<string, ReturnType<typeof sanitizePricing>> = {};
          const extractModelPricing = (id: string, p: unknown) => {
            if (!isObj(p)) return;
            const scale = (rawVal: unknown): number | undefined => {
              const v = typeof rawVal === "number" ? rawVal : typeof rawVal === "string" && rawVal.trim() !== "" ? Number(rawVal) : NaN;
              if (!Number.isFinite(v) || v < 0) return undefined;
              // OpenRouter 等 /v1/models 返回每 token 美元单价，换算成 $/M tokens
              return +(v * 1_000_000).toFixed(6);
            };
            const cleaned = sanitizePricing({
              prompt: scale(p.prompt),
              completions: scale(p.completion ?? p.completions),
              cache_read: scale(p.input_cache_read ?? p.cache_read),
              cache_write: scale(p.input_cache_write ?? p.cache_write),
            });
            if (cleaned) model_pricing[id] = cleaned;
          };
          if (Array.isArray(json?.data)) {
            for (const x of json.data) {
              if (typeof x?.id === "string" && x.id) {
                ids.add(x.id);
                if (x.pricing) extractModelPricing(x.id, x.pricing);
              }
            }
          }
          if (Array.isArray(json?.models)) {
            for (const x of json.models) {
              if (typeof x?.name === "string" && x.name) {
                const id = x.name.replace(/^models\//, "");
                ids.add(id);
                if (x.pricing) extractModelPricing(id, x.pricing);
              }
            }
          }
          return send(res, 200, {
            ok: true,
            models: [...ids].sort((a, b) => a.localeCompare(b)),
            ...(Object.keys(model_pricing).length ? { model_pricing } : {}),
            normalized_base_url: base_url,
            detected_protocol,
          });
        } catch (err: any) {
          return send(res, 200, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            normalized_base_url: base_url,
            detected_protocol,
          });
        }
      }

      let mt = /^\/api\/targets\/([^/]+)$/.exec(p);
      if (mt && (m === "PUT" || m === "DELETE")) {
        let targetName: string;
        try { targetName = decodeURIComponent(mt[1]); } catch { return send(res, 400, { error: "bad name" }); }
        if (m === "PUT") {
          saveTarget(targetName, await readBody(req));
          return send(res, 200, configPayload());
        }
        const all = readTargetsRaw(o.targetsFile);
        delete all[targetName];
        writeTargetsRaw(o.targetsFile, all);
        return send(res, 200, configPayload());
      }

      if (m === "POST" && p === "/api/jobs/preview") {
        const body = await readBody(req);
        if (body.kind !== "agent_eval" && (!Array.isArray(body.probes) || !body.probes.length || !Array.isArray(body.protocols) || !body.protocols.length)) {
          return send(res, 400, { error: "请选择探针和协议" });
        }
        return send(res, 200, previewJob(prepareJob(body)));
      }
      if (m === "POST" && p === "/api/jobs") {
        const job = startJob(await readBody(req));
        return send(res, 200, { id: job.id });
      }
      if (m === "GET" && p === "/api/jobs/current") {
        return send(res, 200, active ? { id: active.id, kind: active.kind, status: active.status, report: active.report } : null);
      }
      mt = /^\/api\/jobs\/([^/]+)\/(events|cancel)$/.exec(p);
      if (mt) {
        const job = jobs.get(mt[1]);
        if (!job) return send(res, 404, { error: "no such job" });
        if (isHead) return send(res, 405, { error: "method not allowed" });
        if (mt[2] === "cancel") {
          if (m !== "POST") return send(res, 405, { error: "method not allowed" });
          if (job.status !== "running") return send(res, 409, { error: "任务已结束" });
          job.controller.abort();
          return send(res, 200, { ok: true });
        }
        if (m !== "GET") return send(res, 405, { error: "method not allowed" });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        for (const ev of job.events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        if (job.status !== "running") return res.end();
        job.listeners.add(res);
        req.on("close", () => job.listeners.delete(res));
        return;
      }

      if (m === "GET" && p === "/api/reports") return send(res, 200, listReports());
      mt = /^\/api\/reports\/([^/]+)(\/(?:report|customer)\.(?:md|html)|\/summary\.md|\/overview|\/evidence|\/baseline)?$/.exec(p);
      if (mt) {
        let name: string;
        try { name = decodeURIComponent(mt[1]); } catch { return send(res, 400, { error: "bad name" }); }
        if (!isSafeName(name)) return send(res, 400, { error: "bad name" });
        const reportDir = safeChildDir(outDir, name);
        const agentFile = join(reportDir, "agent-eval.json");
        if (existsSync(agentFile)) {
          if (m !== "GET" || mt[2] && mt[2] !== "/overview") return send(res, 400, { error: "CLI 任务报告使用独立的 JSON 记录" });
          return send(res, 200, JSON.parse(readFileSync(agentFile, "utf8")));
        }
        if (mt[2] === "/baseline" && m !== "POST") return send(res, 405, { error: "method not allowed" });
        if (mt[2] === "/baseline" && m === "POST") {
          const b = await readBody(req);
          const snapName = typeof b.name === "string" ? b.name.trim() : "";
          if (!snapName || snapName.length > 64 || !isSafeName(snapName)) return send(res, 400, { error: "快照名称需为 1–64 个字母、数字、. _ -" });
          saveBaseline(name, String(b.target), snapName);
          return send(res, 200, listBaselines());
        }
        const file = join(reportDir, "results.json");
        if (!existsSync(file)) return send(res, 404, { error: "no such report" });
        if (m !== "GET") return send(res, 405, { error: "method not allowed" });
        const data = loadReport(file);
        if (mt[2] === "/overview") {
          const key = reportKey(file);
          let payload = overviewCache.get(key);
          if (!payload) {
            const stats = buildTargetStats(data);
            const brief = buildCustomerReport(data, stats);
            payload = JSON.stringify({
              started: data.started, finished: data.finished, targets: data.targets, cancelled: data.cancelled,
              insights: {
                customer_report: brief,
                stats,
                readiness: buildAgentReadiness(data, stats),
                customer_html: customerHtml(brief, true),
                ledger: buildAuditLedger(data),
                credibility: buildCredibility(data),
                attribution: data.attribution,
                gateway: data.gateway,
                limits: buildLimitsComparison(data).map(({ probe_id, title, cells }) => ({
                  probe_id, title,
                  cells: Object.values(cells).map(({ target, protocol, display }) => ({ target, protocol, display })),
                })),
              },
            });
            overviewCache.set(key, payload);
            while (overviewCache.size > 6) overviewCache.delete(overviewCache.keys().next().value as string);
          }
          return sendBig(req, res, 200, "application/json; charset=utf-8", payload);
        }
        if (mt[2] === "/evidence") {
          const id = url.searchParams.get("probe"), protocol = url.searchParams.get("protocol"), target = url.searchParams.get("target");
          const matches = (r: { probe_id: string; protocol: Protocol; target: string }) => r.probe_id === id && r.protocol === protocol && r.target === target;
          const run = data.runs.find(matches);
          if (!run) return send(res, 404, { error: "未找到该次运行" });
          const probe = data.probes?.find((p) => p.id === id);
          const findings = data.findings.filter(matches);
          const review = reviewProbe(probe, run, findings);
          return send(res, 200, { run, probe, findings, review, walkthrough: caseWalkthrough(probe, run, review) });
        }
        if (!mt[2]) {
          const stats = buildTargetStats(data);
          const payload = {
            ...data,
            insights: {
              customer_html: customerHtml(buildCustomerReport(data, stats), true),
              credibility: buildCredibility(data),
              stats,
              readiness: buildAgentReadiness(data, stats),
              limits: buildLimitsComparison(data),
              evidence: buildEvidenceBreakdown(data),
              ledger: buildAuditLedger(data),
            },
          };
          return send(res, 200, payload);
        }
        const html = mt[2].endsWith(".html");
        const type = `${html ? "text/html" : "text/markdown"}; charset=utf-8`;
        const disp = `${html ? "inline" : "attachment"}; filename="${mt[2].slice(1)}"`;
        if (mt[2] === "/summary.md") {
          return sendBig(req, res, 200, type, customerSummaryMarkdown(buildCustomerReport(data)), { "content-disposition": disp });
        }
        if (mt[2].startsWith("/customer.")) {
          const brief = buildCustomerReport(data);
          return sendBig(req, res, 200, type, html ? customerPage(brief) : customerMarkdown(brief), { "content-disposition": disp });
        }
        return sendBig(req, res, 200, type, html ? renderHtml(data) : renderMarkdown(data), { "content-disposition": disp });
      }
      if (m === "GET" && p === "/api/baselines") return send(res, 200, listBaselines());

      send(res, 404, { error: `no route ${m} ${p}` });
    } catch (e: any) {
      send(res, e?.status ?? 500, { error: fsSafeMessage(e) });
    }
  });

  await new Promise<void>((ok, fail) => {
    const onErr = (err: Error) => fail(err);
    server.once("error", onErr);
    server.listen(o.port, o.host, () => {
      server.off("error", onErr);
      ok();
    });
  });
  const addr = server.address() as AddressInfo;
  const displayHost = addr.family === "IPv6" || addr.address.includes(":") ? `[${addr.address}]` : addr.address;
  return { url: `http://${displayHost}:${addr.port}`, close: () => {
    if (active?.status === "running") active.controller.abort();
    for (const job of jobs.values()) {
      for (const l of job.listeners) try { l.end(); } catch {}
      job.listeners.clear();
    }
    server.closeAllConnections?.();
    return new Promise<void>((ok) => server.close(() => ok()));
  } };
}

