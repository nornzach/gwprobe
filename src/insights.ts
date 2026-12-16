// 结果分析、可信度评估、根因聚类、证据分级与 Agent 就绪度评分（同时供 report.md / report.html / Web UI 使用）。
import { createHash } from "node:crypto";
import { calculateActualCost, type ActualCostSummary } from "./cost.ts";
import { toCurl } from "./executor.ts";
import { assessProbe, effectiveFindings, reviewProbe, type ProbeReview } from "./probe_assessment.ts";
import { generationProbe, isPlatformProbe, negative, probeLayer, type ProbeLayer } from "./probe_policy.ts";
import type { AttributionSummary } from "./profiles.ts";
import type { ReportData } from "./report.ts";
import { normalizeMessage } from "./signals.ts";
import type { EvidenceTier, Finding, LimitResult, Obj, ProbeRun, Protocol, ResponseIR, Severity } from "./types.ts";
import { truncate } from "./util.ts";

const SEV_ORDER: Severity[] = ["S1", "S2", "S3", "S4"];

export const CORE_MUST_PASS_PROBES = [
  "A1-single-tool-roundtrip",
  "G3-parallel-reverse-results",
  "D1-stream-tool-call",
  "E4-json-schema-output",
  "F1-invalid-key",
] as const;

export type CompatibilityGrade = "compatible" | "degraded" | "limited" | "failed" | "unverified" | "untested";

export const GRADE_LABEL: Record<CompatibilityGrade, string> = {
  compatible: "表现良好",
  degraded: "基本可用",
  limited: "能力受限",
  failed: "无法接入",
  unverified: "尚未验证",
  untested: "未测试",
};

const GRADE_SEVERITY: Record<CompatibilityGrade, number> = {
  untested: -1,
  compatible: 0,
  unverified: 0,
  degraded: 1,
  limited: 2,
  failed: 3,
};

export function evaluateFailGate(data: ReportData, failOn: string): { failed: boolean; reasons: string[] } {
  const raw = failOn.trim();
  const upper = raw.toUpperCase();
  const lower = raw.toLowerCase();
  const stats = buildTargetStats(data);
  const reasons: string[] = [];

  const coreMatch = /^CORE:(S[1-4])$/.exec(upper);
  const sev = (coreMatch ? coreMatch[1] : upper) as Severity;
  if (SEV_ORDER.includes(sev)) {
    const coreOnly = !!coreMatch;
    const probes = new Map((data.probes ?? []).map((p) => [p.id, p]));
    for (const s of stats) {
      if (s.access === "failed") reasons.push(`接入失败 ${s.key} (${accessEvidence(s)})`);
    }
    const maxIdx = SEV_ORDER.indexOf(sev);
    const matching = [...confirmedFindings(data)].filter((f) => {
      if (SEV_ORDER.indexOf(f.severity) > maxIdx) return false;
      const layer = probeLayer(probes.get(f.probe_id), f.probe_id);
      if (coreOnly) return layer === "core";
      return !(layer !== "core" && f.label === "ACCEPT_FLIP");
    });
    if (matching.length) {
      const worst = SEV_ORDER.find((sv) => matching.some((f) => f.severity === sv));
      reasons.push(`存在 ${matching.length} 条 ${worst ?? sev} 级以上差异（门禁阈值: ${coreOnly ? `core:${sev}` : sev}）`);
    }
    return { failed: reasons.length > 0, reasons };
  }

  if (lower === "degraded" || lower === "limited" || lower === "failed") {
    const threshold = GRADE_SEVERITY[lower];
    for (const s of stats) {
      if (s.executed === 0 && s.access !== "failed") continue;
      if (GRADE_SEVERITY[s.grade] >= threshold) {
        reasons.push(`${s.key} 评级为 ${GRADE_LABEL[s.grade]} (${s.grade})，触发 --fail-on=${lower} 门禁`);
      }
    }
    return { failed: reasons.length > 0, reasons };
  }

  throw new Error(`--fail-on 取值无效 "${failOn}"（支持: S1..S4, core:S1..core:S4, degraded, limited, failed）`);
}

export function wilsonCI(successes: number, n: number, z = 1.96): [number, number] {
  if (n <= 0) return [0, 0];
  const p = Math.min(1, Math.max(0, successes / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [+Math.max(0, center - half).toFixed(4), +Math.min(1, center + half).toFixed(4)];
}

const DETERMINISTIC_CODES = new Set([
  "TOOL_CALL_ID_DUPLICATE",
  "TOOL_CALL_ID_INVALID",
  "TOOL_CALL_ID_REUSED",
  "TOOL_CALL_WIRE_INVALID",
  "TOOL_CALL_MISSING_ID",
  "TOOL_CALL_MISSING_NAME",
  "ERROR_ENVELOPE_INVALID",
  "USAGE_ARITH_ERROR",
  "TOOL_FINISH_MISMATCH",
  "REASONING_TOKENS_ZERO",
  "STREAM_VIOLATION",
  "STREAM_USAGE_VIOLATION",
  "STREAM_USAGE_WARNING",
  "STREAM_ERROR_SWALLOWED",
  "STREAM_MISSING",
  "STREAM_USAGE_CHUNK_COUNT",
  "HEADER_MISSING",
  "TEXT_INVALID_JSON",
  "SCHEMA_VIOLATION",
  "WEB_CITATION_ISSUE",
  "JOURNAL_UNAVAILABLE",
  "UTF8_CORRUPTION",
  "ERROR_INFO_LEAK",
  "LIMIT_CRASH_5XX",
  "HTTP_2XX_ERROR_PAYLOAD",
]);

export function classifyEvidenceTier(f: Finding): EvidenceTier {
  if (f.evidence_tier) return f.evidence_tier;
  if (f.code?.startsWith("BASELINE_")) return "baseline_diff";
  if (f.code && DETERMINISTIC_CODES.has(f.code)) return "deterministic";
  if (f.code) return "behavioral";
  if (/\bbaseline\b/i.test(f.message)) return "baseline_diff";
  // A legacy label records what the probe claimed, not whether it had a comparator.
  return /^(?:duplicate tool call id|tool_call\[\d+\] (?:arguments is|has no)|error response fields:|total_tokens \d+ ≠)/.test(f.message) ? "deterministic" : "behavioral";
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
  cache_write_tokens: number;
  cost?: ActualCostSummary;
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
  layer: ProbeLayer;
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
  verdicts: Record<ProbeReview["verdict"], number>;
  scored_runs: number;
  passed: number;
  rejected_ok: number;
  rejected_unverified: number;
  /** A generation result needs positive evidence. Error probes and auxiliary endpoints cannot establish it. */
  access: "verified" | "failed" | "unverified" | "untested";
  generated: number;
  http_statuses: Record<number, number>;
  failed_path?: string;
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
  core_scored_runs: number;
  core_passed: number;
  core_expected: number;
  core_differences: number;
  core_executed: number;
  core_verifiable: number;
  core_optional: number;
  core_rejected: number;
  core_positive_scored: number;
  core_positive_rate: number;
  core_coverage_rate: number;
  core_s1: number;
  core_s2: number;
  edge_differences: number;
  gate_checks: { tested: number; passed: number; failed: string[]; rejected: string[] };
  grade: CompatibilityGrade;
  core_pass_rate: number;
  core_pass_rate_ci: [number, number];
  layer_counts: { core: number; edge: number; platform: number; auto: number };
  multi_sample_runs: number;
  flaky_runs: number;
  /** Timed successful generation exchanges. Extra IR-only samples carry no latency. */
  latency_samples: number;
  ttfb_samples: number;
  p50_ms: number;
  p95_ms: number;
  p50_ttfb_ms: number;
  stream_runs: number;
  buffered_streams: number;
  avg_span_ratio?: number;
}

export interface AgentReadiness {
  target: string;
  agent: "Claude Code" | "Codex CLI" | "opencode" | "pi" | "Cursor / Cline" | "Gemini CLI";
  protocol: Protocol;
  protocols?: Protocol[];
  status: "ready" | "degraded" | "blocked" | "untested";
  tested_probes: number;
  agent_specific_probes: number;
  generated_replays: number;
  rejected_replays: number;
  variant_probes: number;
  variant_passed: number;
  variant_differences: number;
  variant_optional: number;
  probe_ids: string[];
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


function exchangeDigest(ex: ReportData["runs"][number]["turns"][number]["exchange"] | undefined): string | undefined {
  if (!ex) return undefined;
  return createHash("sha256")
    .update(JSON.stringify({ req: ex.request_body, status: ex.status, raw: (ex.raw ?? "").slice(0, 4096) }))
    .digest("hex")
    .slice(0, 12);
}

function findingIndex(data: ReportData) {
  const index = new Map<string, Finding[]>();
  for (const f of data.findings) {
    const key = `${f.probe_id}|${f.target}/${f.protocol}`;
    (index.get(key) ?? index.set(key, []).get(key)!).push(f);
  }
  return index;
}

export function* confirmedFindings(data: ReportData) {
  const index = findingIndex(data), probes = new Map((data.probes ?? []).map(p => [p.id, p]));
  for (const r of data.runs) if (!r.skipped) yield* effectiveFindings(probes.get(r.probe_id), r, index.get(`${r.probe_id}|${r.target}/${r.protocol}`) ?? []);
}

/** 将零散发现按根因聚类，默认只聚 S1–S4 真实发现 */
export function clusterFindings(data: ReportData): RootCauseGroup[] {
  const real = confirmedFindings(data);
  const probes = new Map((data.probes ?? []).map((p) => [p.id, p]));
  const runMap = new Map<string, ProbeRun>();
  for (const r of data.runs) runMap.set(`${r.probe_id}|${r.target}|${r.protocol}`, r);
  const layerOrder: Record<ProbeLayer, number> = { core: 0, edge: 1, platform: 2, auto: 3 };

  const groups = new Map<string, RootCauseGroup>();
  for (const f of real) {
    const norm = normalizeMessage(f.message);
    const groupNorm = norm.replace(/\d+(?=\s*(?:个|条|次|轮|项))/g, "<n>");
    const tier = classifyEvidenceTier(f);
    const layer = probeLayer(probes.get(f.probe_id), f.probe_id);
    const key = `${layer}|${f.target}|${f.protocol}|${f.severity}|${f.label}|${groupNorm}`;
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
        layer,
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
    (a, b) => layerOrder[a.layer] - layerOrder[b.layer] || SEV_ORDER.indexOf(a.severity) - SEV_ORDER.indexOf(b.severity) || b.count - a.count || a.target.localeCompare(b.target),
  );
}

export function buildEvidenceBreakdown(data: ReportData): EvidenceBreakdown {
  const empty = (): EvidenceTierStats => ({ total: 0, s1: 0, s2: 0, s3: 0, s4: 0 });
  const out: EvidenceBreakdown = { deterministic: empty(), baseline_diff: empty(), behavioral: empty() };
  for (const f of confirmedFindings(data)) {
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

export function buildAuditLedger(data: Pick<ReportData, "runs" | "started" | "finished" | "meta">): AuditLedger {
  const seenBatch = new Set<string>();
  let http_requests = 0;
  let input_tokens = 0;
  let output_tokens = 0;
  let cached_tokens = 0;
  let cache_write_tokens = 0;
  let samples_max = 1;
  let multi_sample_runs = 0;
  let flaky_runs = 0;
  let inferredSaved = 0;
  function addUsage(ir: ResponseIR) {
    input_tokens += ir.metrics?.input ?? 0;
    output_tokens += ir.metrics?.output ?? 0;
    cached_tokens += ir.metrics?.cached ?? 0;
    cache_write_tokens += ir.metrics?.cache_write ?? 0;
  }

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
    const countRounds = !r.limit;
    if (r.limit) for (const trial of r.limit.trials ?? []) if (Number.isInteger(trial.status)) http_requests++;
    for (const t of r.turns ?? []) {
      if (countRounds && Number.isInteger(t.exchange?.status)) http_requests++;
      addUsage(t.ir);
    }
    if (r.twin) {
      if (countRounds && Number.isInteger(r.twin.exchange?.status)) http_requests++;
      addUsage(r.twin.ir);
    }
    for (const { ir } of r.samples ?? []) for (const sample of ir) {
      if (countRounds && Number.isInteger(sample.status)) http_requests++;
      addUsage(sample);
    }
  }
  const m = data.meta;
  const dur = m?.duration_ms ?? Math.max(0, Date.parse(data.finished) - Date.parse(data.started));
  const cost = calculateActualCost(data);
  return {
    execution_mode: m?.execution_mode ?? (inferredSaved > 0 ? "group_test" : "atomic"),
    probes_digest: m?.probes_digest,
    http_requests,
    input_tokens,
    output_tokens,
    cached_tokens,
    cache_write_tokens,
    cost,
    duration_ms: Number.isFinite(dur) ? dur : 0,
    group_test_saved_requests: m?.group_test_saved_requests ?? inferredSaved,
    samples_max: m?.samples_max ?? samples_max,
    multi_sample_runs,
    flaky_runs,
  };
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.ceil(sorted.length * q) - 1);
  return Math.round(sorted[idx]!);
}


export function generatedResponse(ir: ResponseIR): boolean {
  if (!ir.ok || ir.status < 200 || ir.status >= 300) return false;
  if (ir.text || ir.tool_calls?.length || ir.reasoning_present || ir.server_tools?.length) return true;
  const body = ir.body;
  if (ir.protocol === "openai_chat" && Array.isArray(body?.choices)) {
    return body.choices.some((choice: Obj) => typeof choice?.message?.audio?.data === "string" && choice.message.audio.data.length > 0);
  }
  if (ir.protocol === "openai_responses" && Array.isArray(body?.output)) {
    return body.output.some((item: Obj) => item?.type === "image_generation_call" && typeof item.result === "string" && item.result.length > 0);
  }
  if (ir.protocol === "gemini_generate" && Array.isArray(body?.candidates)) {
    return body.candidates.some((candidate: Obj) => Array.isArray(candidate?.content?.parts) && candidate.content.parts.some((part: Obj) =>
      (typeof part?.inlineData?.data === "string" && part.inlineData.data.length > 0) || (typeof part?.fileData?.fileUri === "string" && part.fileData.fileUri.length > 0)));
  }
  return false;
}

export const ACCESS_LABEL = {
  verified: "已收到生成响应",
  failed: "接入失败",
  unverified: "生成未验证",
  untested: "未执行",
} satisfies Record<TargetColumnStats["access"], string>;

export function accessEvidence(stats: TargetColumnStats): string {
  const statuses = Object.entries(stats.http_statuses).sort((a, b) => b[1] - a[1]);
  const observed = statuses.map(([code, n]) => `${code === "0" ? "网络错误" : `HTTP ${code}`} ×${n}`);
  return [`${stats.generated} 项有生成结果`, ...observed].join(" · ");
}

/** 按 target/protocol 列统计通过率、严重度分布、延迟与流式节奏 */
export function buildTargetStats(data: ReportData): TargetColumnStats[] {
  const probes = new Map((data.probes ?? []).map((p) => [p.id, p]));
  const cols = new Map<string, ProbeRun[]>();
  for (const r of data.runs) {
    const k = `${r.target}/${r.protocol}`;
    (cols.get(k) ?? cols.set(k, []).get(k)!).push(r);
  }
  const findingsByCell = findingIndex(data);

  const out: TargetColumnStats[] = [];
  for (const [k, runs] of cols) {
    const { target, protocol } = runs[0];
    const exec = runs.filter((r) => !r.skipped);
    const verdicts: TargetColumnStats["verdicts"] = { pass: 0, difference: 0, expected: 0, optional: 0, observation: 0, setup: 0, unverified: 0, access: 0, skipped: runs.length - exec.length };
    let passed = 0;
    let rejected_ok = 0;
    let rejected_unverified = 0;
    let generated = 0;
    let generationFailed = false;
    let failed_path: string | undefined;
    const http_statuses: Record<number, number> = {};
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
    let core_passed = 0;
    let core_expected = 0;
    let core_differences = 0;
    let core_positive_differences = 0;
    let core_optional = 0;
    let core_observation = 0;
    let core_setup = 0;
    let core_rejected = 0;
    let core_s1 = 0;
    let core_s2 = 0;
    let edge_differences = 0;
    let gate_tested = 0;
    let gate_passed = 0;
    const gate_failed: string[] = [];
    const gate_rejected: string[] = [];
    const layer_counts = { core: 0, edge: 0, platform: 0, auto: 0 };
    const spanRatios: number[] = [];
    const observedBatches = new Set<string>();

    for (const r of exec) {
      if (r.samples?.length) {
        multi_sample_runs++;
        if (isRunFlaky(r)) flaky_runs++;
      }
      const fs = findingsByCell.get(`${r.probe_id}|${k}`) ?? [];
      const p = probes.get(r.probe_id), assessments = assessProbe(p, r, fs);
      const { verdict } = reviewProbe(p, r, fs, assessments);
      const real = effectiveFindings(p, r, fs, assessments);
      const layer = probeLayer(p, r.probe_id);
      layer_counts[layer]++;
      verdicts[verdict]++;
      if (layer === "core") {
        if (verdict === "pass") core_passed++;
        else if (verdict === "expected") core_expected++;
        else if (verdict === "difference") {
          core_differences++;
          const exp = { ...p?.expect, ...p?.expect_by_protocol?.[r.protocol] };
          if (!negative(p, exp)) core_positive_differences++;
          if (real.some((f) => f.severity === "S1")) core_s1++;
          else if (real.some((f) => f.severity === "S2")) core_s2++;
        } else if (verdict === "optional") {
          core_optional++;
          if (assessments[0]?.state === "rejected") core_rejected++;
        } else if (verdict === "observation") core_observation++;
        else if (verdict === "setup") core_setup++;
        else if (verdict === "access") core_rejected++;
        if ((CORE_MUST_PASS_PROBES as readonly string[]).includes(r.probe_id)) {
          gate_tested++;
          if (verdict === "pass" || verdict === "expected") gate_passed++;
          else if (verdict === "difference" || verdict === "access") gate_failed.push(r.probe_id);
          else if (verdict === "optional" || verdict === "unverified") gate_rejected.push(r.probe_id);
        }
      } else if (layer === "edge" && verdict === "difference") {
        edge_differences++;
      }
      for (const f of real) {
        if (f.severity === "S1") s1++;
        else if (f.severity === "S2") s2++;
        else if (f.severity === "S3") s3++;
        else s4++;
      }
      if (verdict === "unverified") inconclusive++;

      const turns = r.turns ?? [];
      const generation = generationProbe(p, r);
      const sharedBatch = r.batch && !r.batch.bisected ? r.batch.id : undefined;
      const countExchange = !sharedBatch || !observedBatches.has(sharedBatch);
      if (sharedBatch) observedBatches.add(sharedBatch);
      let hasNetErr = false;
      let hasGeneration = false;
      let timedStream = false;
      const observe = (ir: ResponseIR, status: number, exchange?: ProbeRun["turns"][number]["exchange"]) => {
        if (countExchange && !r.limit && Number.isInteger(status)) http_statuses[status] = (http_statuses[status] ?? 0) + 1;
        if (generation && generatedResponse(ir)) {
          hasGeneration = true;
          if (countExchange && !r.limit && exchange) {
            if (Number.isFinite(exchange.latency_ms) && exchange.latency_ms > 0) latencies.push(exchange.latency_ms);
            if (Number.isFinite(exchange.ttfb_ms) && exchange.ttfb_ms > 0) ttfbs.push(exchange.ttfb_ms);
            if (ir.stream?.timing && Number.isFinite(ir.stream.timing.span_ratio)) {
              spanRatios.push(ir.stream.timing.span_ratio);
              timedStream = true;
            }
          }
        }
        if (status === 0) hasNetErr = true;
        if (generation && verdict === "access" && !isPlatformProbe(p, r.probe_id)) {
          generationFailed = true;
          if (!failed_path && exchange?.url && URL.canParse(exchange.url)) failed_path = new URL(exchange.url).pathname;
        }
      };
      for (const trial of r.limit?.trials ?? []) http_statuses[trial.status] = (http_statuses[trial.status] ?? 0) + 1;
      for (let i = 0; i < turns.length; i++) {
        const { ir, exchange } = turns[i]!;
        observe(ir, exchange.status, exchange);
      }
      for (const { ir } of r.samples ?? []) for (const sample of ir) observe(sample, sample.status);
      if (r.twin) observe(r.twin.ir, r.twin.exchange.status, r.twin.exchange);
      if (hasGeneration) generated++;

      if (verdict === "pass") passed++;
      else if (verdict === "expected") rejected_ok++;
      else if (verdict === "difference") {
        if (real.some(f => f.severity === "S1")) runs_s1++;
        else if (real.some(f => f.severity === "S2")) runs_s2++;
        else if (real.some(f => f.severity === "S3")) runs_s3++;
        else runs_s4++;
      } else if (hasNetErr) network_errors++;
      else if (verdict === "access") rejected_unverified++;
      else runs_inconclusive++;

      if (timedStream) {
        stream_runs++;
        if (fs.some((f) => f.label === "STREAM_BUFFERED")) buffered_streams++;
      }
    }

    latencies.sort((a, b) => a - b);
    ttfbs.sort((a, b) => a - b);
    const executed = exec.length;
    const okCount = passed + rejected_ok;
    const scored_runs = okCount + verdicts.difference;
    const coreOk = core_passed + core_expected;
    const core_scored_runs = coreOk + core_differences;
    const core_executed = layer_counts.core;
    const core_verifiable = Math.max(0, core_executed - core_observation - core_setup);
    const core_positive_scored = core_passed + core_positive_differences;
    const core_positive_rate = core_positive_scored ? core_passed / core_positive_scored : 0;
    const core_pass_rate = core_scored_runs ? coreOk / core_scored_runs : 0;
    const core_coverage_rate = core_verifiable ? coreOk / core_verifiable : (core_executed ? coreOk / core_executed : 0);
    const only404 = !rejected_ok && Object.keys(http_statuses).length === 1 && !!http_statuses[404] && exec.some((r) => !isPlatformProbe(probes.get(r.probe_id), r.probe_id));
    const access = generated ? "verified" : generationFailed || only404 ? "failed" : executed ? "unverified" : "untested";
    let grade: CompatibilityGrade;
    if (executed === 0) grade = "untested";
    else if (access === "failed") grade = "failed";
    else if (access === "unverified" || core_executed === 0) grade = "unverified";
    else if (
      core_s1 > 0
      || gate_failed.length > 0
      || gate_rejected.length > 0
      || (core_scored_runs >= 4 && core_pass_rate < 0.5)
      || (core_verifiable >= 4 && core_coverage_rate < 0.5 && core_rejected / core_verifiable >= 0.3)
    ) grade = "limited";
    else if (core_differences > 0 || (core_verifiable >= 4 && core_rejected / core_verifiable >= 0.25)) grade = "degraded";
    else grade = "compatible";
    out.push({
      key: k,
      target,
      protocol,
      model: exec.find((r) => r.model)?.model ?? data.meta?.target_models?.[target]?.[protocol],
      total_runs: runs.length,
      executed,
      verdicts,
      scored_runs,
      skipped: runs.length - executed,
      passed,
      rejected_ok,
      rejected_unverified,
      access,
      generated,
      http_statuses,
      failed_path,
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
      pass_rate: scored_runs ? okCount / scored_runs : 0,
      pass_rate_ci: wilsonCI(okCount, scored_runs),
      core_scored_runs,
      core_passed,
      core_expected,
      core_differences,
      core_executed,
      core_verifiable,
      core_optional,
      core_rejected,
      core_positive_scored,
      core_positive_rate,
      core_coverage_rate,
      core_s1,
      core_s2,
      edge_differences,
      gate_checks: { tested: gate_tested, passed: gate_passed, failed: gate_failed, rejected: gate_rejected },
      grade,
      core_pass_rate,
      core_pass_rate_ci: wilsonCI(coreOk, core_scored_runs),
      layer_counts,
      multi_sample_runs,
      flaky_runs,
      latency_samples: latencies.length,
      ttfb_samples: ttfbs.length,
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

const AGENT_DEFS: { agent: AgentReadiness["agent"]; protocols: Protocol[]; core: RegExp; variants?: RegExp }[] = [
  { agent: "Claude Code", protocols: ["anthropic_messages"], core: /^(?:K-CC1-replay$|K-CC9-multiturn-session$|KR-claude-|G7[a-z]?-)/, variants: /^K-CC[2-8][a-z]?-/ },
  { agent: "Codex CLI", protocols: ["openai_responses"], core: /^(?:K-CX1-replay$|K-CX6-multiturn-session$|K-CX7-parallel-tools$|KR-codex-|G8[a-z]?-)/, variants: /^K-CX[2-5][a-z]?-/ },
  { agent: "opencode", protocols: ["openai_chat", "anthropic_messages"], core: /^(?:K-OC1-replay$|K-OC7-multiturn-session$|K-OC8-parallel-tools$|KR-opencode-)/, variants: /^K-OC[2-6][a-z]?-/ },
  { agent: "pi", protocols: ["openai_chat", "anthropic_messages"], core: /^(?:K-PI1-replay$|K-PI6-multiturn-session$|K-PI7-parallel-tools$|KR-pi-)/, variants: /^K-PI[2-5][a-z]?-/ },
  { agent: "Cursor / Cline", protocols: ["openai_chat"], core: /^G9[a-z]?-/ },
  { agent: "Gemini CLI", protocols: ["gemini_generate"], core: /^K-GM1-replay$/, variants: /^K-GM[2-9][a-z]?-/ },
];

export function agentProbeOwner(id: string, protocol: Protocol): { agent: AgentReadiness["agent"]; kind: "core" | "variant" } | undefined {
  for (const def of AGENT_DEFS) {
    if (!def.protocols.includes(protocol)) continue;
    if (def.core.test(id)) return { agent: def.agent, kind: "core" };
    if (def.variants?.test(id)) return { agent: def.agent, kind: "variant" };
  }
  return undefined;
}

export function replayAgent(id: string, protocol: Protocol, includeVariants = false): AgentReadiness["agent"] | undefined {
  const owner = agentProbeOwner(id, protocol);
  if (!owner) return undefined;
  return includeVariants || owner.kind === "core" ? owner.agent : undefined;
}

/** 统计具名客户端的请求回放与专属特性探针。真实 CLI 执行有独立的任务结果。 */
export function buildAgentReadiness(data: ReportData, stats = buildTargetStats(data)): AgentReadiness[] {
  const probes = new Map((data.probes ?? []).map((p) => [p.id, p]));
  const index = findingIndex(data);
  const out: AgentReadiness[] = [];
  for (const target of data.targets) {
    for (const def of AGENT_DEFS) {
      const owned = data.runs
        .filter((r) => !r.skipped && r.target === target)
        .map((run) => ({ run, owner: agentProbeOwner(run.probe_id, run.protocol) }))
        .filter((x): x is { run: ProbeRun; owner: { agent: AgentReadiness["agent"]; kind: "core" | "variant" } } => x.owner?.agent === def.agent);
      const coreRuns = owned.filter((x) => x.owner.kind === "core").map((x) => x.run);
      const variantRuns = owned.filter((x) => x.owner.kind === "variant").map((x) => x.run);
      const coreIds = new Set(coreRuns.map((r) => r.probe_id));
      const variantIds = new Set(variantRuns.map((r) => r.probe_id));
      let generated_replays = 0;
      let passed_replays = 0;
      let rejected_replays = 0;
      let variant_passed = 0;
      let variant_differences = 0;
      let variant_optional = 0;
      const blockers: string[] = [];
      const fs: Finding[] = [];
      let coreDifferences = 0;
      for (const run of coreRuns) {
        const probe = probes.get(run.probe_id);
        const saved = index.get(`${run.probe_id}|${target}/${run.protocol}`) ?? [], rows = assessProbe(probe, run, saved);
        const review = reviewProbe(probe, run, saved, rows);
        if (!generationProbe(probe, run)) continue;
        if (run.turns.some((t) => generatedResponse(t.ir))) generated_replays++;
        if (review.verdict === "pass") passed_replays++;
        if (review.verdict === "difference") { coreDifferences++; fs.push(...effectiveFindings(probe, run, saved, rows)); }
        const rejectedAt = run.turns.findIndex((t) => !t.ir.ok);
        if (rejectedAt < 0) continue;
        rejected_replays++;
        if (blockers.length < 3) {
          const status = run.turns[rejectedAt].exchange.status;
          blockers.push(`${review.summary.feature}，第 ${rejectedAt + 1} 轮${status ? `收到 HTTP ${status}` : "连接失败"}`);
        }
      }
      for (const run of variantRuns) {
        const probe = probes.get(run.probe_id);
        const saved = index.get(`${run.probe_id}|${target}/${run.protocol}`) ?? [], rows = assessProbe(probe, run, saved);
        const review = reviewProbe(probe, run, saved, rows);
        if (review.verdict === "pass" || review.verdict === "expected") variant_passed++;
        else if (review.verdict === "difference") {
          variant_differences++;
          if (coreRuns.length === 0) fs.push(...effectiveFindings(probe, run, saved, rows));
        } else if (review.verdict === "observation" || review.verdict === "optional") {
          variant_optional++;
        }
      }
      const s1 = fs.filter((f) => f.severity === "S1").length;
      const s2 = fs.filter((f) => f.severity === "S2").length;
      const s3 = fs.filter((f) => f.severity === "S3").length;
      let status: AgentReadiness["status"] = "untested";
      if (coreRuns.length > 0 && rejected_replays === coreRuns.length) status = "blocked";
      else if (rejected_replays > 0 || coreDifferences > 0 || (coreRuns.length === 0 && variant_differences > 0)) status = "degraded";
      else if (coreRuns.length > 0 && passed_replays === coreRuns.length) status = "ready";
      out.push({
        target,
        agent: def.agent,
        protocol: def.protocols[0]!,
        protocols: def.protocols,
        status,
        tested_probes: coreRuns.length,
        generated_replays,
        rejected_replays,
        variant_probes: variantRuns.length,
        variant_passed,
        variant_differences,
        variant_optional,
        probe_ids: [...new Set([...coreIds, ...variantIds])],
        agent_specific_probes: coreRuns.length + variantRuns.length,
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
  const stats = buildTargetStats(data);
  const inc = stats.reduce((sum, s) => sum + s.verdicts.unverified, 0);
  const valid = executed.filter(r => (r.turns?.some(t => t.exchange?.status > 0) || r.limit?.trials?.some(t => t.status > 0)) && !r.turns?.some(t => t.exchange?.status === 0)).length;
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
    warnings.push(`有 ${inc}/${executed.length} 项执行后证据仍不足。查看对应案例，分别补齐响应、模型适用条件或对照。`);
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
      detail: `本次配置了 ${data.baseline} 作为直连对照。只有实际取得两侧记录的场景才能作比较。`,
    });
  }
  if (ledger.samples_max <= 1) {
    validity.push({
      category: "statistical",
      severity: "info",
      title: "单次采样统计说明",
      detail: "一次往返可以核对该轮的字段类型，不能估计重复请求的稳定性。模型选择和输出内容需要更多样本。",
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
      parts.push(`结构化输出采用分组探测，节省 ${ledger.group_test_saved_requests} 次请求。合并请求通过的成员不是独立采样。`);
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
      ? "未证实生效"
      : l.bounded === "at_least_max"
        ? `≥ ${l.value}`
        : l.bounded === "below_min"
          ? `< ${l.first_reject}`
          : l.bounded === "inconclusive"
            ? (l.crashed_at !== undefined
              ? `5xx崩溃@${l.crashed_at}${l.value !== undefined ? ` (已过${l.value})` : ""}`
              : `不确定${l.value !== undefined ? ` (≥${l.value})` : ""}`)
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
