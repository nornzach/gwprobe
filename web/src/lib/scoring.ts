import type { CaseEntry, CustomerCluster, CustomerReport, CustomerRoute, Protocol } from "../types/api";
import { FINDING_LABELS, formatDuration, PROTO_META } from "./api";
import { getFindingLabel, type Lang } from "./i18n";

export type LetterGrade = "S" | "A" | "B" | "C" | "F";
export type ScenarioStatus = "excellent" | "good" | "warn" | "bad" | "untested";
export type DimensionId = "chat" | "tools" | "stream" | "json" | "reasoning" | "agent";

export interface DimensionSpec {
  id: DimensionId;
  title: string;
  titleEn: string;
}

/** Unified 6 capability dimensions used across L1 cards, 3D matrix, Radar, Arena, and Share Poster */
export const DIMENSIONS: DimensionSpec[] = [
  { id: "chat", title: "基础对话", titleEn: "Basic Chat" },
  { id: "tools", title: "工具调用", titleEn: "Tool Calling" },
  { id: "stream", title: "流式输出", titleEn: "Streaming" },
  { id: "json", title: "JSON Schema", titleEn: "JSON Schema" },
  { id: "reasoning", title: "思考与缓存", titleEn: "Reasoning & Cache" },
  { id: "agent", title: "Agent 实战", titleEn: "Agent Ready" },
];

export const RADAR_AXES: string[] = DIMENSIONS.map((d) => d.title);

export function getRadarAxes(lang: Lang): string[] {
  return DIMENSIONS.map((d) => (lang === "en" ? d.titleEn : d.title));
}

export function getDimensionTitle(lang: Lang, id: DimensionId): string {
  const d = DIMENSIONS.find((x) => x.id === id);
  if (!d) return id;
  return lang === "en" ? d.titleEn : d.title;
}

/** Unified score color thresholds across Grade, Scenarios, 3D Matrix, and Poster */
export const SCORE_THRESHOLDS = {
  excellent: 90,
  good: 75,
  warn: 50,
} as const;

export interface PlainScenarioCard {
  id: DimensionId;
  title: string;
  status: ScenarioStatus;
  statusLabel: string;
  score: number | null;
  passed: number;
  total: number;
  failedProbes: string[];
  allProbes: string[];
}

export interface RouteScoreSummary {
  target: string;
  protocol: Protocol;
  name: string;
  model?: string;
  score: number;
  grade: LetterGrade;
  accessOk: boolean;
  passRate: number;
  p50: number | null;
  p95: number | null;
  ttfb: number | null;
  diffCount: number;
  accessFailCount: number;
  executed: number;
  /** 6-axis scores aligned 1:1 with DIMENSIONS / RADAR_AXES; null means untested on this route */
  radarAxes: (number | null)[];
}

export interface ExecutiveDigest {
  score: number;
  grade: LetterGrade;
  headline: string;
  speedLabel: string;
  speedTone: "emerald" | "blue" | "amber" | "rose" | "slate";
  maxP50: number | null;
  minTtfb: number | null;
  corePassRate: number;
  totalExecuted: number;
  totalCases: number;
  totalDiffs: number;
  totalAccessFails: number;
  failedRouteNames: string[];
  highlights: string[];
  pitfalls: string[];
  scenarios: PlainScenarioCard[];
  routeScores: RouteScoreSummary[];
}

/** Mutually exclusive dimension classification — each probe belongs to at most ONE dimension */
export function classifyProbeDimension(c: Pick<CaseEntry, "id" | "title">): DimensionId | null {
  const id = c.id || "";
  if (/^(?:AUTO-|LIM-|U[0-9]|M[0-9])/i.test(id)) return null;
  if (/^(?:K-|KR-|G[789])/i.test(id)) return "agent";
  if (/^(?:D[0-9]|R5|P7c)/i.test(id)) return "stream";
  if (/^(?:E[0-9]|S[0-9])/i.test(id)) return "json";
  if (/^(?:C[0-9]|R[0-9]|G6|P12|P17)/i.test(id)) return "reasoning";
  if (/^(?:A[0-9]|B[0-9]|G[1-5]|G1[01]|T[0-9])/i.test(id)) return "tools";
  if (/^(?:P[0-9]|V[0-9]|F[0-9])/i.test(id)) return "chat";

  const title = c.title || "";
  if (/claude|codex|opencode|gemini cli|agent|会话/i.test(title)) return "agent";
  if (/流式|stream|sse|缓冲/i.test(title)) return "stream";
  if (/schema|json/i.test(title)) return "json";
  if (/推理|思考|cache|缓存|signature/i.test(title)) return "reasoning";
  if (/工具|tool|function|并行/i.test(title)) return "tools";
  if (/基础|系统提示|max_tokens|多模态|鉴权|developer/i.test(title)) return "chat";
  return null;
}

export function getDimensionProbeIds(cases: CaseEntry[], dimId: DimensionId, target?: string, protocol?: Protocol): string[] {
  const ids = new Set<string>();
  for (const c of cases) {
    if (c.skipped) continue;
    if (target && c.target !== target) continue;
    if (protocol && c.protocol !== protocol) continue;
    if (classifyProbeDimension(c) === dimId) ids.add(c.id);
  }
  return [...ids];
}

function scoreToGrade(score: number, accessOk: boolean): LetterGrade {
  if (!accessOk) return "F";
  if (score >= SCORE_THRESHOLDS.excellent) return "S";
  if (score >= SCORE_THRESHOLDS.good) return "A";
  if (score >= 60) return "B";
  if (score >= SCORE_THRESHOLDS.warn) return "C";
  return "F";
}

function scoreToScenarioStatus(score: number, accessOk: boolean): ScenarioStatus {
  if (!accessOk || score < SCORE_THRESHOLDS.warn) return "bad";
  if (score < SCORE_THRESHOLDS.good) return "warn";
  if (score < SCORE_THRESHOLDS.excellent) return "good";
  return "excellent";
}

function classifyCases(cases: CaseEntry[]) {
  let passed = 0;
  let failed = 0;
  const failedProbes = new Set<string>();
  const scoredProbes = new Set<string>();
  for (const c of cases) {
    if (c.skipped) continue;
    if (c.verdict === "pass" || c.verdict === "expected") {
      passed++;
      scoredProbes.add(c.id);
    } else if (c.verdict === "difference" || c.verdict === "access") {
      failed++;
      failedProbes.add(c.id);
      scoredProbes.add(c.id);
    }
  }
  return {
    passed,
    failed,
    total: passed + failed,
    failedProbes: [...failedProbes],
    allProbes: [...scoredProbes],
  };
}

function dimScore(cases: CaseEntry[]): number | null {
  const { passed, total } = classifyCases(cases);
  if (total === 0) return null;
  return Math.round((passed / total) * 100);
}

export function computeRouteScore(
  route: CustomerRoute,
  allCases: CaseEntry[],
  clusters?: CustomerCluster[]
): RouteScoreSummary {
  const m = route.metrics;
  const scoped = allCases.filter((c) => c.target === route.target && c.protocol === route.protocol && !c.skipped);
  const generatedCount = m?.generated ?? scoped.filter((c) => c.generated).length;
  const executed = m?.executed ?? scoped.length;
  const accessOk = route.access !== "接入失败" && generatedCount > 0 && executed > 0;

  let passRate = 0;
  if (m && m.coreVerifiable > 0) passRate = m.corePositiveRate;
  else if (m && m.scored > 0) passRate = (m.passed + m.expectedRejections) / m.scored;
  else {
    const stat = classifyCases(scoped);
    passRate = stat.total > 0 ? stat.passed / stat.total : 0;
  }

  const assessedWire = route.structures.filter((w) => w.status !== "unassessed");
  const differentWire = assessedWire.filter((w) => w.status === "different").length;
  const wireScore =
    assessedWire.length > 0
      ? Math.round(((assessedWire.length - differentWire) / assessedWire.length) * 100)
      : Math.round(passRate * 100);

  // Penalize by DISTINCT core root-cause clusters (with cap) rather than linearly multiplying
  // every probe that hit the same root cause (which triple-counted repeated quirks like include_usage).
  const rawCoreS1 = m?.coreS1 ?? m?.severityRuns?.[0] ?? 0;
  const rawCoreS2 = m?.coreS2 ?? m?.severityRuns?.[1] ?? 0;
  const coreClusters = (clusters ?? []).filter(
    (cl) => cl.target === route.target && cl.protocol === route.protocol && (!cl.layer || cl.layer === "core")
  );
  const clusterS1 = coreClusters.filter((cl) => cl.severity === "S1").length;
  const clusterS2 = coreClusters.filter((cl) => cl.severity === "S2").length;
  const distinctS1 = rawCoreS1 === 0 ? 0 : Math.min(rawCoreS1, clusterS1 > 0 ? clusterS1 : rawCoreS1);
  const distinctS2 = rawCoreS2 === 0 ? 0 : Math.min(rawCoreS2, clusterS2 > 0 ? clusterS2 : rawCoreS2);

  let score = 0;
  if (accessOk) {
    const baseScore = Math.round(passRate * 88 + (wireScore / 100) * 12);
    const s1Penalty = Math.min(30, distinctS1 * 10);
    const s2Penalty = Math.min(12, distinctS2 * 3);
    score = Math.max(15, baseScore - s1Penalty - s2Penalty);
    if (m?.grade === "compatible" && rawCoreS1 === 0 && rawCoreS2 === 0 && passRate >= 0.9999 && differentWire === 0) {
      score = 100;
    } else if (m?.grade === "compatible" && score < 90) {
      score = Math.max(score, 90);
    }
    if (m?.grade === "degraded") {
      score = Math.min(score, 89);
      if (rawCoreS1 === 0) score = Math.max(score, Math.min(60, Math.round(passRate * 75)));
    }
    if (m?.grade === "limited") score = Math.min(score, 68);
    if (m?.grade === "unverified") score = Math.min(score, 74);
    if (m?.grade === "failed") score = Math.min(score, 48);
  }
  score = Math.max(0, Math.min(100, score));

  const byDim: Record<DimensionId, CaseEntry[]> = {
    chat: [],
    tools: [],
    stream: [],
    json: [],
    reasoning: [],
    agent: [],
  };
  for (const c of scoped) {
    const d = classifyProbeDimension(c);
    if (d) byDim[d].push(c);
  }

  const radarAxes: (number | null)[] = DIMENSIONS.map((d) => {
    const s = dimScore(byDim[d.id]);
    if (s == null) return null;
    return accessOk ? s : 0;
  });

  const diffCount = scoped.filter((c) => c.verdict === "difference").length;
  const accessFailCount = scoped.filter((c) => c.verdict === "access").length;

  return {
    target: route.target,
    protocol: route.protocol,
    name: `${route.target} · ${PROTO_META[route.protocol]?.short ?? route.protocol}`,
    model: route.model,
    score,
    grade: scoreToGrade(score, accessOk),
    accessOk,
    passRate,
    p50: m?.latencySamples ? m.p50 : null,
    p95: m?.latencySamples ? m.p95 : null,
    ttfb: m?.ttfbSamples ? m.ttfb : null,
    diffCount,
    accessFailCount,
    executed,
    radarAxes,
  };
}

export function buildExecutiveDigest(report: CustomerReport, lang: Lang = "zh"): ExecutiveDigest {
  const isEn = lang === "en";
  const cases = report.casebook ?? [];
  const activeRoutes = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const effectiveRoutes = activeRoutes.length ? activeRoutes : report.routes;
  const routeScores = effectiveRoutes.map((r) => computeRouteScore(r, cases, report.clusters));

  const anyAccessOk = routeScores.some((r) => r.accessOk);
  const failedRoutes = routeScores.filter((r) => !r.accessOk);
  const failedRouteNames = failedRoutes.map((r) => r.name);

  let avgScore = routeScores.length
    ? Math.round(routeScores.reduce((acc, r) => acc + r.score, 0) / routeScores.length)
    : 0;
  if (!anyAccessOk) avgScore = 0;

  let grade = scoreToGrade(avgScore, anyAccessOk);
  if (anyAccessOk && failedRoutes.length > 0 && (grade === "S" || grade === "A")) {
    grade = "B";
    avgScore = Math.min(avgScore, 74);
  }

  const p50List = routeScores.map((r) => r.p50).filter((v): v is number => v != null && v > 0);
  const ttfbList = routeScores.map((r) => r.ttfb).filter((v): v is number => v != null && v > 0);
  const maxP50 = p50List.length ? Math.max(...p50List) : null;
  const minTtfb = ttfbList.length ? Math.min(...ttfbList) : null;

  const speedLabel =
    maxP50 == null
      ? "—"
      : maxP50 < 1200
        ? isEn ? "Fast" : "极快"
        : maxP50 < 3500
          ? isEn ? "Smooth" : "流畅"
          : maxP50 < 8000
            ? isEn ? "Slow" : "偏慢"
            : isEn ? "Laggy" : "卡顿";

  const speedTone: ExecutiveDigest["speedTone"] =
    maxP50 == null ? "slate" : maxP50 < 1200 ? "emerald" : maxP50 < 3500 ? "blue" : maxP50 < 8000 ? "amber" : "rose";

  const totalCases = cases.length;
  const totalExecuted = cases.filter((c) => !c.skipped).length;
  const totalDiffs = cases.filter((c) => !c.skipped && c.verdict === "difference").length;
  const totalAccessFails = cases.filter((c) => !c.skipped && c.verdict === "access").length;

  const corePassRate = (() => {
    const totalW = routeScores.reduce((acc, r) => acc + Math.max(1, r.executed), 0);
    if (!totalW) return 0;
    return routeScores.reduce((acc, r) => acc + r.passRate * Math.max(1, r.executed), 0) / totalW;
  })();

  const casesByDim: Record<DimensionId, CaseEntry[]> = {
    chat: [],
    tools: [],
    stream: [],
    json: [],
    reasoning: [],
    agent: [],
  };
  for (const c of cases) {
    if (c.skipped) continue;
    const d = classifyProbeDimension(c);
    if (d) casesByDim[d].push(c);
  }

  const makeScenario = (id: DimensionId): PlainScenarioCard => {
    const title = getDimensionTitle(lang, id);
    const stat = classifyCases(casesByDim[id]);
    if (stat.total === 0) {
      return {
        id,
        title,
        status: "untested",
        statusLabel: isEn ? "Untested" : "未测",
        score: null,
        passed: 0,
        total: 0,
        failedProbes: [],
        allProbes: [],
      };
    }
    const sc = Math.round((stat.passed / stat.total) * 100);
    const status = scoreToScenarioStatus(sc, anyAccessOk);
    const statusLabel =
      status === "excellent"
        ? sc === 100
          ? isEn ? "Pass" : "通过"
          : isEn ? "Great" : "优秀"
        : status === "good"
          ? isEn ? "Stable" : "稳定"
          : status === "warn"
            ? isEn ? "Diff" : "有差异"
            : isEn ? "Failed" : "异常";
    return {
      id,
      title,
      status,
      statusLabel,
      score: sc,
      passed: stat.passed,
      total: stat.total,
      failedProbes: stat.failedProbes,
      allProbes: stat.allProbes,
    };
  };

  const agentScenario = ((): PlainScenarioCard => {
    const title = getDimensionTitle(lang, "agent");
    const stat = classifyCases(casesByDim.agent);
    const assessed = (report.agents ?? []).filter((a) => !/尚缺|未测|未覆盖|未记录|证据不足/.test(a.result));
    const ready = assessed.filter(
      (a) => /就绪|通过|兼容|可用|回放取得生成响应/.test(a.result) && !/受限|失败|不兼容/.test(a.result)
    );
    if (stat.total === 0 && assessed.length === 0) {
      return {
        id: "agent",
        title,
        status: "untested",
        statusLabel: isEn ? "Untested" : "未测",
        score: null,
        passed: 0,
        total: 0,
        failedProbes: [],
        allProbes: [],
      };
    }
    const sc = stat.total > 0 ? Math.round((stat.passed / stat.total) * 100) : Math.round((ready.length / assessed.length) * 100);
    const status = scoreToScenarioStatus(sc, anyAccessOk);
    const statusLabel =
      status === "excellent"
        ? isEn ? "Ready" : "就绪"
        : status === "good"
          ? isEn ? "Usable" : "可用"
          : status === "warn"
            ? isEn ? "Limited" : "受限"
            : isEn ? "Failed" : "异常";
    return {
      id: "agent",
      title,
      status,
      statusLabel,
      score: sc,
      passed: stat.total > 0 ? stat.passed : ready.length,
      total: stat.total > 0 ? stat.total : assessed.length,
      failedProbes: stat.failedProbes,
      allProbes: stat.allProbes,
    };
  })();

  const scenarios: PlainScenarioCard[] = [
    makeScenario("chat"),
    makeScenario("tools"),
    makeScenario("stream"),
    makeScenario("json"),
    makeScenario("reasoning"),
    agentScenario,
  ];

  const weakDims = scenarios
    .filter((s) => s.status === "bad" || s.status === "warn")
    .sort((a, b) => (a.score ?? 100) - (b.score ?? 100))
    .map((s) => s.title);

  let headline = "";
  if (!anyAccessOk) headline = isEn ? "Access Failed · No Generated Output" : "接入失败 · 未收到生成响应";
  else if (failedRoutes.length > 0)
    headline = isEn
      ? `Partial Access Failure (${failedRoutes.length}/${routeScores.length} routes)`
      : `部分协议接入失败（${failedRoutes.length}/${routeScores.length}）`;
  else if (grade === "S") headline = isEn ? "Highly Compatible · Stable End-to-End" : "高度兼容 · 全链路稳定";
  else if (grade === "A") headline = isEn ? "Production Ready · Minor Edge Differences" : "主力可用 · 存在少量细节差异";
  else if (grade === "B")
    headline = weakDims.length
      ? isEn
        ? `Partially Compatible · Issues in ${weakDims.slice(0, 2).join(" & ")}`
        : `部分兼容 · ${weakDims.slice(0, 2).join("与")}存在差异`
      : isEn
        ? "Partially Compatible · Protocol Differences Found"
        : "部分兼容 · 部分协议能力存在差异";
  else if (grade === "C") headline = isEn ? "Weak Compatibility · Multiple Protocol Gaps" : "兼容性较弱 · 存在较多协议偏差";
  else headline = isEn ? "Incompatible · Core Pipeline Broken" : "不兼容 · 核心链路异常";

  const highlights: string[] = [];
  const pitfalls: string[] = [];
  for (const s of scenarios) {
    if (s.status === "excellent") highlights.push(`${s.title} ${s.passed}/${s.total}`);
    else if (s.status === "bad" || s.status === "warn") pitfalls.push(`${s.title} ${s.passed}/${s.total}`);
  }
  if (anyAccessOk && minTtfb != null && minTtfb < 700) {
    highlights.push(isEn ? `TTFB ${formatDuration(minTtfb)}` : `首字延迟 ${formatDuration(minTtfb)}`);
  }
  if (failedRouteNames.length > 0) {
    pitfalls.unshift(
      isEn
        ? `${failedRouteNames.slice(0, 2).join(", ")} access failed`
        : `${failedRouteNames.slice(0, 2).join("、")} 接入失败`
    );
  }
  if (effectiveRoutes.some((r) => (r.metrics?.bufferedRuns ?? 0) > 0)) {
    pitfalls.push(isEn ? "Stream buffering detected" : "检测到流式缓冲");
  }
  for (const cluster of (report.clusters ?? []).slice(0, 3)) {
    pitfalls.push(`[${cluster.severity}] ${cluster.feature} · ${getFindingLabel(lang, cluster.label, FINDING_LABELS)}`);
  }

  return {
    score: avgScore,
    grade,
    headline,
    speedLabel,
    speedTone,
    maxP50,
    minTtfb,
    corePassRate,
    totalExecuted,
    totalCases,
    totalDiffs,
    totalAccessFails,
    failedRouteNames,
    highlights: [...new Set(highlights)].slice(0, 4),
    pitfalls: [...new Set(pitfalls)].slice(0, 4),
    scenarios,
    routeScores,
  };
}

export function buildViralCopyText(
  reportName: string,
  targets: string[],
  digest: ExecutiveDigest,
  lang: Lang = "zh"
): string {
  const isEn = lang === "en";
  const dot = (s: ScenarioStatus) =>
    s === "excellent" ? "🟢" : s === "good" ? "🔵" : s === "warn" ? "🟡" : s === "bad" ? "🔴" : "⚪";
  if (isEn) {
    const issueParts = [`Diffs ${digest.totalDiffs}`];
    if (digest.totalAccessFails > 0) issueParts.push(`Access Fails ${digest.totalAccessFails}`);
    const lines = [
      `gwprobe Gateway Report · ${targets.join(" / ") || reportName}`,
      `Grade: ${digest.grade} (${digest.score}/100) · ${digest.headline}`,
      `Core Pass ${(digest.corePassRate * 100).toFixed(1)}% · P50 ${formatDuration(digest.maxP50)} · ${issueParts.join(" · ")}`,
      ``,
      ...digest.scenarios.map((s) => `${dot(s.status)} ${s.title}: ${s.statusLabel}${s.total ? ` (${s.passed}/${s.total})` : ""}`),
    ];
    if (digest.pitfalls.length) lines.push(``, `Issues: ${digest.pitfalls.join(" / ")}`);
    return lines.join("\n");
  }
  const issueParts = [`差异 ${digest.totalDiffs}`];
  if (digest.totalAccessFails > 0) issueParts.push(`接入失败 ${digest.totalAccessFails}`);
  const lines = [
    `gwprobe 网关测评 · ${targets.join(" / ") || reportName}`,
    `评级：${digest.grade} (${digest.score}/100) · ${digest.headline}`,
    `核心通过率 ${(digest.corePassRate * 100).toFixed(1)}% · P50 ${formatDuration(digest.maxP50)} · ${issueParts.join(" · ")}`,
    ``,
    ...digest.scenarios.map((s) => `${dot(s.status)} ${s.title}：${s.statusLabel}${s.total ? ` (${s.passed}/${s.total})` : ""}`),
  ];
  if (digest.pitfalls.length) lines.push(``, `问题：${digest.pitfalls.join(" / ")}`);
  return lines.join("\n");
}
