import type { ReportData } from "./report.ts";
import type { ActualCostSummary, RouteActualCost } from "./cost.ts";
import { ACCESS_LABEL, accessEvidence, buildAgentReadiness, buildAuditLedger, buildEvidenceBreakdown, buildTargetStats, clusterFindings, replayAgent, type EvidenceBreakdown, type TargetColumnStats } from "./insights.ts";
import { probeLayer, type ProbeLayer } from "./probe_policy.ts";
import { assessProbe, effectiveFindings, reviewProbe, type Assessment, type ProbeReview } from "./probe_assessment.ts";
import { buildCaseEntry, caseLabel, type CaseEntry } from "./casebook.ts";
import { describeWire, wireEndpoint, type WireRow } from "./wire_contracts.ts";
import { PROTOCOLS, type Finding, type Protocol } from "./types.ts";

export interface CapabilityConclusion extends Omit<Assessment, "turn"> {
  count: number;
  index: number;
  examples: { id: string; title: string; turn: number; endpoint?: string }[];
}

/** One named probe per comparison so each matrix cell refers to the same task on every route. */
export const COMPARISON_CASES: Record<string, string> = {
  "A1-single-tool-roundtrip": "函数调用与结果回填",
  "G3-parallel-reverse-results": "并行调用与逆序回填",
  "B1-tool-choice-none": "禁用工具（tool_choice=none）",
  "D1-stream-tool-call": "流式工具调用与事件语法",
  "D2-stream-include-usage": "流末尾的用量统计",
  "D3-stream-pacing": "流式输出节奏（防缓冲）",
  "E4-json-schema-output": "按 Schema 输出 JSON",
  "E4b-json-schema-nested-nullable": "复杂嵌套/可空 JSON Schema",
  "C1-reasoning-signature-roundtrip": "推理签名多轮往返",
  "G6-prompt-cache-multiturn": "多轮提示词缓存",
  "P12-cache-control-effective": "cache_control 断点与缓存命中",
  "P2-max-tokens-effect": "输出长度限制（max_tokens）",
  "P4-developer-role": "developer 角色指令",
  "V1-image-readback": "多模态图片输入读回",
  "V2-system-canary": "系统提示词生效",
  "F1-invalid-key": "鉴权失败与错误信封",
};

interface CaseResult {
  state: Assessment["state"] | "mixed" | "outside";
  turn?: number;
  observation?: string;
}

export interface CustomerRoute {
  target: string;
  model?: string;
  protocol: Protocol;
  name: string;
  endpoint: string;
  addresses: string[];
  access: string;
  evidence: string;
  source: string;
  structures: WireRow[];
  capabilities: CapabilityConclusion[];
  cost?: RouteActualCost;
  metrics?: {
    executed: number; skipped: number; generated: number; fixtureIssues: number;
    passed: number; expectedRejections: number; passInterval?: [number, number];
    verdicts: TargetColumnStats["verdicts"]; scored: number;
    severityRuns: [number, number, number, number]; unverifiedRejections: number; inconclusive: number; networkErrors: number;
    http: Record<number, number>; latencySamples: number; ttfbSamples: number; p50: number; p95: number; ttfb: number;
    streamRuns: number; bufferedRuns: number;
    grade: TargetColumnStats["grade"];
    coreExecuted: number; coreVerifiable: number; corePassed: number; coreExpected: number; coreDifferences: number; coreOptional: number; coreRejected: number;
    coreS1: number; coreS2: number; corePositiveScored: number; corePositiveRate: number; coreCoverageRate: number;
    edgeExecuted: number; edgeDifferences: number;
    gateFailed: string[]; gateRejected: string[];
  };
  cases: Record<string, CaseResult>;
}

export interface CustomerAgent {
  target: string;
  name: string;
  result: string;
  explanation: string;
  next: string;
  probes?: string[];
  protocols?: Protocol[];
  variantSummary?: string;
}

export interface CustomerCluster {
  severity: "S1" | "S2" | "S3" | "S4";
  layer: ProbeLayer;
  label: string;
  tier: string;
  target: string;
  protocol: Protocol;
  feature: string;
  count: number;
  probes: string[];
}

export interface CustomerReport {
  summary: string[];
  routes: CustomerRoute[];
  casebook: CaseEntry[];
  clusters?: CustomerCluster[];
  evidence: EvidenceBreakdown;
  cost?: ActualCostSummary;
  period?: { start: number; end: number };
  agents: CustomerAgent[];
  severity: { code: string; meaning: string }[];
  limitations: string[];
}

const CLUSTER_LABELS: Record<Finding["label"], string> = {
  ACCEPT_FLIP: "拒绝预期未满足",
  REJECT_FLIP: "成功预期未满足",
  MISSING: "字段缺失",
  EXTRA: "额外字段",
  TYPE_CHANGED: "类型不同",
  ENUM_REMAPPED: "枚举不同",
  ORDER_CHANGED: "顺序不同",
  ID_SHAPE: "标识符命名",
  SEMANTIC_DEGRADED: "行为差异",
  PARAM_IGNORED: "参数效果待核",
  STREAM_GRAMMAR: "流式事件结构",
  STREAM_BUFFERED: "流式片段集中到达",
  USAGE_ARITH: "用量计算",
  REQUEST_REWRITE: "请求改写",
  RESPONSE_REWRITE: "响应改写",
  UPSTREAM_INVALID: "上游校验",
  SIGNATURE_FORGED: "签名被改写",
  LIMIT_DIFF: "实测边界差异",
  INCONCLUSIVE: "证据不足",
};
const CLUSTER_TIERS = { deterministic: "规则检查", baseline_diff: "基线对照", behavioral: "行为采样" } as const;

export const CUSTOMER_SEVERITY = [
  { code: "S1", meaning: "有证据表明业务流程可能中断，例如工具结果无法与发起调用配对。" },
  { code: "S2", meaning: "已核实功能或数据有实质差异，例如结构化结果不符合请求指定的 Schema。" },
  { code: "S3", meaning: "已核实字段、类型或流式结构有差异。依赖该结构的客户端可能需要适配。" },
  { code: "S4", meaning: "已核实的低影响差异。示例中的标识符写法单独记录在用例说明中。" },
];

/** Build the customer interpretation from the saved exchange and probe contract only. */
export function buildCustomerReport(data: ReportData, stats: TargetColumnStats[] = buildTargetStats(data)): CustomerReport {
  const probes = new Map((data.probes ?? []).map((p) => [p.id, p]));
  const runsByRoute = Map.groupBy(data.runs ?? [], (run) => `${run.target}/${run.protocol}`);
  const evidence = Map.groupBy(data.findings ?? [], (f) => `${f.target}/${f.protocol}/${f.probe_id}`);
  const statsByRoute = new Map(stats.map((s) => [s.key, s]));
  const cost = buildAuditLedger(data).cost;
  const costByRoute = new Map((cost?.routes ?? []).map((r) => [`${r.target}/${r.protocol}`, r]));
  const targets = [...new Set([...(data.targets ?? []), ...stats.map((s) => s.target)])];
  const routes: CustomerRoute[] = [];
  const casebook: CaseEntry[] = [];
  const summary: string[] = [];
  const agents: CustomerAgent[] = [];
  const replayEvidence = new Map<string, Assessment>();
  for (const target of targets) {
    const connected: string[] = [];
    const missing: string[] = [];
    const toolRoundtrips: string[] = [];
    const structured: string[] = [];
    const notes: string[] = [];
    const comparisons = new Map<string, { layer: ProbeLayer; feature: string; works: string[]; refused: { route: string; actual: string }[] }>();
    const badFixtures = new Set<string>();
    const evidenceExamples: { layer: ProbeLayer; route: string; item: CapabilityConclusion }[] = [];
    for (const protocol of PROTOCOLS) {
      const key = `${target}/${protocol}`;
      const runs = runsByRoute.get(key) ?? [];
      const stat = statsByRoute.get(key);
      const wire = describeWire(protocol, runs, probes);
      const byFeature = new Map<string, { conclusion: CapabilityConclusion; members: CaseEntry[] }>();
      const caseById = new Map<string, CaseEntry>();
      const batches = new Set<string>();
      const endpoints = new Map<string, number>();
      const cases: Record<string, CaseResult> = {};
      for (const id of Object.keys(COMPARISON_CASES)) {
        const protocols = probes.get(id)?.protocols;
        cases[id] = { state: protocols && !protocols.includes(protocol) ? "outside" : "untested" };
      }
      let fixtureIssues = 0;
      for (const run of runs) {
        const probe = probes.get(run.probe_id);
        const findings = evidence.get(`${key}/${run.probe_id}`) ?? [];
        const assessments = assessProbe(probe, run, findings);
        const review: ProbeReview = reviewProbe(probe, run, findings, assessments);
        const effective = effectiveFindings(probe, run, findings, assessments);
        const batch = !run.skipped && !run.batch?.bisected ? run.batch?.id : undefined;
        const entry = buildCaseEntry(probe, run, review, effective, !batch || !batches.has(batch), findings.some((f) => f.label === "STREAM_BUFFERED"));
        if (batch) batches.add(batch);
        casebook.push(entry);
        caseById.set(entry.id, entry);
        const endpoint = entry.endpoint;
        if (!run.skipped && !probe?.http && endpoint) endpoints.set(endpoint, (endpoints.get(endpoint) ?? 0) + 1);
        const recorded = new Set<string>();
        const primary = review.summary;
        if (review.verdict === "setup") {
          badFixtures.add(`${protocol}/${run.probe_id}`);
          fixtureIssues++;
        }
        if (primary && !run.skipped && Object.hasOwn(cases, run.probe_id)) {
          const prior = cases[run.probe_id];
          const mixed = prior.observation !== undefined && prior.state !== primary.state;
          cases[run.probe_id] = mixed || prior.state === "mixed" ? { state: "mixed" } : {
            state: primary.state, observation: primary.actual, turn: run.turns?.[primary.turn - 1] ? primary.turn : undefined,
          };
        }
        const agent = replayAgent(run.probe_id, protocol);
        if (agent && primary && (primary.state === "rejected" || primary.state === "setup" || (review.verdict === "difference" && review.summary))) {
          const agentKey = `${target}/${agent}`;
          const candidate = primary.state === "rejected" || primary.state === "setup" ? primary : review.summary;
          const previous = replayEvidence.get(agentKey);
          const candidatePri = candidate.state === "rejected" || candidate.state === "setup" ? 2 : 1;
          const prevPri = previous ? (previous.state === "rejected" || previous.state === "setup" ? 2 : 1) : 0;
          if (!previous || candidatePri > prevPri || (candidatePri === prevPri && !previous.actual.includes("明确") && candidate.actual.includes("明确"))) {
            replayEvidence.set(agentKey, candidate);
          }
        }
        if (review.verdict === "pass") {
          if (run.probe_id === "A1-single-tool-roundtrip") toolRoundtrips.push(wire.name);
          if (run.probe_id === "E4-json-schema-output") structured.push(wire.name);
        }
        if (primary && probe && !probe.http && !probe.raw && !run.probe_id.startsWith("AUTO-") && (probe.protocols?.length ?? 0) > 1 && run.model &&
            (primary.state === "verified" || primary.state === "rejected")) {
          const identity = `${run.probe_id}\0${run.model}\0${primary.feature}`;
          const contrast = comparisons.get(identity) ?? { layer: entry.layer ?? "core", feature: primary.feature, works: [], refused: [] };
          if (primary.state === "verified") contrast.works.push(wire.name);
          else contrast.refused.push({ route: wire.name, actual: primary.actual });
          comparisons.set(identity, contrast);
        }
        for (const assessment of [primary, ...review.observations]) {
          const { turn, ...item } = assessment;
          // Different return values or applicability rules must remain separate even for the same HTTP error code.
          const groupKey = JSON.stringify([item.state, item.feature, item.requirement, item.expected, item.actual, item.basis, item.impact, item.next, item.source]);
          if (recorded.has(groupKey)) continue;
          recorded.add(groupKey);
          let group = byFeature.get(groupKey);
          if (!group) {
            group = { conclusion: { ...item, count: 0, index: -1, examples: [] }, members: [] };
            byFeature.set(groupKey, group);
          }
          group.members.push(entry);
          group.conclusion.count++;
          if (group.conclusion.examples.length < 3) group.conclusion.examples.push({ id: run.probe_id, title: caseLabel(probe?.title ?? run.probe_id), turn, endpoint: turn === 1 ? endpoint : wireEndpoint(run, probe, turn) });
        }
      }
      const rank: Record<Assessment["state"], number> = { difference: 0, setup: 1, rejected: 2, uncertain: 3, verified: 4, accepted: 5, expected: 6, untested: 7 };
      const capabilities = [...byFeature.values()]
        .sort(({ conclusion: a }, { conclusion: b }) => rank[a.state] - rank[b.state] || b.count - a.count || a.feature.localeCompare(b.feature))
        .map(({ conclusion, members }, index) => {
          for (const entry of members) entry.capabilities.push(index);
          return { ...conclusion, index };
        });
      for (const [rule, row] of wire.rows.entries()) for (const { probeId, ...sample } of row.samples ?? []) {
        caseById.get(probeId)?.wire.push({ rule, ...sample });
      }
      routes.push({
        target, model: stat?.model ?? data.meta?.target_models?.[target]?.[protocol], protocol, name: wire.name,
        source: wire.source, endpoint: wire.endpoint, addresses: [...endpoints].sort((a, b) => b[1] - a[1]).map(([path]) => path),
        access: ACCESS_LABEL[stat?.access ?? "untested"], evidence: stat ? accessEvidence(stat) : "本次没有该协议的请求记录。",
        structures: wire.rows, capabilities, cases,
        ...(costByRoute.get(key) ? { cost: costByRoute.get(key) } : {}),
        metrics: stat && {
          executed: stat.executed, skipped: stat.skipped, generated: stat.generated, fixtureIssues,
          passed: stat.passed, expectedRejections: stat.rejected_ok, passInterval: stat.scored_runs ? stat.pass_rate_ci : undefined,
          verdicts: stat.verdicts, scored: stat.scored_runs,
          severityRuns: [stat.runs_s1, stat.runs_s2, stat.runs_s3, stat.runs_s4], unverifiedRejections: stat.rejected_unverified,
          inconclusive: stat.runs_inconclusive, networkErrors: stat.network_errors, http: stat.http_statuses,
          latencySamples: stat.latency_samples, ttfbSamples: stat.ttfb_samples, p50: stat.p50_ms, p95: stat.p95_ms, ttfb: stat.p50_ttfb_ms,
          streamRuns: stat.stream_runs, bufferedRuns: stat.buffered_streams,
          grade: stat.grade,
          coreExecuted: stat.core_executed, coreVerifiable: stat.core_verifiable, corePassed: stat.core_passed, coreExpected: stat.core_expected,
          coreDifferences: stat.core_differences, coreOptional: stat.core_optional, coreRejected: stat.core_rejected,
          coreS1: stat.core_s1, coreS2: stat.core_s2, corePositiveScored: stat.core_positive_scored, corePositiveRate: stat.core_positive_rate,
          coreCoverageRate: stat.core_coverage_rate,
          edgeExecuted: stat.layer_counts.edge, edgeDifferences: stat.edge_differences,
          gateFailed: stat.gate_checks.failed, gateRejected: stat.gate_checks.rejected,
        },
      });
      if (stat?.access === "verified") connected.push(wire.name);
      else if (!stat?.executed) missing.push(wire.name);
      else if (stat.access === "failed") notes.push(`${wire.name} 接入失败。${accessEvidence(stat)}。`);
      else notes.push(`${wire.name} 尚缺少成功生成的证据。${accessEvidence(stat)}。`);
      if (stat?.access === "verified" && stat.grade === "limited") {
        const reasons: string[] = [];
        if (stat.core_s1 > 0) reasons.push(`存在 ${stat.core_s1} 项核心 S1 差异`);
        const gates = [...stat.gate_checks.failed, ...stat.gate_checks.rejected];
        if (gates.length) reasons.push(`必过门禁未通过（${gates.join("、")}）`);
        if (stat.core_scored_runs >= 4 && stat.core_pass_rate < 0.5) reasons.push(`核心可判定通过率仅 ${(stat.core_pass_rate * 100).toFixed(1)}%`);
        if (stat.core_verifiable >= 4 && stat.core_coverage_rate < 0.5 && stat.core_rejected / stat.core_verifiable >= 0.3) reasons.push(`核心完成度仅 ${(stat.core_coverage_rate * 100).toFixed(1)}%（${stat.core_rejected} 项核心功能被拒）`);
        notes.push(`${wire.name} 虽然收到了生成响应，但评级为「能力受限」：${reasons.join("，") || "关键能力受限"}。`);
      }
      const coreFeatureSet = new Set(casebook.filter((c) => c.target === target && c.protocol === protocol && (c.layer ?? "core") === "core").map((c) => c.feature));
      const usageResults = capabilities.filter((c) => c.state === "difference" && c.feature === "流末尾的 token 用量");
      const usage = usageResults.find((c) => c.examples.some((e) => e.id === "D2-stream-include-usage")) ?? usageResults[0];
      const coreDiff = capabilities.find((c) => c.state === "difference" && coreFeatureSet.has(c.feature));
      const named = capabilities.find((c) => c.state === "rejected" && /明确|点名/.test(c.actual) && !c.feature.startsWith("自动生成"));
      const example = usage ?? coreDiff ?? named ?? capabilities.find((c) => c.state === "rejected" && !c.feature.startsWith("自动生成"));
      if (example) evidenceExamples.push({ layer: (usage || coreDiff) ? "core" : "edge", route: wire.name, item: example });
    }
    const models = new Set(stats.filter((s) => s.target === target && s.executed > 0).map((s) => s.model).filter(Boolean));
    const tested = models.size === 1 ? `${target} 的 ${[...models][0]}` : target;
    if (connected.length) summary.push(`${tested} 在 ${connected.join("、")} 上返回了生成结果。${missing.length ? `${missing.join("、")} 本次未测。` : ""}`);
    for (const note of notes) summary.push(`${target} 的 ${note}`);
    if (toolRoundtrips.length && toolRoundtrips.join() === structured.join()) {
      summary.push(`${toolRoundtrips.join("、")} 完成了两项业务检查。模型发起函数调用、收到回填后继续回答。结构化输出包含所要求的字段，类型也正确。`);
    } else {
      if (toolRoundtrips.length) summary.push(`${toolRoundtrips.join("、")} 完成了工具调用、结果回填和后续回答。`);
      if (structured.length) summary.push(`${structured.join("、")} 返回了符合本次 Schema 的 JSON。`);
    }
    if (!connected.length && missing.length) summary.push(`${missing.join("、")} 本次未测。`);
    const contrasts = [...comparisons.values()].filter((c) => c.works.length && c.refused.length);
    const coreContrasts = contrasts.filter((c) => c.layer === "core");
    const poolContrasts = coreContrasts.length ? coreContrasts : contrasts;
    const contrast = poolContrasts.find((c) => c.refused.some((failure) => failure.actual.includes("明确"))) ?? poolContrasts[0];
    if (contrast) summary.push(`同一模型的${contrast.feature}在 ${contrast.works.join("、")} 上通过。${contrast.refused[0].route} 拒绝了同一场景。${contrast.refused[0].actual}`);
    const concrete = evidenceExamples.find((ex) => ex.layer === "core" && ex.item.feature !== contrast?.feature && ex.item.state === "difference")
      ?? evidenceExamples.find((ex) => ex.item.feature !== contrast?.feature && ex.item.state === "difference")
      ?? evidenceExamples.find((ex) => ex.item.feature !== contrast?.feature);
    if (concrete) summary.push(`${concrete.route} 在「${concrete.item.feature}」上：${concrete.item.actual} ${concrete.item.impact}`);
  }
  for (const read of buildAgentReadiness(data, stats)) {
    const totalAgentProbes = read.tested_probes + read.variant_probes;
    if ((read.agent === "Cursor / Cline" || read.agent === "Gemini CLI") && totalAgentProbes === 0) continue;
    const rejected = read.rejected_replays;
    const observed = read.generated_replays;
    const blocked = read.status === "blocked";
    let result = "尚缺客户端回放证据";
    if (blocked) result = "核心回放全部被拒或接入失败";
    else if (rejected) result = "部分回放请求被拒";
    else if (totalAgentProbes && read.status === "degraded") result = "回放有差异";
    else if (observed && read.status === "ready") result = "回放取得生成响应";
    else if (observed && read.tested_probes > 0) result = "回放取得响应（部分未证实）";
    else if (read.variant_probes > 0) result = "仅记录扩展特性探测";
    const item = replayEvidence.get(`${read.target}/${read.agent}`);
    const example = item ? `${item.feature}。${item.actual}` : read.top_blockers[0];
    const variantSummary = read.variant_probes
      ? `扩展特性探针 ${read.variant_probes} 个（${read.variant_passed} 个符合，${read.variant_differences} 个差异，${read.variant_optional} 个可选/方言未触发）`
      : undefined;
    const explanation = totalAgentProbes
      ? (read.tested_probes
          ? `共回放 ${read.tested_probes} 个核心用例，${observed} 个取得生成结果，${rejected} 个在预期成功的步骤被拒或连接失败`
          : "本次未运行核心请求回放")
        + (variantSummary ? `；另有 ${variantSummary}` : "")
        + "。"
        + (example ? ` 例如，${example}` : "")
      : "本报告没有记录该客户端的专属请求回放。";
    const next = item?.next ?? (read.agent === "Cursor / Cline"
      ? "可在客户端配置该网关地址与模型，验证多工具定义和流末尾用量。"
      : `在「真实 CLI 测试」使用 ${read.agent} 执行代表性任务，核对退出码和实际产物。`);
    agents.push({ target: read.target, name: read.agent, result, explanation, next, probes: read.probe_ids, protocols: read.protocols, variantSummary });
  }
  const caseFeature = new Map<string, string>();
  for (const c of casebook) caseFeature.set(`${c.target}|${c.protocol}|${c.id}`, c.feature);
  const clusters: CustomerCluster[] = clusterFindings(data).map((g) => {
    const clusterProbes = [...new Set(g.items.map((x) => caseLabel(x.probe_id)))];
    const msgFeature = g.items[0]?.message?.split("。", 1)[0]?.trim();
    const feature = (msgFeature || undefined) ?? g.items.map((x) => caseFeature.get(`${g.target}|${g.protocol}|${x.probe_id}`)).find(Boolean) ?? CLUSTER_LABELS[g.label];
    return {
      severity: g.severity,
      layer: g.layer,
      label: CLUSTER_LABELS[g.label],
      tier: CLUSTER_TIERS[g.evidence_tier],
      target: caseLabel(g.target),
      protocol: g.protocol,
      feature,
      count: g.count,
      probes: clusterProbes,
    };
  });
  if (!summary.length) summary.push("本次报告没有可判定的协议运行记录。");
  const limitations = [
    data.baseline ? "本次配置了对照基线。基线差异仅适用于取得可比结果的用例。" : "本次使用网关的请求和响应进行判断。要定位到网关的转发环节，需要增加匹配的直连对照或上游收件记录。",
    "结构核对只覆盖原生接口定义的字段。托管工具、测试版功能和模型特性各有模型、部署及账户权限条件，请按实际需要的功能验收。",
    "用例按目标、协议与探针计数；严重度按已复核的发现计数。",
  ];
  if (casebook.some((c) => c.layer === "edge" || c.layer === "platform" || c.layer === "auto")) {
    limitations.push("边缘/平台/自动探测单独统计，不影响核心评级。");
  }
  const setupCount = casebook.filter((c) => c.verdict === "setup").length;
  if (setupCount > 0) {
    limitations.push(`另有 ${setupCount} 个自动/边缘样例因前提参数不完整已归类为「样例需修正」，不计入兼容性通过率。`);
  }
  if (data.cancelled) limitations.unshift("测试已取消，结论只覆盖已经完成的请求。");
  if (data.runs.some((r) => r.mock?.length)) limitations.push("有些用例使用了模拟上游，说明中的上游日志用于检查转发过程。");
  const start = Date.parse(data.started), end = Date.parse(data.finished);
  const period = Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : undefined;
  return { summary, routes, casebook, clusters, agents, evidence: buildEvidenceBreakdown(data), ...(cost && cost.priced_routes > 0 ? { cost } : {}), period, severity: CUSTOMER_SEVERITY, limitations };
}
