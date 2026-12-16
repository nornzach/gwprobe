import type { CaseEntry } from "./casebook.ts";
import { COMPARISON_CASES, type CustomerReport, type CustomerRoute } from "./customer_report.ts";
import { wilsonCI } from "./insights.ts";
import { escapeHtml as html, escapeMarkdown as md } from "./util.ts";

type Format = "html" | "md";
type Series = readonly [label: string, color: string, filter: string];
type Link = { text: string; href: string };
interface PlotRow {
  name: string;
  values: (number | null)[];
  links: string[];
  label: string;
  labelHref?: string;
  details: Cell[];
}

const OUTCOMES: Series[] = [
  ["验证通过", "var(--ok-fg, #15803d)", "pass"], ["拒绝符合预期", "var(--teal-fg, #0f766e)", "expected"], ["已证实差异", "var(--bad-fg, #b91c1c)", "difference"],
  ["可选能力未证实", "var(--mute-fg, #475569)", "optional"], ["仅作观察", "var(--info-fg, #1d4ed8)", "observation"], ["样例需修正", "var(--warn-fg, #b45309)", "setup"],
  ["证据不足", "var(--violet-fg, #6d28d9)", "unverified"], ["接入未成功", "var(--bad-fg, #991b1b)", "access"], ["已跳过", "var(--mute-fg, #64748b)", "skipped"],
];
const SCORED = "pass,expected,difference";
const LATENCY: Series[] = [["首字节 P50", "var(--teal-fg, #0f766e)", "ttfb"], ["总耗时 P50", "var(--info-fg, #1d4ed8)", "total"], ["总耗时 P95", "var(--warn-fg, #b45309)", "total"]];
const HTTP: Series[] = [["2xx", "var(--ok-fg, #15803d)", "2xx"], ["4xx", "var(--warn-fg, #b45309)", "4xx"], ["5xx", "var(--bad-fg, #b91c1c)", "5xx"], ["其他状态", "var(--mute-fg, #475569)", "other"], ["未收到响应", "var(--bad-solid, #7f1d1d)", "0"]];
const SEVERITY: Series[] = [["S1 流程", "var(--bad-fg, #b91c1c)", "S1"], ["S2 行为", "var(--warn-fg, #c2410c)", "S2"], ["S3 结构", "var(--warn-fg, #a16207)", "S3"], ["S4 低影响", "var(--mute-fg, #475569)", "S4"]];
const TIERS = [["协议与链路规则", "deterministic"], ["实测基线对照", "baseline_diff"], ["行为与采样", "behavioral"]] as const;
const STRUCTURES: Series[] = [["样本均符合", "var(--ok-fg, #15803d)", "matched"], ["部分符合", "var(--warn-fg, #b45309)", "mixed"], ["样本均有差异", "var(--bad-fg, #b91c1c)", "different"], ["未取得样本", "var(--mute-fg, #64748b)", "unassessed"]];
const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;
const formatDuration = (ms: number) => ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;

export function reviewHref(filters: Record<string, string | number | string[]> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (Array.isArray(value)) for (const item of value) query.append(key, item);
    else query.set(key, String(value));
  }
  return `#review?${query}`;
}

type Cell = string | Link | (string | Link)[] | { html: string };

function valueLink(value: number, href: string): string | Link {
  return value ? { text: String(value), href } : "0";
}

function cellText(value: Cell, format: Format, context: string): string {
  if (typeof value === "string") return format === "md" ? md(value) : html(value);
  if (!Array.isArray(value) && "html" in value) return value.html;
  const items = Array.isArray(value) ? value : [value];
  return items.map((entry) => {
    if (typeof entry === "string") return format === "md" ? md(entry) : html(entry);
    const { text, href } = entry;
    return format === "md"
      ? `[${md(text)}](customer.html${href})`
      : `<a href="${html(href)}" aria-label="${html(`${context} · ${text}`)}">${html(text)}</a>`;
  }).join(" · ");
}

function dataTable(columns: string[], rows: { name: string | { html: string }; details: Cell[] }[], format: Format, caption: string): string {
  const rowLabel = (r: typeof rows[number]) => typeof r.name === "string" ? r.name : caption;
  const cells = (row: typeof rows[number]) => row.details.map((v, i) => cellText(v, format, `${rowLabel(row)} · ${columns[i + 1]}`));
  if (format === "md") return [
    `| ${columns.map(md).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${[typeof r.name === "string" ? md(r.name) : "", ...cells(r)].join(" | ")} |`),
  ].join("\n");
  const header = columns.map((label) => `<th scope="col">${html(label)}</th>`).join("");
  const body = rows.map((r) => `<tr><th scope="row">${typeof r.name === "string" ? html(r.name) : r.name.html}</th>${cells(r).map((v) => `<td>${v}</td>`).join("")}</tr>`).join("");
  return `<div class="cc-table-scroll" tabindex="0" role="region" aria-label="${html(caption)}"><table><caption>${html(caption)}</caption><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function plot(title: string, series: Series[], rows: PlotRow[], unit: string, stacked: boolean, format: Format): string {
  const left = 6, right = 614, barWidth = stacked ? right - left : right - left - 58;
  const activeIndices = format === "html"
    ? series.map((_, j) => j).filter((j) => rows.some((r) => (r.values[j] ?? 0) > 0))
    : series.map((_, j) => j);
  const shownLegend = activeIndices.length ? activeIndices : series.map((_, j) => j);
  const legendColumns = Math.min(shownLegend.length, 4) || 1;
  const top = Math.ceil(shownLegend.length / legendColumns) * 20 + 10;
  const rowHeight = stacked ? 46 : 92;
  const height = top + rows.length * rowHeight + 20;
  const max = stacked ? 1 : Math.max(1, ...rows.flatMap((r) => r.values.map((v) => v ?? 0)));
  const text = (x: number, y: number, value: string, anchor = "start", size = 13, fill = "currentColor", extra = "") =>
    `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}" fill="${fill}"${extra}>${html(value)}</text>`;
  const ticks = [0, .5, 1].map((tick) => {
    const x = left + tick * barWidth;
    return `<path d="M${x},${top}V${height - 23}" stroke="var(--line-strong, #92a2aa)" opacity=".25" stroke-dasharray="2 4"/>${text(x, height - 6, stacked ? `${100 * tick}%` : formatDuration(max * tick), tick === 0 ? "start" : tick === 1 ? "end" : "middle", 12)}`;
  }).join("");
  const legend = shownLegend.map((seriesIdx, pos) => {
    const [name, color] = series[seriesIdx]!;
    const x = left + (pos % legendColumns) * (right - left) / legendColumns, y = Math.floor(pos / legendColumns) * 20 + 3;
    return `<rect x="${x.toFixed(1)}" y="${y}" width="12" height="12" rx="2" fill="${color}" stroke="currentColor" stroke-opacity=".22"/>${text(x + 16, y + 10, name, "start", 13)}`;
  }).join("");
  const bars = rows.map((r, i) => {
    const y = top + i * rowHeight;
    const total = r.values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
    let x = left;
    const marks = r.values.map((v, j) => {
      if (v == null || v <= 0) return "";
      const width = Math.max(stacked ? 0 : 3, barWidth * v / (stacked ? total : max));
      const desc = html(`${r.name} · ${series[j]![0]} · ${v} ${unit}`);
      const barY = y + 18 + (stacked ? 0 : j * 24);
      const barH = stacked ? 16 : 10;
      const rect = `<rect x="${x.toFixed(2)}" y="${barY}" width="${width.toFixed(3)}" height="${barH}" rx="2" fill="${series[j]![1]}" stroke="currentColor" stroke-opacity=".18"><title>${desc}</title></rect>`;
      const segLabel = stacked
        ? (width >= 26 ? text(x + width / 2, barY + 11.5, String(v), "middle", 12, "var(--surface, #ffffff)", ' font-weight="700" pointer-events="none"') : "")
        : text(x + width + 6, barY + 8.5, formatDuration(v), "start", 12);
      const hit = `<rect x="${x.toFixed(2)}" y="${barY - (stacked ? 4 : 7)}" width="${(stacked ? width : Math.max(width, 24)).toFixed(2)}" height="24" fill="transparent"/>`;
      if (stacked) x += width;
      return format === "html" ? `<a href="${html(r.links[j])}" tabindex="0" aria-label="${desc}">${hit}${rect}${segLabel}</a>` : rect;
    }).join("");
    const label = text(right, y + 13, r.label, "end", 13);
    const linkedLabel = format === "html" && r.labelHref
      ? `<a href="${html(r.labelHref)}" tabindex="0" aria-label="${html(`${r.name} · ${r.label}`)}"><rect x="${right - 150}" y="${y - 4}" width="150" height="24" fill="transparent"/>${label}</a>`
      : label;
    return text(left, y + 13, r.name, "start", 14, "currentColor", ' font-weight="600"') + linkedLabel + marks;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" role="${format === "html" ? "group" : "img"}" aria-label="${html(title)}" viewBox="0 0 620 ${height}" font-family="system-ui,sans-serif" style="display:block;width:620px;height:auto;flex:none"><title>${html(title)}</title><desc>${html(rows.map((r) => `${r.name} ${r.label}`).join("。"))}</desc>${ticks}${legend}${bars}</svg>`;
}

function figure(title: string, series: Series[], rows: PlotRow[], columns: string[], note: string, format: Format, unit: string, stacked = true): string {
  const graphic = plot(title, series, rows, unit, stacked, format);
  const table = dataTable(["项目", ...columns], rows, format, `${title}明细`);
  if (format === "md") {
    const image = Buffer.from(graphic.replace("<title>", "<style>svg{color:#20343c;background:white}</style><title>")).toString("base64");
    return `### ${title}\n\n![${title}](data:image/svg+xml;base64,${image})\n\n${md(note)}\n\n${table}`;
  }
  return `<figure class="cc-figure"><h3>${html(title)}</h3><div class="cc-plot">${graphic}</div><figcaption>${html(note)}</figcaption><details><summary>查看数值与证据</summary>${table}</details></figure>`;
}

function outcomePlotRow(name: string, cases: CaseEntry[], scope: Record<string, string>): PlotRow {
  const linksFor = (series: Series[], key: string) => series.map(([, , value]) => reviewHref({ ...scope, [key]: value }));
  const counts = new Map<string, number>();
  for (const c of cases) counts.set(c.verdict, (counts.get(c.verdict) ?? 0) + 1);
  const verdicts = OUTCOMES.map(([, , id]) => counts.get(id) ?? 0), verdictLinks = linksFor(OUTCOMES, "verdict");
  const successful = (counts.get("pass") ?? 0) + (counts.get("expected") ?? 0);
  const diff = counts.get("difference") ?? 0;
  const acc = counts.get("access") ?? 0;
  const scored = successful + diff, scoredHref = reviewHref({ ...scope, verdict: SCORED });
  const scoredWithAccess = scored > 0 && cases.some((c) => c.generated);
  const summaryParts = [
    scoredWithAccess ? `通过率 ${pct(successful / scored)}` : null,
    successful ? `${successful} 通过` : null,
    diff ? `${diff} 差异` : null,
    acc ? `${acc} 接入失败` : null,
  ].filter(Boolean);
  return {
    name,
    values: verdicts,
    links: verdictLinks,
    label: cases.length ? (summaryParts.join(" · ") || `${cases.length} 个用例`) : "未执行",
    labelHref: cases.length ? reviewHref(scope) : undefined,
    details: [
      ...verdicts.map((n, i) => valueLink(n, verdictLinks[i]!)),
      valueLink(scored, scoredHref),
      scoredWithAccess ? { text: pct(successful / scored), href: scoredHref } : "—",
      scoredWithAccess ? { text: wilsonCI(successful, scored).map(pct).join("–"), href: scoredHref } : "—",
    ],
  };
}

function protocolFigures(routes: CustomerRoute[], casesByProtocol: Map<string, CaseEntry[]>, format: Format, hasLayered: boolean): { primary: string[]; diagnostic: string[] } {
  const outcomes: PlotRow[] = [], extraOutcomes: PlotRow[] = [], timings: PlotRow[] = [], responses: PlotRow[] = [], structures: PlotRow[] = [];
  const hasExecutedRoute = routes.some((r) => (r.metrics?.executed ?? 0) > 0);
  const visibleRoutes = hasExecutedRoute ? routes.filter((r) => (r.metrics?.executed ?? 0) > 0) : routes;
  for (const route of visibleRoutes) {
    const { name, target, protocol, metrics } = route;
    const scope = { target, protocol };
    const linksFor = (series: Series[], key: string) => series.map(([, , value]) => reviewHref({ ...scope, [key]: value }));
    const allCases = casesByProtocol.get(protocol) ?? [];
    const coreCases = hasLayered ? allCases.filter((c) => (c.layer ?? "core") === "core") : allCases;
    outcomes.push(outcomePlotRow(name, coreCases, hasLayered ? { ...scope, layer: "core" } : scope));
    if (hasLayered) {
      const edgeCases = allCases.filter((c) => c.layer === "edge");
      const platformCases = allCases.filter((c) => c.layer === "platform");
      const autoCases = allCases.filter((c) => c.layer === "auto");
      if (edgeCases.length) extraOutcomes.push(outcomePlotRow(`${name} · 边缘特性与严格校验`, edgeCases, { ...scope, layer: "edge" }));
      if (platformCases.length) extraOutcomes.push(outcomePlotRow(`${name} · 1P 平台特性`, platformCases, { ...scope, layer: "platform" }));
      if (autoCases.length) extraOutcomes.push(outcomePlotRow(`${name} · 自动字段探测`, autoCases, { ...scope, layer: "auto" }));
    }

    const byClass = [0, 0, 0, 0, 0], statusLinks: Link[] = [];
    for (const [code, count] of Object.entries(metrics?.http ?? {}).sort(([a], [b]) => Number(a) - Number(b))) {
      if (!count) continue;
      const s = Number(code);
      const bin = s === 0 ? 4 : s >= 200 && s < 300 ? 0 : s >= 400 && s < 500 ? 1 : s >= 500 && s < 600 ? 2 : 3;
      byClass[bin] = byClass[bin]! + count;
      statusLinks.push({ text: `${s ? `HTTP ${code}` : "未收到响应"} ×${count}`, href: reviewHref({ ...scope, http: code }) });
    }
    const exchanges = byClass.reduce((a, b) => a + b, 0), httpLinks = linksFor(HTTP, "http");
    const httpSummary = [
      byClass[0] ? `2xx:${byClass[0]}` : null,
      byClass[1] ? `4xx:${byClass[1]}` : null,
      byClass[2] ? `5xx:${byClass[2]}` : null,
      byClass[4] ? `无响应:${byClass[4]}` : null,
    ].filter(Boolean).join(" · ");
    responses.push({ name, values: byClass, links: httpLinks, label: exchanges ? (httpSummary || `${exchanges} 次观测`) : "无状态记录",
      labelHref: exchanges ? reviewHref({ ...scope, http: "any" }) : undefined,
      details: [valueLink(exchanges, reviewHref({ ...scope, http: "any" })), ...byClass.map((n, i) => valueLink(n, httpLinks[i]!)), statusLinks.length ? statusLinks : "—"] });

    const ttfb = metrics?.ttfbSamples ? metrics.ttfb : null, median = metrics?.latencySamples ? metrics.p50 : null, p95 = metrics?.latencySamples ? metrics.p95 : null;
    const timed = [ttfb, median, p95], timeLinks = linksFor(LATENCY, "timing");
    timings.push({ name, values: timed, links: timeLinks, label: p95 === null ? (allCases.length ? "缺少有效生成计时" : "未执行") : `P50 ${formatDuration(median!)} / P95 ${formatDuration(p95)}`,
      labelHref: p95 === null ? undefined : timeLinks[1],
      details: [valueLink(metrics?.latencySamples ?? 0, timeLinks[1]!), valueLink(metrics?.ttfbSamples ?? 0, timeLinks[0]!),
        ...timed.map((v, i) => v === null ? "—" : valueLink(v, timeLinks[i]!)),
        valueLink(metrics?.streamRuns ?? 0, reviewHref({ ...scope, timing: "stream" })), valueLink(metrics?.bufferedRuns ?? 0, reviewHref({ ...scope, timing: "buffered" }))] });

    const shape = STRUCTURES.map(([, , id]) => route.structures.filter((rule) => rule.status === id).length), ruleLinks = linksFor(STRUCTURES, "wireStatus");
    structures.push({ name, values: shape, links: ruleLinks, label: `符合 ${shape[0]}/${route.structures.length} 项${shape[2] || shape[1] ? ` · 差异 ${shape[1]! + shape[2]!}` : ""}`,
      labelHref: reviewHref({ ...scope, wireStatus: "all" }),
      details: [...shape.map((n, i) => valueLink(n, ruleLinks[i]!)), valueLink(route.structures.length, reviewHref({ ...scope, wireStatus: "all" }))] });
  }
  const outcomeTitle = hasLayered ? "核心协议兼容分布" : "探针结果分布";
  const outcomeNote = hasLayered
    ? "仅统计日常核心协议与业务能力（不含边缘校验、1P 平台特性与自动探测），点击色块直达对应报错或通过用例。"
    : "每个用例只计一次，点击任意色块直接过滤查看对应状态的用例。";
  const hasEdgeCases = casesByProtocol.size > 0 && [...casesByProtocol.values()].some((xs) => xs.some((c) => c.layer === "edge"));
  const primary = [
    figure(outcomeTitle, OUTCOMES, outcomes, [...OUTCOMES.map(([label]) => label), "可判定用例", "符合预期占比", "95% Wilson 区间"],
      outcomeNote, format, "个用例"),
    figure("成功生成的响应耗时", LATENCY, timings, ["总耗时样本", "首字节样本", "首字节 P50（ms）", "总耗时 P50（ms）", "总耗时 P95（ms）", "具有流计时的用例", "疑似缓冲用例"],
      "仅统计成功返回的往返耗时；", format, "ms", false),
    figure("HTTP 状态分布", HTTP, responses, ["状态观测", ...HTTP.map(([label]) => label), "具体状态与次数"],
      "按实际往返统计 HTTP 状态码分布（已去重合并请求），点击 4xx/5xx 色块可定位报错请求。", format, "次状态观测"),
  ];
  const diagnostic = [
    figure("原生协议结构核对", STRUCTURES, structures, [...STRUCTURES.map(([label]) => label), "规则总数"],
      "逐项核对请求/响应关键字段及流式事件语法，点击色块查看明细。", format, "条规则"),
  ];
  if (extraOutcomes.length) {
    const extraTitle = hasEdgeCases
      ? "附加探测分布（边缘特性、1P 平台与自动探测，不计入核心兼容率）"
      : "附加探测分布（1P 平台特性与自动字段探测，不计入兼容率）";
    const extraNote = hasEdgeCases
      ? "单独展示边缘严格校验、1P 平台特性与自动探测结果，不影响核心兼容评级。"
      : "单独展示 1P 平台特性与自动字段探测结果，不影响核心兼容评级。";
    diagnostic.push(figure(extraTitle, OUTCOMES, extraOutcomes, [...OUTCOMES.map(([label]) => label), "可判定用例", "符合预期占比", "95% Wilson 区间"],
      extraNote, format, "个用例"));
  }
  return { primary, diagnostic };
}

function matrixPillHtml(text: string, verdict: string, href?: string): string {
  const icon = verdict === "pass" || verdict === "expected" ? "✓ "
    : verdict === "difference" || verdict === "access" ? "✕ "
    : verdict === "setup" ? "△ "
    : verdict === "optional" ? "○ "
    : verdict === "unverified" ? "? " : "";
  const inner = `<span class="cc-pill" data-v="${html(verdict)}">${html(icon + text)}</span>`;
  return href ? `<a class="cc-pill-link" href="${html(href)}">${inner}</a>` : inner;
}

function caseMatrix(routes: CustomerRoute[], casesByProtocol: Map<string, CaseEntry[]>, format: Format): string {
  const title = "核心功能实测矩阵";
  const activeRoutes = routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const cols = activeRoutes.length ? activeRoutes : routes;
  const allRows = Object.entries(COMPARISON_CASES).map(([id, label]) => ({
    name: format === "html" ? { html: `<span class="cc-feat">${html(label)}</span><small class="cc-probe-id">${html(id)}</small>` } : `${label} · ${id}`,
    details: cols.map((r): Cell => {
      const cases = (casesByProtocol.get(r.protocol) ?? []).filter((c) => c.id === id);
      if (!cases.length) {
        const outside = r.cases[id]?.state === "outside";
        const text = outside ? "范围外" : "未执行";
        return format === "html" ? { html: matrixPillHtml(text, outside ? "outside" : "untested") } : (outside ? "用例范围外" : "未执行");
      }
      const verdict = cases[0]!.verdict;
      const uniform = cases.every((c) => c.verdict === verdict);
      const text = uniform ? cases[0]!.label : "结果不一";
      const href = reviewHref({ target: r.target, protocol: r.protocol, probe: id });
      return format === "html" ? { html: matrixPillHtml(text, uniform ? verdict : "mixed", href) } : { text, href };
    }),
  }));
  const activeRows = allRows.filter((row) => row.details.some((cell) => typeof cell !== "string" && (!("html" in cell) || !cell.html.includes('data-v="outside"') && !cell.html.includes('data-v="untested"'))));
  const hiddenCount = allRows.length - activeRows.length;
  if (!activeRows.length) {
    const emptyNote = "本次运行未包含核心功能实测矩阵的代表场景（可在运行页选择「通用兼容性」或「快速体检」套餐覆盖）。";
    return format === "md" ? `### ${title}\n\n${emptyNote}` : `<figure class="cc-figure cc-matrix"><h4>${title}</h4><figcaption>${emptyNote}</figcaption></figure>`;
  }
  const note = `点击任意状态标签直接定位到对应轮次与证据。${hiddenCount ? `（已隐藏 ${hiddenCount} 项未执行的场景）` : ""}`;
  const table = dataTable(["核心场景", ...cols.map((r) => r.name)], activeRows, format, title);
  return format === "md" ? `### ${title}\n\n${note}\n\n${table}` : `<figure class="cc-figure cc-matrix">${table}<figcaption>${note}</figcaption></figure>`;
}

export function customerAnalytics(report: CustomerReport, format: Format): string {
  const cases = report.casebook ?? [];
  const hasLayered = cases.some((c) => c.layer === "edge" || c.layer === "platform" || c.layer === "auto");
  const executed = cases.filter((c) => !c.skipped).length;
  const coreExecuted = cases.filter((c) => !c.skipped && (c.layer ?? "core") === "core").length;
  const edgeExecuted = cases.filter((c) => !c.skipped && c.layer === "edge").length;
  const platformExecuted = cases.filter((c) => !c.skipped && c.layer === "platform").length;
  const autoExecuted = cases.filter((c) => !c.skipped && c.layer === "auto").length;
  const statuses = report.routes.reduce((n, r) => n + Object.values(r.metrics?.http ?? {}).reduce((a, b) => a + b, 0), 0);
  const top = hasLayered
    ? [
        { name: "核心兼容用例", details: [valueLink(coreExecuted, reviewHref({ layer: "core", executed: 1 }))] },
        ...(edgeExecuted > 0 ? [{ name: "边缘特性与严格校验", details: [valueLink(edgeExecuted, reviewHref({ layer: "edge", executed: 1 }))] }] : []),
        ...(platformExecuted > 0 || autoExecuted > 0 ? [{ name: "1P 平台 / 自动探测", details: [[valueLink(platformExecuted, reviewHref({ layer: "platform", executed: 1 })), valueLink(autoExecuted, reviewHref({ layer: "auto", executed: 1 }))]] }] : []),
        { name: "HTTP 状态观测", details: [valueLink(statuses, reviewHref({ http: "any" }))] },
        { name: "已证实差异", details: [valueLink(cases.filter((c) => c.verdict === "difference").length, reviewHref({ verdict: "difference" }))] },
      ]
    : [
        { name: "已执行用例", details: [valueLink(executed, reviewHref({ executed: 1 }))] },
        { name: "HTTP 状态观测", details: [valueLink(statuses, reviewHref({ http: "any" }))] },
        { name: "取得生成结果的用例", details: [valueLink(cases.filter((c) => c.generated).length, reviewHref({ generated: 1 }))] },
        { name: "已证实差异", details: [valueLink(cases.filter((c) => c.verdict === "difference").length, reviewHref({ verdict: "difference" }))] },
      ];
  const mdMode = format === "md";
  const parts = [mdMode ? "## 技术数据分析" : '<section id="section-charts" class="customer-analytics"><h2>能力矩阵与图表分析</h2>'];
  if (mdMode) parts.push(dataTable(["指标", "数量"], top, format, "总体样本"));
  else parts.push(`<dl class="cc-metrics">${top.map(({ name, details }) => `<div><dt>${name}</dt><dd>${cellText(details[0]!, format, name)}</dd></div>`).join("")}</dl>`);
  if (report.period) {
    const from = new Date(report.period.start).toISOString().slice(0, 19).replace("T", " ");
    const to = new Date(report.period.end).toISOString().slice(0, 19).replace("T", " ");
    const elapsed = Math.round((report.period.end - report.period.start) / 1000);
    const note = `采集时间（UTC）${from} 至 ${from.slice(0, 10) === to.slice(0, 10) ? to.slice(11) : to}，历时 ${elapsed < 60 ? `${elapsed} 秒` : elapsed < 3600 ? `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒` : `${Math.floor(elapsed / 3600)} 小时 ${Math.floor((elapsed % 3600) / 60)} 分`}。`;
    parts.push(mdMode ? note : `<p class="cc-note">${html(note)}</p>`);
  }
  const routesByTarget = Map.groupBy(report.routes, (r) => r.target), casesByTarget = Map.groupBy(cases, (c) => c.target);
  const allDiagnostic: string[] = [];
  for (const [target, routes] of routesByTarget) {
    if (routesByTarget.size > 1) parts.push(mdMode ? `### ${md(target)}` : `<h3>${html(target)}</h3>`);
    const scoped = casesByTarget.get(target) ?? [];
    if (!scoped.some((c) => !c.skipped)) {
      const text = "本目标没有已执行用例。检查已启用的协议、模型与探针范围后复测。";
      parts.push(mdMode ? text : `<p>${text}</p>`);
    }
    const byProtocol = Map.groupBy(scoped, (c) => c.protocol);
    const { primary, diagnostic } = protocolFigures(routes, byProtocol, format, hasLayered);
    const matrix = caseMatrix(routes, byProtocol, format);
    if (mdMode) {
      parts.push([...primary, ...diagnostic, matrix].join("\n\n"));
    } else {
      parts.push(`<div class="cc-grid">${matrix}${primary.join("")}</div>`);
      allDiagnostic.push(...diagnostic);
    }
  }
  const tally = new Map<string, number>();
  for (const c of cases) for (const f of c.findings ?? []) {
    if (f.label === "INCONCLUSIVE") continue;
    const key = `${f.tier}/${f.severity}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const rows = TIERS.map(([name, tier]) => {
    const values = SEVERITY.map(([, , sev]) => tally.get(`${tier}/${sev}`) ?? 0), links = SEVERITY.map(([, , sev]) => reviewHref({ tier, sev }));
    const count = values.reduce((a, b) => a + b, 0);
    const href = reviewHref({ tier });
    return { name, values, links, label: `${count} 条证据`, labelHref: count ? href : undefined,
      details: [...values.map((v, i) => valueLink(v, links[i]!)), valueLink(count, href)] };
  });
  const tierFigure = rows.some((r) => r.values.some(Boolean))
    ? figure("发现的依据与影响等级", SEVERITY, rows, [...SEVERITY.map(([label]) => label), "证据条数"],
      "按证据来源与严重级汇总，点击色块按级别查看具体轮次。", format, "条证据")
    : "";
  if (mdMode) {
    if (tierFigure) parts.push(tierFigure);
  } else {
    if (tierFigure) allDiagnostic.push(tierFigure);
    if (allDiagnostic.length) {
      parts.push(`<details class="cc-more-charts"><summary>更多诊断图表（协议结构核对、附加探测与证据分级，共 ${allDiagnostic.length} 张）</summary><div class="cc-grid">${allDiagnostic.join("")}</div></details>`);
    }
    parts.push("</section>");
  }
  return parts.join(mdMode ? "\n\n" : "");
}

export const customerChartCss = `
.customer-report .customer-analytics{margin:24px 0 32px}
.customer-analytics .cc-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr));gap:8px;margin:12px 0}
.customer-analytics .cc-metrics>div{display:flex;flex-direction:column;padding:12px 14px;gap:4px;background:var(--surface-2,#f7f8fb);border-radius:var(--r-md,8px)}
.customer-analytics .cc-metrics dt{font-size:var(--fs-xs,12px);font-weight:500;color:var(--muted,#626a76)}
.customer-analytics .cc-metrics dd{font-size:var(--fs-xl,24px);line-height:1.15;font-weight:600;letter-spacing:-0.02em;font-variant-numeric:tabular-nums;margin:0}
.customer-analytics .cc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,660px),1fr));gap:14px;align-items:start;margin:14px 0}
.customer-analytics .cc-figure{margin:0;padding:14px 16px;min-width:0;border-radius:var(--r-lg,10px);background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05))}
.customer-analytics .cc-figure h3{margin:0 0 10px;font-size:var(--fs-md,16px);font-weight:600}
.customer-analytics .cc-plot{width:100%;min-width:0;overflow-x:auto;font-variant-numeric:tabular-nums;color:var(--ink,#15181d)}
.customer-analytics .cc-figure .cc-plot{max-width:652px}
.customer-analytics .cc-matrix{grid-column:1 / -1}
.customer-analytics .cc-note,.customer-analytics figcaption{font-size:var(--fs-sm,13px);line-height:1.6;color:var(--muted,#626a76)}
.customer-analytics .cc-figure details{font-size:var(--fs-sm,13px);margin-top:10px;padding-top:8px}
.customer-analytics summary{font-weight:500}
.customer-analytics .cc-table-scroll{overflow:auto;max-width:100%}
.customer-analytics table{border-collapse:collapse;width:100%;font:inherit;font-size:var(--fs-sm,13px);font-variant-numeric:tabular-nums}
.customer-analytics th[scope=row]{font-weight:600}
.customer-analytics .cc-matrix th:first-child{min-width:13em}
.customer-analytics .cc-feat{display:block;font-weight:600}
.customer-analytics .cc-probe-id{display:block;font-family:var(--mono,ui-monospace,monospace);font-size:var(--fs-xs,12px);color:var(--muted,#626a76);font-weight:400}
.customer-analytics .cc-pill-link{text-decoration:none}
.customer-analytics .cc-pill{display:inline-flex;align-items:center;padding:2px 9px;border-radius:var(--r-pill,999px);font-size:var(--fs-xs,12px);font-weight:600;white-space:nowrap}
.customer-analytics .cc-pill[data-v=pass],.customer-analytics .cc-pill[data-v=expected]{background:var(--ok-tint,#e7f6ec);color:var(--ok-fg,#146c34)}
.customer-analytics .cc-pill[data-v=difference],.customer-analytics .cc-pill[data-v=access]{background:var(--bad-tint,#fdecec);color:var(--bad-fg,#b91c1c)}
.customer-analytics .cc-pill[data-v=setup],.customer-analytics .cc-pill[data-v=mixed]{background:var(--warn-tint,#fdf1e3);color:var(--warn-fg,#92400e)}
.customer-analytics .cc-pill[data-v=optional],.customer-analytics .cc-pill[data-v=observation],.customer-analytics .cc-pill[data-v=unverified]{background:var(--mute-tint,#eef1f5);color:var(--mute-fg,#475569)}
.customer-analytics .cc-pill[data-v=outside],.customer-analytics .cc-pill[data-v=untested]{color:var(--muted,#626a76);font-weight:400}
.customer-analytics .cc-more-charts{border-radius:var(--r-lg,10px);padding:12px 14px;margin-top:12px;background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05))}
.customer-analytics .cc-more-charts>summary{font-weight:600}
.customer-analytics .cc-plot a:hover rect,.customer-analytics .cc-plot a:focus-visible rect{stroke:currentColor;stroke-width:2px;stroke-opacity:1}
.customer-analytics .cc-metrics a{color:inherit;text-decoration-thickness:1px;text-underline-offset:2px}
.customer-analytics .cc-matrix figcaption{margin-top:10px}
.customer-analytics caption{text-align:left;font-weight:600;margin:6px 0}
.customer-analytics th,.customer-analytics td{text-align:left;padding:8px 10px}
.customer-analytics thead th{border-bottom:1px solid var(--line,#e2e6ec);color:var(--muted,#626a76);font-weight:600}
.customer-analytics tbody tr:hover td,.customer-analytics tbody tr:hover th{background:var(--surface-2,#f7f8fb)}
@media(max-width:600px){.customer-analytics .cc-grid{grid-template-columns:1fr}.customer-analytics .cc-metrics{grid-template-columns:repeat(2,1fr)}.customer-analytics .cc-figure{padding:12px}.customer-analytics .cc-plot{min-width:0}.customer-analytics .cc-matrix table{min-width:480px}}
@media print{.customer-analytics .cc-grid{grid-template-columns:1fr}.customer-analytics .cc-figure{break-inside:avoid;box-shadow:none}.customer-analytics .cc-plot{overflow:visible}}
`;
