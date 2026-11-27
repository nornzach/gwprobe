// 结果分析、可信度评估、根因聚类、证据分级与 Agent 就绪度评分（同时供 report.md / report.html / Web UI 使用）。
import { createHash } from "node:crypto";
import { toCurl } from "./executor.ts";
import type { AttributionSummary } from "./profiles.ts";
import type { ReportData } from "./report.ts";
import { normalizeMessage } from "./signals.ts";
import type { EvidenceTier, Finding, LimitResult, ProbeRun, Protocol, Severity } from "./types.ts";
import { truncate } from "./util.ts";

const SEV_ORDER: Severity[] = ["S1", "S2", "S3", "S4"];

export function wilsonCI(successes: number, n: number, z = 1.96): [number, number] {
  if (n <= 0) return [0, 0];
  const p = Math.min(1, Math.max(0, successes / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [+Math.max(0, center - half).toFixed(4), +Math.min(1, center + half).toFixed(4)];
}

export function classifyEvidenceTier(f: Finding): EvidenceTier {
  if (f.evidence_tier) return f.evidence_tier;
  if (
    f.label === "REQUEST_REWRITE" ||
    f.label === "RESPONSE_REWRITE" ||
    f.label === "UPSTREAM_INVALID" ||
    f.label === "SIGNATURE_FORGED" ||
    f.label === "STREAM_GRAMMAR" ||
    f.label === "STREAM_BUFFERED" ||
    f.label === "USAGE_ARITH" ||
    f.label === "ID_SHAPE" ||
    f.label === "ACCEPT_FLIP" ||
    f.label === "REJECT_FLIP" ||
    f.label === "LIMIT_DIFF"
  ) {
    return "deterministic";
  }
  if (/baseline/i.test(f.message)) return "baseline_diff";
  if (
    f.label === "TYPE_CHANGED" ||
    /error envelope|http \d+ response|stream|json|schema|usage chunk/i.test(f.message)
  ) {
    return "deterministic";
  }
  return "behavioral";
}

export interface EvidenceTierStats {
  total: number;
  s1: number;
  s2: number;
  s3: number;
  s4: number;
}

export interface EvidenceBreakdown {
  deterministic: EvidenceTierStats;
  baseline_diff: EvidenceTierStats;
  behavioral: EvidenceTierStats;
}

export interface AuditLedger {
  execution_mode: "atomic" | "group_test";
  probes_digest?: string;
  http_requests: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  duration_ms: number;
  group_test_saved_requests: number;
  samples_max: number;
  multi_sample_runs: number;
  flaky_runs: number;
}

export interface ValidityThreat {
  category: "internal" | "construct" | "statistical" | "external";
  severity: "info" | "warn";
  title: string;
  detail: string;
}

export interface RootCauseItem {
  probe_id: string;
  turn?: number;
  message: string;
  statuses: number[];
  evidence?: unknown;
  evidence_tier: EvidenceTier;
  exchange_digest?: string;
  curl?: string;
}

export interface RootCauseGroup {
  key: string;
  severity: Severity;
  label: Finding["label"];
  evidence_tier: EvidenceTier;
  target: string;
  protocol: Protocol;
  headline: string;
  count: number;
  items: RootCauseItem[];
}

export interface TargetColumnStats {
  key: string; // target/protocol
  target: string;
  protocol: Protocol;
  model?: string;
  total_runs: number;
  executed: number;
  skipped: number;
  passed: number;
  rejected_ok: number;
  s1: number;
  s2: number;
  s3: number;
  s4: number;
  inconclusive: number;
  runs_s1: number;
  runs_s2: number;
  runs_s3: number;
  runs_s4: number;
  runs_inconclusive: number;
  network_errors: number;
  pass_rate: number; // 0..1
  pass_rate_ci: [number, number];
  multi_sample_runs: number;
  flaky_runs: number;
  p50_ms: number;
  p95_ms: number;
  p50_ttfb_ms: number;
  stream_runs: number;
  buffered_streams: number;
  avg_span_ratio?: number;
}

export interface AgentReadiness {
  target: string;
  agent: "Claude Code" | "Codex CLI" | "opencode" | "pi";
  protocol: Protocol;
  status: "ready" | "degraded" | "blocked" | "untested";
  tested_probes: number;
  agent_specific_probes: number;
  s1: number;
  s2: number;
  s3: number;
  top_blockers: string[];
}

export interface CredibilitySummary {
  oracle_modes: string[];
  has_baseline: boolean;
  baseline_name?: string;
  total_runs: number;
  executed_runs: number;
  skipped_runs: number;
  valid_runs: number;
  network_error_runs: number;
  inconclusive_findings: number;
  valid_rate: number;
  inconclusive_rate: number;
  attribution_verified: Record<string, { verified: number; total: number; confidence: string; id?: string }>;
  warnings: string[];
  validity: ValidityThreat[];
}

export interface LimitComparisonCell {
  col: string;
  target: string;
  protocol: Protocol;
  probe_id: string;
  limit: LimitResult;
  display: string;
  numeric?: number;
}

export interface LimitComparisonRow {
  probe_id: string;
  title: string;
  signal: string;
  differs: boolean;
  max_val: number;
  cells: Record<string, LimitComparisonCell>;
}

function rootKeyMessage(f: Finding): string {
  let m = normalizeMessage(f.message);
  // 去掉探针专属前缀（如 "LIM-stop-seqs: ..."）以便精准表达
  if (m.startsWith(`${f.probe_id}: `)) m = m.slice(f.probe_id.length + 2);
  // 将形状差分里细微的字段枚举合并到稳定前缀，避免同一转换路径因个别可选字段差异拆出几十组
  if (m.startsWith("fields missing vs baseline: ")) {
    const body = m.slice("fields missing vs baseline: ".length);
    const roots = [...new Set(body.split(/,\s*/).map((p) => p.replace(/…$/, "").trim().split(".").slice(0, 2).join(".")).filter(Boolean))];
    return `fields missing vs baseline (${roots.slice(0, 3).join(", ")})`;
  }
  if (m.startsWith("extra fields vs baseline: ")) {
    const body = m.slice("extra fields vs baseline: ".length);
    const roots = [...new Set(body.split(/,\s*/).map((p) => p.replace(/…$/, "").trim().split(".").slice(0, 2).join(".")).filter(Boolean))];
    return `extra fields vs baseline (${roots.slice(0, 3).join(", ")})`;
  }
  if (m.startsWith("same-protocol passthrough changed ")) {
    return "same-protocol passthrough modified request fields";
  }
  // 把具体字符串/字符数泛化以便同类错误聚合
  return m
    .replace(/expected success, got HTTP (\d+) ([^:]*): .*/, "expected success, got HTTP $1 $2")
    .replace(/tool call ids lack the official ([^\s]+) prefix.*/, "tool call ids lack the official $1 prefix")
    .replace(/final text is \d+ chars, expected ≤ \d+.*/, "final text exceeded max_chars limit");
}

function exchangeDigest(ex: ReportData["runs"][number]["turns"][number]["exchange"] | undefined): string | undefined {
  if (!ex) return undefined;
  return createHash("sha256")
    .update(JSON.stringify({ req: ex.request_body, status: ex.status, raw: (ex.raw ?? "").slice(0, 4096) }))
    .digest("hex")
    .slice(0, 12);
}

/** 将零散发现按根因聚类，默认只聚 S1–S4 真实发现 */
export function clusterFindings(data: ReportData): RootCauseGroup[] {
  const real = data.findings.filter((f) => f.label !== "INCONCLUSIVE");
  const runMap = new Map<string, ProbeRun>();
  for (const r of data.runs) runMap.set(`${r.probe_id}|${r.target}|${r.protocol}`, r);

  const groups = new Map<string, RootCauseGroup>();
  for (const f of real) {
    const norm = rootKeyMessage(f);
    const tier = classifyEvidenceTier(f);
    const key = `${f.target}|${f.protocol}|${f.severity}|${f.label}|${norm}`;
    const run = runMap.get(`${f.probe_id}|${f.target}|${f.protocol}`);
    const turns = run?.turns ?? [];
    const ex = turns[(f.turn ?? 1) - 1]?.exchange;
    const item: RootCauseItem = {
      probe_id: f.probe_id,
      turn: f.turn,
      message: f.message,
      statuses: turns.map((t) => t.exchange.status),
      evidence: f.evidence,
      evidence_tier: tier,
      exchange_digest: exchangeDigest(ex),
      curl: ex ? truncate(toCurl(ex), 1600) : undefined,
    };
    const existing = groups.get(key);
    if (existing) {
      existing.count++;
      existing.items.push(item);
      if (tier === "deterministic") existing.evidence_tier = "deterministic";
      else if (tier === "baseline_diff" && existing.evidence_tier === "behavioral") existing.evidence_tier = "baseline_diff";
    } else {
      groups.set(key, {
        key,
        severity: f.severity,
        label: f.label,
        evidence_tier: tier,
        target: f.target,
        protocol: f.protocol,
        headline: norm,
        count: 1,
        items: [item],
      });
    }
  }
  return [...groups.values()].sort(
    (a, b) => SEV_ORDER.indexOf(a.severity) - SEV_ORDER.indexOf(b.severity) || b.count - a.count || a.target.localeCompare(b.target),
  );
}

export function buildEvidenceBreakdown(data: ReportData): EvidenceBreakdown {
  const empty = (): EvidenceTierStats => ({ total: 0, s1: 0, s2: 0, s3: 0, s4: 0 });
  const out: EvidenceBreakdown = { deterministic: empty(), baseline_diff: empty(), behavioral: empty() };
  for (const f of data.findings) {
    if (f.label === "INCONCLUSIVE") continue;
    const bucket = out[classifyEvidenceTier(f)];
    bucket.total++;
    if (f.severity === "S1") bucket.s1++;
    else if (f.severity === "S2") bucket.s2++;
    else if (f.severity === "S3") bucket.s3++;
    else bucket.s4++;
  }
  return out;
}

function isRunFlaky(r: ProbeRun): boolean {
  if (!r.samples?.length) return false;
  const baseOk = (r.turns ?? []).every((t) => t.ir.ok);
  const baseTools = (r.turns ?? []).some((t) => t.ir.tool_calls.length > 0);
  for (const s of r.samples) {
    const sOk = s.ir.every((ir) => ir.ok);
    const sTools = s.ir.some((ir) => ir.tool_calls.length > 0);
    if (sOk !== baseOk || sTools !== baseTools) return true;
  }
  return false;
}

export function buildAuditLedger(data: ReportData): AuditLedger {
  const seenBatch = new Set<string>();
  let http_requests = 0;
  let input_tokens = 0;
  let output_tokens = 0;
  let cached_tokens = 0;
  let samples_max = 1;
  let multi_sample_runs = 0;
  let flaky_runs = 0;
  let inferredSaved = 0;

  for (const r of data.runs) {
    if (r.skipped) continue;
    if (r.samples?.length) {
      multi_sample_runs++;
      samples_max = Math.max(samples_max, 1 + r.samples.length);
      if (isRunFlaky(r)) flaky_runs++;
    }
    if (r.batch && !r.batch.bisected) {
      const bk = `${r.target}|${r.protocol}|${r.batch.id}`;
      if (seenBatch.has(bk)) {
        inferredSaved++;
        continue;
      }
      seenBatch.add(bk);
    }
    const turns = r.turns ?? [];
    http_requests += turns.length + (r.samples ?? []).reduce((a, s) => a + s.ir.length, 0);
    for (const t of turns) {
      input_tokens += t.ir.metrics?.input ?? 0;
      output_tokens += t.ir.metrics?.output ?? 0;
      cached_tokens += t.ir.metrics?.cached ?? 0;
    }
    for (const s of r.samples ?? []) {
      for (const ir of s.ir) {
        input_tokens += ir.metrics?.input ?? 0;
        output_tokens += ir.metrics?.output ?? 0;
        cached_tokens += ir.metrics?.cached ?? 0;
      }
    }
  }
  const m = data.meta;
  const dur = m?.duration_ms ?? Math.max(0, Date.parse(data.finished) - Date.parse(data.started));
  return {
    execution_mode: m?.execution_mode ?? (inferredSaved > 0 ? "group_test" : "atomic"),
    probes_digest: m?.probes_digest,
    http_requests: m?.http_requests ?? http_requests,
    input_tokens: m?.input_tokens ?? input_tokens,
    output_tokens: m?.output_tokens ?? output_tokens,
    cached_tokens: m?.cached_tokens ?? cached_tokens,
    duration_ms: Number.isFinite(dur) ? dur : 0,
    group_test_saved_requests: m?.group_test_saved_requests ?? inferredSaved,
    samples_max: m?.samples_max ?? samples_max,
    multi_sample_runs,
    flaky_runs,
  };
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * q)));
  return Math.round(sorted[idx]!);
}

/** 按 target/protocol 列统计通过率、严重度分布、延迟与流式节奏 */
export function buildTargetStats(data: ReportData): TargetColumnStats[] {
  const cols = new Map<string, ProbeRun[]>();
  for (const r of data.runs) {
    const k = `${r.target}/${r.protocol}`;
    (cols.get(k) ?? cols.set(k, []).get(k)!).push(r);
  }
  const findingsByCell = new Map<string, Finding[]>();
  for (const f of data.findings) {
    const k = `${f.probe_id}|${f.target}/${f.protocol}`;
    (findingsByCell.get(k) ?? findingsByCell.set(k, []).get(k)!).push(f);
  }

  const out: TargetColumnStats[] = [];
  for (const [k, runs] of cols) {
    const [target, protocol] = k.split("/") as [string, Protocol];
    const exec = runs.filter((r) => !r.skipped);
    let passed = 0;
    let rejected_ok = 0;
    let network_errors = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    let inconclusive = 0;
    let runs_s1 = 0;
    let runs_s2 = 0;
    let runs_s3 = 0;
    let runs_s4 = 0;
    let runs_inconclusive = 0;
    const latencies: number[] = [];
    const ttfbs: number[] = [];
    let stream_runs = 0;
    let buffered_streams = 0;
    let multi_sample_runs = 0;
    let flaky_runs = 0;
    const spanRatios: number[] = [];

    for (const r of exec) {
      if (r.samples?.length) {
        multi_sample_runs++;
        if (isRunFlaky(r)) flaky_runs++;
      }
      const fs = findingsByCell.get(`${r.probe_id}|${k}`) ?? [];
      const real = fs.filter((f) => f.label !== "INCONCLUSIVE");
      const inc = fs.filter((f) => f.label === "INCONCLUSIVE");
      for (const f of real) {
        if (f.severity === "S1") s1++;
        else if (f.severity === "S2") s2++;
        else if (f.severity === "S3") s3++;
        else s4++;
      }
      if (fs.some((f) => f.label === "STREAM_BUFFERED")) buffered_streams++;
      inconclusive += inc.length;

      const turns = r.turns ?? [];
      const hasNetErr = turns.some((t) => t.exchange.status === 0);
      if (hasNetErr) {
        network_errors++;
      } else if (real.length) {
        if (real.some((f) => f.severity === "S1")) runs_s1++;
        else if (real.some((f) => f.severity === "S2")) runs_s2++;
        else if (real.some((f) => f.severity === "S3")) runs_s3++;
        else runs_s4++;
      } else if (inc.length) {
        runs_inconclusive++;
      } else {
        const rejected = turns.some((t) => !t.ir.ok);
        if (rejected) rejected_ok++;
        else passed++;
      }

      const lat = turns.reduce((n, t) => n + t.exchange.latency_ms, 0);
      if (turns.length && lat > 0) latencies.push(lat);
      if (turns[0]?.exchange.ttfb_ms) ttfbs.push(turns[0].exchange.ttfb_ms);
      for (const t of turns) {
        if (t.ir.stream?.timing) {
          stream_runs++;
          spanRatios.push(t.ir.stream.timing.span_ratio);
        }
      }
    }

    latencies.sort((a, b) => a - b);
    ttfbs.sort((a, b) => a - b);
    const executed = exec.length;
    const okCount = passed + rejected_ok;
    out.push({
      key: k,
      target,
      protocol,
      model: exec.find((r) => r.model)?.model ?? data.meta?.target_models?.[target]?.[protocol],
      total_runs: runs.length,
      executed,
      skipped: runs.length - executed,
      passed,
      rejected_ok,
      s1,
      s2,
      s3,
      s4,
      inconclusive,
      runs_s1,
      runs_s2,
      runs_s3,
      runs_s4,
      runs_inconclusive,
      network_errors,
      pass_rate: executed ? okCount / executed : 0,
      pass_rate_ci: wilsonCI(okCount, executed),
      multi_sample_runs,
      flaky_runs,
      p50_ms: quantile(latencies, 0.5),
      p95_ms: quantile(latencies, 0.95),
      p50_ttfb_ms: quantile(ttfbs, 0.5),
      stream_runs,
      buffered_streams,
      avg_span_ratio: spanRatios.length ? +(spanRatios.reduce((a, b) => a + b, 0) / spanRatios.length).toFixed(3) : undefined,
    });
  }
  return out;
}

const AGENT_DEFS: { agent: AgentReadiness["agent"]; protocol: Protocol; prefix: string }[] = [
  { agent: "Claude Code", protocol: "anthropic_messages", prefix: "K-CC" },
  { agent: "Codex CLI", protocol: "openai_responses", prefix: "K-CX" },
  { agent: "opencode", protocol: "openai_chat", prefix: "K-OC" },
  { agent: "pi", protocol: "openai_chat", prefix: "K-PI" },
];

/** 评估每个目标对四大 Coding Agent 的就绪度 */
export function buildAgentReadiness(data: ReportData): AgentReadiness[] {
  const clustered = clusterFindings(data);
  const out: AgentReadiness[] = [];
  for (const target of data.targets) {
    for (const def of AGENT_DEFS) {
      const runs = data.runs.filter((r) => !r.skipped && r.target === target && r.protocol === def.protocol);
      const agentRuns = runs.filter((r) => r.probe_id.startsWith(def.prefix));
      const relevantIds = new Set(
        runs
          .filter((r) => r.probe_id.startsWith(def.prefix) || /^([A-G]|M|P|R|T)\d|^KR-/.test(r.probe_id))
          .map((r) => r.probe_id),
      );
      if (!relevantIds.size) {
        out.push({ target, agent: def.agent, protocol: def.protocol, status: "untested", tested_probes: 0, agent_specific_probes: 0, s1: 0, s2: 0, s3: 0, top_blockers: [] });
        continue;
      }
      const fs = data.findings.filter(
        (f) => f.label !== "INCONCLUSIVE" && f.target === target && f.protocol === def.protocol && relevantIds.has(f.probe_id),
      );
      const s1 = fs.filter((f) => f.severity === "S1").length;
      const s2 = fs.filter((f) => f.severity === "S2").length;
      const s3 = fs.filter((f) => f.severity === "S3").length;
      const status: AgentReadiness["status"] = s1 > 0 ? "blocked" : s2 > 0 ? "degraded" : "ready";
      const blockers = clustered
        .filter((g) => g.target === target && g.protocol === def.protocol && (g.severity === "S1" || g.severity === "S2") && g.items.some((i) => relevantIds.has(i.probe_id)))
        .slice(0, 3)
        .map((g) => `[${g.severity}] ${g.headline} (×${g.count})`);
      out.push({
        target,
        agent: def.agent,
        protocol: def.protocol,
        status,
        tested_probes: relevantIds.size,
        agent_specific_probes: agentRuns.length,
        s1,
        s2,
        s3,
        top_blockers: blockers,
      });
    }
  }
  return out;
}

/** 汇总本次评测的数据可信度与方法学诚实性提示 */
export function buildCredibility(data: ReportData): CredibilitySummary {
  const executed = data.runs.filter((r) => !r.skipped);
  const netErr = executed.filter((r) => (r.turns ?? []).some((t) => t.exchange.status === 0)).length;
  const inc = data.findings.filter((f) => f.label === "INCONCLUSIVE").length;
  const valid = Math.max(0, executed.length - netErr);
  const modes = data.meta?.oracle_modes ?? ["静态不变量", ...(data.baseline ? ["基线差分"] : []), ...(data.runs.some((r) => r.limit) ? ["边界二分搜索"] : [])];

  const attribution_verified: CredibilitySummary["attribution_verified"] = {};
  const attrMap: Record<string, AttributionSummary> = data.attribution ?? {};
  for (const [t, a] of Object.entries(attrMap)) {
    const total = a.best?.matched.length ?? 0;
    const verified = Math.max(0, total - (a.best?.unverified_matched ?? 0));
    attribution_verified[t] = { verified, total, confidence: a.confidence, id: a.best?.id };
  }

  const warnings: string[] = [];
  if (!data.baseline) warnings.push("未启用直连基线：只校验了静态协议不变量与探针自身期望，无法检出静默字段增删。");
  if (executed.length && inc / executed.length > 0.15) {
    warnings.push(`待定项占比偏高（${inc}/${executed.length}）：存在较多限流/超时/跳过，建议降低并发后重跑受影响探针。`);
  }
  if (netErr > 0) warnings.push(`有 ${netErr} 次运行遇到网络连接错误（HTTP status=0）。`);
  for (const [t, v] of Object.entries(attribution_verified)) {
    if (v.total > 0 && v.verified === 0) warnings.push(`${t} 的来源归属全部命中“未经实测的文档规则 (◌)”，结论仅供假设参考。`);
  }

  const ledger = buildAuditLedger(data);
  const validity: ValidityThreat[] = [];
  if (!data.baseline) {
    validity.push({
      category: "construct",
      severity: "warn",
      title: "结构效度受限（无直连基线）",
      detail: "未启用直连基线差分，无法检出上游/网关对称改写但静态语法合法的字段增删。",
    });
  } else {
    validity.push({
      category: "construct",
      severity: "info",
      title: "双路基线构造对照已就绪",
      detail: `所有差分结论均以 ${data.baseline} 实际响应为对照，静态语法不变量与真实上游差异相互印证。`,
    });
  }
  if (ledger.samples_max <= 1) {
    validity.push({
      category: "statistical",
      severity: "info",
      title: "单次采样统计说明",
      detail: "Tier-1 确定性协议/流式错误（0% 采样噪声）可一次实锤；模型侧行为判定受限于单次采样温度随机性，敏感结论建议配合 --samples 3 复测。",
    });
  } else {
    validity.push({
      category: "statistical",
      severity: ledger.flaky_runs > 0 ? "warn" : "info",
      title: `多次采样收敛性（k=${ledger.samples_max}）`,
      detail: `共 ${ledger.multi_sample_runs} 项多采样探针，检测到 ${ledger.flaky_runs} 项出现跨次波动。`,
    });
  }
  if (netErr > 0 || (executed.length && inc / executed.length > 0.15) || ledger.execution_mode === "group_test") {
    const parts: string[] = [];
    if (netErr > 0) parts.push(`${netErr} 次网络错`);
    if (executed.length && inc / executed.length > 0.15) parts.push(`待定项 ${inc}/${executed.length}`);
    if (ledger.execution_mode === "group_test") {
      parts.push(`SM Schema 启用先合后拆分组探测（节省 ${ledger.group_test_saved_requests} 次 HTTP 请求，失败组已自动二分还原原子状态）`);
    }
    validity.push({
      category: "internal",
      severity: netErr > 0 || (executed.length > 0 && inc / executed.length > 0.15) ? "warn" : "info",
      title: "内部效度与执行工况",
      detail: parts.join("；"),
    });
  }
  for (const [t, v] of Object.entries(attribution_verified)) {
    if (v.total > 0 && v.verified === 0) {
      validity.push({
        category: "external",
        severity: "warn",
        title: `外部效度提示（${t} 归属）`,
        detail: `${t} 的来源归属命中规则全部为未经实测的文档规则 (◌)，仅供假设参考。`,
      });
    }
  }

  return {
    oracle_modes: modes,
    has_baseline: !!data.baseline,
    baseline_name: data.baseline,
    total_runs: data.runs.length,
    executed_runs: executed.length,
    skipped_runs: data.runs.length - executed.length,
    valid_runs: valid,
    network_error_runs: netErr,
    inconclusive_findings: inc,
    valid_rate: executed.length ? valid / executed.length : 0,
    inconclusive_rate: executed.length ? inc / executed.length : 0,
    attribution_verified,
    warnings,
    validity,
  };
}

/** 汇总所有边界探测结果，标出存在跨目标/跨协议差异的维度 */
export function buildLimitsComparison(data: ReportData): LimitComparisonRow[] {
  const limitRuns = (data.runs ?? []).filter((r) => r.limit && !r.skipped);
  if (!limitRuns.length) return [];
  const probeMap = new Map((data.probes ?? []).map((p) => [p.id, p]));
  const rows = new Map<string, LimitComparisonRow>();

  for (const r of limitRuns) {
    const l = r.limit!;
    const col = `${r.target}/${r.protocol}`;
    const p = probeMap.get(r.probe_id);
    const display = l.ignored
      ? "被忽略"
      : l.bounded === "at_least_max"
        ? `≥ ${l.value}`
        : l.bounded === "below_min"
          ? `< ${l.first_reject}`
          : l.bounded === "inconclusive"
            ? `不确定${l.value !== undefined ? ` (≥${l.value})` : ""}`
            : String(l.value ?? "—");
    const numeric = l.ignored || l.bounded === "inconclusive" || l.bounded === "below_min" ? undefined : l.value;
    let row = rows.get(r.probe_id);
    if (!row) {
      row = {
        probe_id: r.probe_id,
        title: p?.title ?? r.probe_id,
        signal: p?.limit?.signal ?? r.probe_id,
        differs: false,
        max_val: 0,
        cells: {},
      };
      rows.set(r.probe_id, row);
    }
    row.cells[col] = { col, target: r.target, protocol: r.protocol, probe_id: r.probe_id, limit: l, display, numeric };
    if (numeric !== undefined && numeric > row.max_val) row.max_val = numeric;
  }

  for (const row of rows.values()) {
    const sigs = new Set(Object.values(row.cells).map((c) => `${c.limit.bounded}:${c.limit.ignored ? "ign" : ""}:${c.limit.value ?? ""}`));
    row.differs = sigs.size > 1;
  }
  return [...rows.values()].sort((a, b) => Number(b.differs) - Number(a.differs) || a.probe_id.localeCompare(b.probe_id));
}
