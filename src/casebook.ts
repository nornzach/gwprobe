import { caseWalkthrough, type CaseWalkthrough } from "./case_walkthrough.ts";
import { classifyEvidenceTier, generatedResponse } from "./insights.ts";
import type { ProbeReview } from "./probe_assessment.ts";
import { generationProbe, probeLayer, type ProbeLayer } from "./probe_policy.ts";
import type { Finding, Probe, ProbeRun, Protocol, Turn } from "./types.ts";
import { isObj } from "./util.ts";
import { wireEndpoint } from "./wire_contracts.ts";

interface CaseExchange {
  turn: number;
  twin?: boolean;
  sample?: number;
  trial?: number;
  status?: number;
  total?: number;
  ttfb?: number;
  stream?: boolean;
  buffered?: boolean;
  counted?: false;
}

export interface CaseEntry {
  id: string;
  title: string;
  group: string;
  layer?: ProbeLayer;
  target: string;
  protocol: Protocol;
  feature: string;
  verdict: ProbeReview["verdict"];
  policy: string;
  label: string;
  notes: string[];
  walkthrough: CaseWalkthrough;
  endpoint?: string;
  generated: boolean;
  statuses: number[];
  times: number[];
  ttfb: number[];
  exchanges: CaseExchange[];
  severity: string[];
  tiers: string[];
  findings: { severity: string; tier: string; label: string; turn?: number; twin?: boolean; expected?: string; actual?: string; impact?: string; next?: string }[];
  outcome: string;
  wire: { rule: number; turn: number; ok: boolean; twin?: boolean; detail?: string }[];
  capabilities: number[];
  skipped?: string;
}

/** Repository descriptors are shareable. Filter credential-like tokens from user-authored labels. */
export function caseLabel(value: string, limit = 180): string {
  return value.replace(/\b(?:Bearer\s+\S+|sk[-_][\w-]{4,}|rk[-_][\w-]{4,}|sess[-_][\w-]{4,}|AIza[\w-]{10,}|gh[opsur]_[\w-]+|eyJ[\w-]*\.[\w-]+\.[\w-]+)\b/gi, "[已脱敏]")
    .replace(/\b(?:api[_-]?key|access[_-]?token|secret|password)\s*[=:]\s*[^\s,;]+/gi, "[已脱敏]")
    .replace(/[\r\n\t]+/g, " ").slice(0, limit);
}

export function caseSkipReason(reason: string): string {
  if (reason === "cancelled") return "测试取消，未执行。";
  if (reason.startsWith("no model configured")) return "这一协议没有配置模型。";
  if (reason === "protocol not enabled on target") return "这一目标没有启用此协议。";
  if (reason.startsWith("mock-only probe")) return "用例需要受控的模拟上游提供指定响应，当前目标没有配置模拟上游。";
  if (reason.startsWith("real-only probe")) return "用例需要真实上游提供相应能力，当前目标使用模拟上游。";
  return caseLabel(reason);
}

/** Only the representative of a shared batch contributes to measured HTTP and timing totals. */
export function buildCaseEntry(
  probe: Probe | undefined, run: ProbeRun, review: ProbeReview, effective: readonly Finding[], counted: boolean, buffered: boolean,
): CaseEntry {
  const exchanges: CaseExchange[] = [];
  const positive = !run.skipped && generationProbe(probe, run);
  let generated = false;
  const status = (value: unknown): number | undefined => typeof value === "number" && Number.isInteger(value) ? value : undefined;
  const measurement = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  function record(t: Turn, turn: number, twin?: boolean) {
    const isGeneration = positive && generatedResponse(t.ir);
    generated ||= isGeneration;
    if (run.limit) return; // Its representative turn would duplicate a recorded limit trial.
    const measured = counted && isGeneration;
    const stream = measured && Number.isFinite(t.ir.stream?.timing?.span_ratio);
    exchanges.push({
      turn, twin, status: status(t.exchange.status), counted: counted ? undefined : false,
      total: measured ? measurement(t.exchange.latency_ms) : undefined,
      ttfb: measured ? measurement(t.exchange.ttfb_ms) : undefined,
      stream: stream || undefined, buffered: stream && buffered || undefined,
    });
  }
  if (!run.skipped) {
    for (const [index, turn] of (run.turns ?? []).entries()) record(turn, index + 1);
    if (run.twin) record(run.twin, 1, true);
    for (const [sample, record] of (run.samples ?? []).entries()) for (const [index, ir] of record.ir.entries()) {
      generated ||= positive && generatedResponse(ir);
      exchanges.push({ turn: index + 1, sample: sample + 2, status: status(ir.status), counted: counted && !run.limit ? undefined : false });
    }
    for (const [index, trial] of (run.limit?.trials ?? []).entries()) {
      exchanges.push({ turn: index + 1, trial: index + 1, status: status(trial.status) });
    }
  }
  const findings = effective.map((f) => {
    const e = isObj(f.evidence) ? f.evidence : {};
    const text = (key: string) => typeof e[key] === "string" ? e[key] : undefined;
    return { severity: f.severity, tier: classifyEvidenceTier(f), label: f.label, turn: f.turn, twin: e.twin === true || undefined,
      expected: text("expected"), actual: text("actual"), impact: text("impact"), next: text("next") };
  });
  const outcome = { pass: "passed", expected: "expected", difference: "difference", access: "refused", optional: "pending", observation: "pending", setup: "pending", unverified: "pending", skipped: "skipped" }[review.verdict];
  return {
    id: run.probe_id, title: caseLabel(probe?.title ?? run.probe_id), group: caseLabel(probe?.group ?? "旧记录"), layer: probeLayer(probe, run.probe_id),
    protocol: run.protocol, target: run.target, feature: review.summary.feature, verdict: review.verdict, policy: review.policy, label: review.label,
    notes: [...new Set(review.observations.flatMap((a) => a.actual ? [a.actual] : []))],
    walkthrough: caseWalkthrough(probe, run, review), endpoint: wireEndpoint(run, probe), generated,
    statuses: exchanges.flatMap((e) => e.status === undefined ? [] : [e.status]),
    times: exchanges.flatMap((e) => e.total === undefined ? [] : [e.total]),
    ttfb: exchanges.flatMap((e) => e.ttfb === undefined ? [] : [e.ttfb]),
    exchanges, severity: [...new Set(findings.map((f) => f.severity))], tiers: [...new Set(findings.map((f) => f.tier))], findings,
    outcome, wire: [], capabilities: [], skipped: run.skipped ? caseSkipReason(run.skipped) : undefined,
  };
}
