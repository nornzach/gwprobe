// 报告层：机器可读 results.json + 高可读 report.md + 单文件离线交互可视化 report.html。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toCurl } from "./executor.ts";
import type { Hint } from "./fingerprint.ts";
import {
  buildAgentReadiness,
  buildAuditLedger,
  buildCredibility,
  buildEvidenceBreakdown,
  buildLimitsComparison,
  buildTargetStats,
  clusterFindings,
  type EvidenceBreakdown,
  type RootCauseGroup,
} from "./insights.ts";
import type { AttributionSummary } from "./profiles.ts";
import type { Finding, Probe, ProbeRun, ReportMeta, Severity } from "./types.ts";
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
  meta?: ReportMeta;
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
  const turns = run.turns ?? [];
  const last = turns.at(-1)?.ir;
  const err = turns.find((t) => !t.ir.ok)?.ir.error;
  return {
    statuses: turns.map((t) => t.exchange.status),
    tool_calls: turns.map((t) => t.ir.tool_calls.length),
    finish: last?.finish_raw,
    error: err ? truncate(`${err.type ?? ""} ${err.message ?? ""}`.trim(), 200) : undefined,
    reasoning: turns.map((t) => t.ir.reasoning_field).find(Boolean),
    grammar: turns.find((t) => t.ir.stream)?.ir.stream?.grammar,
    latency_ms: Math.round(turns.reduce((n, t) => n + t.exchange.latency_ms, 0)),
    outcome: run.outcome,
    samples: 1 + (run.samples?.length ?? 0),
    turns: turns.length,
  };
}

const SEV_ORDER: Severity[] = ["S1", "S2", "S3", "S4"];
const SEV_TEXT: Record<Severity, string> = {
  S1: "S1 中断 agent 循环",
  S2: "S2 静默降级",
  S3: "S3 形状偏差",
  S4: "S4 外观差异",
};

const LABEL_ZH: Record<string, string> = {
  ACCEPT_FLIP: "应拒却收",
  REJECT_FLIP: "应收却拒",
  MISSING: "字段缺失",
  EXTRA: "多出字段",
  TYPE_CHANGED: "类型改变",
  ENUM_REMAPPED: "枚举重映射",
  ORDER_CHANGED: "顺序改变",
  ID_SHAPE: "ID 形状",
  SEMANTIC_DEGRADED: "语义降级",
  PARAM_IGNORED: "参数被忽略",
  STREAM_GRAMMAR: "流式语法",
  STREAM_BUFFERED: "假流式缓冲",
  USAGE_ARITH: "usage 算术",
  REQUEST_REWRITE: "请求改写",
  RESPONSE_REWRITE: "响应改写",
  UPSTREAM_INVALID: "上游会拒",
  SIGNATURE_FORGED: "签名伪造",
  LIMIT_DIFF: "边界不同",
  INCONCLUSIVE: "待定",
};

const AGENT_STATUS_ZH: Record<string, string> = {
  ready: "✅ 可用",
  degraded: "⚠ 降级可用",
  blocked: "❌ 存在阻断",
  untested: "— 未覆盖",
};

const TIER_ZH: Record<string, string> = {
  deterministic: "确定性实锤",
  baseline_diff: "基线差分",
  behavioral: "行为采样",
};

export function worstSeverity(fs: Finding[]): Severity | undefined {
  const real = fs.filter((f) => f.label !== "INCONCLUSIVE");
  return SEV_ORDER.find((s) => real.some((f) => f.severity === s));
}

export function writeReport(dir: string, data: ReportData): { json: string; md: string; html: string } {
  mkdirSync(dir, { recursive: true });
  const json = join(dir, "results.json");
  const md = join(dir, "report.md");
  const html = join(dir, "report.html");
  writeFileSync(json, JSON.stringify(data, null, 2));
  writeFileSync(md, renderMarkdown(data));
  writeFileSync(html, renderHtml(data));
  return { json, md, html };
}

export function renderMarkdown(d: ReportData): string {
  const L: string[] = [];
  const real = d.findings.filter((f) => f.label !== "INCONCLUSIVE");
  const cred = buildCredibility(d);
  const stats = buildTargetStats(d);
  const readiness = buildAgentReadiness(d);
  const clusters = clusterFindings(d);
  const limits = buildLimitsComparison(d);
  const evidence = buildEvidenceBreakdown(d);
  const ledger = buildAuditLedger(d);
  const probes = d.probes ?? [...new Set(d.runs.map((r) => r.probe_id))].map((id) => ({ id, title: id }));

  L.push(`# gwprobe 兼容性报告`, "");
  const ver = d.meta ? `gwprobe v${d.meta.gwprobe_version}${d.meta.git_commit ? ` (${d.meta.git_commit})` : ""} · Node ${d.meta.node_version}` : "gwprobe";
  const execMode =
    ledger.execution_mode === "group_test"
      ? `先合后拆分组探测（Group Testing，节省 ${ledger.group_test_saved_requests} 次 HTTP 请求）`
      : "原子隔离逐条执行";
  L.push("## 1. 执行摘要、方法论与审计账本", "");
  L.push(`| 维度 | 观测值 |`, `|---|---|`);
  L.push(`| 时间与耗时 | ${d.started} → ${d.finished}${d.cancelled ? "（已取消）" : ""}（${(ledger.duration_ms / 1000).toFixed(1)}s） |`);
  L.push(`| 工具版本 | ${ver} |`);
  if (ledger.probes_digest) L.push(`| 探针集指纹 | \`sha256:${ledger.probes_digest}\` |`);
  L.push(`| 执行策略 | ${execMode} · 采样深度 k=${ledger.samples_max} |`);
  L.push(`| 被测目标 | ${d.targets.join(", ")} |`);
  L.push(`| 基线参照 | ${d.baseline ?? "（未启用基线，仅校验静态不变量与探针自身期望）"} |`);
  L.push(`| 启用预言机 | ${cred.oracle_modes.join(" · ")} |`);
  L.push(`| 执行有效率 | 探针 ${probes.length} 个 · 执行 ${cred.executed_runs} 次（有效 ${cred.valid_runs}，网络错误 ${cred.network_error_runs}，跳过 ${cred.skipped_runs}） · 有效率 ${(cred.valid_rate * 100).toFixed(0)}% |`);
  L.push(`| 请求与 Token 账本 | HTTP 请求 ${ledger.http_requests} 次 · 输入 ${ledger.input_tokens.toLocaleString()} tok · 输出 ${ledger.output_tokens.toLocaleString()} tok · 缓存命中 ${ledger.cached_tokens.toLocaleString()} tok |`);
  L.push(`| 发现分布 | ${SEV_ORDER.map((s) => `${s} ×${real.filter((f) => f.severity === s).length}`).join(" · ")} · 待定 ×${cred.inconclusive_findings}（聚类为 ${clusters.length} 组根因） |`);
  L.push("");
  L.push("### 证据分级（3-Tier Evidence Grading）", "");
  L.push("| 证据层级 | 说明 | S1 | S2 | S3 | S4 | 合计 |", "|---|---|---:|---:|---:|---:|---:|");
  L.push(`| Tier 1 确定性实锤 | 静态协议状态机、Mock 抓包改写、流式时序/语法、错误信封与边界校验（0% 采样噪声） | ${evidence.deterministic.s1} | ${evidence.deterministic.s2} | ${evidence.deterministic.s3} | ${evidence.deterministic.s4} | ${evidence.deterministic.total} |`);
  L.push(`| Tier 2 直连基线差分 | 同一探针直连原厂实际响应的结构/枚举差分 | ${evidence.baseline_diff.s1} | ${evidence.baseline_diff.s2} | ${evidence.baseline_diff.s3} | ${evidence.baseline_diff.s4} | ${evidence.baseline_diff.total} |`);
  L.push(`| Tier 3 行为/统计推断 | 依赖模型输出与多轮行为断言或跨探针采样对比 | ${evidence.behavioral.s1} | ${evidence.behavioral.s2} | ${evidence.behavioral.s3} | ${evidence.behavioral.s4} | ${evidence.behavioral.total} |`);
  L.push("");
  if (cred.validity.length) {
    L.push("### 效度声明与局限性（Threats to Validity）", "");
    for (const v of cred.validity) L.push(`- ${v.severity === "warn" ? "⚠" : "ℹ"} **${v.title}**（${v.category}）：${v.detail}`);
    L.push("");
  }
  for (const w of cred.warnings) L.push(`> ⚠ **可信度提示**：${w}`);
  if (cred.warnings.length) L.push("");

  // 目标概览与延迟
  if (stats.length) {
    L.push("## 2. 目标兼容性与 Agent 就绪度", "");
    L.push("| 目标 / 协议 | 模型 | 执行 | 通过率 (95% Wilson CI) | S1 | S2 | S3 | S4 | P50 / P95 耗时 | 假流式 |", "|---|---|---:|---:|---:|---:|---:|---:|---|---|");
    for (const s of stats) {
      const ci = `[${(s.pass_rate_ci[0] * 100).toFixed(0)}%–${(s.pass_rate_ci[1] * 100).toFixed(0)}%]`;
      L.push(
        `| ${s.key} | ${s.model ?? "—"} | ${s.executed} | ${(s.pass_rate * 100).toFixed(0)}% ${ci} (${s.passed + s.rejected_ok}) | ${s.s1} | ${s.s2} | ${s.s3} | ${s.s4} | ${s.p50_ms ? `${s.p50_ms} / ${s.p95_ms}ms` : "—"} | ${s.buffered_streams ? `⚠ ${s.buffered_streams}` : s.stream_runs ? "✅ 0" : "—"} |`,
      );
    }
    L.push("");
  }

  if (readiness.length) {
    L.push("### Coding Agent 就绪度评估", "");
    L.push("| 目标 | Agent | 协议 | 状态 | 覆盖探针 | S1 / S2 / S3 | 主要阻塞 / 降级根因 |", "|---|---|---|---|---:|---|---|");
    for (const a of readiness) {
      L.push(`| ${a.target} | ${a.agent} | ${a.protocol} | ${AGENT_STATUS_ZH[a.status]} | ${a.tested_probes} | ${a.s1} / ${a.s2} / ${a.s3} | ${a.top_blockers.join("；") || "—"} |`);
    }
    L.push("");
  }

  // 根因聚合发现
  L.push("## 3. 根因聚合发现", "");
  if (!clusters.length) {
    L.push("✅ 未检出 S1–S4 兼容性偏差。", "");
  } else {
    for (const s of SEV_ORDER) {
      const gs = clusters.filter((g) => g.severity === s);
      if (!gs.length) continue;
      L.push(`### ${SEV_TEXT[s]}（${gs.length} 类根因，共 ${gs.reduce((n, g) => n + g.count, 0)} 项）`, "");
      for (const g of gs) {
        const probeIds = [...new Set(g.items.map((i) => i.probe_id))];
        const first = g.items[0]!;
        L.push(`- **${g.label}**（${LABEL_ZH[g.label] ?? g.label}）· [${TIER_ZH[g.evidence_tier] ?? g.evidence_tier}] · \`${g.target}/${g.protocol}\` · **影响 ${g.count} 次**：${g.headline}`);
        L.push(`  - 涉及探针：${probeIds.slice(0, 8).map((id) => `\`${id}\``).join(", ")}${probeIds.length > 8 ? ` 等共 ${probeIds.length} 个` : ""}${first.exchange_digest ? ` · 校验摘要 \`sha256:${first.exchange_digest}\`` : ""}`);
        if (first.evidence !== undefined || first.curl || g.items.length > 1) {
          const parts = [
            ...(first.evidence !== undefined ? ["代表性证据"] : []),
            ...(first.curl ? ["复现 curl"] : []),
            ...(g.items.length > 1 ? [`受影响明细 (${g.items.length})`] : []),
          ];
          L.push(`  <details><summary>${parts.join(" · ")}</summary>`, "");
          if (first.evidence !== undefined) {
            L.push("  ```json", `  ${truncate(JSON.stringify(first.evidence, null, 1) ?? "", 1200).replace(/\n/g, "\n  ")}`, "  ```");
          }
          if (first.curl) {
            L.push("  ```bash", `  ${truncate(first.curl, 1800)}`, "  ```");
          }
          if (g.items.length > 1) {
            L.push("", "  明细列表：", ...g.items.slice(0, 30).map((it) => `  - \`${it.probe_id}\`${it.turn ? ` (第 ${it.turn} 轮)` : ""}：${truncate(it.message, 160)}`));
            if (g.items.length > 30) L.push(`  - …… 另有 ${g.items.length - 30} 项见 results.json`);
          }
          L.push("  </details>");
        }
      }
      L.push("");
    }
  }

  const inc = d.findings.filter((f) => f.label === "INCONCLUSIVE");
  if (inc.length) {
    L.push("<details><summary>待定项（" + inc.length + " 条）</summary>", "");
    for (const f of inc.slice(0, 80)) L.push(`- \`${f.probe_id}\` · ${f.target}/${f.protocol}：${f.message}`);
    if (inc.length > 80) L.push(`- …… 另有 ${inc.length - 80} 条见 results.json`);
    L.push("</details>", "");
  }

  // 实测边界
  if (limits.length) {
    const cols = [...new Set(limits.flatMap((r) => Object.keys(r.cells)))];
    L.push("## 4. 实测边界对比", "", `| 边界探针 | ${cols.join(" | ")} | 结论 |`, `|---|${cols.map(() => "---").join("|")}|---|`);
    for (const row of limits) {
      const cells = cols.map((c) => row.cells[c]?.display ?? "—");
      L.push(`| \`${row.probe_id}\` ${row.title} | ${cells.join(" | ")} | ${row.differs ? "⚠ 存在差异" : "一致"} |`);
    }
    L.push("");
  }

  // 来源归属
  if (d.attribution) {
    L.push("## 5. 来源归属（上游与中间层）", "");
    for (const [t, a] of Object.entries(d.attribution)) {
      L.push(`### 上游归属：${t}`, "");
      if (!a.best) L.push(a.closest ? `不认识这个来源（没有档案达到命名门槛）。最接近：${a.closest.id}，支持度 ${(a.closest.support * 100).toFixed(0)}%，覆盖率 ${(a.closest.coverage * 100).toFixed(0)}%。` : "没有任何已知档案得到支持。");
      else {
        const verifiedCnt = a.best.matched.length - a.best.unverified_matched;
        L.push(`最可能：**${a.best.title}**（${a.best.id}；来源 ${a.best.family}${a.best.model_family ? `，模型 ${a.best.model_family}` : ""}）· 置信度 **${a.confidence}** · 支持度 ${(a.best.support * 100).toFixed(0)}% · 覆盖率 ${(a.best.coverage * 100).toFixed(0)}% · 实测规则 ✔ ${verifiedCnt}/${a.best.matched.length}`);
      }
      for (const n of a.notes) L.push(`- ⚠ ${n}`);
      for (const n of a.claim_issues) L.push(`- ❗ ${n}`);
      if (a.ranked.length) {
        L.push("", "| 档案 | 来源 | 得分 | 支持度 | 覆盖率 | |", "|---|---|---|---|---|---|");
        for (const r of a.ranked.slice(0, 6)) L.push(`| ${r.id} | ${r.family} | ${r.score.toFixed(1)} | ${(r.support * 100).toFixed(0)}% | ${(r.coverage * 100).toFixed(0)}% | ${r.excluded ? `排除：${r.excluded.slice(0, 80)}` : ""} |`);
      }
      if (a.best?.matched.length) {
        L.push("", "命中的证据（✔ 实测规则 · ◌ 文档假设）：");
        for (const m of a.best.matched.slice(0, 14)) {
          const ps = (m as { probes?: string[] }).probes?.length ? ` · 探针 ${(m as { probes?: string[] }).probes!.slice(0, 3).map((x) => `\`${x}\``).join(",")}` : "";
          L.push(`- ${m.verified ? "✔" : "◌"} \`${m.signal}\` ${m.op} ${JSON.stringify(m.value) ?? ""}（观测 ${JSON.stringify(m.observed).slice(0, 80)}，权重 ${m.weight}${ps}）${m.why ? ` — ${m.why}` : ""}`);
        }
      }
      if (a.best?.mismatched.length) {
        L.push("", "不符的证据：");
        for (const m of a.best.mismatched.slice(0, 10)) {
          const ps = (m as { probes?: string[] }).probes?.length ? `（探针 ${(m as { probes?: string[] }).probes!.slice(0, 3).map((x) => `\`${x}\``).join(",")}）` : "";
          L.push(`- ✘ \`${m.signal}\` ${m.op} ${JSON.stringify(m.value) ?? ""}，实际 ${JSON.stringify(m.observed).slice(0, 100)}${ps}`);
        }
      }
      L.push("");
    }
  }

  if (d.gateway) {
    L.push("### 中间层归属", "");
    for (const [t, a] of Object.entries(d.gateway)) {
      L.push(a.best ? `- **${t}**：${a.best.title}（置信度 ${a.confidence}，支持度 ${(a.best.support * 100).toFixed(0)}%，覆盖率 ${(a.best.coverage * 100).toFixed(0)}%）` : `- **${t}**：没有已知的中间层档案匹配${a.closest ? `（最接近 ${a.closest.id}，支持度 ${(a.closest.support * 100).toFixed(0)}%）` : ""}`);
      for (const h of a.behavioral_hints ?? []) L.push(`  - ⚠ 剥头行为线索：疑似 ${h.title}（命中 ${h.signals.join(", ")}）`);
      for (const m of a.best?.matched.slice(0, 8) ?? []) L.push(`  - ${m.verified ? "✔" : "◌"} \`${m.signal}\` ${m.op} ${JSON.stringify(m.value) ?? ""}`);
    }
    L.push("");
  }

  // 指纹
  L.push("## 6. 指纹线索", "");
  const fpTargets = Object.entries(d.fingerprints ?? {}).filter(([, hs]) => hs.length);
  if (!fpTargets.length) L.push("没有命中任何指纹规则。");
  for (const [t, hs] of fpTargets) {
    L.push(`- **${t}**`);
    for (const { hint, count } of hs) L.push(`  - ${hint.family}（${hint.strength === "strong" ? "强" : "弱"}）：${hint.signal} ×${count}`);
  }
  L.push("", "> 指纹是概率性信号，黑盒无法单独证明网关身份或模型替换。", "");

  // 差异矩阵与完整运行观测（大套件时折叠）
  const collapseLarge = probes.length > 60;
  const cols = [...new Set(d.runs.map((r) => `${r.target}/${r.protocol}`))];
  L.push("## 7. 差异矩阵与原始运行观测", "");
  if (collapseLarge) L.push(`<details><summary>展开完整差异矩阵（${probes.length} 探针 × ${cols.length} 路由）</summary>`, "");
  L.push(`| 探针 | ${cols.join(" | ")} |`, `|---|${cols.map(() => "---").join("|")}|`);
  for (const p of probes) {
    const cells = cols.map((c) => {
      const run = d.runs.find((r) => r.probe_id === p.id && `${r.target}/${r.protocol}` === c);
      if (!run) return "·";
      if (run.skipped) return "—";
      const fs = d.findings.filter((f) => f.probe_id === p.id && `${f.target}/${f.protocol}` === c);
      const worst = worstSeverity(fs);
      const rejected = (run.turns ?? []).find((t) => !t.ir.ok);
      if (!worst) return rejected ? `⚪ HTTP ${rejected.exchange.status}` : fs.length ? "❔" : "✅";
      const labels = [...new Set(fs.filter((f) => f.severity === worst && f.label !== "INCONCLUSIVE").map((f) => f.label))];
      return `**${worst}** ${labels.slice(0, 2).join(" ")}`;
    });
    L.push(`| \`${p.id}\` ${p.title} | ${cells.join(" | ")} |`);
  }
  L.push("", "✅ 无偏差 · ⚪ 被拒绝但没有违反任何规则 · ❔ 仅有待定项 · — 跳过 · `·` 探针不适用该协议", "");
  if (collapseLarge) L.push("</details>", "");

  const execRuns = d.runs.filter((r) => !r.skipped);
  if (collapseLarge) L.push(`<details><summary>展开完整运行观测表（${execRuns.length} 次运行）</summary>`, "");
  L.push("| 探针 | 目标/协议 | HTTP | 轮数 | 工具调用 | 结束 | 推理字段 | 归类 | 耗时 | 错误 |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const r of execRuns) {
    const s = summarizeRun(r);
    const cell = (x: string | undefined) => (x ?? "").replace(/\|/g, "\\|");
    L.push(
      `| \`${r.probe_id}\` | ${r.target}/${r.protocol} | ${s.statuses.join("→") || "—"} | ${s.turns}${s.samples > 1 ? `×${s.samples}` : ""} | ${s.tool_calls.join("→") || "—"} | ${cell(s.finish)} | ${cell(s.reasoning)} | ${cell(s.outcome)} | ${s.latency_ms}ms | ${cell(s.error)} |`,
    );
  }
  if (collapseLarge) L.push("</details>", "");
  return L.join("\n");
}

// ---------- 离线交互式 HTML 报告（零外部依赖，纯原生 SVG） ----------

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function svgCompatibilityChart(stats: ReturnType<typeof buildTargetStats>): string {
  if (!stats.length) return '<div class="muted">暂无执行数据</div>';
  const rowH = 34;
  const labelW = 210;
  const barW = 420;
  const rightW = 165;
  const w = labelW + barW + rightW;
  const h = stats.length * rowH + 34;
  const colors = { ok: "#2b8a3e", s1: "#d92d20", s2: "#e8590c", s3: "#d9a300", s4: "#64748b", inc: "#7048e8" };
  const rows = stats
    .map((s, idx) => {
      const y = idx * rowH + 24;
      const denom = Math.max(1, s.executed);
      const okN = s.passed + s.rejected_ok;
      const segs = [
        { v: okN, c: colors.ok, name: "通过", tip: `${okN} 探针通过` },
        { v: s.runs_s1, c: colors.s1, name: "S1", tip: `${s.runs_s1} 探针含 S1（共 ${s.s1} 条）` },
        { v: s.runs_s2, c: colors.s2, name: "S2", tip: `${s.runs_s2} 探针含 S2（共 ${s.s2} 条）` },
        { v: s.runs_s3, c: colors.s3, name: "S3", tip: `${s.runs_s3} 探针含 S3（共 ${s.s3} 条）` },
        { v: s.runs_s4, c: colors.s4, name: "S4", tip: `${s.runs_s4} 探针含 S4（共 ${s.s4} 条）` },
        { v: s.runs_inconclusive + s.network_errors, c: colors.inc, name: "待定/错", tip: `${s.runs_inconclusive + s.network_errors} 探针待定或网络错误` },
      ];
      let cx = labelW;
      const barEnd = labelW + barW;
      const rects = segs
        .filter((x) => x.v > 0)
        .map((x) => {
          const sw = Math.min(barEnd - cx, Math.max(2, (x.v / denom) * barW));
          if (sw <= 0) return "";
          const r = `<rect x="${cx.toFixed(1)}" y="${y}" width="${sw.toFixed(1)}" height="18" rx="2" fill="${x.c}"><title>${esc(s.key)} · ${x.name}: ${x.tip}</title></rect>`;
          cx += sw;
          return r;
        })
        .join("");
      const ciLo = labelW + s.pass_rate_ci[0] * barW;
      const ciHi = labelW + s.pass_rate_ci[1] * barW;
      const ciSvg =
        s.executed > 0
          ? `<line x1="${ciLo.toFixed(1)}" y1="${y + 9}" x2="${ciHi.toFixed(1)}" y2="${y + 9}" stroke="#1c1c1a" stroke-width="1.6" opacity="0.72"/><line x1="${ciLo.toFixed(1)}" y1="${y + 5}" x2="${ciLo.toFixed(1)}" y2="${y + 13}" stroke="#1c1c1a" stroke-width="1.6" opacity="0.72"/><line x1="${ciHi.toFixed(1)}" y1="${y + 5}" x2="${ciHi.toFixed(1)}" y2="${y + 13}" stroke="#1c1c1a" stroke-width="1.6" opacity="0.72"/>`
          : "";
      const ciLabel = `[${(s.pass_rate_ci[0] * 100).toFixed(0)}–${(s.pass_rate_ci[1] * 100).toFixed(0)}%]`;
      return `<text x="4" y="${y + 13}" font-size="12" fill="currentColor">${esc(truncate(s.key, 28))}</text>${rects}${ciSvg}<text x="${labelW + barW + 8}" y="${y + 13}" font-size="11.5" fill="currentColor" font-family="ui-monospace,monospace">${(s.pass_rate * 100).toFixed(0)}% ${ciLabel} (${okN}/${s.executed})</text>`;
    })
    .join("");
  const legend = [
    ["通过", colors.ok],
    ["S1 阻断", colors.s1],
    ["S2 静默降级", colors.s2],
    ["S3 形状偏差", colors.s3],
    ["S4 外观", colors.s4],
    ["待定", colors.inc],
  ]
    .map(([name, c], i) => `<rect x="${labelW + i * 76}" y="4" width="10" height="10" rx="2" fill="${c}"/><text x="${labelW + i * 76 + 14}" y="13" font-size="11" fill="var(--muted)">${name}</text>`)
    .join("");
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block">${legend}${rows}</svg>`;
}

function svgEvidenceTierChart(ev: EvidenceBreakdown): string {
  const rowsData = [
    { key: "deterministic", title: "Tier 1 确定性实锤", st: ev.deterministic, desc: "静态协议/Mock改写/时序/语法" },
    { key: "baseline_diff", title: "Tier 2 直连基线差分", st: ev.baseline_diff, desc: "相对官方响应的结构与枚举偏移" },
    { key: "behavioral", title: "Tier 3 行为/采样推断", st: ev.behavioral, desc: "模型行为断言与对比统计" },
  ];
  const total = Math.max(1, rowsData.reduce((n, r) => n + r.st.total, 0));
  const labelW = 190;
  const barW = 340;
  const w = labelW + barW + 130;
  const h = rowsData.length * 36 + 24;
  const cols = { s1: "#d92d20", s2: "#e8590c", s3: "#d9a300", s4: "#64748b" };
  const svgRows = rowsData
    .map((r, i) => {
      const y = i * 36 + 18;
      let cx = labelW;
      const segs = [
        { v: r.st.s1, c: cols.s1, n: "S1" },
        { v: r.st.s2, c: cols.s2, n: "S2" },
        { v: r.st.s3, c: cols.s3, n: "S3" },
        { v: r.st.s4, c: cols.s4, n: "S4" },
      ]
        .filter((x) => x.v > 0)
        .map((x) => {
          const sw = Math.max(4, (x.v / total) * barW);
          const rect = `<rect x="${cx.toFixed(1)}" y="${y}" width="${sw.toFixed(1)}" height="16" rx="2" fill="${x.c}"><title>${esc(r.title)} ${x.n}: ${x.v}</title></rect>`;
          cx += sw;
          return rect;
        })
        .join("");
      return `<text x="4" y="${y + 12}" font-size="12" fill="currentColor">${esc(r.title)}</text><rect x="${labelW}" y="${y}" width="${barW}" height="16" rx="2" fill="var(--line)" opacity="0.3"/>${segs}<text x="${labelW + barW + 10}" y="${y + 12}" font-size="11.5" fill="currentColor" font-family="ui-monospace,monospace">${r.st.total} 条 (S1:${r.st.s1} S2:${r.st.s2})</text>`;
    })
    .join("");
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block">${svgRows}</svg>`;
}

function svgLatencyChart(stats: ReturnType<typeof buildTargetStats>): string {
  const valid = stats.filter((s) => s.p50_ms > 0 || s.p95_ms > 0);
  if (!valid.length) return '<div class="muted">当前报告无延迟明细（精简样本数据或全部跳过）</div>';
  const rowH = 34;
  const labelW = 210;
  const barW = 430;
  const maxMs = Math.max(100, ...valid.map((s) => s.p95_ms));
  const w = labelW + barW + 150;
  const h = valid.length * rowH + 34;
  const rows = valid
    .map((s, idx) => {
      const y = idx * rowH + 24;
      const w95 = Math.max(2, (s.p95_ms / maxMs) * barW);
      const w50 = Math.max(2, (s.p50_ms / maxMs) * barW);
      const wttfb = Math.max(2, (s.p50_ttfb_ms / maxMs) * barW);
      const pace = s.buffered_streams ? ` ⚠假流式×${s.buffered_streams}` : "";
      return `<text x="4" y="${y + 13}" font-size="12" fill="currentColor">${esc(truncate(s.key, 28))}</text>
        <rect x="${labelW}" y="${y + 3}" width="${w95.toFixed(1)}" height="12" rx="3" fill="color-mix(in srgb, var(--accent) 28%, transparent)"><title>P95: ${s.p95_ms}ms</title></rect>
        <rect x="${labelW}" y="${y + 3}" width="${w50.toFixed(1)}" height="12" rx="3" fill="var(--accent)"><title>P50: ${s.p50_ms}ms</title></rect>
        <rect x="${labelW}" y="${y + 3}" width="${Math.min(w50, wttfb).toFixed(1)}" height="12" rx="3" fill="#0ca678"><title>P50 TTFB: ${s.p50_ttfb_ms}ms</title></rect>
        <text x="${labelW + barW + 8}" y="${y + 13}" font-size="11.5" fill="currentColor" font-family="ui-monospace,monospace">${s.p50_ms}/${s.p95_ms}ms${esc(pace)}</text>`;
    })
    .join("");
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:${w}px;display:block">
    <rect x="${labelW}" y="4" width="10" height="10" rx="2" fill="#0ca678"/><text x="${labelW + 14}" y="13" font-size="11" fill="var(--muted)">P50 TTFB</text>
    <rect x="${labelW + 90}" y="4" width="10" height="10" rx="2" fill="var(--accent)"/><text x="${labelW + 104}" y="13" font-size="11" fill="var(--muted)">P50 总耗时</text>
    <rect x="${labelW + 190}" y="4" width="10" height="10" rx="2" fill="color-mix(in srgb, var(--accent) 28%, transparent)"/><text x="${labelW + 204}" y="13" font-size="11" fill="var(--muted)">P95 总耗时</text>
    ${rows}</svg>`;
}

function svgLimitsChart(rows: ReturnType<typeof buildLimitsComparison>): string {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r.cells)))];
  if (!rows.length || !cols.length) return "";
  const palette = ["#2f5bea", "#0ca678", "#e8590c", "#ae3ec9", "#f59f00", "#1098ad"];
  const colColor = Object.fromEntries(cols.map((c, i) => [c, palette[i % palette.length]!]));
  const facets = rows.map((r) => {
    const maxV = Math.max(1, r.max_val);
    const bars = cols
      .map((c) => {
        const cell = r.cells[c];
        const v = cell?.numeric;
        const pct = v !== undefined ? Math.max(4, Math.round((Math.log10(v + 1) / Math.log10(maxV + 1)) * 100)) : 0;
        const label = cell?.display ?? "—";
        return `<div class="lim-row" title="${esc(cell?.limit.reject_message ?? label)}">
          <span class="mono small muted">${esc(truncate(c, 22))}</span>
          <div class="lim-track"><div class="lim-fill" style="width:${pct}%;background:${colColor[c]}"></div></div>
          <span class="mono small">${esc(label)}</span>
        </div>`;
      })
      .join("");
    return `<div class="lim-card ${r.differs ? "diff" : ""}">
      <div class="row"><b class="mono small">${esc(r.probe_id)}</b>${r.differs ? '<span class="sev S2">差异</span>' : '<span class="chip">一致</span>'}</div>
      <div class="muted small" style="margin-bottom:6px">${esc(r.title)}</div>
      ${bars}
    </div>`;
  });
  return `<div class="lim-grid">${facets.join("")}</div>`;
}

function svgAttributionBars(title: string, attrMap: Record<string, AttributionSummary> | undefined): string {
  const entries = Object.entries(attrMap ?? {});
  if (!entries.length) return "";
  const cards = entries.map(([target, a]) => {
    const labelW = 190;
    const barW = 240;
    const h = Math.max(1, a.ranked.slice(0, 5).length) * 26 + 22;
    const threshX = labelW + barW * 0.6;
    const bars = a.ranked
      .slice(0, 5)
      .map((r, i) => {
        const y = i * 26 + 18;
        const sw = Math.max(2, r.support * barW);
        const covW = Math.max(2, r.coverage * barW);
        const color = r.excluded ? "#adb5bd" : r.id === a.best?.id ? "#2b8a3e" : "#2f5bea";
        return `<text x="2" y="${y + 11}" font-size="11.5" fill="currentColor" font-family="ui-monospace,monospace">${esc(truncate(r.id, 24))}</text>
          <rect x="${labelW}" y="${y}" width="${barW}" height="12" rx="2" fill="var(--line)" opacity="0.4"/>
          <rect x="${labelW}" y="${y}" width="${sw.toFixed(1)}" height="8" rx="2" fill="${color}" opacity="${r.excluded ? "0.45" : "0.95"}"/>
          <rect x="${labelW}" y="${y + 9}" width="${covW.toFixed(1)}" height="3" rx="1" fill="#7048e8" opacity="0.8"/>
          <text x="${labelW + barW + 8}" y="${y + 10}" font-size="11" fill="currentColor" font-family="ui-monospace,monospace">${(r.support * 100).toFixed(0)}% / 覆${(r.coverage * 100).toFixed(0)}%${r.excluded ? " 排除" : ""}</text>`;
      })
      .join("");
    const verified = a.best ? a.best.matched.length - a.best.unverified_matched : 0;
    const total = a.best?.matched.length ?? 0;
    const badge = a.best
      ? `<span class="chip ok">${esc(a.best.title)} · 置信 ${esc(a.confidence)} · ✔ ${verified}/${total}</span>`
      : `<span class="chip">${a.closest ? `未达门槛（最接近 ${esc(a.closest.id)} ${(a.closest.support * 100).toFixed(0)}%）` : "无匹配"}</span>`;
    const evRows =
      a.best?.matched
        .slice(0, 12)
        .map((m) => {
          const ps = (m as { probes?: string[] }).probes ?? [];
          return `<tr><td>${m.verified ? "✔" : "◌"}</td><td class="mono">${esc(m.signal)}</td><td>${esc(m.op)} ${esc(JSON.stringify(m.value) ?? "")}</td><td>${esc(truncate(JSON.stringify(m.observed), 60))}</td><td class="mono">${esc(ps.slice(0, 3).join(", "))}</td></tr>`;
        })
        .join("") ?? "";
    const misRows =
      a.best?.mismatched
        .slice(0, 8)
        .map((m) => {
          const ps = (m as { probes?: string[] }).probes ?? [];
          return `<tr><td>✘</td><td class="mono">${esc(m.signal)}</td><td>${esc(m.op)} ${esc(JSON.stringify(m.value) ?? "")}</td><td>${esc(truncate(JSON.stringify(m.observed), 60))}</td><td class="mono">${esc(ps.slice(0, 3).join(", "))}</td></tr>`;
        })
        .join("") ?? "";
    return `<div class="subcard">
      <div class="row" style="margin-bottom:8px"><b>${esc(target)}</b>${badge}</div>
      ${a.notes.map((n) => `<div class="notice">${esc(n)}</div>`).join("")}
      ${a.claim_issues.map((n) => `<div class="notice bad">${esc(n)}</div>`).join("")}
      ${(a.behavioral_hints ?? []).map((bh) => `<div class="notice">🔍 剥头行为线索：疑似 <b>${esc(bh.title)}</b>（${esc(bh.signals.join(", "))}）</div>`).join("")}
      <svg viewBox="0 0 ${labelW + barW + 135} ${h}" width="100%" style="max-width:${labelW + barW + 135}px">
        <line x1="${threshX}" y1="10" x2="${threshX}" y2="${h - 4}" stroke="var(--s2)" stroke-dasharray="3 3"/>
        <text x="${threshX + 3}" y="11" font-size="10" fill="var(--s2)">60% 门槛</text>
        ${bars}
      </svg>
      ${
        evRows || misRows
          ? `<details style="margin-top:8px"><summary class="small">查看证据与来源探针（命中 ${a.best?.matched.length ?? 0} · 不符 ${a.best?.mismatched.length ?? 0}）</summary>
              <table class="plain"><thead><tr><th></th><th>信号</th><th>规则</th><th>观测</th><th>来源探针</th></tr></thead><tbody>${evRows}${misRows}</tbody></table>
            </details>`
          : ""
      }
    </div>`;
  });
  return `<section class="card"><h3>${esc(title)}</h3><div class="body grid2">${cards.join("")}</div></section>`;
}

export function renderHtml(d: ReportData): string {
  const real = d.findings.filter((f) => f.label !== "INCONCLUSIVE");
  const cred = buildCredibility(d);
  const stats = buildTargetStats(d);
  const readiness = buildAgentReadiness(d);
  const clusters = clusterFindings(d);
  const limits = buildLimitsComparison(d);
  const evidence = buildEvidenceBreakdown(d);
  const ledger = buildAuditLedger(d);
  const probes = d.probes ?? [...new Set(d.runs.map((r) => r.probe_id))].map((id) => ({ id, title: id }));

  // 紧凑根因列表数据内嵌到页面脚本中，供筛选、搜索与复制 curl 使用
  const compactClusters = clusters.map((g: RootCauseGroup, i: number) => ({
    idx: i,
    severity: g.severity,
    label: g.label,
    labelZh: LABEL_ZH[g.label] ?? g.label,
    evidenceTier: g.evidence_tier,
    tierZh: TIER_ZH[g.evidence_tier] ?? g.evidence_tier,
    exchangeDigest: g.items[0]?.exchange_digest,
    target: g.target,
    protocol: g.protocol,
    headline: g.headline,
    count: g.count,
    probes: [...new Set(g.items.map((x) => x.probe_id))],
    evidence: g.items[0]?.evidence !== undefined ? truncate(JSON.stringify(g.items[0].evidence, null, 2), 1400) : undefined,
    curl: g.items[0]?.curl,
    items: g.items.slice(0, 40).map((x) => ({ probe_id: x.probe_id, turn: x.turn, message: truncate(x.message, 220) })),
  }));

  const sevCounts = SEV_ORDER.map((s) => ({ s, n: real.filter((f) => f.severity === s).length }));
  const verStr = d.meta ? `gwprobe v${d.meta.gwprobe_version}${d.meta.git_commit ? ` (${d.meta.git_commit})` : ""} · Node ${d.meta.node_version}` : "gwprobe";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>gwprobe 报告 · ${esc(d.targets.join(" + "))}</title>
<style>
:root{--bg:#f6f6f3;--panel:#fff;--panel2:#fafaf8;--ink:#1c1c1a;--muted:#6d6c66;--line:#e3e2dc;--accent:#2f5bea;--s1:#d92d20;--s2:#e8590c;--s3:#b98900;--s4:#64748b;--ok:#2b8a3e;--inc:#7048e8}
@media(prefers-color-scheme:dark){:root{--bg:#131312;--panel:#1c1c1a;--panel2:#222220;--ink:#ebeae4;--muted:#9b9a93;--line:#2f2e2a;--accent:#7c9cff;--s1:#ff6b5e;--s2:#ff922b;--s3:#f2c94c;--s4:#94a3b8;--ok:#51cf66;--inc:#9775fa}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif}
main{max-width:1360px;margin:0 auto;padding:20px}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}.small{font-size:12.5px}.muted{color:var(--muted)}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;margin-bottom:16px}.card>h3{margin:0;padding:10px 14px;font-size:13.5px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px}.card>.body{padding:14px}
.subcard{border:1px solid var(--line);border-radius:6px;padding:12px;background:var(--panel2)}.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(440px,1fr));gap:12px}.grid4{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.chip{display:inline-flex;align-items:center;padding:1px 8px;border-radius:4px;font-size:11.5px;border:1px solid var(--line);background:var(--panel2);color:var(--muted)}.chip.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 40%,var(--line))}
.sev{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:20px;padding:0 6px;border-radius:4px;font-size:11.5px;font-weight:700;color:#fff}
.sev.S1{background:var(--s1)}.sev.S2{background:var(--s2)}.sev.S3{background:var(--s3)}.sev.S4{background:var(--s4)}.sev.INC{background:var(--inc)}
.kpi{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}.kpi .box{padding:8px 14px;border:1px solid var(--line);border-radius:8px;background:var(--panel);min-width:120px}.kpi .box b{font-size:20px;display:block}
.notice{border-left:3px solid var(--s3);padding:6px 10px;background:color-mix(in srgb,var(--s3) 9%,transparent);margin:6px 0;font-size:12.5px;border-radius:0 4px 4px 0}.notice.bad{border-left-color:var(--s1);background:color-mix(in srgb,var(--s1) 9%,transparent)}
table.plain{width:100%;border-collapse:collapse;font-size:12.5px}table.plain th,table.plain td{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}table.plain th{color:var(--muted);font-weight:600}
.lim-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:10px}.lim-card{border:1px solid var(--line);border-radius:6px;padding:10px;background:var(--panel2)}.lim-card.diff{border-color:var(--s2)}
.lim-row{display:grid;grid-template-columns:130px 1fr 72px;gap:8px;align-items:center;margin:3px 0}.lim-track{height:8px;background:var(--line);border-radius:4px;overflow:hidden}.lim-fill{height:100%;border-radius:4px}
.rc{border:1px solid var(--line);border-radius:6px;padding:10px 12px;margin-bottom:8px;background:var(--panel2)}
pre.code{margin:6px 0;padding:8px 10px;background:var(--bg);border:1px solid var(--line);border-radius:6px;font-family:ui-monospace,monospace;font-size:11.5px;overflow:auto;max-height:260px;white-space:pre-wrap;word-break:break-all}
.btn{border:1px solid var(--line);background:var(--panel);padding:4px 10px;border-radius:5px;cursor:pointer;font-size:12px}.btn.on{background:var(--accent);color:#fff;border-color:var(--accent)}
input[type=search]{border:1px solid var(--line);background:var(--panel);border-radius:6px;padding:5px 9px;color:inherit;min-width:220px}
</style>
</head>
<body>
<main>
  <header style="margin-bottom:14px">
    <div class="row" style="justify-content:space-between">
      <div>
        <h1 style="margin:0;font-size:20px">gwprobe 兼容性与来源检测报告 · ${esc(d.targets.join(" + "))}</h1>
        <div class="small muted">${esc(d.started)} → ${esc(d.finished)} · 基线：${esc(d.baseline ?? "未启用")} · ${esc(verStr)}</div>
      </div>
      <div class="row">
        ${cred.oracle_modes.map((m) => `<span class="chip">${esc(m)}</span>`).join("")}
        <span class="chip ok">有效率 ${(cred.valid_rate * 100).toFixed(0)}% (${cred.valid_runs}/${cred.executed_runs})</span>
      </div>
    </div>
    ${cred.warnings.map((w) => `<div class="notice">⚠ ${esc(w)}</div>`).join("")}
    <div class="kpi">
      ${sevCounts.map((x) => `<div class="box"><span class="sev ${x.s}">${x.s}</span><b>${x.n}</b><span class="small muted">${esc(SEV_TEXT[x.s])}</span></div>`).join("")}
      <div class="box"><span class="sev INC">?</span><b>${cred.inconclusive_findings}</b><span class="small muted">待定项</span></div>
      <div class="box"><span class="chip">根因簇</span><b>${clusters.length}</b><span class="small muted">聚合后根因数</span></div>
    </div>
  </header>

  <div class="grid2">
    <section class="card"><h3>目标兼容性分布（含 95% Wilson 置信区间）</h3><div class="body">${svgCompatibilityChart(stats)}</div></section>
    <section class="card"><h3>延迟与流式节奏（TTFB / P50 / P95）</h3><div class="body">${svgLatencyChart(stats)}</div></section>
  </div>

  <section class="card">
    <h3>证据可信度分级（3-Tier Evidence Grading）与科学效度审计</h3>
    <div class="body grid2">
      <div>${svgEvidenceTierChart(evidence)}</div>
      <div class="subcard small">
        <div class="row" style="margin-bottom:6px">
          <b>复现与成本审计账本</b>
          ${ledger.probes_digest ? `<span class="chip mono">sha256:${esc(ledger.probes_digest)}</span>` : ""}
          <span class="chip">${ledger.execution_mode === "group_test" ? `先合后拆（省 ${ledger.group_test_saved_requests} 请求）` : "原子隔离"}</span>
        </div>
        <div class="mono muted" style="margin-bottom:6px">HTTP ${ledger.http_requests} 次 · In ${ledger.input_tokens.toLocaleString()} · Out ${ledger.output_tokens.toLocaleString()} · Cache ${ledger.cached_tokens.toLocaleString()} · ${(ledger.duration_ms / 1000).toFixed(1)}s · 采样 k=${ledger.samples_max}</div>
        <details>
          <summary style="cursor:pointer;font-weight:600">展开效度声明（Threats to Validity · ${cred.validity.length} 项）</summary>
          <ul style="margin:6px 0 0;padding-left:18px">
            ${cred.validity.map((v) => `<li><b>${esc(v.title)}</b>（${esc(v.category)}）：${esc(v.detail)}</li>`).join("")}
          </ul>
        </details>
      </div>
    </div>
  </section>

  ${
    readiness.length
      ? `<section class="card"><h3>Coding Agent 就绪度评估</h3><div class="body grid4">${readiness
          .map(
            (a) => `<div class="subcard">
              <div class="row" style="justify-content:space-between"><b>${esc(a.agent)}</b><span class="chip">${esc(AGENT_STATUS_ZH[a.status])}</span></div>
              <div class="small muted">${esc(a.target)} · ${esc(a.protocol)} · ${a.tested_probes} 探针</div>
              <div class="mono small" style="margin-top:4px">S1:${a.s1} · S2:${a.s2} · S3:${a.s3}</div>
              ${a.top_blockers.length ? `<ul class="small" style="margin:6px 0 0;padding-left:16px">${a.top_blockers.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : ""}
            </div>`,
          )
          .join("")}</div></section>`
      : ""
  }

  <section class="card">
    <h3>根因聚合发现（按影响面与严重级排序）</h3>
    <div class="body">
      <div class="row" style="margin-bottom:10px" id="rc-controls">
        <button class="btn on" data-sev="ALL">全部 (${clusters.length})</button>
        ${sevCounts.map((x) => `<button class="btn" data-sev="${x.s}">${x.s} (${clusters.filter((g) => g.severity === x.s).length})</button>`).join("")}
        <input type="search" id="rc-q" placeholder="搜索根因、探针 ID、标签…"/>
      </div>
      <div id="rc-list"></div>
    </div>
  </section>

  ${limits.length ? `<section class="card"><h3>实测边界对比（差异项高亮）</h3><div class="body">${svgLimitsChart(limits)}</div></section>` : ""}
  ${svgAttributionBars("上游来源归属", d.attribution)}
  ${svgAttributionBars("中间层网关归属", d.gateway)}

  <script>
  const CLUSTERS = ${JSON.stringify(compactClusters).replace(/</g, "\\u003c")};
  let curSev = "ALL";
  let curQ = "";
  const esc = s => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  function renderRc() {
    const q = curQ.trim().toLowerCase();
    const list = CLUSTERS.filter(g => (curSev === "ALL" || g.severity === curSev) && (!q || g.headline.toLowerCase().includes(q) || g.label.toLowerCase().includes(q) || g.target.toLowerCase().includes(q) || g.probes.some(p => p.toLowerCase().includes(q))));
    const el = document.getElementById("rc-list");
    if (!list.length) { el.innerHTML = '<div class="muted small">当前筛选下没有根因。</div>'; return; }
    el.innerHTML = list.map(g => \`
      <div class="rc">
        <div class="row">
          <span class="sev \${g.severity}">\${g.severity}</span>
          <span class="chip">\${esc(g.labelZh)} (\${esc(g.label)})</span>
          <span class="chip">\${esc(g.tierZh || '')}</span>
          <span class="mono small">\${esc(g.target)}/\${esc(g.protocol)}</span>
          <span class="chip">影响 \${g.count} 次</span>
          \${g.exchangeDigest ? '<span class="chip mono">sha256:'+esc(g.exchangeDigest)+'</span>' : ''}
        </div>
        <div style="margin:6px 0;font-weight:600">\${esc(g.headline)}</div>
        <div class="small muted">探针：\${g.probes.slice(0, 8).map(p => '<code>'+esc(p)+'</code>').join(', ')}\${g.probes.length > 8 ? ' 等共 '+g.probes.length+' 个' : ''}</div>
        \${(g.evidence || g.curl || g.items.length > 1) ? \`<details style="margin-top:6px"><summary class="small">展开证据、复现 curl 与受影响明细</summary>
          \${g.evidence ? '<pre class="code">'+esc(g.evidence)+'</pre>' : ''}
          \${g.curl ? '<div class="row"><button class="btn copy-btn" data-idx="'+g.idx+'">复制复现 curl</button></div><pre class="code">'+esc(g.curl)+'</pre>' : ''}
          \${g.items.length > 1 ? '<ul class="small">' + g.items.map(i => '<li><code>'+esc(i.probe_id)+'</code> ' + esc(i.message) + '</li>').join('') + '</ul>' : ''}
        </details>\` : ''}
      </div>
    \`).join("");
    el.querySelectorAll(".copy-btn").forEach(b => b.addEventListener("click", async () => {
      const idx = Number(b.getAttribute("data-idx"));
      const txt = CLUSTERS[idx]?.curl || "";
      let ok = false;
      try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(txt); ok = true; } } catch {}
      if (!ok) {
        const ta = document.createElement("textarea");
        ta.value = txt; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select();
        try { ok = document.execCommand("copy"); } catch {}
        ta.remove();
      }
      b.textContent = ok ? "已复制" : "请手动复制下方命令";
      setTimeout(() => b.textContent = "复制复现 curl", 1500);
    }));
  }
  document.getElementById("rc-controls").addEventListener("click", e => {
    const btn = e.target.closest("button[data-sev]");
    if (!btn) return;
    curSev = btn.getAttribute("data-sev");
    document.querySelectorAll("#rc-controls button").forEach(b => b.classList.toggle("on", b === btn));
    renderRc();
  });
  document.getElementById("rc-q").addEventListener("input", e => { curQ = e.target.value; renderRc(); });
  renderRc();
  </script>
</main>
</body>
</html>`;
}
