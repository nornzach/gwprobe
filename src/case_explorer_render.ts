import type { CaseEntry } from "./casebook.ts";
import { escapeHtml as esc } from "./util.ts";

const protocol = { openai_chat: "OpenAI Chat Completions", openai_responses: "OpenAI Responses", anthropic_messages: "Anthropic Messages", gemini_generate: "Gemini GenerateContent" };
function select(name: string, title: string, options: Iterable<string | readonly [string, string]>): string {
  const items = Array.from(options, item => {
    const [v, text] = typeof item === "string" ? [item, item] : item;
    return `<option value="${esc(v)}">${esc(text)}</option>`;
  });
  return `<label>${title}<select name="${name}"><option value="">不限</option>${items.join("")}</select></label>`;
}

// A CaseEntry may carry extra runtime fields. Only share casebook summaries, never exchange bodies, headers, events or raw logs.
const publicFields = [
  "id", "title", "group", "layer", "target", "protocol", "feature", "endpoint", "verdict", "label", "policy", "notes", "walkthrough", "statuses", "times", "ttfb", "severity", "tiers", "findings", "tier", "outcome", "wire", "rule", "turn", "ok", "detail", "skipped", "generated", "capabilities",
  "purpose", "reason", "impact", "next", "turns", "kind", "sample", "expected", "actual", "expectedRequest", "actualRequest", "expectedResponse", "actualResponse",
  "exchanges", "status", "total", "twin", "trial", "counted", "stream", "buffered",
];

export function caseExplorerHtml(rows: CaseEntry[], interactive: boolean): string {
  const targets = new Set<string>(), groups = new Set<string>(), verdicts = new Map<string, string>(), statuses = new Set<number>();
  for (const r of rows) {
    targets.add(r.target); groups.add(r.group); verdicts.set(r.verdict, r.label);
    for (const s of r.statuses) if (s > 0 && Number.isInteger(s)) statuses.add(s);
  }
  const codes = [...statuses].sort((a, b) => a - b).map(s => [String(s), `HTTP ${s}`] as const);
  const data = JSON.stringify(rows, publicFields).replace(/[<>&\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `<section class="case-explorer" id="review" data-desktop="${interactive ? 1 : 0}" aria-label="用例调查">
  <h2 tabindex="-1">用例调查</h2><a data-ce-return hidden>返回来源</a>
  <form class="ce-form" role="search" aria-label="筛选用例">
    <div class="ce-fields"><label class="ce-search">搜索<input type="search" name="q" placeholder="探针编号、标题、功能或原因"></label>
    ${select("target", "目标", [...targets].sort())}${select("protocol", "协议", Object.entries(protocol))}${select("verdict", "用例结论", verdicts)}
    ${select("http", "HTTP 状态", [["any", "有状态观测"], ["2xx", "2xx 成功"], ["4xx", "4xx 客户端错误"], ["5xx", "5xx 服务端错误"], ["0", "未收到 HTTP 响应"], ["other", "其他状态（含 1xx、3xx）"], ...codes])}</div>
    <details class="ce-more"><summary>更多条件</summary><div class="ce-fields">
    ${select("group", "探针组", [...groups].sort())}${select("layer", "探针分层", [["core", "核心协议兼容"], ["edge", "边缘特性与严格校验"], ["platform", "1P 平台特性"], ["auto", "自动字段探测"]])}${select("outcome", "结果分组", [["passed", "符合预期"], ["expected", "按预期拒绝"], ["difference", "有差异"], ["refused", "接入受阻"], ["pending", "待核或仅观察"], ["skipped", "已跳过"]])}
    ${select("sev", "影响等级", [["S1", "S1 流程"], ["S2", "S2 行为"], ["S3", "S3 结构"], ["S4", "S4 低影响"]])}${select("tier", "证据类型", [["deterministic", "规则检查"], ["baseline_diff", "基线对照"], ["behavioral", "行为采样"]])}
    ${select("timing", "耗时样本", [["total", "总耗时"], ["ttfb", "首字节"], ["stream", "有流式计时"], ["buffered", "疑似集中缓冲"]])}${select("wire", "结构核对", [["match", "样本匹配"], ["fail", "样本不匹配"]])}
    <label>规则索引<input type="number" name="rule" min="0" step="1" placeholder="从 0 开始"></label><label>轮次<input type="number" name="turn" min="1" step="1" placeholder="从 1 开始"></label>
    </div></details><div class="ce-actions"><label><input type="checkbox" name="hide200" value="1"> 隐藏纯 HTTP 200 用例（多轮含其他状态的保留）</label>
    <button type="submit" data-ce-apply>应用筛选</button><a href="#review">清除筛选</a></div>
  </form><div class="ce-active" aria-label="当前筛选"></div><p class="ce-count" role="status" tabindex="-1"></p>
  <div class="ce-list"></div><nav class="ce-pages" aria-label="用例分页"></nav>
  <noscript>离线用例调查需要启用 JavaScript。本页不需要网络连接。</noscript>
  <script type="application/json" class="ce-data">${data}</script></section>`;
}

export const caseExplorerCss = `
.case-explorer{min-width:0;overflow-wrap:anywhere;scroll-margin-top:4.5rem;line-height:1.5}
.case-explorer [hidden]{display:none!important}.case-explorer h2,.case-explorer h4,.case-explorer h5{margin:.6em 0}.case-explorer a{color:var(--accent,LinkText);text-decoration:underline}
.case-explorer .ce-form{border-block:1px solid var(--line,#aaa);margin:.6em 0;padding:.75em 0}.ce-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(9.5rem,100%),1fr));gap:.5rem}
.case-explorer .ce-fields label{display:grid;align-content:start;gap:.2em;font-size:.88em}.ce-fields input,.ce-fields select{width:100%;min-width:0;box-sizing:border-box;font:inherit;padding:.3em}
.case-explorer button,.case-explorer select,.case-explorer summary{cursor:pointer}.case-explorer button{font:inherit;color:inherit}.case-explorer .ce-more{margin:.4em 0;border:0}.ce-actions,.ce-pages,.ce-active{display:flex;flex-wrap:wrap;align-items:center;gap:.35em 1em}.ce-active{font-size:.88em}.ce-count{font-weight:650;font-variant-numeric:tabular-nums}
.case-explorer .ce-case{padding:.5em 0;border:0;border-top:1px solid var(--line,#aaa)}.case-explorer .ce-case>summary{color:inherit;font-weight:600;font-size:1em;scroll-margin-top:4.5rem}.ce-id{font: .88em ui-monospace,monospace}.ce-meta{display:block;text-wrap:pretty;font-weight:400;font-size:.88em;margin-top:.2em}.ce-label{margin-inline-end:.65em;color:var(--accent,#216271)}
.case-explorer .ce-turn{border-inline-start:2px solid var(--line,#aaa);padding-inline-start:.8em;margin:1em 0;scroll-margin-top:4.5rem}.case-explorer .ce-hit{border-color:var(--accent,#216271)}.case-explorer .ce-hit>h5{color:var(--accent,LinkText)}
.case-explorer dl{margin:.45em 0}.case-explorer dl>div{display:grid;grid-template-columns:6.5em minmax(0,1fr);gap:.5em;padding:.15em 0}.case-explorer dt{font-weight:600}.case-explorer dd{margin:0;min-width:0;white-space:pre-line}.ce-pages{padding:.65em 0}.case-explorer :focus-visible{outline:2px solid var(--accent,Highlight);outline-offset:2px}
.case-explorer [tabindex="-1"]{scroll-margin-top:4.5rem}.ce-pages input[type="number"]{width:5em;font:inherit}.ce-pages form{margin:0}
@media(max-width:500px){.ce-search{grid-column:1/-1}.case-explorer dl>div{display:block}.case-explorer dd{margin-bottom:.5em}}
`;