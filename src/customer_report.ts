import type { ReportData } from "./report.ts";
import { ACCESS_LABEL, accessEvidence, buildAgentReadiness, buildEvidenceBreakdown, buildTargetStats, replayAgent, type EvidenceBreakdown, type TargetColumnStats } from "./insights.ts";
import { assessProbe, effectiveFindings, reviewProbe, type Assessment, type ProbeReview } from "./probe_assessment.ts";
import { buildCaseEntry, caseLabel, type CaseEntry } from "./casebook.ts";
import { describeWire, wireEndpoint, type WireRow } from "./wire_contracts.ts";
import { PROTOCOLS, type Protocol } from "./types.ts";

export interface CapabilityConclusion extends Omit<Assessment, "turn"> {
  count: number;
  index: number;
  examples: { id: string; title: string; turn: number; endpoint?: string }[];
}

/** One named probe per comparison so each matrix cell refers to the same task on every route. */
export const COMPARISON_CASES: Record<string, string> = {
  "A1-single-tool-roundtrip": "函数调用与结果回填",
  "G3-parallel-reverse-results": "并行调用的结果配对",
  "E4-json-schema-output": "按 Schema 输出 JSON",
  "T3-custom-tool": "自由文本工具往返",
  "T1-web-search-sync": "联网搜索与来源引用",
  "D2-stream-include-usage": "流末尾的用量统计",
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
  metrics?: {
    executed: number; skipped: number; generated: number; fixtureIssues: number;
    passed: number; expectedRejections: number; passInterval?: [number, number];
    verdicts: TargetColumnStats["verdicts"]; scored: number;
    severityRuns: [number, number, number, number]; unverifiedRejections: number; inconclusive: number; networkErrors: number;
    http: Record<number, number>; latencySamples: number; ttfbSamples: number; p50: number; p95: number; ttfb: number;
    streamRuns: number; bufferedRuns: number;
  };
  cases: Record<string, CaseResult>;
}

export interface CustomerAgent {
  target: string;
  name: string;
  result: string;
  explanation: string;
  next: string;
}

export interface CustomerReport {
  summary: string[];
  routes: CustomerRoute[];
  casebook: CaseEntry[];
  evidence: EvidenceBreakdown;
  period?: { start: number; end: number };
  agents: CustomerAgent[];
  severity: { code: string; meaning: string }[];
  limitations: string[];
}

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
    const comparisons = new Map<string, { feature: string; works: string[]; refused: { route: string; actual: string }[] }>();
    const badFixtures = new Set<string>();
    let incompleteLogprobs = false;
    let properLogprobsRejected = false;
    const evidenceExamples: { route: string; item: CapabilityConclusion }[] = [];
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
        if (primary?.state === "setup" && primary.actual.includes("top_logprobs")) incompleteLogprobs = true;
        if (primary?.state === "rejected" && primary.feature === "逐 token 概率" && primary.actual.includes("logprobs=true") && primary.actual.includes("input_invalid") && primary.actual.includes("没有指出")) properLogprobsRejected = true;
        const agent = replayAgent(run.probe_id, protocol);
        if (agent && primary && (primary.state === "rejected" || primary.state === "setup")) {
          const agentKey = `${target}/${agent}`;
          const previous = replayEvidence.get(agentKey);
          if (!previous || (!previous.actual.includes("明确") && primary.actual.includes("明确"))) replayEvidence.set(agentKey, primary);
        }
        if (review.verdict === "pass") {
          if (run.probe_id === "A1-single-tool-roundtrip") toolRoundtrips.push(wire.name);
          if (run.probe_id === "E4-json-schema-output") structured.push(wire.name);
        }
        if (primary && probe && !probe.http && !probe.raw && !run.probe_id.startsWith("AUTO-") && (probe.protocols?.length ?? 0) > 1 && run.model &&
            (primary.state === "verified" || primary.state === "rejected")) {
          const identity = `${run.probe_id}\0${run.model}\0${primary.feature}`;
          const contrast = comparisons.get(identity) ?? { feature: primary.feature, works: [], refused: [] };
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
        metrics: stat && {
          executed: stat.executed, skipped: stat.skipped, generated: stat.generated, fixtureIssues,
          passed: stat.passed, expectedRejections: stat.rejected_ok, passInterval: stat.scored_runs ? stat.pass_rate_ci : undefined,
          verdicts: stat.verdicts, scored: stat.scored_runs,
          severityRuns: [stat.runs_s1, stat.runs_s2, stat.runs_s3, stat.runs_s4], unverifiedRejections: stat.rejected_unverified,
          inconclusive: stat.runs_inconclusive, networkErrors: stat.network_errors, http: stat.http_statuses,
          latencySamples: stat.latency_samples, ttfbSamples: stat.ttfb_samples, p50: stat.p50_ms, p95: stat.p95_ms, ttfb: stat.p50_ttfb_ms,
          streamRuns: stat.stream_runs, bufferedRuns: stat.buffered_streams,
        },
      });
      if (stat?.access === "verified") connected.push(wire.name);
      else if (!stat?.executed) missing.push(wire.name);
      else if (stat.access === "failed") notes.push(`${wire.name} 接入失败。${accessEvidence(stat)}。`);
      else notes.push(`${wire.name} 尚缺少成功生成的证据。${accessEvidence(stat)}。`);
      const usageResults = capabilities.filter((c) => c.state === "difference" && c.feature === "流末尾的 token 用量");
      const usage = usageResults.find((c) => c.examples.some((e) => e.id === "D2-stream-include-usage")) ?? usageResults[0];
      const named = capabilities.find((c) => c.state === "rejected" && /明确|点名/.test(c.actual) && !c.feature.startsWith("自动生成"));
      const example = usage ?? named ?? capabilities.find((c) => c.state === "rejected" && !c.feature.startsWith("自动生成"));
      if (example) evidenceExamples.push({ route: wire.name, item: example });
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
    const contrast = contrasts.find((c) => c.refused.some((failure) => failure.actual.includes("明确"))) ?? contrasts[0];
    if (contrast) summary.push(`同一模型的${contrast.feature}在 ${contrast.works.join("、")} 上通过。${contrast.refused[0].route} 拒绝了同一场景。${contrast.refused[0].actual}`);
    const concrete = evidenceExamples.find((ex) => ex.item.feature !== contrast?.feature && ex.item.state === "difference")
      ?? evidenceExamples.find((ex) => ex.item.feature !== contrast?.feature);
    if (concrete) summary.push(`${concrete.route} 的${concrete.item.feature}。${concrete.item.actual} ${concrete.item.impact}`);
    if (badFixtures.size) {
      summary.push(`有 ${badFixtures.size} 个测试用例的实发参数存在可定位的配置问题，需要修正样例后复测。` +
        (incompleteLogprobs ? "例如，测试程序请求了候选概率，却漏发了启用概率输出的 logprobs=true。" : "") +
        (properLogprobsRejected ? "另一个用例正确启用了概率参数，服务仍返回 input_invalid，其原因有待确认。" : ""));
    }
  }
  for (const read of buildAgentReadiness(data, stats)) {
    const rejected = read.rejected_replays;
    const observed = read.generated_replays;
    const blocked = read.status === "blocked";
    let result = "尚缺客户端回放证据";
    if (blocked) result = "本次配置的接入失败";
    else if (rejected) result = "部分回放请求被拒";
    else if (read.tested_probes && read.status === "degraded") result = "回放有差异";
    else if (observed) result = "回放取得生成响应";
    const item = replayEvidence.get(`${read.target}/${read.agent}`);
    const example = item ? `${item.feature}。${item.actual}` : read.top_blockers[0];
    const explanation = read.tested_probes
      ? `共回放 ${read.tested_probes} 个用例，${observed} 个取得生成结果，${rejected} 个在预期成功的步骤被拒或连接失败。` + (example ? ` 例如，${example}` : "")
      : "本报告没有记录该客户端的专属请求回放。";
    const next = item?.next ?? `在「真实 CLI 测试」使用 ${read.agent} 执行代表性任务，核对退出码和实际产物。`;
    agents.push({ target: read.target, name: read.agent, result, explanation, next });
  }
  if (!summary.length) summary.push("本次报告没有可判定的协议运行记录。");
  const limitations = [
    data.baseline ? "本次配置了对照基线。基线差异仅适用于取得可比结果的用例。" : "本次使用网关的请求和响应进行判断。要定位到网关的转发环节，需要增加匹配的直连对照或上游收件记录。",
    "原生接口定义字段的结构。托管工具、测试版功能和模型特性各有模型、部署及账户权限条件，请按实际需要的功能验收。",
    "用例按目标、协议和探针计数。同一用例可能有多条往返，也可能匹配多条结构规则。严重度按已复核的发现计数。",
  ];
  if (data.cancelled) limitations.unshift("测试已取消，结论只覆盖已经完成的请求。");
  if (data.runs.some((r) => r.mock?.length)) limitations.push("有些用例使用了模拟上游，说明中的上游日志用于检查转发过程。");
  const start = Date.parse(data.started), end = Date.parse(data.finished);
  const period = Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : undefined;
  return { summary, routes, casebook, agents, evidence: buildEvidenceBreakdown(data), period, severity: CUSTOMER_SEVERITY, limitations };
}
