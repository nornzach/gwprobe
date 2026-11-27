// 一次完整检测的编排：（可选）基线 → 各目标 → 判定 → 跨探针对比 → 指纹。CLI 与 Web 控制台共用。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "./fingerprint.ts";
import { attribute, type Profile, summarizeAttribution } from "./profiles.ts";
import { collectFeatures, featuresToJson } from "./signals.ts";
import { startMock } from "./mock/server.ts";
import { evaluate, evaluateCompare } from "./oracle.ts";
import type { ReportData } from "./report.ts";
import { runProbe } from "./runner.ts";
import { type Finding, PROTOCOLS, type Probe, type ProbeRun, type Protocol, type Target } from "./types.ts";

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

const planFor = (probes: Probe[], protocols: Protocol[]) =>
  probes.flatMap((p) => p.protocols.filter((x) => protocols.includes(x)).map((proto) => ({ probe: p, protocol: proto })));

/** 受限并发的 map，结果保持输入顺序；onDone 按完成顺序回调 */
async function pool<T, R>(items: T[], limit: number, fn: (x: T, i: number) => Promise<R>, signal?: AbortSignal): Promise<(R | undefined)[]> {
  const out: (R | undefined)[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal?.aborted) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

export async function runSuite(o: SuiteOptions): Promise<ReportData> {
  const emit = o.onEvent ?? (() => {});
  const started = new Date().toISOString();
  const plan = planFor(o.probes, o.protocols);
  const limit = o.concurrency ?? 4;
  const liveBaseline = o.baseline && "target" in o.baseline ? o.targets[o.baseline.target] : undefined;
  for (const n of o.targetNames) if (!o.targets[n]) throw new Error(`unknown target ${n}`);
  if (o.baseline && "target" in o.baseline && !liveBaseline) throw new Error(`unknown baseline target ${o.baseline.target}`);

  const baselineCount = liveBaseline ? plan.length : 0;
  const total = baselineCount + plan.length * o.targetNames.length;
  emit({ type: "plan", total, baseline: baselineCount });
  let index = 0;

  let baseline: Map<string, ProbeRun> | undefined;
  if (liveBaseline) {
    emit({ type: "phase", phase: "baseline", target: liveBaseline.name });
    baseline = new Map();
    await pool(
      plan,
      limit,
      async ({ probe, protocol }) => {
        const run = await runProbe(probe, liveBaseline, protocol);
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
    emit({ type: "phase", phase: "target", target: name });
    const targetRuns: ProbeRun[] = [];
    await pool(
      plan,
      limit,
      async ({ probe, protocol }) => {
        const run = await runProbe(probe, o.targets[name], protocol);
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
    if (o.profiles?.some((p) => (p.layer ?? "upstream") === "upstream")) attribution[name] = summarizeAttribution(attribute(o.profiles, fv), o.targets[name]!.claims);
    if (o.profiles?.some((p) => p.layer === "gateway")) gateway[name] = summarizeAttribution(attribute(o.profiles, fv, "gateway"));
  }
  if (o.signal?.aborted) emit({ type: "log", message: "已取消，报告只包含已完成的部分" });

  return {
    started,
    finished: new Date().toISOString(),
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
  };
}

/** 起一个临时 mock，把它同时当作目标和基线：任何发现都是检测器自身的假阳性 */
export async function runSelfcheck(probes: Probe[], protocols: Protocol[], onEvent?: (e: SuiteEvent) => void, signal?: AbortSignal) {
  const m = await startMock({ port: 0 });
  const models = Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"]));
  const mk = (name: string): Target => ({ name, base_url: m.url, api_key: "mock", protocols: [...PROTOCOLS], models, upstream_mock: { journal_url: m.url } });
  try {
    return await runSuite({
      targets: { "mock-direct": mk("mock-direct"), "mock-baseline": mk("mock-baseline") },
      targetNames: ["mock-direct"],
      baseline: { target: "mock-baseline" },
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
