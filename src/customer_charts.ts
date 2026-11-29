import type { CaseEntry } from "./casebook.ts";
import { COMPARISON_CASES, type CustomerReport, type CustomerRoute } from "./customer_report.ts";
import { wilsonCI } from "./insights.ts";
import { escapeHtml as html, escapeMarkdown as md } from "./util.ts";

type Format = "html" | "md";
type Series = readonly [label: string, color: string, filter: string];
type Link = { text: string; href: string };
type Cell = string | Link | Link[];
interface PlotRow {
  name: string;
  values: (number | null)[];
  links: string[];
  label: string;
  labelHref?: string;
  details: Cell[];
}

const OUTCOMES: Series[] = [
  ["验证通过", "#197965", "pass"], ["拒绝符合预期", "#629982", "expected"], ["已证实差异", "#b9563b", "difference"],
  ["可选能力未证实", "#939069", "optional"], ["仅作观察", "#7996ab", "observation"], ["样例需修正", "#b47830", "setup"],
  ["证据不足", "#8792a3", "unverified"], ["接入未成功", "#775f75", "access"], ["已跳过", "#adb2b8", "skipped"],
];
const SCORED = "pass,expected,difference";
const LATENCY: Series[] = [["首字节 P50", "#239182", "ttfb"], ["总耗时 P50", "#446daf", "total"], ["总耗时 P95", "#bd842f", "total"]];
const HTTP: Series[] = [["2xx", "#397da6", "2xx"], ["4xx", "#cc9556", "4xx"], ["5xx", "#ab545d", "5xx"], ["其他状态", "#939daa", "other"], ["未收到响应", "#626175", "0"]];
const SEVERITY: Series[] = [["S1 流程", "#ae514a", "S1"], ["S2 行为", "#c78333", "S2"], ["S3 结构", "#a69d52", "S3"], ["S4 外观", "#8897ac", "S4"]];
const TIERS = [["协议与链路规则", "deterministic"], ["实测基线对照", "baseline_diff"], ["行为与采样", "behavioral"]] as const;
const STRUCTURES: Series[] = [["样本均符合", "#197965", "matched"], ["部分符合", "#d29a3a", "mixed"], ["样本均有差异", "#ae6557", "different"], ["未取得样本", "#939daa", "unassessed"]];
const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

export function reviewHref(filters: Record<string, string | number | string[]> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (Array.isArray(value)) for (const item of value) query.append(key, item);
    else query.set(key, String(value));
  }
  return `#review?${query}`;
}

function valueLink(value: number, href: string): Cell {
  return value ? { text: String(value), href } : "0";
}

function cellText(value: Cell, format: Format, context: string): string {
  if (typeof value === "string") return format === "md" ? md(value) : html(value);
  const links = Array.isArray(value) ? value : [value];
  return links.map(({ text, href }) => format === "md"
    ? `[${md(text)}](customer.html${href})`
    : `<a href="${html(href)}" aria-label="${html(`${context} · ${text}`)}">${html(text)}</a>`).join(" · ");
}

function dataTable(columns: string[], rows: { name: string; details: Cell[] }[], format: Format, caption: string): string {
  const cells = (row: typeof rows[number]) => row.details.map((v, i) => cellText(v, format, `${row.name} · ${columns[i + 1]}`));
  if (format === "md") return [
    `| ${columns.map(md).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${[md(r.name), ...cells(r)].join(" | ")} |`),
  ].join("\n");
  const header = columns.map((label) => `<th scope="col">${html(label)}</th>`).join("");
  const body = rows.map((r) => `<tr><th scope="row">${html(r.name)}</th>${cells(r).map((v) => `<td>${v}</td>`).join("")}</tr>`).join("");
  return `<div class="cc-table-scroll" tabindex="0" role="region" aria-label="${html(caption)}"><table><caption>${html(caption)}</caption><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function plot(title: string, series: Series[], rows: PlotRow[], unit: string, stacked: boolean, format: Format): string {
  const left = 6, right = 489, barWidth = right - left, rowHeight = 44;
  const legendColumns = series.length <= 5 ? series.length : 3;
  const top = Math.ceil(series.length / legendColumns) * 17 + 9;
  const height = top + rows.length * rowHeight + 18;
  const max = stacked ? 1 : Math.max(1, ...rows.flatMap((r) => r.values.map((v) => v ?? 0)));
  const text = (x: number, y: number, value: string, anchor = "start", size = 13) => `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}" fill="currentColor">${html(value)}</text>`;
  const ticks = [0, .5, 1].map((tick) => {
    const x = left + tick * barWidth;
    return `<path d="M${x},${top}V${height - 23}" stroke="#92a2aa" opacity=".25" stroke-dasharray="2 4"/>${text(x, height - 5, stacked ? `${100 * tick}%` : seconds(max * tick), tick === 0 ? "start" : tick === 1 ? "end" : "middle", 11)}`;
  }).join("");
  const legend = series.map(([name, color], i) => {
    const x = left + i % legendColumns * barWidth / legendColumns, y = Math.floor(i / legendColumns) * 17 + 3;
    return `<rect x="${x}" y="${y}" width="9" height="9" rx="2" fill="${color}"/>${text(x + 13, y + 9, name, "start", 11)}`;
  }).join("");
  const bars = rows.map((r, i) => {
    const y = top + i * rowHeight;
    const total = r.values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
    let x = left;
    const marks = r.values.map((v, j) => {
      if (v == null || v <= 0) return "";
      const width = barWidth * v / (stacked ? total : max);
      const desc = html(`${r.name} · ${series[j]![0]} · ${v} ${unit}`);
      const rect = `<rect x="${x.toFixed(2)}" y="${y + 18 + (stacked ? 0 : j * 7)}" width="${width.toFixed(3)}" height="${stacked ? 12 : 6}" fill="${series[j]![1]}"><title>${desc}</title></rect>`;
      if (stacked) x += width;
      return format === "html" ? `<a href="${html(r.links[j])}" tabindex="0" aria-label="${desc}">${rect}</a>` : rect;
    }).join("");
    const label = text(right, y + 12, r.label, "end");
    const linkedLabel = format === "html" && r.labelHref
      ? `<a href="${html(r.labelHref)}" tabindex="0" aria-label="${html(`${r.name} · ${r.label}`)}">${label}</a>`
      : label;
    return text(left, y + 12, r.name) + linkedLabel + marks;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" role="${format === "html" ? "group" : "img"}" aria-label="${html(title)}" viewBox="0 0 495 ${height}" font-family="system-ui,sans-serif" style="display:block;width:100%;height:auto"><title>${html(title)}</title><desc>${html(rows.map((r) => `${r.name} ${r.label}`).join("。"))}</desc>${ticks}${legend}${bars}</svg>`;
}

function figure(title: string, series: Series[], rows: PlotRow[], columns: string[], note: string, format: Format, unit: string, stacked = true): string {
  const graphic = plot(title, series, rows, unit, stacked, format);
  const table = dataTable(["项目", ...columns], rows, format, `${title}明细`);
  if (format === "md") {
    const image = Buffer.from(graphic.replace("<title>", "<style>svg{color:#20343c;background:white}</style><title>")).toString("base64");
    return `### ${title}\n\n![${title}](data:image/svg+xml;base64,${image})\n\n${md(note)}\n\n${table}`;
  }
  return `<figure class="cc-figure"><h4>${html(title)}</h4><div class="cc-plot">${graphic}</div><figcaption>${html(note)}</figcaption><details><summary>查看数值与证据</summary>${table}</details></figure>`;
}

function protocolFigures(routes: CustomerRoute[], casesByProtocol: Map<string, CaseEntry[]>, format: Format): string[] {
  const outcomes: PlotRow[] = [], timings: PlotRow[] = [], responses: PlotRow[] = [], structures: PlotRow[] = [];
  for (const route of routes) {
    const { name, target, protocol, metrics } = route;
    const scope = { target, protocol };
    const linksFor = (series: Series[], key: string) => series.map(([, , value]) => reviewHref({ ...scope, [key]: value }));
    const cases = casesByProtocol.get(protocol) ?? [];
    const counts = new Map<string, number>();
    for (const c of cases) counts.set(c.verdict, (counts.get(c.verdict) ?? 0) + 1);
    const verdicts = OUTCOMES.map(([, , id]) => counts.get(id) ?? 0), verdictLinks = linksFor(OUTCOMES, "verdict");
    const successful = (counts.get("pass") ?? 0) + (counts.get("expected") ?? 0);
    const scored = successful + (counts.get("difference") ?? 0), scoredHref = reviewHref({ ...scope, verdict: SCORED });
    const scoredWithAccess = scored > 0 && cases.some((c) => c.generated);
    outcomes.push({ name, values: verdicts, links: verdictLinks, label: cases.length ? `${cases.length} 个用例` : "未执行",
      labelHref: cases.length ? reviewHref(scope) : undefined,
      details: [...verdicts.map((n, i) => valueLink(n, verdictLinks[i]!)), valueLink(scored, scoredHref),
        scoredWithAccess ? { text: pct(successful / scored), href: scoredHref } : "—",
        scoredWithAccess ? { text: wilsonCI(successful, scored).map(pct).join("–"), href: scoredHref } : "—"] });

    const byClass = [0, 0, 0, 0, 0], statusLinks: Link[] = [];
    for (const [code, count] of Object.entries(metrics?.http ?? {}).sort(([a], [b]) => Number(a) - Number(b))) {
      if (!count) continue;
      const s = Number(code);
      const bin = s === 0 ? 4 : s >= 200 && s < 300 ? 0 : s >= 400 && s < 500 ? 1 : s >= 500 && s < 600 ? 2 : 3;
      byClass[bin] = byClass[bin]! + count;
      statusLinks.push({ text: `${s ? `HTTP ${code}` : "未收到响应"} ×${count}`, href: reviewHref({ ...scope, http: code }) });
    }
    const exchanges = byClass.reduce((a, b) => a + b, 0), httpLinks = linksFor(HTTP, "http");
    responses.push({ name, values: byClass, links: httpLinks, label: exchanges ? `${exchanges} 次状态观测` : "无状态记录",
      labelHref: exchanges ? reviewHref({ ...scope, http: "any" }) : undefined,
      details: [valueLink(exchanges, reviewHref({ ...scope, http: "any" })), ...byClass.map((n, i) => valueLink(n, httpLinks[i]!)), statusLinks.length ? statusLinks : "—"] });

    const ttfb = metrics?.ttfbSamples ? metrics.ttfb : null, median = metrics?.latencySamples ? metrics.p50 : null, p95 = metrics?.latencySamples ? metrics.p95 : null;
    const timed = [ttfb, median, p95], timeLinks = linksFor(LATENCY, "timing");
    timings.push({ name, values: timed, links: timeLinks, label: p95 === null ? (cases.length ? "缺少有效生成计时" : "未执行") : `P95 ${seconds(p95)} · ${metrics!.latencySamples} 次`,
      labelHref: p95 === null ? undefined : timeLinks[1],
      details: [valueLink(metrics?.latencySamples ?? 0, timeLinks[1]!), valueLink(metrics?.ttfbSamples ?? 0, timeLinks[0]!),
        ...timed.map((v, i) => v === null ? "—" : valueLink(v, timeLinks[i]!)),
        valueLink(metrics?.streamRuns ?? 0, reviewHref({ ...scope, timing: "stream" })), valueLink(metrics?.bufferedRuns ?? 0, reviewHref({ ...scope, timing: "buffered" }))] });

    const shape = STRUCTURES.map(([, , id]) => route.structures.filter((rule) => rule.status === id).length), ruleLinks = linksFor(STRUCTURES, "wireStatus");
    structures.push({ name, values: shape, links: ruleLinks, label: `${route.structures.length - shape[3]!}/${route.structures.length} 项有样本`,
      labelHref: reviewHref({ ...scope, wireStatus: "all" }),
      details: [...shape.map((n, i) => valueLink(n, ruleLinks[i]!)), valueLink(route.structures.length, reviewHref({ ...scope, wireStatus: "all" }))] });
  }
  return [
    figure("探针结果分布", OUTCOMES, outcomes, [...OUTCOMES.map(([label]) => label), "可判定用例", "符合预期占比", "95% Wilson 区间"],
      "每个用例只计一次，条形分母包含跳过项。可判定用例包含验证通过、拒绝符合预期和已证实差异三类。取得生成响应的路由另列前两类在可判定用例中的占比。Wilson 区间按独立试验假设计算。本次用例可能共享批次、模型和对话，区间供参考。", format, "个用例"),
    figure("HTTP 状态分布", HTTP, responses, ["状态观测", ...HTTP.map(([label]) => label), "具体状态与次数"],
      "按往返计数，合并请求按批次去重。多轮、对照请求、追加采样和边界试验都可能产生状态记录。点击状态可查看关联用例。缺少记录时，在该路由复测一次文本请求，保留状态码或连接错误。", format, "次状态观测"),
    figure("成功生成的响应耗时", LATENCY, timings, ["总耗时样本", "首字节样本", "首字节 P50（ms）", "总耗时 P50（ms）", "总耗时 P95（ms）", "具有流计时的用例", "疑似缓冲用例"],
      "按成功生成且保存有效计时的往返计算。首字节取收到响应头的时刻。P50 是中位数，95% 的记录在 P95 耗时以内。缺少样本时，先完成一次文本生成并保留计时。测流式节奏时还需打开流式输出并记录每帧到达时间。", format, "ms", false),
    figure("原生协议结构核对", STRUCTURES, structures, [...STRUCTURES.map(([label]) => label), "规则总数"],
      "每项对应一条具名字段或事件规则。点击色块查看这一组的全部规则，再查看符合或有差异的具体轮次。未取得样本的规则列出触发条件与复测方法。", format, "条规则"),
  ];
}

function caseMatrix(routes: CustomerRoute[], casesByProtocol: Map<string, CaseEntry[]>, format: Format): string {
  const title = "核心功能实测矩阵";
  const note = "每行使用同一个探针。未执行项可在启用对应协议与模型后按探针 ID 复测。用例范围外的组合需要先提供本协议的原生请求和验收条件。";
  const rows = Object.entries(COMPARISON_CASES).map(([id, label]) => ({ name: `${label} · ${id}`, details: routes.map((r): Cell => {
    const cases = (casesByProtocol.get(r.protocol) ?? []).filter((c) => c.id === id);
    if (!cases.length) return r.cases[id]?.state === "outside" ? "用例范围外" : "未执行";
    const verdict = cases[0]!.verdict;
    const text = cases.every((c) => c.verdict === verdict) ? cases[0]!.label : "结果不一";
    return { text, href: reviewHref({ target: r.target, protocol: r.protocol, probe: id }) };
  }) }));
  const table = dataTable(["场景与探针", ...routes.map((r) => r.name)], rows, format, title);
  return format === "md" ? `### ${title}\n\n${note}\n\n${table}` : `<figure class="cc-figure cc-matrix">${table}<figcaption>${note}</figcaption></figure>`;
}

export function customerAnalytics(report: CustomerReport, format: Format): string {
  const cases = report.casebook ?? [];
  const executed = cases.filter((c) => !c.skipped).length;
  const statuses = report.routes.reduce((n, r) => n + Object.values(r.metrics?.http ?? {}).reduce((a, b) => a + b, 0), 0);
  const top = [
    { name: "已执行用例", details: [valueLink(executed, reviewHref({ executed: 1 }))] },
    { name: "HTTP 状态观测", details: [valueLink(statuses, reviewHref({ http: "any" }))] },
    { name: "取得生成结果的用例", details: [valueLink(cases.filter((c) => c.generated).length, reviewHref({ generated: 1 }))] },
    { name: "需修正的测试用例", details: [valueLink(cases.filter((c) => c.verdict === "setup").length, reviewHref({ verdict: "setup" }))] },
  ];
  const mdMode = format === "md";
  const parts = [mdMode ? "## 技术数据分析" : '<section class="customer-analytics"><h2>技术数据分析</h2>'];
  if (mdMode) parts.push(dataTable(["指标", "数量"], top, format, "总体样本"));
  else parts.push(`<dl class="cc-metrics">${top.map(({ name, details }) => `<div><dt>${name}</dt><dd>${cellText(details[0]!, format, name)}</dd></div>`).join("")}</dl>`);
  if (report.period) {
    const from = new Date(report.period.start).toISOString().slice(0, 19).replace("T", " ");
    const to = new Date(report.period.end).toISOString().slice(0, 19).replace("T", " ");
    const elapsed = Math.round((report.period.end - report.period.start) / 1000);
    const note = `采集时间（UTC）${from} 至 ${from.slice(0, 10) === to.slice(0, 10) ? to.slice(11) : to}，历时 ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒。`;
    parts.push(mdMode ? note : `<p class="cc-note">${html(note)}</p>`);
  }
  const routesByTarget = Map.groupBy(report.routes, (r) => r.target), casesByTarget = Map.groupBy(cases, (c) => c.target);
  for (const [target, routes] of routesByTarget) {
    if (routesByTarget.size > 1) parts.push(mdMode ? `### ${md(target)}` : `<h3>${html(target)}</h3>`);
    const scoped = casesByTarget.get(target) ?? [];
    if (!scoped.some((c) => !c.skipped)) {
      const text = "本目标没有已执行用例。检查已启用的协议、模型与探针范围后复测。";
      parts.push(mdMode ? text : `<p>${text}</p>`);
    }
    const byProtocol = Map.groupBy(scoped, (c) => c.protocol);
    const panels = [...protocolFigures(routes, byProtocol, format), caseMatrix(routes, byProtocol, format)];
    parts.push(mdMode ? panels.join("\n\n") : `<div class="cc-grid">${panels.join("")}</div>`);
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
  if (rows.some((r) => r.values.some(Boolean))) parts.push(figure("发现的依据与影响等级", SEVERITY, rows, [...SEVERITY.map(([label]) => label), "证据条数"],
    "按具有等级和来源的证据条目计数，一个用例可以有多条。点击按等级和依据回看有关条目及其对应轮次。", format, "条证据"));
  if (!mdMode) parts.push("</section>");
  return parts.join(mdMode ? "\n\n" : "");
}

export const customerChartCss = `
.customer-report .customer-analytics{margin:1.5rem 0 2rem;--cc-border:var(--line,#cad4d2)}
.customer-analytics .cc-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-block:1px solid var(--cc-border);margin:.8rem 0}
.customer-analytics .cc-metrics>div{display:flex;flex-direction:column;padding:.65rem 1rem .7rem 0;gap:.2rem}
.customer-analytics .cc-metrics dt{font-size:.82rem;font-weight:500}.customer-analytics .cc-metrics dd{font-size:1.55rem;line-height:1.15;font-weight:700;letter-spacing:-.035em}
.customer-analytics .cc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,450px),1fr));gap:14px;align-items:start;margin:.85rem 0}
.customer-analytics .cc-figure{margin:0;padding:14px 16px 10px;min-width:0;border:1px solid var(--cc-border);border-radius:8px;background:var(--panel,transparent)}
.customer-analytics .cc-figure h4{margin:0 0 .6rem;font-size:1rem}.customer-analytics .cc-plot{width:100%;font-variant-numeric:tabular-nums}
.customer-analytics>.cc-figure .cc-plot{max-width:650px}
.customer-analytics .cc-matrix{grid-column:1 / -1}
.customer-analytics .cc-note,.customer-analytics figcaption{font-size:.85rem;line-height:1.55;color:var(--muted,currentColor)}
.customer-analytics .cc-figure details{font-size:.85rem;margin-top:.6rem;padding-top:.5rem}.customer-analytics summary{font-weight:500}
.customer-analytics .cc-table-scroll{overflow:auto;max-width:100%}.customer-analytics table{border-collapse:collapse;width:100%;font:inherit;font-size:.82rem;font-variant-numeric:tabular-nums}
.customer-analytics th[scope=row]{font-weight:550}.customer-analytics .cc-matrix th:first-child{min-width:13em}
.customer-analytics .cc-plot a:hover rect,.customer-analytics .cc-plot a:focus rect{stroke:currentColor;stroke-width:2px}
.customer-analytics .cc-metrics a{color:inherit;text-decoration-thickness:1px;text-underline-offset:.12em}
.customer-analytics .cc-matrix figcaption{margin-top:.65rem}
.customer-analytics caption{text-align:left;font-weight:600;margin:.4rem 0}.customer-analytics th,.customer-analytics td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid var(--cc-border)}
@media(max-width:600px){.customer-analytics .cc-grid{grid-template-columns:1fr}.customer-analytics .cc-metrics{grid-template-columns:repeat(2,1fr)}.customer-analytics .cc-figure{padding:10px}.customer-analytics .cc-plot{min-width:0}.customer-analytics .cc-matrix table{min-width:480px}}
@media print{.customer-analytics .cc-grid{grid-template-columns:1fr 1fr}.customer-analytics .cc-figure{break-inside:avoid}}
`;
