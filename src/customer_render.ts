import { readFileSync } from "node:fs";
import type { CustomerReport } from "./customer_report.ts";
import { COMPARISON_CASES } from "./customer_report.ts";
import { customerAnalytics, customerChartCss, reviewHref } from "./customer_charts.ts";
import { caseExplorerCss, caseExplorerHtml } from "./case_explorer_render.ts";
import { formatMTokens, formatUsd } from "./cost.ts";
import { GRADE_LABEL, replayAgent } from "./insights.ts";
import type { Protocol } from "./types.ts";
import { escapeHtml, escapeMarkdown } from "./util.ts";

const PROTO_NAME: Record<Protocol, string> = {
  openai_chat: "OpenAI Chat Completions",
  openai_responses: "OpenAI Responses",
  anthropic_messages: "Anthropic Messages",
  gemini_generate: "Gemini GenerateContent",
};

function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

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
  const items = route.capabilities.map((row, index) => {
    const count = counts.get(index);
    const link = count ? evidenceLink(format, `查看全部 ${count} 个相关用例`, { target: route.target, protocol: route.protocol, capability: index }) : "";
    const title = `${row.feature} · ${CAP_STATE[row.state]}`;
    const rendered = format === "md"
      ? mdDetails(title, [mdFields(capabilityFields(row)), link, mdSource(row.source).trim()].filter(Boolean).join("\n\n"))
      : `<details class="customer-comparison"><summary>${escapeHtml(title)}</summary>${htmlFields(capabilityFields(row))}${link ? `<p>${link}</p>` : ""}${htmlSource(row.source)}</details>`;
    return { row, rendered };
  });
  const highlighted = items.filter(({ row }, idx) => row.state === "difference" || row.state === "setup" || idx < 2).map((x) => x.rendered);
  const folded = items.filter(({ row }, idx) => !(row.state === "difference" || row.state === "setup" || idx < 2)).map((x) => x.rendered);
  const heading = format === "md" ? "#### 能力表现与建议" : "<h4>能力表现与建议</h4>";
  const more = folded.length ? (format === "md" ? mdDetails : htmlDetails)(`其余 ${folded.length} 项能力记录`, folded.join("\n\n")) : "";
  return [heading, ...highlighted, more].filter(Boolean).join(format === "md" ? "\n\n" : "");
}

function routeSections(report: CustomerReport, format: Format): string {
  const routeKey = ({ target, protocol }: Pick<Route, "target" | "protocol">) => JSON.stringify([target, protocol]);
  const casesByRoute = Map.groupBy(report.casebook ?? [], routeKey);
  const executedRoutes = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const untestedRoutes = executedRoutes.length ? report.routes.filter((r) => !(r.metrics?.executed ?? 0)) : [];
  const mainRoutes = executedRoutes.length ? executedRoutes : report.routes;
  const rendered = mainRoutes.map((route) => {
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
      ...(route.model ? [`- **模型**：${escapeMarkdown(route.model)}`] : []), `- **原生 API 路径**：${mdCode(route.endpoint)}`,
      `- **实测请求地址**：${route.addresses.map(mdCode).join("、") || "没有可用的请求地址记录。"}`,
      links.join(" · "), mdSource(route.source).trim(), ...details,
    ].filter(Boolean).join("\n\n");
    return `<article class="customer-route"><h3>${escapeHtml(name)}</h3>
      <p class="customer-access" data-access="${accessFailed ? "failed" : route.access === "已收到生成响应" ? "ok" : "unknown"}"><strong>${escapeHtml(route.access)}</strong>${evidence ? ` · ${escapeHtml(evidence)}` : ""}</p>
      ${action ? `<p>${action}</p>` : ""}<dl>${route.model ? `<div><dt>模型</dt><dd>${escapeHtml(route.model)}</dd></div>` : ""}
      <div><dt>原生 API 路径</dt><dd><code>${escapeHtml(route.endpoint)}</code></dd></div>
      <div><dt>实测请求地址</dt><dd>${route.addresses.length ? route.addresses.map((a) => `<code>${escapeHtml(a)}</code>`).join("<br>") : "没有可用的请求地址记录。"}</dd></div></dl>
      ${links.length ? `<p>${links.join(" · ")}</p>` : ""}${htmlSource(route.source)}${details.join("")}</article>`;
  });
  if (untestedRoutes.length) {
    if (format === "md") {
      rendered.push(`### 未测协议\n\n${untestedRoutes.map((r) => `- ${escapeMarkdown(r.name)} · ${escapeMarkdown(r.target)}（未执行）`).join("\n")}`);
    } else {
      rendered.push(`<details class="customer-untested"><summary>未测协议（${untestedRoutes.length} 项 · 未执行）</summary><ul>${untestedRoutes.map((r) => `<li>${escapeHtml(r.name)} · ${escapeHtml(r.target)}（未执行）</li>`).join("")}</ul></details>`);
    }
  }
  return rendered.join(format === "md" ? "\n\n" : "");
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
  const runs = cases.filter((c) => !c.skipped && c.target === agent.target && (agent.probes?.includes(c.id) || replayAgent(c.id, c.protocol, true) === agent.name));
  if (!runs.length) return "";
  const protos = new Set(runs.map((c) => c.protocol));
  const filters: Parameters<typeof reviewHref>[0] = {
    target: agent.target,
    executed: 1,
    probe: [...new Set(runs.map((c) => c.id))],
  };
  if (protos.size === 1) filters.protocol = runs[0]!.protocol;
  return evidenceLink(format, `查看 ${runs.length} 个关联用例`, filters);
}

const LAYER_LABEL = {
  core: "核心协议",
  edge: "边缘/校验",
  platform: "1P 平台",
  auto: "自动探测",
} as const;

type ClusterItem = NonNullable<CustomerReport["clusters"]>[number];

function clusterTableRows(items: ClusterItem[], format: Format): string {
  if (format === "md") {
    return items.map((c) => {
      const link = evidenceLink("md", `${c.probes.length} 个探针`, { target: c.target, protocol: c.protocol, verdict: "difference", probe: c.probes });
      return `| ${c.severity} | ${LAYER_LABEL[c.layer ?? "core"]} | ${escapeMarkdown(c.target)} | ${escapeMarkdown(PROTO_NAME[c.protocol] ?? c.protocol)} | ${escapeMarkdown(c.feature)}（${escapeMarkdown(c.label)}） | ${escapeMarkdown(c.tier)} | ${c.count} | ${link} |`;
    }).join("\n");
  }
  return items.map((c) => {
    const link = evidenceLink("html", `查看 ${c.probes.length} 个报错用例 →`, { target: c.target, protocol: c.protocol, verdict: "difference", probe: c.probes });
    const tierCls = (c.layer ?? "core") === "core" && (c.severity === "S1" || c.severity === "S2") ? "cr-row-p0" : "";
    return `<tr class="${tierCls}"><td><span class="sev ${escapeHtml(c.severity)}">${escapeHtml(c.severity)}</span></td><td><span class="cr-chip">${escapeHtml(LAYER_LABEL[c.layer ?? "core"])}</span></td><td>${escapeHtml(c.target)} · ${escapeHtml(PROTO_NAME[c.protocol] ?? c.protocol)}</td><td><strong>${escapeHtml(c.feature)}</strong> <span class="cr-muted">（${escapeHtml(c.label)}）</span></td><td>${escapeHtml(c.tier)}</td><td>${c.count}</td><td>${link}</td></tr>`;
  }).join("");
}

function clusterTable(items: ClusterItem[], format: Format): string {
  return `<div class="cc-table-scroll" tabindex="0" role="region" aria-label="根因聚合表"><table class="plain cr-issue-table"><thead><tr><th scope="col">等级</th><th scope="col">分层</th><th scope="col">目标与协议</th><th scope="col">问题与类别</th><th scope="col">依据</th><th scope="col">条数</th><th scope="col">定位用例</th></tr></thead><tbody>${clusterTableRows(items, format)}</tbody></table></div>`;
}

function clusterSection(report: CustomerReport, format: Format): string {
  const clusters = report.clusters ?? [];
  const failedRoutes = report.routes.filter((r) => r.access === "接入失败");
  if (!clusters.length && !failedRoutes.length) return "";
  if (format === "md") {
    if (!clusters.length) return "";
    return ["## 已证实差异的根因聚合", "| 等级 | 分层 | 目标 | 协议 | 能力与类别 | 依据 | 条数 | 相关用例 |", "| --- | --- | --- | --- | --- | --- | --- | --- |", clusterTableRows(clusters, "md")].join("\n");
  }

  const p0 = clusters.filter((c) => (c.layer ?? "core") === "core" && (c.severity === "S1" || c.severity === "S2"));
  const p1 = clusters.filter((c) => (c.layer ?? "core") === "core" && c.severity !== "S1" && c.severity !== "S2");
  const p2 = clusters.filter((c) => (c.layer ?? "core") !== "core");

  const blocks: string[] = [];
  if (failedRoutes.length) {
    blocks.push(`<div class="cr-tier cr-tier-p0"><div class="cr-tier-head"><strong>接入受阻（${failedRoutes.length} 条路由未返回成功响应）</strong></div><ul class="cr-access-fails">${failedRoutes.map((r) => `<li><strong>${escapeHtml(r.target)} · ${escapeHtml(r.name)}</strong>：${escapeHtml(r.evidence)} ${evidenceLink("html", "查看失败用例 →", { target: r.target, protocol: r.protocol, verdict: "access" })}</li>`).join("")}</ul></div>`);
  }
  if (p0.length) {
    blocks.push(`<div class="cr-tier cr-tier-p0"><div class="cr-tier-head"><span class="cr-prio p0">P0 高优</span><strong>核心高优问题（S1 / S2 · ${p0.length} 组）</strong><span class="cr-muted">直接影响工具调用、流式或结构化输出等日常核心能力</span></div>${clusterTable(p0, "html")}</div>`);
  }
  if (p1.length) {
    const inner = clusterTable(p1, "html");
    if (p0.length || failedRoutes.length) {
      blocks.push(`<details class="cr-tier cr-tier-p1"><summary><span class="cr-prio p1">P1 次要</span> 核心次要差异（S3 / S4 · ${p1.length} 组，多为字段/结构细节差异）</summary>${inner}</details>`);
    } else {
      blocks.push(`<div class="cr-tier cr-tier-p1"><div class="cr-tier-head"><span class="cr-prio p1">P1 次要</span><strong>核心次要差异（S3 / S4 · ${p1.length} 组）</strong></div>${inner}</div>`);
    }
  }
  if (!p0.length && !p1.length && !failedRoutes.length) {
    blocks.push(`<p class="cr-callout-ok">核心协议未发现已证实的兼容性差异。</p>`);
  }
  if (p2.length) {
    blocks.push(`<details class="cr-tier cr-tier-p2"><summary><span class="cr-prio p2">P2 观察</span> 边缘特性、1P 平台与自动探测观察（${p2.length} 组 · 不影响核心可用性）</summary>${clusterTable(p2, "html")}</details>`);
  }

  return `<section id="section-issues" class="cr-issues"><h2>已证实差异的根因聚合</h2><p class="cr-muted">优先处理接入受阻与核心 S1/S2；边缘观察默认折叠。</p>${blocks.join("")}</section>`;
}

function scorecardHtml(report: CustomerReport): string {
  if (!report.routes.length) return "";
  const cases = report.casebook ?? [];
  const hasLayered = cases.some((c) => c.layer === "edge" || c.layer === "platform" || c.layer === "auto");
  const multiTarget = new Set(report.routes.map((r) => r.target)).size > 1;
  const casesByRoute = Map.groupBy(cases, (c) => `${c.target}\0${c.protocol}`);
  const executed = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const untested = report.routes.filter((r) => !(r.metrics?.executed ?? 0));
  const cards = executed.map((route) => {
    const m = route.metrics;
    const routeCases = casesByRoute.get(`${route.target}\0${route.protocol}`) ?? [];
    const coreCases = hasLayered ? routeCases.filter((c) => (c.layer ?? "core") === "core") : routeCases;
    const execCore = coreCases.filter((c) => !c.skipped);
    const verifiableFallback = execCore.filter((c) => c.verdict !== "observation" && c.verdict !== "setup").length;
    const coreVerifiable = m?.coreVerifiable ?? verifiableFallback;
    const posPass = m?.corePassed ?? execCore.filter((c) => c.verdict === "pass").length;
    const coreExpected = m?.coreExpected ?? execCore.filter((c) => c.verdict === "expected").length;
    const diffs = m?.coreDifferences ?? execCore.filter((c) => c.verdict === "difference").length;
    const coreRejected = m?.coreRejected ?? execCore.filter((c) => c.verdict === "access").length;
    const edgeDiffs = m?.edgeDifferences ?? routeCases.filter((c) => !c.skipped && c.layer === "edge" && c.verdict === "difference").length;
    const posScored = m?.corePositiveScored ?? (posPass + diffs);
    const hasGen = coreCases.some((c) => c.generated) || routeCases.some((c) => c.generated);
    const posRate = posScored > 0 && hasGen ? `${(((m?.corePositiveRate !== undefined ? m.corePositiveRate : posPass / posScored)) * 100).toFixed(1)}%` : "—";
    const covRate = coreVerifiable > 0 && hasGen ? `${(((m?.coreCoverageRate !== undefined ? m.coreCoverageRate : (posPass + coreExpected) / coreVerifiable)) * 100).toFixed(1)}%` : "—";
    const s12 = m ? m.coreS1 + m.coreS2 : execCore.filter((c) => c.verdict === "difference" && (c.severity.includes("S1") || c.severity.includes("S2"))).length;
    const lat = m?.latencySamples ? formatDuration(m.p50) : "—";
    const grade = m?.grade ?? (route.access === "接入失败" ? "failed" : route.access === "已收到生成响应" ? (diffs ? "degraded" : "compatible") : "unverified");
    const badge = GRADE_LABEL[grade];
    const state = grade === "compatible" ? "ok" : grade === "failed" ? "failed" : grade === "limited" ? "warn" : grade === "degraded" ? "info" : "unknown";
    const gateIssues = [...(m?.gateFailed ?? []), ...(m?.gateRejected ?? [])];
    const routeCost = route.cost?.priced && route.cost.usd
      ? ` · 实测费用 ${formatUsd(route.cost.usd.total_usd)}（${formatMTokens(route.cost.tokens.prompt + route.cost.tokens.completions + route.cost.tokens.cache_read + route.cost.tokens.cache_write)}）`
      : "";
    const barOk = coreVerifiable > 0 ? Math.round(((posPass + coreExpected) / coreVerifiable) * 100) : 0;
    const barBad = coreVerifiable > 0 ? Math.round(((diffs + coreRejected) / coreVerifiable) * 100) : 0;
    const href = reviewHref(hasLayered ? { target: route.target, protocol: route.protocol, layer: "core" } : { target: route.target, protocol: route.protocol });
    return `<a class="sc-card" data-access="${state}" href="${escapeHtml(href)}">
      <div class="sc-head"><strong>${escapeHtml(route.name)}</strong><span class="sc-badge" data-access="${state}">${escapeHtml(badge)}</span></div>
      ${multiTarget ? `<div class="sc-target">${escapeHtml(route.target)}</div>` : ""}
      <div class="sc-primary"><span class="sc-rate">${escapeHtml(posRate)}</span><span class="sc-rate-label">正向通过${posScored > 0 && hasGen ? `（${posPass}/${posScored}）` : ""}</span></div>
      <div class="sc-bar" aria-hidden="true"><i class="ok" style="width:${barOk}%"></i><i class="bad" style="width:${Math.max(0, Math.min(100 - barOk, barBad))}%"></i></div>
      <div class="sc-stats">
        <span>完成度 <b>${escapeHtml(covRate)}</b>（核心可验 ${coreVerifiable} 项${coreExpected ? ` · 反向符合 ${coreExpected}` : ""}${coreRejected ? ` · 被拒 ${coreRejected}` : ""}）</span>
        <span>${diffs ? `核心 ${diffs} 项差异${s12 ? `（含 ${s12} 项 S1/S2）` : ""}` : "核心 0 项差异"}${edgeDiffs ? ` · 边缘差异 ${edgeDiffs}` : ""} · P50 ${escapeHtml(lat)}${escapeHtml(routeCost)}</span>
        ${gateIssues.length ? `<div class="sc-gate">必过门禁未过：${escapeHtml(gateIssues.join("、"))}</div>` : ""}
      </div>
    </a>`;
  }).join("");
  const untestedLine = untested.length
    ? `<p class="customer-untested">未测协议：${untested.map((r) => `${escapeHtml(multiTarget ? `${r.target} · ${r.name}` : r.name)}（未执行）`).join("、")}</p>`
    : "";
  return `<section class="customer-scorecard"><h2>协议总览</h2>${cards ? `<div class="sc-grid">${cards}</div>` : ""}${untestedLine}</section>`;
}

function agentSection(report: CustomerReport, cases: Case[], format: Format): string {
  if (!report.agents.length) return "";
  const active = report.agents.filter((a) => a.result !== "尚缺客户端回放证据");
  if (format === "md") {
    if (!active.length) return ["## Agent 请求回放", "本次运行未包含编码 Agent 专属请求回放探针（可在运行页选择对应 Agent 回放预设验证）。"].join("\n\n");
    const out = ["## Agent 请求回放", REPLAY_SCOPE];
    for (const agent of active) {
      out.push(`### ${escapeMarkdown(agent.name)} · ${escapeMarkdown(agent.target)}`, `**${escapeMarkdown(agent.result)}**`, escapeMarkdown(agent.explanation));
      if (agent.next) out.push(`**建议操作**：${escapeMarkdown(agent.next)}`);
      const link = agentLink(agent, cases, "md");
      if (link) out.push(link);
    }
    return out.join("\n\n");
  }
  if (!active.length) return `<section><h2>Agent 请求回放</h2><p class="customer-untested">本次运行未包含编码 Agent 专属请求回放探针（可在运行页选择对应 Agent 回放预设验证）。</p></section>`;
  return `<section><h2>Agent 请求回放</h2><p>${REPLAY_SCOPE}</p>${active.map((agent) => `<article class="customer-agent"><h3>${escapeHtml(agent.name)} · ${escapeHtml(agent.target)}</h3><p><strong>${escapeHtml(agent.result)}</strong></p><p>${escapeHtml(agent.explanation)}</p>${agent.next ? `<p><strong>建议操作：</strong>${escapeHtml(agent.next)}</p>` : ""}${agentLink(agent, cases, "html")}</article>`).join("")}</section>`;
}

const REPLAY_SCOPE = "通过探针回放请求与响应。真实客户端的命令执行、文件读写和工具权限需另行验证。";
const SEVERITY_SCOPE = "等级描述问题可能造成的影响。请求记录与对照实验用于定位原因。";

export const customerCss = `
.customer-report{min-width:0;overflow-wrap:anywhere;line-height:1.7;font-size:var(--fs-base,14px);color:var(--ink,#15181d)}
.customer-report [hidden]{display:none!important}
.customer-report h2,.customer-report h3,.customer-report h4,.customer-report h5{line-height:1.35;margin:0 0 8px;font-weight:600}
.customer-report h2{font-size:var(--fs-lg,20px);letter-spacing:-0.01em}
.customer-report h3{font-size:var(--fs-md,16px)}
.customer-report h4{font-size:var(--fs-base,14px)}
.customer-report h5{font-size:var(--fs-base,14px)}
.customer-checklist{padding-left:20px;margin:8px 0}
.customer-checklist li+li{margin-top:6px}
.customer-report p,.customer-report dl,.customer-report ul{margin:8px 0}
.customer-report>section,.customer-report>details,.cr-pane>section,.cr-pane>details{margin-block:20px}
.cr-view-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin:0 0 16px;padding-bottom:12px;border-bottom:1px solid var(--line,#e2e6ec)}
.cr-tabs{display:inline-flex;background:var(--surface-2,#f7f8fb);border-radius:var(--r-md,8px);padding:3px;gap:2px}
.cr-tabs button{border:0;background:transparent;padding:7px 14px;cursor:pointer;font:inherit;font-size:var(--fs-base,14px);font-weight:500;color:var(--muted,#626a76);border-radius:var(--r-sm,6px);transition:background 120ms ease,color 120ms ease}
.cr-tabs button:hover{color:var(--ink,#15181d)}
.cr-tabs button[aria-selected="true"]{background:var(--surface,#fff);color:var(--accent,#2f5bea);font-weight:600;box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05))}
.cr-tech-bar{position:sticky;top:var(--sticky-top,8px);z-index:6;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin:0 0 14px;padding:10px 12px;background:color-mix(in srgb,var(--surface,#fff) 94%,transparent);backdrop-filter:blur(8px);border-radius:var(--r-lg,10px);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05))}
.cr-back-btn{border:0;background:var(--surface-2,#f7f8fb);padding:6px 12px;border-radius:var(--r-md,8px);cursor:pointer;font:inherit;font-size:var(--fs-sm,13px);font-weight:500;color:var(--ink,#15181d);transition:background 120ms ease}
.cr-back-btn:hover{background:var(--surface-3,#eceff4)}
.exec-hero{padding:16px 18px;border-radius:var(--r-lg,10px);border-inline-start:4px solid var(--accent,#2f5bea);background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05));margin-bottom:14px}
.exec-hero[data-tone=ok]{border-inline-start-color:var(--ok-solid,#16a34a);background:var(--ok-tint,#e7f6ec)}
.exec-hero[data-tone=info]{border-inline-start-color:var(--info-solid,#2563eb);background:var(--info-tint,#e8effd)}
.exec-hero[data-tone=warn]{border-inline-start-color:var(--warn-solid,#d97706);background:var(--warn-tint,#fdf1e3)}
.exec-hero[data-tone=bad]{border-inline-start-color:var(--bad-solid,#dc2626);background:var(--bad-tint,#fdecec)}
.exec-verdict{display:inline-flex;align-items:center;padding:3px 12px;border-radius:var(--r-pill,999px);font-size:var(--fs-sm,13px);font-weight:600;margin-bottom:8px;background:var(--accent-tint,#e6ebfd);color:var(--accent,#2f5bea)}
.exec-hero[data-tone=ok] .exec-verdict{background:color-mix(in srgb,var(--ok-solid,#16a34a) 12%,var(--surface,#fff));color:var(--ok-fg,#146c34)}
.exec-hero[data-tone=info] .exec-verdict{background:color-mix(in srgb,var(--info-solid,#2563eb) 14%,var(--surface,#fff));color:var(--info-fg,#1d4ed8)}
.exec-hero[data-tone=warn] .exec-verdict{background:color-mix(in srgb,var(--warn-solid,#d97706) 12%,var(--surface,#fff));color:var(--warn-fg,#92400e)}
.exec-hero[data-tone=bad] .exec-verdict{background:color-mix(in srgb,var(--bad-solid,#dc2626) 14%,var(--surface,#fff));color:var(--bad-fg,#b91c1c)}
.exec-summary{font-size:var(--fs-base,14px);font-weight:500;margin:4px 0 0;line-height:1.7}
.exec-issues{display:grid;gap:8px;margin:10px 0}
.exec-issue-card{padding:12px 14px;border-inline-start:3px solid var(--bad-solid,#dc2626);border-radius:var(--r-md,8px);background:var(--bad-tint,#fdecec)}
.exec-issue-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px}
.exec-cta{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;border-radius:var(--r-lg,10px);background:var(--surface-2,#f7f8fb);margin-top:16px}
.exec-cta-btn{border:0;background:var(--accent,#2f5bea);color:var(--accent-ink,#fff);padding:8px 16px;border-radius:var(--r-md,8px);cursor:pointer;font:inherit;font-size:var(--fs-base,14px);font-weight:600;transition:background 120ms ease}
.exec-cta-btn:hover{background:var(--accent-strong,#2447c4)}
.exec-route-foot{margin-top:8px;padding-top:8px;border-top:1px solid var(--line,#e2e6ec);font-size:var(--fs-sm,13px);display:flex;justify-content:flex-end}
.exec-route-foot a{padding-block:4px}
.cr-muted{color:var(--muted,#626a76);font-size:var(--fs-sm,13px)}
.cr-nav{display:flex;flex-wrap:wrap;gap:6px}
.cr-nav a{display:inline-flex;align-items:center;padding:5px 12px;border-radius:var(--r-pill,999px);background:var(--surface-2,#f7f8fb);font-size:var(--fs-sm,13px);text-decoration:none;color:var(--ink-2,#3d444e);transition:background 120ms ease,color 120ms ease}
.cr-nav a:hover{background:var(--accent-tint,#e6ebfd);color:var(--accent,#2f5bea)}
.cr-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:0 0 14px}
.cr-kpi{display:flex;flex-direction:column;gap:3px;padding:14px 16px;border-radius:var(--r-lg,10px);background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05));text-decoration:none;color:inherit;transition:box-shadow 120ms ease}
.cr-kpi:hover{box-shadow:var(--shadow-2,0 4px 16px rgb(16 22 32 / .08))}
.cr-kpi span{font-size:var(--fs-sm,13px);color:var(--muted,#626a76)}
.cr-kpi strong{font-size:var(--fs-2xl,28px);line-height:1.15;font-weight:600;letter-spacing:-0.02em;font-variant-numeric:tabular-nums}
.cr-kpi small{font-size:var(--fs-xs,12px);color:var(--muted,#626a76)}
.cr-kpi[data-tone=ok] strong{color:var(--ok-fg,#146c34)}
.cr-kpi[data-tone=warn] strong{color:var(--warn-fg,#92400e)}
.cr-kpi[data-tone=bad] strong{color:var(--bad-fg,#b91c1c)}
.cr-lead{padding:12px 14px;border-radius:var(--r-md,8px);border-inline-start:3px solid var(--accent,#2f5bea);background:var(--surface-2,#f7f8fb);font-weight:500}
.cr-more-summary summary{font-size:var(--fs-sm,13px);color:var(--muted,#626a76)}
.cr-tier{border-radius:var(--r-lg,10px);padding:12px 14px;margin:10px 0;background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05))}
.cr-tier-p0{border-inline-start:3px solid var(--bad-solid,#dc2626);background:var(--bad-tint,#fdecec)}
.cr-tier-p1{border-inline-start:3px solid var(--warn-solid,#d97706)}
.cr-tier-p2{border-inline-start:3px solid var(--mute-solid,#64748b)}
.cr-tier-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:8px}
.cr-prio{display:inline-flex;align-items:center;padding:2px 9px;border-radius:var(--r-pill,999px);font-size:var(--fs-xs,12px);font-weight:700}
.cr-prio.p0{background:var(--bad-tint,#fdecec);color:var(--bad-fg,#b91c1c)}
.cr-prio.p1{background:var(--warn-tint,#fdf1e3);color:var(--warn-fg,#92400e)}
.cr-prio.p2{background:var(--mute-tint,#eef1f5);color:var(--mute-fg,#475569)}
.cr-chip{display:inline-flex;padding:2px 8px;border-radius:var(--r-sm,6px);font-size:var(--fs-xs,12px);background:var(--surface-3,#eceff4);color:var(--ink-2,#3d444e)}
.cr-access-fails{margin:6px 0 0;padding-left:20px}
.cr-callout-ok{padding:10px 14px;border-radius:var(--r-md,8px);border-inline-start:3px solid var(--ok-solid,#16a34a);background:var(--ok-tint,#e7f6ec);color:var(--ok-fg,#146c34);font-weight:500}
.cr-section-fold{border-radius:var(--r-lg,10px);padding:12px 16px;background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05))}
.cr-section-fold>summary{font-size:var(--fs-md,16px);font-weight:600}
.customer-route,.customer-agent{border-radius:var(--r-lg,10px);background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05));padding:16px;margin:12px 0}
.customer-report .customer-access{border-inline-start:3px solid var(--accent,#2f5bea);padding-inline-start:12px;margin-block:12px}
.customer-report .customer-access[data-access=failed]{border-color:var(--bad-solid,#dc2626)}
.customer-report .customer-access[data-access=ok]{border-color:var(--ok-solid,#16a34a)}
.customer-scorecard .sc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:10px;margin:10px 0}
.customer-scorecard .sc-card{display:grid;gap:6px;padding:14px 16px;border-radius:var(--r-lg,10px);background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05));text-decoration:none;color:inherit;transition:box-shadow 120ms ease}
.customer-scorecard .sc-card:hover{box-shadow:var(--shadow-2,0 4px 16px rgb(16 22 32 / .08))}
.customer-scorecard .sc-card[data-access=failed]{border-inline-start:3px solid var(--bad-solid,#dc2626)}
.customer-scorecard .sc-card[data-access=warn]{border-inline-start:3px solid var(--warn-solid,#d97706)}
.customer-scorecard .sc-card[data-access=info]{border-inline-start:3px solid var(--info-solid,#2563eb)}
.customer-scorecard .sc-card[data-access=ok]{border-inline-start:3px solid var(--ok-solid,#16a34a)}
.customer-scorecard .sc-head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:600}
.customer-scorecard .sc-badge{font-size:var(--fs-xs,12px);padding:2px 9px;border-radius:var(--r-pill,999px);font-weight:600;white-space:nowrap}
.customer-scorecard .sc-badge[data-access=ok]{color:var(--ok-fg,#146c34);background:var(--ok-tint,#e7f6ec)}
.customer-scorecard .sc-badge[data-access=info]{color:var(--info-fg,#1d4ed8);background:var(--info-tint,#e8effd)}
.customer-scorecard .sc-badge[data-access=warn]{color:var(--warn-fg,#92400e);background:var(--warn-tint,#fdf1e3)}
.customer-scorecard .sc-badge[data-access=failed]{color:var(--bad-fg,#b91c1c);background:var(--bad-tint,#fdecec)}
.customer-scorecard .sc-primary{display:flex;align-items:baseline;gap:8px;margin-top:2px}
.customer-scorecard .sc-rate{font-size:var(--fs-xl,24px);font-weight:600;letter-spacing:-0.02em;font-variant-numeric:tabular-nums}
.customer-scorecard .sc-rate-label{font-size:var(--fs-sm,13px);color:var(--muted,#626a76)}
.customer-scorecard .sc-bar{display:flex;height:6px;border-radius:var(--r-pill,999px);overflow:hidden;background:var(--surface-3,#eceff4)}
.customer-scorecard .sc-bar i.ok{display:block;background:var(--ok-solid,#16a34a)}
.customer-scorecard .sc-bar i.bad{display:block;background:var(--bad-solid,#dc2626)}
.customer-scorecard .sc-target,.customer-scorecard .sc-stats,.customer-untested{font-size:var(--fs-sm,13px);color:var(--ink-2,#3d444e)}
.customer-scorecard .sc-stats{display:grid;gap:3px}
.customer-scorecard .sc-gate{color:var(--bad-fg,#b91c1c);font-weight:600}
.customer-report h4{margin-block:16px 6px}
.customer-comparison{border-block-start:1px solid var(--line,#e2e6ec);padding-block:10px}
.customer-report dl>div{display:grid;grid-template-columns:minmax(0,7rem) minmax(0,1fr);gap:10px;padding:3px 0}
.customer-report dt{font-weight:600;color:var(--ink-2,#3d444e)}
.customer-report dd{margin:0;min-width:0}
.customer-report code{white-space:normal;overflow-wrap:anywhere;font-family:var(--mono,ui-monospace,monospace);font-size:var(--fs-sm,13px);background:var(--surface-3,#eceff4);padding:1px 5px;border-radius:var(--r-xs,4px)}
.customer-report details{border-block-start:1px solid var(--line,#e2e6ec);padding-block:8px}
.customer-report details.cr-section-fold,.customer-report details.cr-tier{border:0;padding:12px 16px}
.customer-rule-group>.customer-comparison{margin-inline-start:16px}
.customer-report [id]{scroll-margin-block-start:calc(var(--top-h,56px) + 72px)}
.customer-report [id^="case-rule"]{scroll-margin-block-start:calc(var(--top-h,56px) + 72px)}
.customer-report summary{cursor:pointer;font-weight:600;font-size:var(--fs-base,14px);color:var(--ink,#15181d)}
.sev{display:inline-flex;align-items:center;justify-content:center;min-width:28px;min-height:21px;padding:2px 7px;border-radius:var(--r-sm,6px);font-size:var(--fs-xs,12px);font-weight:700;letter-spacing:0.01em}
.sev.S1{background:var(--bad-tint,#fdecec);color:var(--bad-fg,#b91c1c)}
.sev.S2{background:var(--warn-tint,#fdf1e3);color:var(--warn-fg,#92400e)}
.sev.S3{background:color-mix(in srgb,var(--s3,#ca8a04) 16%,var(--surface,#fff));color:var(--warn-fg,#92400e)}
.sev.S4{background:var(--mute-tint,#eef1f5);color:var(--mute-fg,#475569)}
.sev.INC{background:var(--violet-tint,#f1ebfd);color:var(--violet-fg,#6d28d9)}
table.cr-issue-table tr.cr-row-p0 td{background:var(--bad-tint,#fdecec)}
.customer-report details[open]>summary{margin-bottom:6px}
.customer-report a{color:var(--accent,#2f5bea);text-underline-offset:2px}
.customer-report :is(a,summary):focus-visible{outline:2px solid var(--accent,#2f5bea);outline-offset:3px}
.customer-report table.plain{border-collapse:collapse;width:100%;font-size:var(--fs-base,14px)}
.cc-table-scroll{overflow:auto;max-width:100%;min-width:0}
.customer-report table.plain th{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line,#e2e6ec);color:var(--muted,#626a76);font-weight:600;font-size:var(--fs-sm,13px)}
.customer-report table.plain td{padding:9px 10px;vertical-align:top}
.customer-report table.plain tbody tr:hover td{background:var(--surface-2,#f7f8fb)}
@media(max-width:680px){.cr-kpis{grid-template-columns:repeat(2,1fr)}.customer-report{font-size:var(--fs-base,14px)}.cr-tech-bar{position:static}}
@media(max-width:440px){.customer-report dl>div{display:block}.customer-report dd{margin-bottom:6px}}
@media print{.cr-view-bar,.cr-tech-bar,.exec-cta,.theme-toggle,.report-actions{display:none!important}.customer-report{font-size:var(--fs-xs,12px)}.exec-hero,.cr-kpi,.sc-card,.cr-tier{box-shadow:none}}
${customerChartCss}
${caseExplorerCss}
`;

function costSection(report: CustomerReport, format: Format): string {
  const cost = report.cost;
  if (!cost || cost.priced_routes <= 0) return "";
  const t = cost.tokens;
  const u = cost.usd;
  const totalTok = t.prompt + t.completions + t.cache_read + t.cache_write;
  const unpriced = cost.unpriced_routes > 0 ? `（另有 ${cost.unpriced_routes} 条路由未配置单价）` : "";
  const items: [string, number, number][] = [
    ["Prompt", t.prompt, u.prompt_usd],
    ["Completions", t.completions, u.completions_usd],
    ["Cache Read", t.cache_read, u.cache_read_usd],
    ["Cache Write", t.cache_write, u.cache_write_usd],
  ];
  if (format === "md") {
    const rows = items.map(([k, tok, usd]) => `| ${k} | ${escapeMarkdown(formatMTokens(tok))} | ${escapeMarkdown(formatUsd(usd))} |`);
    return [
      `## 本次测试费用统计（USD / M tokens）`,
      `合计实测费用：**${escapeMarkdown(formatUsd(u.total_usd))}** · 总计 ${escapeMarkdown(formatMTokens(totalTok))}${escapeMarkdown(unpriced)}`,
      "| 用量类型 | 用量（M tokens） | 费用（USD） |",
      "| --- | --- | --- |",
      ...rows,
    ].join("\n\n");
  }
  const rowsHtml = items
    .map(([k, tok, usd]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(formatMTokens(tok))}</td><td>${escapeHtml(formatUsd(usd))}</td></tr>`)
    .join("");
  return `<section class="cr-cost"><details class="cr-section-fold"><summary>实测费用（USD）：${escapeHtml(formatUsd(u.total_usd))} · 总用量 ${escapeHtml(formatMTokens(totalTok))}${escapeHtml(unpriced)}</summary><div class="cc-table-scroll" tabindex="0" role="region" aria-label="费用明细表"><table class="plain"><thead><tr><th scope="col">用量类型</th><th>用量（M tokens）</th><th>费用（USD）</th></tr></thead><tbody>${rowsHtml}</tbody></table></div></details></section>`;
}

function kpiStripHtml(report: CustomerReport): string {
  const cases = report.casebook ?? [];
  const executedRoutes = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const corePassed = executedRoutes.reduce((s, r) => s + (r.metrics?.corePassed ?? 0), 0);
  const coreScored = executedRoutes.reduce((s, r) => s + (r.metrics?.corePositiveScored ?? 0), 0);
  const coreRate = coreScored > 0 ? corePassed / coreScored : undefined;
  const rateText = coreRate !== undefined ? `${(coreRate * 100).toFixed(1)}%` : "—";
  const rateTone = coreRate === undefined ? "" : coreRate >= 0.9 ? "ok" : coreRate >= 0.7 ? "warn" : "bad";

  const p0Clusters = (report.clusters ?? []).filter((c) => (c.layer ?? "core") === "core" && (c.severity === "S1" || c.severity === "S2")).length;
  const failedRoutes = executedRoutes.filter((r) => r.access === "接入失败").length;
  const highIssues = p0Clusters + failedRoutes;
  const issueTone = highIssues > 0 ? "bad" : "ok";

  const coreExec = cases.filter((c) => !c.skipped && (c.layer ?? "core") === "core").length;
  const extraExec = cases.filter((c) => !c.skipped && (c.layer ?? "core") !== "core").length;

  const fourth = report.cost && report.cost.priced_routes > 0
    ? {
        label: "实测费用（USD）",
        value: formatUsd(report.cost.usd.total_usd),
        sub: formatMTokens(report.cost.tokens.prompt + report.cost.tokens.completions + report.cost.tokens.cache_read + report.cost.tokens.cache_write),
        href: "#review",
      }
    : {
        label: "响应 P50（最慢路由）",
        value: executedRoutes.some((r) => r.metrics?.latencySamples) ? formatDuration(Math.max(...executedRoutes.map((r) => r.metrics?.p50 ?? 0))) : "—",
        sub: `可用路由 ${executedRoutes.filter((r) => r.access === "已收到生成响应").length}/${executedRoutes.length || report.routes.length}`,
        href: "#section-charts",
      };

  return `<div class="cr-kpis">
    <a class="cr-kpi" data-tone="${rateTone}" href="#section-charts"><span>核心正向通过率</span><strong>${escapeHtml(rateText)}</strong><small>${coreScored ? `${corePassed} / ${coreScored} 项核心能力` : "等待核心样本"}</small></a>
    <a class="cr-kpi" data-tone="${issueTone}" href="${highIssues > 0 ? "#section-issues" : "#review?verdict=difference,access"}"><span>高优阻断（S1/S2 & 接入）</span><strong>${highIssues}</strong><small>${failedRoutes ? `${failedRoutes} 路由接入失败 · ` : ""}${p0Clusters} 组核心 S1/S2</small></a>
    <a class="cr-kpi" href="#review?executed=1"><span>已执行用例</span><strong>${coreExec || cases.filter((c) => !c.skipped).length}</strong><small>${extraExec ? `核心 ${coreExec} · 边缘/扩展 ${extraExec}` : `共 ${cases.length} 个计划用例`}</small></a>
    <a class="cr-kpi" href="${fourth.href}"><span>${escapeHtml(fourth.label)}</span><strong>${escapeHtml(fourth.value)}</strong><small>${escapeHtml(fourth.sub)}</small></a>
  </div>`;
}

const EXEC_PROTO_NAME: Record<Protocol, string> = {
  openai_chat: "OpenAI 兼容接口（Chat）",
  anthropic_messages: "Anthropic 接口（Messages）",
  openai_responses: "OpenAI 新版接口（Responses）",
  gemini_generate: "Gemini 原生接口",
};

const EXEC_GRADE_TONE: Record<string, string> = {
  compatible: "ok", degraded: "info", limited: "warn", failed: "failed", unverified: "unknown", untested: "unknown",
};

const EXEC_CAP_NAMES: Record<string, string> = {
  "A1-single-tool-roundtrip": "工具调用与结果续接",
  "G3-parallel-reverse-results": "多工具并发与乱序返回",
  "B1-tool-choice-none": "按要求禁用工具",
  "D1-stream-tool-call": "流式输出中调用工具",
  "D2-stream-include-usage": "流式返回用量统计",
  "D3-stream-pacing": "流式实时打字体验",
  "E4-json-schema-output": "按指定结构返回 JSON",
  "E4b-json-schema-nested-nullable": "复杂嵌套结构化输出",
  "C1-reasoning-signature-roundtrip": "深度思考多轮衔接",
  "G6-prompt-cache-multiturn": "多轮对话缓存复用",
  "P12-cache-control-effective": "缓存控制指令生效",
  "P2-max-tokens-effect": "输出长度上限控制",
  "P4-developer-role": "系统 / 开发者指令遵循",
  "V1-image-readback": "图片理解与读图",
  "V2-system-canary": "系统指令遵循",
  "F1-invalid-key": "无效密钥拦截",
};

const EXEC_VERDICT_PILL: Record<string, { v: string; text: string }> = {
  pass: { v: "pass", text: "✓ 正常" },
  expected: { v: "expected", text: "✓ 符合预期" },
  difference: { v: "difference", text: "✕ 有异常" },
  access: { v: "access", text: "✕ 未连通" },
  setup: { v: "setup", text: "△ 样例需修正" },
  optional: { v: "optional", text: "○ 未触发" },
  observation: { v: "observation", text: "○ 仅观察" },
  unverified: { v: "unverified", text: "? 证据不足" },
  skipped: { v: "skipped", text: "— 未执行" },
};

function executiveHeroHtml(report: CustomerReport): string {
  const executed = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const connected = executed.filter((r) => r.access === "已收到生成响应");
  const failed = executed.filter((r) => r.access === "接入失败");
  const grades = executed.map((r) => r.metrics?.grade ?? (r.access === "接入失败" ? "failed" : "unverified"));

  let tone: "ok" | "info" | "warn" | "bad" | "neutral" = "neutral";
  let verdict = "暂未完成有效验证";
  if (executed.length) {
    if (failed.length === executed.length) {
      tone = "bad";
      verdict = "暂不可用 · 所测接口均未能接入";
    } else if (grades.some((g) => g === "limited" || g === "failed")) {
      tone = "warn";
      verdict = "谨慎使用 · 部分能力受限或存在接口无法接入";
    } else if (grades.some((g) => g === "degraded")) {
      tone = "info";
      verdict = "基本可用 · 日常核心能力正常，存在少量差异";
    } else if (grades.every((g) => g === "compatible")) {
      tone = "ok";
      verdict = "推荐使用 · 核心功能表现良好";
    }
  }

  const targetsText = [...new Set(report.routes.map((r) => r.target))].join("、") || "目标服务";
  const okNames = connected.map((r) => EXEC_PROTO_NAME[r.protocol] ?? r.name).join("、");
  const failNames = failed.map((r) => EXEC_PROTO_NAME[r.protocol] ?? r.name).join("、");
  const majorClusters = (report.clusters ?? []).filter((c) => (c.layer ?? "core") === "core" && (c.severity === "S1" || c.severity === "S2"));
  const summaryLine = !executed.length
    ? `${targetsText} 本次未产生有效的接口测试结果，请先检查目标地址与密钥配置。`
    : [
        connected.length ? `${targetsText} 的 ${okNames} 已正常打通并可返回模型结果。` : `${targetsText} 本次未能打通任何被测接口。`,
        failed.length && connected.length ? `${failNames} 未能正常接入。` : null,
        majorClusters.length ? `发现 ${majorClusters.length} 类需要重点关注的核心兼容性问题，建议在正式上线前复核。` : (connected.length ? "日常对话、工具调用与结构化返回等关键路径未见阻断性问题。" : null),
      ].filter(Boolean).join(" ");

  const corePassed = executed.reduce((s, r) => s + (r.metrics?.corePassed ?? 0), 0);
  const coreScored = executed.reduce((s, r) => s + (r.metrics?.corePositiveScored ?? 0), 0);
  const coreRate = coreScored > 0 ? corePassed / coreScored : undefined;
  const rateText = coreRate !== undefined ? `${(coreRate * 100).toFixed(1)}%` : "—";
  const rateTone = coreRate === undefined ? "" : coreRate >= 0.9 ? "ok" : coreRate >= 0.7 ? "warn" : "bad";
  const majorCount = failed.length + majorClusters.length;
  const latValues = executed.filter((r) => r.metrics?.latencySamples).map((r) => r.metrics!.p50);
  const speedText = latValues.length ? formatDuration(Math.max(...latValues)) : "—";

  const fourth = report.cost && report.cost.priced_routes > 0
    ? { label: "本次测试花费", value: formatUsd(report.cost.usd.total_usd), sub: formatMTokens(report.cost.tokens.prompt + report.cost.tokens.completions + report.cost.tokens.cache_read + report.cost.tokens.cache_write), href: "#section-overview" }
    : { label: "最慢接口响应 P50", value: speedText, sub: connected.length ? "各接口 P50 中的最大值" : "暂无有效耗时样本", href: "#section-charts" };

  return `<section class="exec-hero" data-tone="${tone}">
    <div class="exec-verdict">${escapeHtml(verdict)}</div>
    <p class="exec-summary">${escapeHtml(summaryLine)}</p>
  </section>
  <div class="cr-kpis">
    <a class="cr-kpi" data-tone="${connected.length ? (failed.length ? "warn" : "ok") : (executed.length ? "bad" : "")}" href="#exec-routes"><span>接口连通情况</span><strong>${connected.length} / ${executed.length || report.routes.length}</strong><small>${failed.length ? `${failed.length} 个接口未能连通` : executed.length ? "所测接口均已连通" : "尚未执行测试"}</small></a>
    <a class="cr-kpi" data-tone="${rateTone}" href="#exec-caps"><span>核心能力通过率</span><strong>${escapeHtml(rateText)}</strong><small>${coreScored ? `共评估 ${coreScored} 项核心功能` : "等待有效评估样本"}</small></a>
    <a class="cr-kpi" data-tone="${majorCount > 0 ? "bad" : "ok"}" href="${majorCount > 0 ? "#section-issues" : "#exec-issues"}"><span>需关注的主要问题</span><strong>${majorCount}</strong><small>${majorCount > 0 ? "点击到技术报告定位详情" : "未发现阻断性核心问题"}</small></a>
    <a class="cr-kpi" href="${fourth.href}"><span>${escapeHtml(fourth.label)}</span><strong>${escapeHtml(fourth.value)}</strong><small>${escapeHtml(fourth.sub)}</small></a>
  </div>`;
}

function executiveRoutesHtml(report: CustomerReport): string {
  const executed = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const untested = report.routes.filter((r) => !(r.metrics?.executed ?? 0));
  const multiTarget = new Set(report.routes.map((r) => r.target)).size > 1;
  const p0ByRoute = new Map<string, number>();
  for (const c of report.clusters ?? []) {
    if ((c.layer ?? "core") === "core" && (c.severity === "S1" || c.severity === "S2")) {
      const k = `${c.target}\0${c.protocol}`;
      p0ByRoute.set(k, (p0ByRoute.get(k) ?? 0) + 1);
    }
  }
  const cards = executed.map((route) => {
    const m = route.metrics!;
    const gradeKey = m.grade ?? (route.access === "接入失败" ? "failed" : "unverified");
    const badge = { label: GRADE_LABEL[gradeKey as keyof typeof GRADE_LABEL] ?? GRADE_LABEL.unverified, access: EXEC_GRADE_TONE[gradeKey] ?? "unknown" };
    const hasGen = m.generated > 0;
    const posRate = m.corePositiveScored > 0 && hasGen ? `${(m.corePositiveRate * 100).toFixed(1)}%` : "—";
    const barOk = m.coreVerifiable > 0 ? Math.round(((m.corePassed + m.coreExpected) / m.coreVerifiable) * 100) : 0;
    const barBad = m.coreVerifiable > 0 ? Math.round(((m.coreDifferences + m.coreRejected) / m.coreVerifiable) * 100) : 0;
    const p0Count = p0ByRoute.get(`${route.target}\0${route.protocol}`) ?? 0;
    const lat = m.latencySamples ? `响应中位数 ${formatDuration(m.p50)}` : "暂无耗时样本";
    const costNote = route.cost?.priced && route.cost.usd ? ` · 花费 ${formatUsd(route.cost.usd.total_usd)}` : "";
    const issueNote = route.access === "接入失败"
      ? "接口无法正常返回结果，需优先排查地址、密钥或模型名"
      : p0Count > 0
        ? `发现 ${p0Count} 项重要兼容性问题，建议在技术报告查看细节`
        : m.coreDifferences > 0
          ? `存在 ${m.coreDifferences} 项细微兼容差异，一般日常使用不受阻`
          : gradeKey === "compatible"
            ? "各项核心能力均正常通过"
            : gradeKey === "degraded"
              ? `文本生成正常，但 ${m.coreRejected} 项核心请求被拒绝，部分能力受影响`
              : "核心能力覆盖或通过率不足，结论受限，建议在技术报告核对被拒与未执行用例";
    const href = reviewHref({ target: route.target, protocol: route.protocol });
    return `<div class="sc-card" data-access="${badge.access}">
      <div class="sc-head"><strong>${escapeHtml(EXEC_PROTO_NAME[route.protocol] ?? route.name)}</strong><span class="sc-badge" data-access="${badge.access}">${escapeHtml(badge.label)}</span></div>
      ${multiTarget ? `<div class="sc-target">${escapeHtml(route.target)}${route.model ? ` · ${escapeHtml(route.model)}` : ""}</div>` : route.model ? `<div class="sc-target">模型：${escapeHtml(route.model)}</div>` : ""}
      <div class="sc-primary"><span class="sc-rate">${escapeHtml(posRate)}</span><span class="sc-rate-label">核心功能可用率</span></div>
      <div class="sc-bar" aria-hidden="true"><i class="ok" style="width:${barOk}%"></i><i class="bad" style="width:${Math.max(0, Math.min(100 - barOk, barBad))}%"></i></div>
      <div class="sc-stats">
        <span>${escapeHtml(issueNote)}</span>
        <span>${escapeHtml(lat)}${escapeHtml(costNote)}</span>
      </div>
      <div class="exec-route-foot"><a href="${escapeHtml(href)}">查看该接口技术详情 →</a></div>
    </div>`;
  }).join("");
  const untestedText = untested.length
    ? `<p class="customer-untested">未测试接口：${untested.map((r) => `${escapeHtml(multiTarget ? `${r.target} · ${EXEC_PROTO_NAME[r.protocol] ?? r.name}` : (EXEC_PROTO_NAME[r.protocol] ?? r.name))}`).join("、")}</p>`
    : "";
  return `<section id="exec-routes" class="customer-scorecard"><h2>各接口可用性总览</h2>${cards ? `<div class="sc-grid">${cards}</div>` : ""}${untestedText}</section>`;
}

function executiveCapsHtml(report: CustomerReport): string {
  const executed = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  if (!executed.length) return "";
  const cases = report.casebook ?? [];
  const byRouteAndProbe = new Map<string, Case[]>();
  for (const c of cases) {
    const k = `${c.target}\0${c.protocol}\0${c.id}`;
    (byRouteAndProbe.get(k) ?? byRouteAndProbe.set(k, []).get(k)!).push(c);
  }
  const rows: string[] = [];
  for (const [id, plainTitle] of Object.entries(EXEC_CAP_NAMES)) {
    let anyTested = false;
    const cols = executed.map((r) => {
      const hit = byRouteAndProbe.get(`${r.target}\0${r.protocol}\0${id}`) ?? [];
      if (!hit.length) return `<td><span class="cc-pill" data-v="outside">— 未测</span></td>`;
      anyTested = true;
      const verdict = hit[0]!.verdict;
      const uniform = hit.every((c) => c.verdict === verdict);
      const pill = uniform ? (EXEC_VERDICT_PILL[verdict] ?? { v: "unverified", text: "? 证据不足" }) : { v: "mixed", text: "△ 部分异常" };
      const href = reviewHref({ target: r.target, protocol: r.protocol, probe: id });
      const evidence = ` data-probe="${escapeHtml(id)}" data-target="${escapeHtml(r.target)}" data-protocol="${escapeHtml(r.protocol)}" data-turn="${hit[0]!.walkthrough.turns[0]?.turn ?? 1}"`;
      return `<td><a class="cc-pill-link" href="${escapeHtml(href)}"${evidence}><span class="cc-pill" data-v="${escapeHtml(pill.v)}">${escapeHtml(pill.text)}</span></a></td>`;
    });
    if (anyTested) rows.push(`<tr><th scope="row">${escapeHtml(plainTitle)}</th>${cols.join("")}</tr>`);
  }
  if (!rows.length) return "";
  const multiTarget = new Set(executed.map((r) => r.target)).size > 1;
  const headers = executed.map((r) => `<th scope="col">${escapeHtml((multiTarget ? `${r.target} · ` : "") + (EXEC_PROTO_NAME[r.protocol] ?? r.name))}</th>`).join("");
  return `<section id="exec-caps"><h2>常见能力支持一览</h2><p class="cr-muted">仅列出日常高频使用的能力表现。</p><div class="cc-table-scroll" tabindex="0" role="region" aria-label="常见能力支持表"><table class="plain"><thead><tr><th scope="col">能力项目</th>${headers}</tr></thead><tbody>${rows.join("")}</tbody></table></div></section>`;
}

function executiveIssuesHtml(report: CustomerReport): string {
  const failed = report.routes.filter((r) => r.access === "接入失败");
  const major = (report.clusters ?? []).filter((c) => (c.layer ?? "core") === "core" && (c.severity === "S1" || c.severity === "S2"));
  const minorCount = (report.clusters ?? []).filter((c) => !((c.layer ?? "core") === "core" && (c.severity === "S1" || c.severity === "S2"))).length;
  const capByRoute = new Map<string, Capability[]>();
  for (const r of report.routes) capByRoute.set(`${r.target}\0${r.protocol}`, r.capabilities ?? []);

  const cards: string[] = [];
  for (const r of failed) {
    cards.push(`<div class="exec-issue-card">
      <div class="exec-issue-head"><strong>${escapeHtml(r.target)} · ${escapeHtml(EXEC_PROTO_NAME[r.protocol] ?? r.name)}</strong><a href="${escapeHtml(reviewHref({ target: r.target, protocol: r.protocol, verdict: "access" }))}">去技术报告查看报错 →</a></div>
      <p>接口未能正常接入：${escapeHtml(r.evidence)}</p>
    </div>`);
  }
  for (const c of major.slice(0, 6)) {
    const protoName = EXEC_PROTO_NAME[c.protocol] ?? PROTO_NAME[c.protocol] ?? c.protocol;
    const capMatch = (capByRoute.get(`${c.target}\0${c.protocol}`) ?? []).find((x) => x.state === "difference" && (x.feature === c.feature || c.feature.includes(x.feature)));
    const title = capMatch?.feature ?? (/^[\x20-\x7e]+$/.test(c.feature) ? `${c.label}异常` : c.feature);
    const impact = capMatch?.impact ?? `在 ${c.count} 项相关验证中出现异常，可能影响依赖该能力的客户端表现。`;
    cards.push(`<div class="exec-issue-card">
      <div class="exec-issue-head"><strong>${escapeHtml(c.target)} · ${escapeHtml(protoName)} · ${escapeHtml(title)}</strong><a href="${escapeHtml(reviewHref({ target: c.target, protocol: c.protocol, verdict: "difference", probe: c.probes }))}">去技术报告查看详情 →</a></div>
      <p>${escapeHtml(impact)}</p>
    </div>`);
  }
  const extraMajor = major.length > 6 ? `<p class="cr-muted">另有 ${major.length - 6} 组同类高优问题，可在技术报告「问题与报错」查看完整清单。</p>` : "";
  const minorNote = minorCount > 0 ? `<p class="cr-muted">另有 ${minorCount} 组底层字段格式或边缘参数观察项（通常不影响日常核心对话与工具使用），可按需进入技术报告查看。</p>` : "";
  const body = cards.length
    ? `<div class="exec-issues">${cards.join("")}</div>${extraMajor}${minorNote}`
    : `<p class="cr-callout-ok">本次测试未发现影响日常使用的阻断或严重兼容性问题。</p>${minorNote}`;
  return `<section id="exec-issues"><h2>主要问题摘要</h2>${body}</section>`;
}

function executiveAgentsHtml(report: CustomerReport, cases: Case[]): string {
  const active = report.agents.filter((a) => a.result !== "尚缺客户端回放证据");
  if (!active.length) return "";
  const items = active.map((a) => {
    const link = agentLink(a, cases, "html");
    return `<li><strong>${escapeHtml(a.name)}</strong>（${escapeHtml(a.target)}）：${escapeHtml(a.result)}。${link ? ` ${link}` : ""}</li>`;
  }).join("");
  return `<section><h2>常见编码助手适配情况</h2><ul>${items}</ul></section>`;
}

function executiveViewHtml(report: CustomerReport, cases: Case[]): string {
  return `<div class="cr-pane" id="cr-pane-executive" role="tabpanel" aria-labelledby="cr-tab-executive" data-report-pane="executive">
  ${executiveHeroHtml(report)}
  ${executiveRoutesHtml(report)}
  ${executiveCapsHtml(report)}
  ${executiveIssuesHtml(report)}
  ${executiveAgentsHtml(report, cases)}
  <div class="exec-cta">
    <div><strong>需要排查具体报错、查看统计图表或原始请求抓包？</strong></div>
    <button type="button" class="exec-cta-btn" data-report-tab="technical">切换到技术报告 →</button>
  </div>
</div>`;
}

// 只接收适合分享的结论数据，不接触请求体、响应体或内部日志。
export function customerHtml(report: CustomerReport, interactive = false): string {
  const cases = report.casebook ?? [];
  const executedRoutes = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const routesOpen = report.routes.some((r) => r.access === "接入失败") || executedRoutes.length === 0;
  const lead = report.summary[0] ? `<p class="cr-lead">${escapeHtml(report.summary[0])}</p>` : "";
  const keyBullets = report.summary.slice(1, 3);
  const extraBullets = report.summary.slice(3);
  const viewBar = `<div class="cr-view-bar">
    <div class="cr-tabs" role="tablist" aria-label="报告视图">
      <button type="button" role="tab" id="cr-tab-executive" aria-controls="cr-pane-executive" data-report-tab="executive" aria-selected="true" tabindex="0">结论报告（宏观评估）</button>
      <button type="button" role="tab" id="cr-tab-technical" aria-controls="cr-pane-technical" data-report-tab="technical" aria-selected="false" tabindex="-1">技术报告（图表与报错证据）</button>
    </div>
  </div>`;
  const nav = `<nav class="cr-nav" aria-label="技术报告分区">
    <a href="#section-overview">总览与指标</a>
    ${report.clusters?.length || report.routes.some((r) => r.access === "接入失败") ? `<a href="#section-issues">问题与报错</a>` : ""}
    <a href="#section-charts">矩阵与图表</a>
    ${cases.length ? `<a href="#review">用例明细（${cases.length}）</a>` : ""}
    ${report.routes.length ? `<a href="#section-routes">协议与规则详情</a>` : ""}
  </nav>`;
  const techBar = `<div class="cr-tech-bar"><button type="button" class="cr-back-btn" data-report-tab="executive">← 返回结论报告</button>${nav}</div>`;
  const technicalPane = `<div class="cr-pane" id="cr-pane-technical" role="tabpanel" aria-labelledby="cr-tab-technical" data-report-pane="technical" hidden>
  ${techBar}
  <section id="section-overview"><h2>总体结论（技术摘要）</h2>${kpiStripHtml(report)}${lead}${keyBullets.length ? `<ul class="customer-checklist">${keyBullets.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : ""}${extraBullets.length ? `<details class="cr-more-summary"><summary>展开其余结论说明（${extraBullets.length} 条）</summary><ul class="customer-checklist">${extraBullets.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul></details>` : ""}${cases.length ? `<p>${summaryLinks(cases, "html")}</p>` : ""}</section>
  ${scorecardHtml(report)}
  ${costSection(report, "html")}
  ${clusterSection(report, "html")}
  ${customerAnalytics(report, "html")}
  ${report.routes.length ? `<details class="cr-section-fold" id="section-routes"${routesOpen ? " open" : ""}><summary>协议接入与兼容性详情（${report.routes.length} 条路由 · 含原生结构规则核对）</summary><section><h2>协议接入与兼容性</h2>${routeSections(report, "html")}</section></details>` : ""}
  ${agentSection(report, cases, "html")}
  ${caseExplorerHtml(cases, interactive)}
  ${report.limitations.length ? `<details class="cr-section-fold"><summary>本次验证范围与方法说明（${report.limitations.length} 条）</summary><ul>${report.limitations.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul></details>` : ""}
  ${report.severity.length ? htmlDetails("影响等级说明", `<p>${SEVERITY_SCOPE}</p><dl>${report.severity.map((item) => `<div><dt>${escapeHtml(item.code)}</dt><dd>${escapeHtml(item.meaning)}</dd></div>`).join("")}</dl>`) : ""}
</div>`;
  return `<div class="customer-report">${viewBar}${executiveViewHtml(report, cases)}${technicalPane}</div>`;
}

let explorerScript: string | undefined;
export function customerScript(): string {
  return explorerScript ??= `<script>${readFileSync(new URL("./ui/case_explorer.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script")}</script>`;
}

let themeCss: string | undefined;
export function themeTokens(): string {
  return themeCss ??= readFileSync(new URL("./ui/theme.css", import.meta.url), "utf8");
}

const REPORT_ICONS = {
  sun: '<circle cx="12" cy="12" r="3.8"/><path d="M12 4V2.5M12 21.5V20M4 12H2.5M21.5 12H20M6.3 6.3 5.2 5.2M18.8 18.8l-1.1-1.1M6.3 17.7l-1.1 1.1M18.8 5.2l-1.1 1.1"/>',
  moon: '<path d="M20.5 13.4A8.6 8.6 0 1 1 10.6 3.5a6.8 6.8 0 0 0 9.9 9.9z"/>',
  monitor: '<rect x="3" y="5" width="18" height="11" rx="1"/><path d="M9 20h6M12 16v4"/>',
  probe: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v5.8M12 15.2V21M3 12h5.8M15.2 12H21"/>',
};
const reportIcon = (name: keyof typeof REPORT_ICONS) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${REPORT_ICONS[name]}</svg>`;

export const reportShellCss = `
body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--font);font-size:var(--fs-base,14px);line-height:1.55}
.report-top{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:10px clamp(16px,4vw,32px);background:var(--surface);border-bottom:1px solid var(--line)}
.report-brand{display:flex;align-items:center;gap:8px;min-width:0}
.report-brand .mark{width:26px;height:26px;border-radius:var(--r-md,8px);display:grid;place-items:center;background:var(--accent);color:var(--accent-ink);flex:none}
.report-brand .mark svg{width:15px;height:15px}
.report-brand b{font-size:var(--fs-md,16px);font-weight:600}
.report-brand span{color:var(--muted);font-size:var(--fs-sm,13px)}
.report-actions{margin-left:auto;display:flex;align-items:center;gap:8px}
.theme-toggle{display:inline-flex;align-items:center;gap:2px;padding:3px;background:var(--surface-2);border-radius:var(--r-pill,999px)}
.theme-toggle button{border:0;background:none;cursor:pointer;color:var(--muted);width:28px;height:26px;border-radius:var(--r-pill,999px);display:grid;place-items:center}
.theme-toggle button svg{width:15px;height:15px}
.theme-toggle button:hover{color:var(--ink)}
.theme-toggle button[aria-pressed="true"]{background:var(--surface);color:var(--accent);box-shadow:var(--shadow-1)}
.btn{border:0;background:var(--surface-2);color:var(--ink);padding:7px 13px;border-radius:var(--r-md,8px);cursor:pointer;font:inherit;font-size:var(--fs-sm,13px);font-weight:500;display:inline-flex;align-items:center;gap:6px}
.btn:hover{background:var(--surface-3)}
.btn svg{width:15px;height:15px}
main.report-body{max-width:1040px;margin:0 auto;padding:24px clamp(16px,4vw,32px) 48px;--sticky-top:64px}
.report-title{margin:0 0 4px;font-size:var(--fs-xl,24px);font-weight:600;letter-spacing:-0.02em}
.report-sub{margin:0 0 20px;color:var(--muted);font-size:var(--fs-sm,13px)}
@media print{.report-top{display:none}main.report-body{padding:0;max-width:none}}
`;

export const reportThemeScript = `<script>
(function(){
  var root=document.documentElement,KEY="gwprobe:theme";
  function read(){try{return JSON.parse(localStorage.getItem(KEY)||'"system"')}catch(e){return "system"}}
  function apply(m){
    root.setAttribute("data-theme-switching","");
    if(m==="light"||m==="dark")root.dataset.theme=m;else delete root.dataset.theme;
    var b=document.querySelectorAll("[data-theme-choice]");
    for(var i=0;i<b.length;i++)b[i].setAttribute("aria-pressed",String(b[i].getAttribute("data-theme-choice")===m));
    requestAnimationFrame(function(){requestAnimationFrame(function(){root.removeAttribute("data-theme-switching")})});
  }
  apply(read());
  document.addEventListener("click",function(e){
    var t=e.target.closest?e.target.closest("[data-theme-choice],[data-print]"):null;
    if(!t)return;
    if(t.hasAttribute("data-print")){window.print();return}
    var m=t.getAttribute("data-theme-choice");
    try{localStorage.setItem(KEY,JSON.stringify(m))}catch(err){}
    apply(m);
  });
  var opened=[];
  addEventListener("beforeprint",function(){
    opened=[];
    var ds=document.querySelectorAll("details:not([open])");
    for(var i=0;i<ds.length;i++){ds[i].open=true;opened.push(ds[i])}
  });
  addEventListener("afterprint",function(){
    for(var i=0;i<opened.length;i++)opened[i].open=false;
    opened=[];
  });
})();
</script>`;

export function reportTopBar(label: string): string {
  const themeButton = (mode: string, text: string, glyph: keyof typeof REPORT_ICONS) =>
    `<button type="button" data-theme-choice="${mode}" title="${text}" aria-label="${text}" aria-pressed="false">${reportIcon(glyph)}</button>`;
  return `<header class="report-top">
  <div class="report-brand"><span class="mark">${reportIcon("probe")}</span><b>gwprobe</b><span>${escapeHtml(label)}</span></div>
  <div class="report-actions">
    <div class="theme-toggle" role="group" aria-label="配色主题">${themeButton("light", "浅色", "sun")}${themeButton("system", "跟随系统", "monitor")}${themeButton("dark", "深色", "moon")}</div>
    <button type="button" class="btn" data-print>打印 / 导出 PDF</button>
  </div>
</header>`;
}

export function customerPage(report: CustomerReport): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>网关兼容性评估</title><style>
${themeTokens()}
${reportShellCss}
${customerCss}</style></head><body>
<a class="skip-link" href="#report-main">跳到主内容</a>
${reportTopBar("网关兼容性评估")}
<main class="report-body" id="report-main"><h1 class="report-title">网关兼容性评估</h1><p class="report-sub">离线报告 · 全部证据随本页保存，无需网络连接。</p>${customerHtml(report)}</main>
${customerScript()}${reportThemeScript}</body></html>`;
}

export function customerMarkdown(report: CustomerReport): string {
  const cases = report.casebook ?? [];
  const out = ["# 网关兼容性报告", "将本文件与同目录的 `customer.html` 一起保存。数值和用例链接会在该网页中打开对应的离线证据。", "## 总体结论", ...report.summary.map(escapeMarkdown), summaryLinks(cases, "md"), ...(report.cost && report.cost.priced_routes > 0 ? [costSection(report, "md")] : []), customerAnalytics(report, "md")];
  if (report.clusters?.length) out.push(clusterSection(report, "md"));
  if (report.routes.length) out.push("## 协议接入与兼容性", routeSections(report, "md"));
  if (report.agents.length) out.push(agentSection(report, cases, "md"));
  if (report.limitations.length) out.push("## 本次验证范围", report.limitations.map((line) => `- ${escapeMarkdown(line)}`).join("\n"));
  if (report.severity.length) out.push(mdDetails("影响等级说明", `${SEVERITY_SCOPE}\n\n${report.severity.map((item) => `- **${escapeMarkdown(item.code)}**：${escapeMarkdown(item.meaning)}`).join("\n")}`));
  return out.join("\n\n") + "\n";
}

/** Pure standard Markdown summary without base64 SVG or giant collapsible sections, safe for GitHub / Notion / Feishu. */
export function customerSummaryMarkdown(report: CustomerReport): string {
  const cases = report.casebook ?? [];
  const hasLayered = cases.some((c) => c.layer === "edge" || c.layer === "platform" || c.layer === "auto");
  const casesByRoute = Map.groupBy(cases, (c) => `${c.target}\0${c.protocol}`);
  const out: string[] = [
    "# 网关兼容性评估摘要",
    "## 总体结论",
    report.summary.map((line) => `- ${escapeMarkdown(line)}`).join("\n"),
  ];
  if (report.cost && report.cost.priced_routes > 0) {
    const t = report.cost.tokens;
    const u = report.cost.usd;
    out.push(`**实测费用（USD）**：${formatUsd(u.total_usd)}（Prompt ${formatMTokens(t.prompt)} / ${formatUsd(u.prompt_usd)} · Completions ${formatMTokens(t.completions)} / ${formatUsd(u.completions_usd)} · Cache Read ${formatMTokens(t.cache_read)} / ${formatUsd(u.cache_read_usd)} · Cache Write ${formatMTokens(t.cache_write)} / ${formatUsd(u.cache_write_usd)}）`);
  }

  if (report.routes.length) {
    const executedRoutes = report.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
    const untestedRoutes = executedRoutes.length ? report.routes.filter((r) => !(r.metrics?.executed ?? 0)) : [];
    const tableRoutes = executedRoutes.length ? executedRoutes : report.routes;
    const routeRows = tableRoutes.map((route) => {
      const m = route.metrics;
      const routeCases = casesByRoute.get(`${route.target}\0${route.protocol}`) ?? [];
      const coreCases = hasLayered ? routeCases.filter((c) => (c.layer ?? "core") === "core") : routeCases;
      const executedCore = coreCases.filter((c) => !c.skipped);
      const coreVerifiable = m?.coreVerifiable ?? executedCore.filter((c) => c.verdict !== "observation" && c.verdict !== "setup").length;
      const posPass = m?.corePassed ?? executedCore.filter((c) => c.verdict === "pass").length;
      const expectedCore = m?.coreExpected ?? executedCore.filter((c) => c.verdict === "expected").length;
      const diffCore = m?.coreDifferences ?? executedCore.filter((c) => c.verdict === "difference").length;
      const rejectedCore = m?.coreRejected ?? executedCore.filter((c) => c.verdict === "access").length;
      const edgeDiffs = m?.edgeDifferences ?? routeCases.filter((c) => !c.skipped && c.layer === "edge" && c.verdict === "difference").length;
      const posScored = m?.corePositiveScored ?? (posPass + diffCore);
      const hasGen = executedCore.some((c) => c.generated) || routeCases.some((c) => c.generated);
      const posRate = posScored > 0 && hasGen ? `${(((m?.corePositiveRate !== undefined ? m.corePositiveRate : posPass / posScored)) * 100).toFixed(1)}%` : "—";
      const covRate = coreVerifiable > 0 && hasGen ? `${(((m?.coreCoverageRate !== undefined ? m.coreCoverageRate : (posPass + expectedCore) / coreVerifiable)) * 100).toFixed(1)}%` : "—";
      const grade = m ? GRADE_LABEL[m.grade] : route.access;
      const lat = m?.latencySamples ? `${formatDuration(m.p50)} / ${formatDuration(m.p95)}` : "—";
      const extraCount = routeCases.filter((c) => !c.skipped && (c.layer === "edge" || c.layer === "platform" || c.layer === "auto")).length;
      const extraText = edgeDiffs > 0 ? `${extraCount}（差异 ${edgeDiffs}）` : String(extraCount);
      return `| ${escapeMarkdown(route.target)} | ${escapeMarkdown(route.name)} | ${escapeMarkdown(grade)} | ${coreVerifiable} | ${posPass} | ${expectedCore} | ${diffCore} | ${rejectedCore} | ${posRate} | ${covRate} | ${lat} | ${extraText} |`;
    });
    out.push(
      "## 核心协议兼容性汇总",
      [
        "| 目标 | 协议 | 综合评级 | 核心可验 | 正向通过 | 反向符合 | 核心差异 | 核心被拒 | 正向通过率 | 核心完成度 | P50 / P95 | 边缘/平台/自动 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ...routeRows,
      ].join("\n"),
    );
    if (untestedRoutes.length) {
      out.push(`未测协议：${untestedRoutes.map((r) => `${escapeMarkdown(r.target)} · ${escapeMarkdown(r.name)}（未执行）`).join("、")}`);
    }

    const matrixCols = executedRoutes.length ? executedRoutes : report.routes;
    const matrixHeader = ["场景与探针", ...matrixCols.map((r) => `${r.target} · ${r.name}`)];
    const allMatrixRows = Object.entries(COMPARISON_CASES).map(([id, label]) => {
      let hasActive = false;
      const cols = matrixCols.map((r) => {
        const matched = (casesByRoute.get(`${r.target}\0${r.protocol}`) ?? []).filter((c) => c.id === id);
        if (!matched.length) return r.cases[id]?.state === "outside" ? "用例范围外" : "未执行";
        hasActive = true;
        const verdict = matched[0]!.verdict;
        return escapeMarkdown(matched.every((c) => c.verdict === verdict) ? matched[0]!.label : "结果不一");
      });
      return { hasActive, line: `| ${escapeMarkdown(`${label} · ${id}`)} | ${cols.join(" | ")} |` };
    });
    const activeMatrixRows = allMatrixRows.filter((r) => r.hasActive).map((r) => r.line);
    if (activeMatrixRows.length) {
      out.push(
        "## 核心功能实测矩阵",
        [
          `| ${matrixHeader.map(escapeMarkdown).join(" | ")} |`,
          `| ${matrixHeader.map(() => "---").join(" | ")} |`,
          ...activeMatrixRows,
        ].join("\n"),
      );
    } else {
      out.push("## 核心功能实测矩阵", "本次运行未包含核心功能实测矩阵的代表用例。");
    }
  }

  if (report.clusters?.length) {
    const rows = report.clusters.map((c) =>
      `| ${c.severity} | ${LAYER_LABEL[c.layer ?? "core"]} | ${escapeMarkdown(c.target)} | ${escapeMarkdown(PROTO_NAME[c.protocol] ?? c.protocol)} | ${escapeMarkdown(c.feature)}（${escapeMarkdown(c.label)}） | ${escapeMarkdown(c.tier)} | ${c.count} | ${escapeMarkdown(c.probes.slice(0, 5).join(", ") + (c.probes.length > 5 ? ` 等 ${c.probes.length} 项` : ""))} |`);
    out.push(
      "## 已证实差异的根因聚合",
      [
        "| 等级 | 分层 | 目标 | 协议 | 能力与类别 | 依据 | 条数 | 代表探针 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ...rows,
      ].join("\n"),
    );
  }

  const activeAgents = report.agents.filter((a) => a.result !== "尚缺客户端回放证据");
  if (activeAgents.length) {
    out.push(
      "## Agent 请求回放汇总",
      [
        "| 目标 | 客户端 | 结论 | 说明 |",
        "| --- | --- | --- | --- |",
        ...activeAgents.map((a) => `| ${escapeMarkdown(a.target)} | ${escapeMarkdown(a.name)} | ${escapeMarkdown(a.result)} | ${escapeMarkdown(a.explanation)} |`),
      ].join("\n"),
    );
  } else if (report.agents.length) {
    out.push("## Agent 请求回放汇总", "本次运行未包含编码 Agent 专属请求回放探针。");
  }

  if (report.limitations.length) {
    out.push("## 本次验证范围", report.limitations.map((line) => `- ${escapeMarkdown(line)}`).join("\n"));
  }
  if (report.severity.length) {
    out.push("## 影响等级说明", report.severity.map((item) => `- **${escapeMarkdown(item.code)}**：${escapeMarkdown(item.meaning)}`).join("\n"));
  }
  return out.join("\n\n") + "\n";
}
