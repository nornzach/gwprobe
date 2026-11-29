import { readFileSync } from "node:fs";
import type { CustomerReport } from "./customer_report.ts";
import { customerAnalytics, customerChartCss, reviewHref } from "./customer_charts.ts";
import { caseExplorerCss, caseExplorerHtml } from "./case_explorer_render.ts";
import { replayAgent } from "./insights.ts";
import { escapeHtml, escapeMarkdown } from "./util.ts";

type Route = CustomerReport["routes"][number];
type WireRow = Route["structures"][number];
type Capability = Route["capabilities"][number];
type Case = NonNullable<CustomerReport["casebook"]>[number];
type Format = "html" | "md";

const WIRE_STATE = {
  different: "样本均有差异",
  mixed: "部分符合",
  matched: "样本均符合",
  unassessed: "未取得样本",
} as const;

const CAP_STATE = {
  rejected: "请求被拒绝", difference: "观察到差异", setup: "样例需修正", uncertain: "证据不足",
  verified: "在本次样本中已验证", accepted: "仅作观察", expected: "符合本项预期", untested: "未覆盖",
};

const DOC_PATHS: Record<string, RegExp> = {
  "developers.openai.com": /^\/api(?:\/|$)/,
  "github.com": /^\/openai\/openai-openapi(?:\/|$)/,
  "platform.openai.com": /^\/docs(?:\/|$)/,
  "platform.claude.com": /^\/docs(?:\/|$)/,
  "docs.claude.com": /^\/(?:en|docs)(?:\/|$)/,
  "docs.anthropic.com": /^\/(?:en|docs)(?:\/|$)/,
  "ai.google.dev": /^\/(?:api|gemini-api)(?:\/|$)/,
  "aistudio.google.com": /^\/(?:api-reference|docs)(?:\/|$)/,
  "cloud.google.com": /^\/vertex-ai(?:\/|$)/,
};

function docsUrl(source?: string): string | undefined {
  const url = source ? URL.parse(source) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.search) return;
  if (Object.hasOwn(DOC_PATHS, url.hostname) && DOC_PATHS[url.hostname]!.test(url.pathname)) return url.href;
}

function htmlSource(source?: string): string {
  const url = docsUrl(source);
  return url ? `<p class="customer-source"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">官方文档</a></p>` : "";
}

function mdSource(source?: string): string {
  const url = docsUrl(source);
  return url ? `\n\n[官方文档](<${escapeHtml(url.replace(/\\/g, "%5C"))}>)` : "";
}

function evidenceLink(format: Format, text: string, filters: Parameters<typeof reviewHref>[0]): string {
  const href = reviewHref(filters);
  return format === "md" ? `[${escapeMarkdown(text)}](customer.html${href})` : `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
}

function wireFields(row: WireRow): [string, string][] {
  const unassessed = row.status === "unassessed";
  return [["适用条件", row.requirement], ["预期结构", row.expected], ["本次观察", row.observed], [unassessed ? "潜在影响" : "影响", row.impact], [unassessed ? "如何补测" : "排查与复测", row.next]];
}

function capabilityFields(row: Capability): [string, string][] {
  return [["适用条件", row.requirement], ["预期表现", row.expected], ["本次观察", row.actual], ["影响", row.impact], ["建议操作", row.next], ["判断依据", row.basis]];
}

function htmlFields(fields: [string, string][]): string {
  return `<dl>${fields.filter(([, value]) => value).map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>`;
}

function mdFields(fields: [string, string][]): string {
  return fields.filter(([, value]) => value).map(([label, value]) => `- **${label}**　${escapeMarkdown(value)}`).join("\n");
}

function htmlDetails(title: string, body: string): string {
  return `<details><summary>${escapeHtml(title)}</summary>${body}</details>`;
}

function mdDetails(title: string, body: string): string {
  return `<details>\n<summary>${escapeHtml(title)}</summary>\n\n${body}\n\n</details>`;
}

function mdCode(value: string): string {
  const text = value.replace(/[\r\n\t]/g, " ").trim();
  if (!text) return "—";
  let width = 1;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = "`".repeat(width);
  return `${fence} ${text} ${fence}`;
}

function wireRecord(route: Route, index: number, format: Format): string {
  const row = route.structures[index]!;
  const { target, protocol } = route;
  const scope = { target, protocol, rule: index };
  const samples = row.samples ?? [];
  const matches = samples.reduce((n, sample) => n + Number(sample.ok), 0);
  const links = [];
  if (samples.length) links.push(evidenceLink(format, `全部 ${samples.length} 次往返`, scope));
  if (samples.length > matches) links.push(evidenceLink(format, `有差异 ${samples.length - matches} 次`, { ...scope, wire: "fail" }));
  if (matches) links.push(evidenceLink(format, `符合 ${matches} 次`, { ...scope, wire: "match" }));
  const examples = [samples.find((s) => !s.ok), samples.find((s) => s.ok)].flatMap((s) => {
    if (!s) return [];
    const round = s.twin ? "对照请求" : `第 ${s.turn} 轮`;
    const link = evidenceLink(format, `${s.probeId} · ${round}`, { ...scope, wire: s.ok ? "match" : "fail", probe: s.probeId, turn: s.turn, twin: s.twin ? 1 : 0 });
    const detail = s.detail ? (format === "md" ? escapeMarkdown(s.detail) : escapeHtml(s.detail)) : (s.ok ? "符合预期结构" : "观察到结构差异");
    return [`${link} · ${detail}`];
  });
  if (format === "md") return [
    `##### ${escapeMarkdown(row.area)} · ${mdCode(row.path)}`, mdFields(wireFields(row)), links.join(" · "),
    examples.map((s) => `- ${s}`).join("\n"), mdSource(row.source).trim(),
  ].filter(Boolean).join("\n\n");
  const id = `case-rule-${encodeURIComponent(JSON.stringify([target, protocol, index]))}`;
  return `<details class="customer-comparison" id="${escapeHtml(id)}"><summary>${escapeHtml(row.area)} · <code>${escapeHtml(row.path)}</code></summary>
    ${htmlFields(wireFields(row))}${links.length ? `<p>${links.join(" · ")}</p>` : ""}
    ${examples.length ? `<ul>${examples.map((s) => `<li>${s}</li>`).join("")}</ul>` : ""}${htmlSource(row.source)}</details>`;
}

function wireChecklist(route: Route, format: Format): string {
  if (!route.structures.length) return "";
  const groupId = (status: string) => `case-rules-${escapeHtml(encodeURIComponent(JSON.stringify([route.target, route.protocol, status])))}`;
  const groups = Map.groupBy(route.structures.map((rule, index) => ({ rule, index })), ({ rule }) => rule.status);
  const out = [format === "md" ? "#### 原生协议结构" : `<h4 id="${groupId("all")}" tabindex="-1">原生协议结构</h4>`];
  for (const [status, label] of Object.entries(WIRE_STATE)) {
    const group = groups.get(status as WireRow["status"]);
    if (!group?.length) continue;
    const title = `${label}（${group.length} 项规则）`;
    const records = group.map(({ index }) => wireRecord(route, index, format)).join(format === "md" ? "\n\n" : "");
    out.push(format === "md" ? mdDetails(title, records) : `<details class="customer-rule-group" id="${groupId(status)}" tabindex="-1"${status === "different" ? " open" : ""}><summary>${title}</summary>${records}</details>`);
  }
  return out.join(format === "md" ? "\n\n" : "");
}

function capabilityList(route: Route, cases: Case[], format: Format): string {
  if (!route.capabilities.length) return "";
  const counts = new Map<number, number>();
  for (const c of cases) for (const i of c.capabilities ?? []) counts.set(i, (counts.get(i) ?? 0) + 1);
  const records = route.capabilities.map((row, index) => {
    const count = counts.get(index);
    const link = count ? evidenceLink(format, `查看全部 ${count} 个相关用例`, { target: route.target, protocol: route.protocol, capability: index }) : "";
    const title = `${row.feature} · ${CAP_STATE[row.state]}`;
    if (format === "md") return mdDetails(title, [mdFields(capabilityFields(row)), link, mdSource(row.source).trim()].filter(Boolean).join("\n\n"));
    return `<details class="customer-comparison"><summary>${escapeHtml(title)}</summary>${htmlFields(capabilityFields(row))}${link ? `<p>${link}</p>` : ""}${htmlSource(row.source)}</details>`;
  });
  const heading = format === "md" ? "#### 能力表现与建议" : "<h4>能力表现与建议</h4>";
  const more = records.length > 2 ? (format === "md" ? mdDetails : htmlDetails)(`其余 ${records.length - 2} 项能力记录`, records.slice(2).join("\n\n")) : "";
  return [heading, ...records.slice(0, 2), more].filter(Boolean).join(format === "md" ? "\n\n" : "");
}

function routeSections(report: CustomerReport, format: Format): string {
  const routeKey = ({ target, protocol }: Pick<Route, "target" | "protocol">) => JSON.stringify([target, protocol]);
  const casesByRoute = Map.groupBy(report.casebook ?? [], routeKey);
  return report.routes.map((route) => {
    const cases = casesByRoute.get(routeKey(route)) ?? [];
    const scope = { target: route.target, protocol: route.protocol };
    const name = `${route.name} · ${route.target}`;
    const links = cases.length ? [evidenceLink(format, `查看此协议的 ${cases.length} 个用例`, scope)] : [];
    const generated = cases.reduce((n, c) => n + Number(c.generated === true), 0);
    if (generated) links.push(evidenceLink(format, `${generated} 个用例取得生成结果`, { ...scope, generated: 1 }));
    const statuses = Object.entries(route.metrics?.http ?? {}).filter(([, count]) => count > 0);
    for (const [code, count] of statuses) links.push(evidenceLink(format, `${code === "0" ? "未收到响应" : `HTTP ${code}`} ×${count}`, { ...scope, http: code }));
    const accessFailed = route.access === "接入失败";
    const evidence = !statuses.length ? route.evidence : "";
    const action = accessFailed && statuses.length === 1 && statuses[0]![0] === "404" ? `这一路由记录的响应全部为 HTTP 404。先核对基础地址、原生 API 路径和模型部署名。用该路由发送最小文本请求，取得生成响应后再测工具和流式功能。`
      : !route.metrics?.executed ? `启用此协议并为该端点选择模型，先发送一次普通文本请求，保存响应后复测本页场景。` : "";
    const details = [wireChecklist(route, format), capabilityList(route, cases, format)];
    if (format === "md") return [
      `### ${escapeMarkdown(name)}`, `**${escapeMarkdown(route.access)}**${evidence ? ` · ${escapeMarkdown(evidence)}` : ""}`, action,
      ...(route.model ? [`- **模型**　${escapeMarkdown(route.model)}`] : []), `- **原生 API 路径**　${mdCode(route.endpoint)}`,
      `- **实测请求地址**　${route.addresses.map(mdCode).join("、") || "没有可用的请求地址记录。"}`,
      links.join(" · "), mdSource(route.source).trim(), ...details,
    ].filter(Boolean).join("\n\n");
    return `<article class="customer-route"><h3>${escapeHtml(name)}</h3>
      <p class="customer-access" data-access="${accessFailed ? "failed" : route.access === "已收到生成响应" ? "ok" : "unknown"}"><strong>${escapeHtml(route.access)}</strong>${evidence ? ` · ${escapeHtml(evidence)}` : ""}</p>
      ${action ? `<p>${action}</p>` : ""}<dl>${route.model ? `<div><dt>模型</dt><dd>${escapeHtml(route.model)}</dd></div>` : ""}
      <div><dt>原生 API 路径</dt><dd><code>${escapeHtml(route.endpoint)}</code></dd></div>
      <div><dt>实测请求地址</dt><dd>${route.addresses.length ? route.addresses.map((a) => `<code>${escapeHtml(a)}</code>`).join("<br>") : "没有可用的请求地址记录。"}</dd></div></dl>
      ${links.length ? `<p>${links.join(" · ")}</p>` : ""}${htmlSource(route.source)}${details.join("")}</article>`;
  }).join(format === "md" ? "\n\n" : "");
}

function summaryLinks(cases: Case[], format: Format): string {
  if (!cases.length) return "";
  const categories = new Set(cases.map((c) => c.verdict));
  const links = [evidenceLink(format, "查看全部用例", {})];
  for (const [verdict, text] of [["difference", "查看确认有差异的用例"], ["access", "查看接入问题"], ["setup", "查看需修正的样例"]] as const) {
    if (categories.has(verdict)) links.push(evidenceLink(format, text, { verdict }));
  }
  return links.join(" · ");
}

function agentLink(agent: CustomerReport["agents"][number], cases: Case[], format: Format): string {
  const runs = cases.filter((c) => !c.skipped && c.target === agent.target && replayAgent(c.id, c.protocol) === agent.name);
  if (!runs.length) return "";
  return evidenceLink(format, `查看 ${runs.length} 个回放用例`, { target: agent.target, protocol: runs[0]!.protocol, executed: 1, probe: [...new Set(runs.map((c) => c.id))] });
}

const REPLAY_SCOPE = "通过探针回放请求与响应。真实客户端的命令执行、文件读写和工具权限需另行验证。";
const SEVERITY_SCOPE = "等级描述问题可能造成的影响。请求记录与对照实验用于定位原因。";

export const customerCss = `
.customer-report{min-width:0;overflow-wrap:anywhere;line-height:1.65}
.customer-report h2,.customer-report h3,.customer-report h4,.customer-report h5{line-height:1.35;margin:0 0 .5em}
.customer-report h5{font-size:1em}.customer-checklist{padding-left:1.25em}.customer-checklist li+li{margin-top:.45em}
.customer-report p,.customer-report dl,.customer-report ul{margin:.45em 0}
.customer-report>section,.customer-report>details{margin-block:1rem}
.customer-route,.customer-agent{border:1px solid var(--line,#a0a0a0);border-radius:.5rem;background:var(--panel,transparent);padding:clamp(.7rem,2vw,1.2rem);margin:.7rem 0}
.customer-report .customer-access{border-inline-start:3px solid var(--accent,currentColor);padding-inline-start:.7rem;margin-block:.7rem}
.customer-report .customer-access[data-access=failed]{border-color:#c03329;color:#a62720}.customer-report .customer-access[data-access=ok]{border-color:#337558}
.customer-report h4{margin-block:1rem .4rem}
.customer-comparison{border-block-start:1px solid var(--line,#a0a0a0);padding-block:.6rem}
.customer-report dl>div{display:grid;grid-template-columns:minmax(0,6rem) minmax(0,1fr);gap:.55rem;padding:.12em 0}
.customer-report dt{font-weight:600}
.customer-report dd{margin:0;min-width:0}
.customer-report code{white-space:normal;overflow-wrap:anywhere}
.customer-report details{border-block-start:1px solid var(--line,#a0a0a0);padding-block:.45rem}
.customer-rule-group>.customer-comparison{margin-inline-start:1rem}.customer-report [id^="case-rule"]{scroll-margin-block-start:4.5rem}
.customer-report summary{cursor:pointer;font-weight:600}
.customer-report details[open]>summary{margin-bottom:.4rem}
.customer-report a{color:var(--accent,LinkText);text-underline-offset:.15em}
.customer-report :is(a,summary):focus-visible{outline:2px solid var(--accent,LinkText);outline-offset:3px}
@media(max-width:440px){.customer-report dl>div{display:block}.customer-report dd{margin-bottom:.4em}}
${customerChartCss}
${caseExplorerCss}
`;

// 只接收适合分享的结论数据，不接触请求体、响应体或内部日志。
export function customerHtml(report: CustomerReport, interactive = false): string {
  const cases = report.casebook ?? [];
  return `<div class="customer-report">
  <section><h2>总体结论</h2>${report.summary.length ? `<p><strong>${escapeHtml(report.summary[0])}</strong></p>` : ""}${report.summary.length > 1 ? `<ul class="customer-checklist">${report.summary.slice(1).map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : ""}${cases.length ? `<p>${summaryLinks(cases, "html")}</p>` : ""}</section>
  ${customerAnalytics(report, "html")}
  ${caseExplorerHtml(cases, interactive)}
  ${report.routes.length ? `<section><h2>协议接入与兼容性</h2>${routeSections(report, "html")}</section>` : ""}
  ${report.agents.length ? `<section><h2>Agent 请求回放</h2><p>${REPLAY_SCOPE}</p>${report.agents.map((agent) => `<article class="customer-agent"><h3>${escapeHtml(agent.name)} · ${escapeHtml(agent.target)}</h3><p><strong>${escapeHtml(agent.result)}</strong></p><p>${escapeHtml(agent.explanation)}</p>${agent.next ? `<p><strong>建议操作</strong>　${escapeHtml(agent.next)}</p>` : ""}${agentLink(agent, cases, "html")}</article>`).join("")}</section>` : ""}
  ${report.limitations.length ? `<section><h2>本次验证范围</h2><ul>${report.limitations.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul></section>` : ""}
  ${report.severity.length ? htmlDetails("影响等级说明", `<p>${SEVERITY_SCOPE}</p><dl>${report.severity.map((item) => `<div><dt>${escapeHtml(item.code)}</dt><dd>${escapeHtml(item.meaning)}</dd></div>`).join("")}</dl>`) : ""}
</div>`;
}

let explorerScript: string | undefined;
export function customerScript(): string {
  return explorerScript ??= `<script>${readFileSync(new URL("./ui/case_explorer.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script")}</script>`;
}

export function customerPage(report: CustomerReport): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>网关兼容性评估</title><style>
    :root{color-scheme:light dark;--line:#c9d1ce;--accent:#165867}body{max-width:980px;margin:auto;padding:clamp(16px,4vw,44px);font:16px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif}h1{margin:0}code{font:0.9em ui-monospace,monospace}
    @media(prefers-color-scheme:dark){:root{--line:#49544f;--accent:#81cdd9}}${customerCss}</style></head><body><main><h1>网关兼容性评估</h1>${customerHtml(report)}</main>${customerScript()}</body></html>`;
}

export function customerMarkdown(report: CustomerReport): string {
  const cases = report.casebook ?? [];
  const out = ["# 网关兼容性报告", "将本文件与同目录的 `customer.html` 一起保存。数值和用例链接会在该网页中打开对应的离线证据。", "## 总体结论", ...report.summary.map(escapeMarkdown), summaryLinks(cases, "md"), customerAnalytics(report, "md")];
  if (report.routes.length) out.push("## 协议接入与兼容性", routeSections(report, "md"));
  if (report.agents.length) {
    out.push("## Agent 请求回放", REPLAY_SCOPE);
    for (const agent of report.agents) {
      out.push(`### ${escapeMarkdown(agent.name)} · ${escapeMarkdown(agent.target)}`, `**${escapeMarkdown(agent.result)}**`, escapeMarkdown(agent.explanation));
      if (agent.next) out.push(`**建议操作**　${escapeMarkdown(agent.next)}`);
      const link = agentLink(agent, cases, "md");
      if (link) out.push(link);
    }
  }
  if (report.limitations.length) out.push("## 本次验证范围", report.limitations.map((line) => `- ${escapeMarkdown(line)}`).join("\n"));
  if (report.severity.length) out.push(mdDetails("影响等级说明", `${SEVERITY_SCOPE}\n\n${report.severity.map((item) => `- **${escapeMarkdown(item.code)}**　${escapeMarkdown(item.meaning)}`).join("\n")}`));
  return out.join("\n\n") + "\n";
}
