// 报告层：机器可读 results.json + 高可读 report.md + 单文件离线交互可视化 report.html。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCustomerReport } from "./customer_report.ts";
import { reviewHref } from "./customer_charts.ts";
import { customerCss, customerHtml, customerMarkdown, customerPage, customerScript, customerSummaryMarkdown, reportShellCss, reportThemeScript, reportTopBar, themeTokens } from "./customer_render.ts";
import { formatMTokens, formatUsd } from "./cost.ts";
import { caseLabel } from "./casebook.ts";
import type { Hint } from "./fingerprint.ts";
import { buildAuditLedger, buildCredibility, buildLimitsComparison, type LimitComparisonRow } from "./insights.ts";
import type { AttributionSummary } from "./profiles.ts";
import type { Finding, Probe, ProbeRun, ReportMeta, Severity } from "./types.ts";
import { escapeHtml as esc, escapeMarkdown as md, truncate } from "./util.ts";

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
export function worstSeverity(fs: Finding[]): Severity | undefined {
  const real = fs.filter((f) => f.label !== "INCONCLUSIVE");
  return SEV_ORDER.find((s) => real.some((f) => f.severity === s));
}

export interface ReportMetaIndex {
  started: string;
  finished: string;
  targets: string[];
  baseline?: string;
  runs: number;
  cancelled?: boolean;
}

export function writeReport(dir: string, data: ReportData) {
  mkdirSync(dir, { recursive: true });
  const json = join(dir, "results.json");
  const metaIndex: ReportMetaIndex = {
    started: data.started,
    finished: data.finished,
    targets: data.targets,
    ...(data.baseline ? { baseline: data.baseline } : {}),
    runs: data.runs.length,
    ...(data.cancelled ? { cancelled: true } : {}),
  };
  writeFileSync(json, JSON.stringify(data, null, 2), { mode: 0o600 });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(metaIndex, null, 2), { mode: 0o600 });
  return { json, ...writeReportViews(dir, data) };
}

/** Re-render a saved run without rewriting its recorded exchanges. */
export function writeReportViews(dir: string, data: ReportData) {
  const report = buildCustomerReport(data);
  const md = join(dir, "report.md");
  const html = join(dir, "report.html");
  const customer = join(dir, "customer.html");
  const summary = join(dir, "summary.md");
  writeFileSync(md, renderMarkdown(data, report));
  writeFileSync(html, renderHtml(data, report));
  writeFileSync(customer, customerPage(report));
  writeFileSync(join(dir, "customer.md"), customerMarkdown(report));
  writeFileSync(summary, customerSummaryMarkdown(report));
  return { md, html, customer, summary };
}

interface AuditFact { name: string; value: string; link?: string }

function auditFacts(data: ReportData): AuditFact[] {
  const ledger = buildAuditLedger(data), credibility = buildCredibility(data);
  const tokenParts = ledger.cost
    ? [
        `Prompt ${ledger.cost.tokens.prompt.toLocaleString()} (${formatMTokens(ledger.cost.tokens.prompt)})`,
        `Completions ${ledger.cost.tokens.completions.toLocaleString()} (${formatMTokens(ledger.cost.tokens.completions)})`,
        `Cache Read ${ledger.cost.tokens.cache_read.toLocaleString()} (${formatMTokens(ledger.cost.tokens.cache_read)})`,
        `Cache Write ${ledger.cost.tokens.cache_write.toLocaleString()} (${formatMTokens(ledger.cost.tokens.cache_write)})`,
      ].join(" · ")
    : [ledger.input_tokens, ledger.output_tokens, ledger.cached_tokens, ledger.cache_write_tokens].map((n) => n.toLocaleString()).join(" / ");
  const facts: AuditFact[] = [
    { name: "执行时间", value: `${data.started} → ${data.finished} · ${(ledger.duration_ms / 1000).toFixed(1)} 秒${data.cancelled ? " · 已取消" : ""}` },
    { name: "执行方式", value: ledger.execution_mode === "group_test" ? `先合后拆，记录节省 ${ledger.group_test_saved_requests} 次请求` : "独立请求" },
    { name: "执行用例", value: `${credibility.executed_runs} / ${credibility.total_runs}`, link: reviewHref({ executed: 1 }) },
    { name: "跳过用例", value: String(credibility.skipped_runs), link: reviewHref({ executed: 0 }) },
    { name: "留存的往返", value: `${ledger.http_requests} 次`, link: reviewHref({ http: "any" }) },
    { name: "已记录 Prompt / Completions / Cache Read / Cache Write", value: tokenParts },
    { name: "用例最大采样次数", value: String(ledger.samples_max) },
    { name: "对照基线", value: data.baseline ? caseLabel(data.baseline) : "未配置" },
  ];
  if (ledger.cost && ledger.cost.priced_routes > 0) {
    const u = ledger.cost.usd;
    const unpricedNote = ledger.cost.unpriced_routes > 0 ? `（另有 ${ledger.cost.unpriced_routes} 条路由未配置单价）` : "";
    facts.push({
      name: "本次测试费用估算（USD）",
      value: `${formatUsd(u.total_usd)}（Prompt ${formatUsd(u.prompt_usd)} · Completions ${formatUsd(u.completions_usd)} · Cache Read ${formatUsd(u.cache_read_usd)} · Cache Write ${formatUsd(u.cache_write_usd)}）${unpricedNote}`,
    });
  }
  if (data.meta) facts.push({ name: "工具版本", value: `gwprobe ${caseLabel(data.meta.gwprobe_version)} · Node ${caseLabel(data.meta.node_version)}` });
  if (ledger.probes_digest) facts.push({ name: "探针集摘要", value: caseLabel(ledger.probes_digest) });
  return facts;
}

export function renderMarkdown(d: ReportData, report = buildCustomerReport(d)): string {
  const lines = [customerMarkdown(report), "## 技术附录", "", "| 审计项目 | 记录 |", "|---|---|", ...auditFacts(d).map(({ name, value, link }) => `| ${md(name)} | ${link ? `[${md(value)}](customer.html${link})` : md(value)} |`), ""];
  const limits = buildLimitsComparison(d);
  if (limits.length) {
    lines.push("### 实测边界", "", "| 用例 | 目标与协议 | 记录 |", "|---|---|---|");
    for (const row of limits) for (const cell of Object.values(row.cells)) {
      const href = reviewHref({ target: cell.target, protocol: cell.protocol, probe: row.probe_id });
      lines.push(`| ${md(caseLabel(row.title))} | ${md(caseLabel(cell.target))} · ${md(cell.protocol)} | [${md(cell.display)}](customer.html${href}) |`);
    }
  }
  lines.push("", "在 [用例调查](customer.html#review) 查看支持各项判定的记录。在桌面报告的用例轮次中展开本机保留的请求与响应。", "");
  return lines.join("\n");
}

function limitColumns(rows: LimitComparisonRow[]): Map<string, string> {
  const columns = new Map<string, string>();
  for (const row of rows) for (const cell of Object.values(row.cells)) columns.set(cell.col, `${caseLabel(cell.target)} · ${cell.protocol}`);
  return columns;
}
function svgLimitsChart(rows: LimitComparisonRow[]): string {
  const cols = limitColumns(rows);
  if (!cols.size) return "";
  const palette = ["var(--accent)", "var(--teal-fg)", "var(--warn-fg)", "var(--violet-fg)", "var(--info-fg)", "var(--ok-fg)"];
  const columns = [...cols];
  const facets = rows.map((r) => {
    const maxV = Math.max(1, r.max_val);
    const bars = columns
      .map(([c, name], i) => {
        const cell = r.cells[c];
        const v = cell?.numeric;
        const pct = v !== undefined ? Math.max(4, Math.round((Math.log10(v + 1) / Math.log10(maxV + 1)) * 100)) : 0;
        const label = cell?.display ?? "—";
        const href = cell ? reviewHref({ target: cell.target, protocol: cell.protocol, probe: r.probe_id }) : undefined;
        const tag = href ? "a" : "div";
        return `<${tag} class="lim-row"${href ? ` href="${esc(href)}"` : ""}>
          <span class="mono small">${esc(name)}</span>
          <span class="lim-track" aria-hidden="true"><span class="lim-fill" style="width:${pct}%;background:${palette[i % palette.length]}"></span></span>
          <span class="mono small">${esc(label)}</span>
        </${tag}>`;
      })
      .join("");
    return `<div class="lim-card ${r.differs ? "diff" : ""}">
      <div class="row"><b class="mono small">${esc(caseLabel(r.probe_id))}</b>${r.differs ? '<span class="chip">结果不同</span>' : ""}</div>
      <div class="muted small" style="margin-bottom:6px">${esc(caseLabel(r.title))}</div>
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
        const color = r.excluded ? "var(--mute-fg)" : r.id === a.best?.id ? "var(--ok-fg)" : "var(--accent)";
        const candidate = r.id === a.best?.id ? a.best : undefined;
        const probes = candidate ? [...new Set([...candidate.matched, ...candidate.mismatched].flatMap(m => m.probes ?? []))] : [];
        const label = `${caseLabel(r.id)}，支持度 ${(r.support * 100).toFixed(0)}%，覆盖率 ${(r.coverage * 100).toFixed(0)}%`;
        const chartRow = `<text x="2" y="${y + 11}" font-size="12" fill="currentColor" font-family="ui-monospace,monospace">${esc(truncate(caseLabel(r.id), 24))}</text>
          <rect x="${labelW}" y="${y}" width="${barW}" height="12" rx="2" fill="var(--line)" opacity="0.4"/>
          <rect x="${labelW}" y="${y}" width="${sw.toFixed(1)}" height="8" rx="2" fill="${color}" opacity="${r.excluded ? "0.45" : "0.95"}"/>
          <rect x="${labelW}" y="${y + 9}" width="${covW.toFixed(1)}" height="3" rx="1" fill="var(--violet-fg)" opacity="0.8"/>
          <text x="${labelW + barW + 8}" y="${y + 10}" font-size="12" fill="currentColor" font-family="ui-monospace,monospace">${(r.support * 100).toFixed(0)}% / 覆${(r.coverage * 100).toFixed(0)}%${r.excluded ? " 排除" : ""}</text>`;
        return probes.length ? `<a href="${esc(reviewHref({ target, probe: probes }))}" aria-label="${esc(label)}">${chartRow}</a>` : `<g aria-label="${esc(label)}">${chartRow}</g>`;
      })
      .join("");
    const verified = a.best ? a.best.matched.length - a.best.unverified_matched : 0;
    const total = a.best?.matched.length ?? 0;
    const badge = a.best
      ? `<span class="chip ok">${esc(caseLabel(a.best.title))} · 置信 ${esc(a.confidence)} · 实测规则 ${verified}/${total}</span>`
      : `<span class="chip">${a.closest ? `未达门槛（最接近 ${esc(caseLabel(a.closest.id))}）` : "无匹配"}</span>`;
    const evidence = [
      ...((a.best?.matched ?? []).map(m => ({ rule: m, label: m.verified ? "匹配实测规则" : "匹配文档规则" }))),
      ...((a.best?.mismatched ?? []).map(m => ({ rule: m, label: "不匹配规则" }))),
    ].map(({ rule, label }) => {
      const ids = rule.probes ?? [];
      const link = ids.length ? `<a href="${esc(reviewHref({ target, probe: ids }))}">${ids.length} 个来源探针</a>` : "未保留来源探针";
      return `<tr><td>${label}</td><td><code>${esc(caseLabel(rule.signal))}</code></td><td>${link}</td></tr>`;
    }).join("");
    return `<div class="subcard">
      <div class="row" style="margin-bottom:8px"><b>${esc(caseLabel(target))}</b>${badge}</div>
      <svg role="group" aria-label="候选来源的支持度与覆盖率" viewBox="0 0 ${labelW + barW + 135} ${h}" width="100%" style="max-width:${labelW + barW + 135}px">
        <line x1="${threshX}" y1="10" x2="${threshX}" y2="${h - 4}" stroke="var(--s2)" stroke-dasharray="3 3"/>
        <text x="${threshX + 3}" y="11" font-size="12" fill="var(--warn-fg)">60% 门槛</text>
        ${bars}
      </svg>
      ${evidence ? `<details><summary>查看规则与来源探针</summary><table class="plain"><thead><tr><th>核对结果</th><th>信号</th><th>来源</th></tr></thead><tbody>${evidence}</tbody></table></details>` : ""}
    </div>`;
  });
  return `<section class="card"><h3>${esc(title)}</h3><div class="body grid2">${cards.join("")}</div></section>`;
}

export function renderHtml(d: ReportData, report = buildCustomerReport(d)): string {
  const facts = auditFacts(d);
  const limits = buildLimitsComparison(d);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>网关兼容性报告</title>
<style>
${themeTokens()}
${reportShellCss}
body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--font);font-size:var(--fs-base,14px);line-height:1.55}
main.report-body{max-width:1360px}
.mono{font-family:var(--mono);font-size:var(--fs-sm,13px)}.small{font-size:var(--fs-sm,13px)}.muted{color:var(--muted)}
.card{background:var(--surface);border-radius:var(--r-lg,10px);margin-bottom:16px;box-shadow:var(--shadow-1)}
.card>h2{margin:0;padding:16px 16px 0;font-size:var(--fs-md,16px);font-weight:600;display:flex;align-items:center;gap:8px}
.card>.body{padding:12px 16px 16px}
.subcard{border-radius:var(--r-md,8px);padding:12px 14px;background:var(--surface-2);min-width:0}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(440px,100%),1fr));gap:12px}
.grid4{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr));gap:10px}
.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.chip{display:inline-flex;align-items:center;padding:2px 8px;border-radius:var(--r-sm,6px);font-size:var(--fs-xs,12px);background:var(--surface-3);color:var(--ink-2)}
.chip.ok{background:var(--ok-tint);color:var(--ok-fg)}
.sev{display:inline-flex;align-items:center;justify-content:center;min-width:28px;min-height:21px;padding:2px 7px;border-radius:var(--r-sm,6px);font-size:var(--fs-xs,12px);font-weight:700}
.sev.S1{background:var(--bad-tint);color:var(--bad-fg)}.sev.S2{background:var(--warn-tint);color:var(--warn-fg)}
.sev.S3{background:color-mix(in srgb,var(--s3) 16%,var(--surface));color:var(--warn-fg)}
.sev.S4{background:var(--mute-tint);color:var(--mute-fg)}.sev.INC{background:var(--violet-tint);color:var(--violet-fg)}
.kpi{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}
.kpi .box{padding:12px 14px;border-radius:var(--r-md,8px);background:var(--surface);box-shadow:var(--shadow-1);min-width:130px}
.kpi .box b{font-size:var(--fs-xl,24px);font-weight:600;display:block;font-variant-numeric:tabular-nums;letter-spacing:-0.02em}
.notice{border-left:3px solid var(--warn-solid);padding:10px 14px;background:var(--warn-tint);margin:8px 0;font-size:var(--fs-sm,13px);border-radius:0 8px 8px 0}
.notice.bad{border-left-color:var(--bad-solid);background:var(--bad-tint)}
table.plain{width:100%;border-collapse:collapse;font-size:var(--fs-base,14px)}
table.plain th,table.plain td{padding:9px 12px;text-align:left;vertical-align:top}
table.plain th{color:var(--muted);font-weight:600;font-size:var(--fs-sm,13px);border-bottom:1px solid var(--line)}
table.plain tbody tr:hover td{background:var(--surface-2)}
.lim-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(340px,100%),1fr));gap:10px}
.lim-card{border-radius:var(--r-md,8px);padding:12px 14px;background:var(--surface-2)}
.lim-card.diff{box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--warn-solid) 45%,transparent)}
.lim-row{display:grid;grid-template-columns:minmax(0,2fr) minmax(2rem,1fr) 5em;gap:8px;align-items:center;margin:4px 0;font-size:var(--fs-sm,13px)}
.lim-track{height:8px;background:var(--surface-3);border-radius:var(--r-pill,999px);overflow:hidden}
.lim-fill{display:block;height:100%;border-radius:var(--r-pill,999px)}
a{color:var(--accent)}svg a:focus-visible{outline:2px solid var(--accent)}
.technical-appendix{min-width:0;overflow-wrap:anywhere;margin-top:16px}
.technical-appendix>summary{font-weight:600;cursor:pointer;font-size:var(--fs-md,16px);padding:12px 16px;background:var(--surface);border-radius:var(--r-lg,10px);box-shadow:var(--shadow-1)}
.technical-appendix .body{min-width:0;overflow:auto}
${customerCss}
</style>
</head>
<body>
${reportTopBar("网关兼容性报告")}
<main class="report-body">
  <h1 class="report-title">网关兼容性报告</h1>
  <p class="report-sub">技术报告 · 审计账本、实测边界与来源线索随本页保存，无需网络连接。</p>
  ${customerHtml(report)}
  <details class="technical-appendix">
    <summary>技术附录 · 审计记录、边界与来源线索</summary>
    <p>查看对应轮次的完整本机报文，请打开桌面历史记录。</p>
    <nav aria-label="附录筛选" class="row">
      <a href="${reviewHref()}">全部用例</a>
      <a href="${reviewHref({ hide200: 1 })}">隐藏纯 HTTP 200</a>
      <a href="${reviewHref({ verdict: "difference" })}">证实差异</a>
      <a href="${reviewHref({ wire: "fail" })}">结构不匹配</a>
    </nav>
    <section class="card"><h3>运行账本</h3><div class="body">
      <table class="plain"><tbody>${facts.map(f => `<tr><th scope="row">${esc(f.name)}</th><td>${f.link ? `<a href="${esc(f.link)}">${esc(f.value)}</a>` : esc(f.value)}</td></tr>`).join("")}</tbody></table>
      <p class="muted small">同一分组请求只计一次；账本只汇总保存了用量的记录。</p>
    </div></section>
    ${limits.length ? `<section class="card"><h3>实测边界</h3><div class="body"><p class="small muted">条长按对数刻度显示。</p>${svgLimitsChart(limits)}</div></section>` : ""}
    ${svgAttributionBars("上游来源线索", d.attribution)}
    ${svgAttributionBars("中间层来源线索", d.gateway)}
  </details>
</main>
${customerScript()}${reportThemeScript}
</body>
</html>`;
}
