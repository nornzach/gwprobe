// 一次完整检测的编排：（可选）基线 → 各目标 → 判定 → 跨探针对比 → 指纹。CLI 与 Web 控制台共用。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeTargetPricing } from "./cost.ts";
import { fingerprint } from "./fingerprint.ts";
import { isGroupTestableSchemaProbe, runSchemaGroupBatch } from "./group_test.ts";
import { buildAuditLedger } from "./insights.ts";
import { attribute, inferModelFamily, type AttributionSummary, type Profile, summarizeAttribution } from "./profiles.ts";
import { collectFeatures, featuresToJson, type FeatureVector } from "./signals.ts";
import { startMock } from "./mock/server.ts";
import { evaluate, evaluateCompare } from "./oracle.ts";
import type { ReportData } from "./report.ts";
import { runProbe } from "./runner.ts";
import { type Finding, type ModelPricing, PROTOCOLS, type Probe, type ProbeRun, type Protocol, type ReportMeta, type Target } from "./types.ts";

export const runKey = (probeId: string, protocol: Protocol) => `${probeId}::${protocol}`;

export type SuiteEvent =
  | { type: "plan"; total: number; baseline: number }
  | { type: "phase"; phase: "baseline" | "target"; target: string }
  | { type: "run"; phase: "baseline" | "target"; index: number; total: number; run: ProbeRun; findings: Finding[] }
  | { type: "log"; message: string };

export interface SuiteOptions {
  targets: Record<string, Target>;
  targetNames: string[];
  /** 基线：实时跑某个目标，或读取快照目录 */
  baseline?: { target: string } | { dir: string };
  probes: Probe[];
  protocols: Protocol[];
  /** 来源档案：给定时，每个目标都会输出归属判定 */
  profiles?: Profile[];
  /** 同时在途的运行数（默认 4）。同一个目标内并发，会放大对被测服务的压力，限流敏感时调低 */
  concurrency?: number;
  /** 启用先合后拆 Schema 分组探测（Group Testing）以降低批量关键字扫描损耗 */
  groupTest?: boolean;
  onEvent?: (e: SuiteEvent) => void;
  signal?: AbortSignal;
}

export function loadBaselineDir(dir: string): Map<string, ProbeRun> {
  const m = new Map<string, ProbeRun>();
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "index.json")) {
    const r = JSON.parse(readFileSync(join(dir, f), "utf8")) as ProbeRun;
    m.set(runKey(r.probe_id, r.protocol), r);
  }
  return m;
}

export const planFor = (probes: Probe[], protocols: Protocol[]) =>
  probes.flatMap((p) => p.protocols.filter((x) => protocols.includes(x)).map((proto) => ({ probe: p, protocol: proto })));

/** 受限并发的 map，结果保持输入顺序；onDone 按完成顺序回调 */
async function pool<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>, signal?: AbortSignal): Promise<(R | undefined)[]> {
  const out: (R | undefined)[] = new Array(items.length);
  if (!items.length) return out;
  const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal?.aborted) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(safeLimit, items.length)) }, worker));
  return out;
}

export async function runSuite(o: SuiteOptions): Promise<ReportData> {
  const emit = o.onEvent ?? (() => {});
  const started = new Date().toISOString();
  const plan = planFor(o.probes, o.protocols);
  const limit = Number.isFinite(o.concurrency) && (o.concurrency ?? 0) >= 1 ? Math.floor(o.concurrency!) : 4;
  const liveBaseline = o.baseline && "target" in o.baseline ? o.targets[o.baseline.target] : undefined;
  for (const n of o.targetNames) if (!o.targets[n]) throw new Error(`unknown target ${n}`);
  if (o.baseline && "target" in o.baseline && !liveBaseline) throw new Error(`unknown baseline target ${o.baseline.target}`);

  const baselineCount = liveBaseline ? plan.length : 0;
  const total = baselineCount + plan.length * o.targetNames.length;
  emit({ type: "plan", total, baseline: baselineCount });
  let index = 0;
  let totalSavedRequests = 0;
  const groupEligible = o.groupTest ? o.probes.filter(isGroupTestableSchemaProbe) : [];
  const groupEligibleIds = new Set(groupEligible.map((p) => p.id));
  const atomicProbes = o.groupTest ? o.probes.filter((p) => !groupEligibleIds.has(p.id)) : o.probes;
  const atomicPlan = planFor(atomicProbes, o.protocols);

  let baseline: Map<string, ProbeRun> | undefined;
  if (liveBaseline) {
    emit({ type: "phase", phase: "baseline", target: liveBaseline.name });
    baseline = new Map();
    if (groupEligible.length) {
      for (const proto of o.protocols) {
        if (o.signal?.aborted) break;
        const ps = groupEligible.filter((p) => p.protocols.includes(proto));
        if (!ps.length) continue;
        const { runs: gRuns, savedRequests } = await runSchemaGroupBatch(ps, liveBaseline, proto, 6, { signal: o.signal, concurrency: limit });
        totalSavedRequests += savedRequests;
        for (const r of gRuns) {
          baseline.set(runKey(r.probe_id, proto), r);
          emit({ type: "run", phase: "baseline", index: ++index, total, run: r, findings: [] });
        }
      }
    }
    await pool(
      atomicPlan,
      limit,
      async ({ probe, protocol }) => {
        const run = await runProbe(probe, liveBaseline, protocol, o.signal);
        baseline!.set(runKey(probe.id, protocol), run);
        emit({ type: "run", phase: "baseline", index: ++index, total, run, findings: [] });
      },
      o.signal,
    );
  } else if (o.baseline && "dir" in o.baseline) {
    baseline = loadBaselineDir(o.baseline.dir);
    emit({ type: "log", message: `基线快照 ${o.baseline.dir}：${baseline.size} 条` });
  }

  const runs: ProbeRun[] = [];
  const findings: Finding[] = [];
  const features: ReportData["features"] = {};
  const attribution: NonNullable<ReportData["attribution"]> = {};
  const gateway: NonNullable<ReportData["gateway"]> = {};
  const probeById = new Map(o.probes.map((p) => [p.id, p]));
  for (const name of o.targetNames) {
    if (o.signal?.aborted) break;
    emit({ type: "phase", phase: "target", target: name });
    const targetRuns: ProbeRun[] = [];
    if (groupEligible.length) {
      for (const proto of o.protocols) {
        if (o.signal?.aborted) break;
        const ps = groupEligible.filter((p) => p.protocols.includes(proto));
        if (!ps.length) continue;
        const { runs: gRuns, savedRequests } = await runSchemaGroupBatch(ps, o.targets[name]!, proto, 6, { signal: o.signal, concurrency: limit });
        totalSavedRequests += savedRequests;
        for (const r of gRuns) {
          const probe = probeById.get(r.probe_id)!;
          const fs = evaluate(probe, r, baseline ? (baseline.get(runKey(probe.id, proto)) ?? null) : undefined);
          targetRuns.push(r);
          findings.push(...fs);
          emit({ type: "run", phase: "target", index: ++index, total, run: r, findings: fs });
        }
      }
    }
    await pool(
      atomicPlan,
      limit,
      async ({ probe, protocol }) => {
        const run = await runProbe(probe, o.targets[name], protocol, o.signal);
        const fs = evaluate(probe, run, baseline ? (baseline.get(runKey(probe.id, protocol)) ?? null) : undefined);
        targetRuns.push(run);
        findings.push(...fs);
        emit({ type: "run", phase: "target", index: ++index, total, run, findings: fs });
      },
      o.signal,
    );
    // 跨探针对比（需要两个探针都跑完）
    const byKey = new Map(targetRuns.map((r) => [runKey(r.probe_id, r.protocol), r]));
    for (const run of targetRuns) {
      const probe = probeById.get(run.probe_id);
      if (!probe?.compare) continue;
      findings.push(...evaluateCompare(probe, run, byKey.get(runKey(probe.compare.against, run.protocol))));
    }
    // 稳定顺序：按探针 id、协议
    targetRuns.sort((a, b) => a.probe_id.localeCompare(b.probe_id) || a.protocol.localeCompare(b.protocol));
    runs.push(...targetRuns);
    const fv = collectFeatures(targetRuns);
    features[name] = featuresToJson(fv);
    const tCfg = o.targets[name]!;
    const activeProtos = tCfg.protocols.filter((p) => o.protocols.includes(p));
    const inferredFams = [...new Set(activeProtos.map((p) => tCfg.models[p]).filter((m): m is string => !!m).map(inferModelFamily).filter((x): x is string => !!x))];
    const effectiveClaims = tCfg.claims?.model_family || inferredFams.length !== 1 ? tCfg.claims : { ...(tCfg.claims ?? {}), model_family: inferredFams[0] };
    if (o.profiles?.some((p) => (p.layer ?? "upstream") === "upstream")) attribution[name] = summarizeAttribution(attribute(o.profiles, fv), effectiveClaims);
    if (o.profiles?.some((p) => p.layer === "gateway")) gateway[name] = summarizeAttribution(attribute(o.profiles, fv, "gateway"));
    if (!tCfg.upstream_mock) {
      findings.push(...checkModelSpoofing(name, effectiveClaims?.model_family, fv, targetRuns, attribution[name]));
    }
  }
  if (o.signal?.aborted) emit({ type: "log", message: "已取消，报告只包含已完成的部分" });

  const finished = new Date().toISOString();
  return {
    started,
    finished,
    targets: o.targetNames,
    baseline: o.baseline ? ("target" in o.baseline ? o.baseline.target : o.baseline.dir) : undefined,
    probes: o.probes,
    runs,
    findings,
    fingerprints: fingerprint(runs),
    features,
    attribution: Object.keys(attribution).length ? attribution : undefined,
    gateway: Object.keys(gateway).length ? gateway : undefined,
    cancelled: o.signal?.aborted || undefined,
    meta: buildMeta(o, runs, started, finished, totalSavedRequests),
  };
}

/**
 * 注意：DeepSeek 不再参与"1 位切分"判定——实测 DeepSeek-V4.1-flash 的数字差值是 14，与 GPT-6 相同（2026-11，直连实测）。
 * 换芯/冒充交叉检验：1) 已知分词器数字切分硬冲突（OpenAI 3位切 vs DeepSeek/Claude/Gemini/Qwen 1位切）；2) 归属档案与声明冲突 */
export function checkModelSpoofing(
  targetName: string,
  claimedModelFamily: string | undefined,
  fv: FeatureVector,
  runs: ProbeRun[],
  attr?: AttributionSummary,
): Finding[] {
  const out: Finding[] = [];
  const exec = runs.filter((r) => !r.skipped && r.turns.some((t) => t.ir.ok));
  if (claimedModelFamily) {
    for (const proto of PROTOCOLS) {
      const ev = fv.get(`anchor.tok_delta.${proto}.digits`)?.[0];
      if (!ev || typeof ev.value !== "number") continue;
      const digits = ev.value;
      // 这段文本最多几十个 token，差值落在 [0, 80] 之外只能是后端的隐藏开销在两次请求间波动（实测 new-api 出现过 -1020 / +1055），不是分词器信号
      if (digits < 0 || digits > 80) continue;
      const probeId = exec.some((r) => r.probe_id === ev.probes[0] && r.protocol === proto)
        ? ev.probes[0]!
        : (exec.find((r) => r.protocol === proto)?.probe_id ?? ev.probes[0] ?? "ID-tok-anchor-digits");
      if (claimedModelFamily === "openai" && digits >= 30) {
        out.push({
          probe_id: probeId,
          target: targetName,
          protocol: proto,
          label: "USAGE_ARITH",
          severity: "S2",
          code: "MODEL_SPOOF_TOKENIZER",
          evidence_tier: "deterministic",
          message: `suspected model spoofing: claimed ${claimedModelFamily} (3-digit BPE, expected digits delta ~12–16), but measured anchor.tok_delta.digits = ${digits} (matches 1-digit tokenizer: DeepSeek/Qwen/Gemini/Claude)`,
          evidence: { claimed: claimedModelFamily, anchor_digits_delta: digits },
        });
      } else if ((claimedModelFamily === "claude" || claimedModelFamily === "gemini" || claimedModelFamily === "qwen") && digits > 0 && digits <= 20) {
        out.push({
          probe_id: probeId,
          target: targetName,
          protocol: proto,
          label: "USAGE_ARITH",
          severity: "S2",
          code: "MODEL_SPOOF_TOKENIZER",
          evidence_tier: "deterministic",
          message: `suspected model spoofing: claimed ${claimedModelFamily} (1-digit tokenizer, expected digits delta ≥34), but measured anchor.tok_delta.digits = ${digits} (matches 3-digit BPE such as OpenAI)`,
          evidence: { claimed: claimedModelFamily, anchor_digits_delta: digits },
        });
      }
    }
  }
  if (attr?.claim_issues.length && (attr.confidence === "high" || attr.confidence === "medium")) {
    const first = exec[0];
    if (first) {
      const matchedId = attr.best?.matched[0]?.probes[0];
      const probeId = matchedId && exec.some((r) => r.probe_id === matchedId && r.protocol === first.protocol) ? matchedId : first.probe_id;
      out.push({
        probe_id: probeId,
        target: targetName,
        protocol: first.protocol,
        label: "RESPONSE_REWRITE",
        severity: "S2",
        code: "ATTRIBUTION_MISMATCH",
        evidence_tier: "behavioral",
        message: `attribution mismatch (${attr.confidence} confidence): ${attr.claim_issues.join("; ")}`,
        evidence: { claim_issues: attr.claim_issues, best: attr.best?.id, confidence: attr.confidence },
      });
    }
  }
  return out;
}

function readGitCommit(): string | undefined {
  try {
    const head = readFileSync(".git/HEAD", "utf8").trim();
    if (head.startsWith("ref: ")) {
      const refPath = join(".git", head.slice(5).trim());
      if (existsSync(refPath)) return readFileSync(refPath, "utf8").trim().slice(0, 8);
    } else if (/^[0-9a-f]{7,}/i.test(head)) {
      return head.slice(0, 8);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function readPkgVersion(): string {
  try {
    return String(JSON.parse(readFileSync("package.json", "utf8")).version ?? "0.1.0");
  } catch {
    return "0.1.0";
  }
}

function buildMeta(o: SuiteOptions, runs: ProbeRun[], started: string, finished: string, savedRequests: number): ReportMeta {
  const oracleModes = ["静态不变量"];
  if (o.baseline && "target" in o.baseline) oracleModes.push("实时直连基线差分");
  else if (o.baseline && "dir" in o.baseline) oracleModes.push("基线快照差分");
  if (o.targetNames.some((n) => !!o.targets[n]?.upstream_mock?.journal_url)) oracleModes.push("Mock 上游抓包校验");
  if (o.probes.some((p) => !!p.limit)) oracleModes.push("边界二分搜索");
  if (o.probes.some((p) => p.oracle.includes("timing"))) oracleModes.push("流式时序检测");
  if (o.groupTest) oracleModes.push("先合后拆分组探测");
  const target_models: ReportMeta["target_models"] = {};
  const target_pricing: NonNullable<ReportMeta["target_pricing"]> = {};
  const liveBaselineName = o.baseline && "target" in o.baseline ? o.baseline.target : undefined;
  for (const n of [...new Set([...o.targetNames, ...(liveBaselineName ? [liveBaselineName] : [])])]) {
    const m: Partial<Record<Protocol, string>> = {};
    for (const p of o.protocols) if (o.targets[n]?.models?.[p]) m[p] = o.targets[n]!.models[p];
    if (o.targetNames.includes(n)) target_models[n] = m;
    const tp = sanitizeTargetPricing(o.targets[n]?.pricing);
    if (tp) {
      const filtered: Partial<Record<Protocol, ModelPricing>> = {};
      for (const p of o.protocols) if (tp[p]) filtered[p] = tp[p];
      if (Object.keys(filtered).length) target_pricing[n] = filtered;
    }
  }
  const git_commit = readGitCommit();
  const h = createHash("sha256");
  for (const p of [...o.probes].sort((a, b) => a.id.localeCompare(b.id))) {
    h.update(p.id);
    h.update(":");
    h.update(JSON.stringify(p.request));
    h.update("\n");
  }
  const probes_digest = h.digest("hex").slice(0, 16);

  const { http_requests, input_tokens, output_tokens, cached_tokens, cache_write_tokens, duration_ms, samples_max } = buildAuditLedger({ runs, started, finished });
  return {
    gwprobe_version: readPkgVersion(),
    node_version: process.version,
    ...(git_commit ? { git_commit } : {}),
    oracle_modes: oracleModes,
    target_models,
    ...(Object.keys(target_pricing).length ? { target_pricing } : {}),
    execution_mode: o.groupTest ? "group_test" : "atomic",
    probes_digest,
    http_requests,
    input_tokens,
    output_tokens,
    cached_tokens,
    cache_write_tokens,
    duration_ms,
    ...(savedRequests > 0 ? { group_test_saved_requests: savedRequests } : {}),
    samples_max,
  };
}

export function selfcheckTargets(url: string) {
  const models = Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"]));
  const mk = (name: string): Target => ({ name, base_url: url, api_key: "mock", protocols: [...PROTOCOLS], models, upstream_mock: { journal_url: url } });
  return {
    targets: { "mock-direct": mk("mock-direct"), "mock-baseline": mk("mock-baseline") },
    targetNames: ["mock-direct"],
    baseline: { target: "mock-baseline" },
  };
}

/** 起一个临时 mock，把它同时当作目标和基线：任何发现都是检测器自身的假阳性 */
export async function runSelfcheck(probes: Probe[], protocols: Protocol[], onEvent?: (e: SuiteEvent) => void, signal?: AbortSignal) {
  const m = await startMock({ port: 0 });
  try {
    return await runSuite({
      ...selfcheckTargets(m.url),
      // 官方参考行为描述的是真实厂商，对 mock 没有意义
      probes: probes.map((p) => ({ ...p, reference: undefined })),
      protocols,
      onEvent,
      signal,
    });
  } finally {
    await m.close();
  }
}
