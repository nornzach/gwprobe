// 报告层：机器可读 results.json + 人读 report.md（差异矩阵 + 按严重级分组的发现 + 指纹）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toCurl } from "./executor.ts";
import type { Hint } from "./fingerprint.ts";
import type { AttributionSummary } from "./profiles.ts";
import type { Finding, Probe, ProbeRun, Severity } from "./types.ts";
import { truncate } from "./util.ts";

export interface ReportData {
  started: string;
  finished: string;
  targets: string[];
  baseline?: string;
  probes: Probe[];
  runs: ProbeRun[];
  findings: Finding[];
  fingerprints: Record<string, { hint: Hint; count: number }[]>;
  /** 每个目标的来源特征向量：signal id → [{value, probes}] */
  features?: Record<string, Record<string, { value: unknown; probes: string[] }[]>>;
  /** 每个目标的来源归属判定（需要档案） */
  attribution?: Record<string, AttributionSummary>;
  /** 中间层（LiteLLM / new-api / CLIProxyAPI …）的归属判定，与上游来源分开 */
  gateway?: Record<string, AttributionSummary>;
  cancelled?: boolean;
}

/** 单次运行的一行观测摘要（无期望、无基线的探针也能看出发生了什么） */
export interface RunSummary {
  statuses: number[];
  tool_calls: number[];
  finish?: string;
  error?: string;
  reasoning?: string;
  grammar?: string;
  latency_ms: number;
  outcome?: string;
  samples: number;
  turns: number;
}

export function summarizeRun(run: ProbeRun): RunSummary {
  const last = run.turns.at(-1)?.ir;
  const err = run.turns.find((t) => !t.ir.ok)?.ir.error;
  return {
    statuses: run.turns.map((t) => t.exchange.status),
    tool_calls: run.turns.map((t) => t.ir.tool_calls.length),
    finish: last?.finish_raw,
    error: err ? truncate(`${err.type ?? ""} ${err.message ?? ""}`.trim(), 200) : undefined,
    reasoning: run.turns.map((t) => t.ir.reasoning_field).find(Boolean),
    grammar: run.turns.find((t) => t.ir.stream)?.ir.stream?.grammar,
    latency_ms: Math.round(run.turns.reduce((n, t) => n + t.exchange.latency_ms, 0)),
    outcome: run.outcome,
    samples: 1 + (run.samples?.length ?? 0),
    turns: run.turns.length,
  };
}

const SEV_ORDER: Severity[] = ["S1", "S2", "S3", "S4"];
const SEV_TEXT: Record<Severity, string> = {
  S1: "S1 中断 agent 循环",
  S2: "S2 静默降级",
  S3: "S3 形状偏差",
  S4: "S4 外观差异",
};

export function worstSeverity(fs: Finding[]): Severity | undefined {
  const real = fs.filter((f) => f.label !== "INCONCLUSIVE");
  return SEV_ORDER.find((s) => real.some((f) => f.severity === s));
}

export function writeReport(dir: string, data: ReportData): { json: string; md: string } {
  mkdirSync(dir, { recursive: true });
  const json = join(dir, "results.json");
  const md = join(dir, "report.md");
  writeFileSync(json, JSON.stringify(data, null, 2));
  writeFileSync(md, renderMarkdown(data));
  return { json, md };
}

export function renderMarkdown(d: ReportData): string {
  const L: string[] = [];
  const real = d.findings.filter((f) => f.label !== "INCONCLUSIVE");
  L.push(`# gwprobe 兼容性报告`, "");
  L.push(`- 时间：${d.started} → ${d.finished}`);
  L.push(`- 目标：${d.targets.join(", ")}`);
  L.push(`- 基线：${d.baseline ?? "（未启用，仅静态不变量与探针期望）"}`);
  L.push(`- 探针 ${d.probes.length} 个，执行 ${d.runs.filter((r) => !r.skipped).length} 次，跳过 ${d.runs.filter((r) => r.skipped).length} 次`);
  L.push(
    `- 发现：${SEV_ORDER.map((s) => `${s} ×${real.filter((f) => f.severity === s).length}`).join(" · ")} · 待定 ×${d.findings.length - real.length}`,
    "",
  );

  // 差异矩阵
  const cols = [...new Set(d.runs.map((r) => `${r.target}/${r.protocol}`))];
  L.push("## 差异矩阵", "", `| 探针 | ${cols.join(" | ")} |`, `|---|${cols.map(() => "---").join("|")}|`);
  for (const p of d.probes) {
    const cells = cols.map((c) => {
      const run = d.runs.find((r) => r.probe_id === p.id && `${r.target}/${r.protocol}` === c);
      if (!run) return "·";
      if (run.skipped) return "—";
      const fs = d.findings.filter((f) => f.probe_id === p.id && `${f.target}/${f.protocol}` === c);
      const worst = worstSeverity(fs);
      const rejected = run.turns.find((t) => !t.ir.ok);
      if (!worst) return rejected ? `⚪ HTTP ${rejected.exchange.status}` : fs.length ? "❔" : "✅";
      const labels = [...new Set(fs.filter((f) => f.severity === worst && f.label !== "INCONCLUSIVE").map((f) => f.label))];
      return `**${worst}** ${labels.slice(0, 2).join(" ")}`;
    });
    L.push(`| \`${p.id}\` ${p.title} | ${cells.join(" | ")} |`);
  }
  L.push("", "✅ 无偏差 · ⚪ 被拒绝但没有违反任何规则（见运行观测） · ❔ 仅有待定项 · — 跳过 · `·` 探针不适用该协议", "");

  // 发现
  L.push("## 发现");
  for (const s of SEV_ORDER) {
    const fs = real.filter((f) => f.severity === s);
    if (!fs.length) continue;
    L.push("", `### ${SEV_TEXT[s]}（${fs.length}）`, "");
    for (const f of fs) {
      L.push(`- **${f.label}** \`${f.probe_id}\` · ${f.target}/${f.protocol}${f.turn ? ` · 第 ${f.turn} 轮` : ""}：${f.message}`);
      const run = d.runs.find((r) => r.probe_id === f.probe_id && r.target === f.target && r.protocol === f.protocol);
      const ex = run?.turns[(f.turn ?? 1) - 1]?.exchange;
      if (f.evidence !== undefined || ex) {
        L.push("  <details><summary>证据与复现</summary>", "");
        if (f.evidence !== undefined) L.push("  ```json", `  ${truncate(JSON.stringify(f.evidence, null, 1) ?? "", 1200).replace(/\n/g, "\n  ")}`, "  ```");
        if (ex) L.push("  ```bash", `  ${truncate(toCurl(ex), 2000)}`, "  ```");
        L.push("  </details>");
      }
    }
  }
  const inc = d.findings.filter((f) => f.label === "INCONCLUSIVE");
  if (inc.length) {
    L.push("", `### 待定（${inc.length}）`, "");
    for (const f of inc) L.push(`- \`${f.probe_id}\` · ${f.target}/${f.protocol}：${f.message}`);
  }

  // 运行观测
  L.push("", "## 运行观测", "", "| 探针 | 目标/协议 | HTTP | 轮数 | 工具调用 | 结束 | 推理字段 | 归类 | 耗时 | 错误 |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const r of d.runs.filter((r) => !r.skipped)) {
    const s = summarizeRun(r);
    const cell = (x: string | undefined) => (x ?? "").replace(/\|/g, "\\|");
    L.push(
      `| \`${r.probe_id}\` | ${r.target}/${r.protocol} | ${s.statuses.join("→")} | ${s.turns}${s.samples > 1 ? `×${s.samples}` : ""} | ${s.tool_calls.join("→")} | ${cell(s.finish)} | ${cell(s.reasoning)} | ${cell(s.outcome)} | ${s.latency_ms}ms | ${cell(s.error)} |`,
    );
  }

  // 实测边界
  const limitRuns = d.runs.filter((r) => r.limit && !r.skipped);
  if (limitRuns.length) {
    L.push("", "## 实测边界", "", "| 探针 | 目标/协议 | 最大通过 | 最小被拒 | 收敛 | 拒绝时的错误消息 |", "|---|---|---|---|---|---|");
    const cell = (x: string | undefined) => (x ?? "").replace(/\|/g, "\\|").slice(0, 140);
    for (const r of limitRuns) {
      const l = r.limit!;
      L.push(`| \`${r.probe_id}\` | ${r.target}/${r.protocol} | ${l.value ?? "—"} | ${l.first_reject ?? "—"} | ${l.bounded} (${l.trials.length} 次) | ${cell(l.reject_message)} |`);
    }
  }

  // 来源归属
  if (d.attribution) {
    L.push("", "## 来源归属", "");
    for (const [t, a] of Object.entries(d.attribution)) {
      L.push(`### ${t}`, "");
      if (!a.best) L.push(a.closest ? `不认识这个来源（没有档案达到命名门槛）。最接近：${a.closest.id}，支持度 ${(a.closest.support * 100).toFixed(0)}%，覆盖率 ${(a.closest.coverage * 100).toFixed(0)}%。` : "没有任何已知档案得到支持。");
      else {
        L.push(`最可能：**${a.best.title}**（${a.best.id}；来源 ${a.best.family}${a.best.model_family ? `，模型 ${a.best.model_family}` : ""}）· 置信度 **${a.confidence}** · 支持度 ${(a.best.support * 100).toFixed(0)}% · 覆盖率 ${(a.best.coverage * 100).toFixed(0)}%`);
      }
      for (const n of a.notes) L.push(`- ⚠ ${n}`);
      for (const n of a.claim_issues) L.push(`- ❗ ${n}`);
      if (a.ranked.length) {
        L.push("", "| 档案 | 来源 | 得分 | 支持度 | 覆盖率 | |", "|---|---|---|---|---|---|");
        for (const r of a.ranked.slice(0, 6)) L.push(`| ${r.id} | ${r.family} | ${r.score.toFixed(1)} | ${(r.support * 100).toFixed(0)}% | ${(r.coverage * 100).toFixed(0)}% | ${r.excluded ? `排除：${r.excluded.slice(0, 80)}` : ""} |`);
      }
      if (a.best?.matched.length) {
        L.push("", "命中的证据：");
        for (const m of a.best.matched.slice(0, 14)) L.push(`- ${m.verified ? "✔" : "◌"} \`${m.signal}\` ${m.op} ${JSON.stringify(m.value) ?? ""}（观测 ${JSON.stringify(m.observed).slice(0, 80)}，权重 ${m.weight}）${m.why ? ` — ${m.why}` : ""}`);
        L.push("", "✔ = 实测规则 · ◌ = 来自文档、未经实测的规则");
      }
      if (a.best?.mismatched.length) {
        L.push("", "不符的证据：");
        for (const m of a.best.mismatched.slice(0, 10)) L.push(`- ✘ \`${m.signal}\` ${m.op} ${JSON.stringify(m.value) ?? ""}，实际 ${JSON.stringify(m.observed).slice(0, 100)}`);
      }
      L.push("");
    }
  }

  if (d.gateway) {
    L.push("", "## 中间层归属", "");
    for (const [t, a] of Object.entries(d.gateway)) {
      L.push(a.best ? `- **${t}**：${a.best.title}（置信度 ${a.confidence}，支持度 ${(a.best.support * 100).toFixed(0)}%）` : `- **${t}**：没有已知的中间层档案匹配${a.closest ? `（最接近 ${a.closest.id}，支持度 ${(a.closest.support * 100).toFixed(0)}%）` : ""}`);
      for (const m of a.best?.matched.slice(0, 6) ?? []) L.push(`  - ${m.verified ? "✔" : "◌"} \`${m.signal}\` ${m.op} ${JSON.stringify(m.value) ?? ""}`);
    }
  }

  // 指纹
  L.push("", "## 指纹线索", "");
  const fpTargets = Object.entries(d.fingerprints).filter(([, hs]) => hs.length);
  if (!fpTargets.length) L.push("没有命中任何指纹规则。");
  for (const [t, hs] of fpTargets) {
    L.push(`- **${t}**`);
    for (const { hint, count } of hs) L.push(`  - ${hint.family}（${hint.strength === "strong" ? "强" : "弱"}）：${hint.signal} ×${count}`);
  }
  L.push("", "> 指纹是概率性信号，黑盒无法单独证明网关身份或模型替换。", "");
  return L.join("\n");
}
