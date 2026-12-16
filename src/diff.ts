import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildTargetStats, GRADE_LABEL, type CompatibilityGrade, type TargetColumnStats } from "./insights.ts";
import { assessProbe, effectiveFindings, reviewProbe, type ProbeReview } from "./probe_assessment.ts";
import type { ReportData } from "./report.ts";
import type { Finding, Probe, ProbeRun, Protocol, Severity } from "./types.ts";

export type GradeChange = "regressed" | "improved" | "same" | "added" | "removed";

export interface RouteDiff {
  key: string;
  before_key?: string;
  after_key?: string;
  protocol: Protocol;
  grade_before?: CompatibilityGrade;
  grade_after?: CompatibilityGrade;
  change: GradeChange;
  positive_rate_before?: number;
  positive_rate_after?: number;
  positive_rate_delta?: number;
  coverage_rate_before?: number;
  coverage_rate_after?: number;
  coverage_rate_delta?: number;
  p50_ms_before?: number;
  p50_ms_after?: number;
  p50_ms_delta?: number;
}

export interface ProbeDiffItem {
  route: string;
  probe_id: string;
  protocol: Protocol;
  before_verdict: ProbeReview["verdict"] | "missing";
  after_verdict: ProbeReview["verdict"] | "missing";
  before_severity?: Severity;
  after_severity?: Severity;
  summary: string;
}

export interface ReportDiff {
  before: { finished: string; targets: string[]; runs: number };
  after: { finished: string; targets: string[]; runs: number };
  routes: RouteDiff[];
  regressed_routes: number;
  improved_routes: number;
  regressed_probes: ProbeDiffItem[];
  fixed_probes: ProbeDiffItem[];
  added_probes: ProbeDiffItem[];
  removed_probes: ProbeDiffItem[];
}

const GRADE_RANK: Record<CompatibilityGrade, number> = {
  untested: -1,
  compatible: 0,
  unverified: 1,
  degraded: 2,
  limited: 3,
  failed: 4,
};

const SEV_RANK: Record<Severity, number> = { S4: 3, S3: 4, S2: 5, S1: 6 };

function verdictRank(verdict: ProbeReview["verdict"] | undefined, sev?: Severity): number {
  switch (verdict) {
    case undefined:
    case "skipped":
      return -1;
    case "pass":
    case "expected":
      return 0;
    case "observation":
    case "optional":
    case "unverified":
      return 1;
    case "setup":
      return 2;
    case "difference":
      return sev ? SEV_RANK[sev] : 4;
    case "access":
      return 7;
  }
}

function worstOf(fs: Finding[]): Severity | undefined {
  for (const s of ["S1", "S2", "S3", "S4"] as Severity[]) {
    if (fs.some((f) => f.severity === s)) return s;
  }
  return undefined;
}

function findingMap(data: ReportData): Map<string, Finding[]> {
  const out = new Map<string, Finding[]>();
  for (const f of data.findings ?? []) {
    const k = `${f.probe_id}|${f.target}/${f.protocol}`;
    (out.get(k) ?? out.set(k, []).get(k)!).push(f);
  }
  return out;
}

function reviewMap(data: ReportData, routeAlias?: Map<string, string>): Map<string, { route: string; probe_id: string; protocol: Protocol; verdict: ProbeReview["verdict"]; severity?: Severity; summary: string }> {
  const probes = new Map<string, Probe>((data.probes ?? []).map((p) => [p.id, p]));
  const fsMap = findingMap(data);
  const out = new Map<string, { route: string; probe_id: string; protocol: Protocol; verdict: ProbeReview["verdict"]; severity?: Severity; summary: string }>();
  for (const r of data.runs ?? []) {
    if (r.skipped) continue;
    const origRoute = `${r.target}/${r.protocol}`;
    const route = routeAlias?.get(origRoute) ?? origRoute;
    const p = probes.get(r.probe_id);
    const fs = fsMap.get(`${r.probe_id}|${origRoute}`) ?? [];
    const assessments = assessProbe(p, r, fs);
    const review = reviewProbe(p, r, fs, assessments);
    const real = effectiveFindings(p, r, fs, assessments);
    const severity = worstOf(real);
    const summary = real[0]?.message ?? review.summary.actual;
    out.set(`${route}|${r.probe_id}`, { route, probe_id: r.probe_id, protocol: r.protocol, verdict: review.verdict, severity, summary });
  }
  return out;
}

export function loadReportInput(inputPath: string): ReportData {
  const target = statSync(inputPath).isDirectory() ? join(inputPath, "results.json") : inputPath;
  return JSON.parse(readFileSync(target, "utf8")) as ReportData;
}

export function diffReports(before: ReportData, after: ReportData): ReportDiff {
  const statsBefore = buildTargetStats(before);
  const statsAfter = buildTargetStats(after);

  // Pair routes by target/protocol; if each report has only 1 target name and names differ, pair by protocol.
  const distinctTargetsBefore = new Set(statsBefore.map((s) => s.target));
  const distinctTargetsAfter = new Set(statsAfter.map((s) => s.target));
  const pairByProto = distinctTargetsBefore.size === 1 && distinctTargetsAfter.size === 1 && [...distinctTargetsBefore][0] !== [...distinctTargetsAfter][0];

  const routeKey = (s: TargetColumnStats) => (pairByProto ? s.protocol : s.key);
  const beforeByKey = new Map(statsBefore.map((s) => [routeKey(s), s]));
  const afterByKey = new Map(statsAfter.map((s) => [routeKey(s), s]));
  const allKeys = [...new Set([...beforeByKey.keys(), ...afterByKey.keys()])].sort();

  const beforeAlias = pairByProto ? new Map(statsBefore.map((s) => [s.key, s.protocol])) : undefined;
  const afterAlias = pairByProto ? new Map(statsAfter.map((s) => [s.key, s.protocol])) : undefined;

  const routes: RouteDiff[] = [];
  let regressed_routes = 0;
  let improved_routes = 0;

  for (const key of allKeys) {
    const b = beforeByKey.get(key);
    const a = afterByKey.get(key);
    const protocol = (a?.protocol ?? b?.protocol)!;
    let change: GradeChange;
    if (!b && a) change = "added";
    else if (b && !a) change = "removed";
    else if (b!.grade === "untested" && a!.grade === "untested") change = "same";
    else if (b!.grade === "untested") change = "added";
    else if (a!.grade === "untested") change = "removed";
    else {
      const rb = GRADE_RANK[b!.grade];
      const ra = GRADE_RANK[a!.grade];
      if (ra > rb) { change = "regressed"; regressed_routes++; }
      else if (ra < rb) { change = "improved"; improved_routes++; }
      else change = "same";
    }
    routes.push({
      key,
      before_key: b?.key,
      after_key: a?.key,
      protocol,
      grade_before: b?.grade,
      grade_after: a?.grade,
      change,
      positive_rate_before: b ? +b.core_positive_rate.toFixed(4) : undefined,
      positive_rate_after: a ? +a.core_positive_rate.toFixed(4) : undefined,
      positive_rate_delta: b && a ? +(a.core_positive_rate - b.core_positive_rate).toFixed(4) : undefined,
      coverage_rate_before: b ? +b.core_coverage_rate.toFixed(4) : undefined,
      coverage_rate_after: a ? +a.core_coverage_rate.toFixed(4) : undefined,
      coverage_rate_delta: b && a ? +(a.core_coverage_rate - b.core_coverage_rate).toFixed(4) : undefined,
      p50_ms_before: b?.p50_ms || undefined,
      p50_ms_after: a?.p50_ms || undefined,
      p50_ms_delta: b?.p50_ms && a?.p50_ms ? a.p50_ms - b.p50_ms : undefined,
    });
  }

  const revBefore = reviewMap(before, beforeAlias);
  const revAfter = reviewMap(after, afterAlias);
  const allProbeKeys = [...new Set([...revBefore.keys(), ...revAfter.keys()])].sort();

  const regressed_probes: ProbeDiffItem[] = [];
  const fixed_probes: ProbeDiffItem[] = [];
  const added_probes: ProbeDiffItem[] = [];
  const removed_probes: ProbeDiffItem[] = [];

  for (const pk of allProbeKeys) {
    const b = revBefore.get(pk);
    const a = revAfter.get(pk);
    if (!b && a) {
      added_probes.push({
        route: a.route,
        probe_id: a.probe_id,
        protocol: a.protocol,
        before_verdict: "missing",
        after_verdict: a.verdict,
        after_severity: a.severity,
        summary: a.summary.slice(0, 160),
      });
      continue;
    }
    if (b && !a) {
      removed_probes.push({
        route: b.route,
        probe_id: b.probe_id,
        protocol: b.protocol,
        before_verdict: b.verdict,
        after_verdict: "missing",
        before_severity: b.severity,
        summary: b.summary.slice(0, 160),
      });
      continue;
    }
    if (!b || !a) continue;
    const rb = verdictRank(b.verdict, b.severity);
    const ra = verdictRank(a.verdict, a.severity);
    if (
      ra > rb
      && (
        a.verdict === "difference"
        || a.verdict === "access"
        || ((b.verdict === "pass" || b.verdict === "expected") && (a.verdict === "unverified" || a.verdict === "optional" || a.verdict === "setup"))
      )
    ) {
      regressed_probes.push({
        route: a.route,
        probe_id: a.probe_id,
        protocol: a.protocol,
        before_verdict: b.verdict,
        after_verdict: a.verdict,
        before_severity: b.severity,
        after_severity: a.severity,
        summary: a.summary.slice(0, 160),
      });
    } else if (
      ra < rb
      && a.verdict !== "difference"
      && a.verdict !== "access"
      && (
        b.verdict === "difference"
        || b.verdict === "access"
        || ((b.verdict === "observation" || b.verdict === "unverified" || b.verdict === "setup")
          && (a.verdict === "pass" || a.verdict === "expected"))
      )
    ) {
      fixed_probes.push({
        route: a.route,
        probe_id: a.probe_id,
        protocol: a.protocol,
        before_verdict: b.verdict,
        after_verdict: a.verdict,
        before_severity: b.severity,
        after_severity: a.severity,
        summary: a.summary.slice(0, 160),
      });
    }
  }

  return {
    before: { finished: before.finished, targets: before.targets, runs: (before.runs ?? []).length },
    after: { finished: after.finished, targets: after.targets, runs: (after.runs ?? []).length },
    routes,
    regressed_routes,
    improved_routes,
    regressed_probes,
    fixed_probes,
    added_probes,
    removed_probes,
  };
}

const pct = (v: number | undefined) => (v === undefined ? "—" : `${(v * 100).toFixed(1)}%`);
const pctDelta = (v: number | undefined) => (v === undefined ? "—" : `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}pp`);

export function renderDiffMarkdown(diff: ReportDiff): string {
  const lines: string[] = [];
  lines.push("# gwprobe 版本回归对比");
  lines.push("");
  lines.push(`- **基线 (before)**: ${diff.before.targets.join(", ") || "—"} (${diff.before.finished}, ${diff.before.runs} runs)`);
  lines.push(`- **新版 (after)**: ${diff.after.targets.join(", ") || "—"} (${diff.after.finished}, ${diff.after.runs} runs)`);
  lines.push(`- **总结**: 路由降级 **${diff.regressed_routes}** · 路由改善 **${diff.improved_routes}** · 新增回归探针 **${diff.regressed_probes.length}** · 已修复探针 **${diff.fixed_probes.length}** · 新增探针 **${diff.added_probes.length}** · 移除探针 **${diff.removed_probes.length}**`);
  lines.push("");
  lines.push("## 路由对比");
  lines.push("");
  lines.push("| 路由 | 评级变化 | 正向通过率 | 覆盖率 | P50 耗时变化 |");
  lines.push("| :--- | :--- | :--- | :--- | :--- |");
  for (const r of diff.routes) {
    const gb = r.grade_before ? GRADE_LABEL[r.grade_before] : "—";
    const ga = r.grade_after ? GRADE_LABEL[r.grade_after] : "—";
    const gradeCell = r.change === "regressed" ? `⚠ ${gb} → ${ga}` : r.change === "improved" ? `↑ ${gb} → ${ga}` : `${gb} → ${ga}`;
    const posCell = `${pct(r.positive_rate_before)} → ${pct(r.positive_rate_after)} (${pctDelta(r.positive_rate_delta)})`;
    const covCell = `${pct(r.coverage_rate_before)} → ${pct(r.coverage_rate_after)} (${pctDelta(r.coverage_rate_delta)})`;
    const latCell = r.p50_ms_before && r.p50_ms_after ? `${r.p50_ms_before}ms → ${r.p50_ms_after}ms (${r.p50_ms_delta! > 0 ? "+" : ""}${r.p50_ms_delta}ms)` : "—";
    lines.push(`| ${r.key} | ${gradeCell} | ${posCell} | ${covCell} | ${latCell} |`);
  }

  if (diff.regressed_probes.length) {
    lines.push("");
    lines.push("## 新增回归探针");
    lines.push("");
    lines.push("| 路由 | 探针 | 变化 | 说明 |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const p of diff.regressed_probes) {
      const b = p.before_severity ? `${p.before_verdict}(${p.before_severity})` : p.before_verdict;
      const a = p.after_severity ? `${p.after_verdict}(${p.after_severity})` : p.after_verdict;
      lines.push(`| ${p.route} | ${p.probe_id} | ${b} → ${a} | ${p.summary.replace(/[\r\n]+/g, " ").replaceAll("|", "\\|")} |`);
    }
  }

  if (diff.fixed_probes.length) {
    lines.push("");
    lines.push("## 已修复探针");
    lines.push("");
    lines.push("| 路由 | 探针 | 变化 |");
    lines.push("| :--- | :--- | :--- |");
    for (const p of diff.fixed_probes) {
      const b = p.before_severity ? `${p.before_verdict}(${p.before_severity})` : p.before_verdict;
      const a = p.after_severity ? `${p.after_verdict}(${p.after_severity})` : p.after_verdict;
      lines.push(`| ${p.route} | ${p.probe_id} | ${b} → ${a} |`);
    }
  }

  const addedFailing = diff.added_probes.filter((p) => p.after_verdict === "difference" || p.after_verdict === "access");
  if (addedFailing.length) {
    lines.push("");
    lines.push("## 新增探针中的失败项");
    lines.push("");
    lines.push("| 路由 | 探针 | 判定 | 说明 |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const p of addedFailing) {
      const a = p.after_severity ? `${p.after_verdict}(${p.after_severity})` : p.after_verdict;
      lines.push(`| ${p.route} | ${p.probe_id} | ${a} | ${p.summary.replace(/[\r\n]+/g, " ").replaceAll("|", "\\|")} |`);
    }
  }

  lines.push("");
  return lines.join("\n");
}
