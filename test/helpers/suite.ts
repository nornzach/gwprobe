import { fileURLToPath } from "node:url";
import { loadProbes } from "../../src/config.ts";
import { evaluate } from "../../src/oracle.ts";
import { runProbe } from "../../src/runner.ts";
import { type Finding, PROTOCOLS, type Probe, type ProbeRun, type Protocol, type Target } from "../../src/types.ts";

// 官方参考行为描述的是真实厂商，对 mock 没有意义
export const PROBES: Probe[] = loadProbes(fileURLToPath(new URL("../../probes", import.meta.url))).map((p) => ({ ...p, reference: undefined }));

export function mockTarget(name: string, baseUrl: string, journalUrl: string): Target {
  return {
    name,
    base_url: baseUrl,
    api_key: "mock",
    protocols: [...PROTOCOLS],
    models: Object.fromEntries(PROTOCOLS.map((p) => [p, "mock-model"])),
    upstream_mock: { journal_url: journalUrl },
  };
}

/** 对一个目标跑一个探针的某个协议，返回 run 与 findings */
export async function probeOnce(target: Target, probeId: string, protocol: Protocol, baseline?: ProbeRun | null) {
  const probe = PROBES.find((p) => p.id === probeId);
  if (!probe) throw new Error(`no probe ${probeId}`);
  const run = await runProbe(probe, target, protocol);
  return { run, findings: evaluate(probe, run, baseline) };
}

export const has = (fs: Finding[], label: string, text?: string) =>
  fs.some((f) => f.label === label && (!text || f.message.includes(text)));

export const describeFindings = (fs: Finding[]) => fs.map((f) => `${f.severity} ${f.label}: ${f.message}`).join("\n");
