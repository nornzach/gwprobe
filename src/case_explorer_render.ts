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
  const multiTarget = targets.size > 1;
  return `<section class="case-explorer" id="review" data-desktop="${interactive ? 1 : 0}" aria-label="用例调查">
  <h2 tabindex="-1">用例明细与报错定位</h2><a data-ce-return hidden>返回来源</a>
  <div class="ce-quick-tabs" role="group" aria-label="快捷筛选"></div>
  <form class="ce-form" role="search" aria-label="筛选用例">
    <div class="ce-fields"><label class="ce-search">搜索<input type="search" name="q" placeholder="探针编号、标题、功能或报错关键词"></label>
    ${multiTarget ? select("target", "目标", [...targets].sort()) : ""}${select("protocol", "协议", Object.entries(protocol))}${select("verdict", "用例结论", verdicts)}
    ${select("http", "HTTP 状态", [["any", "有状态观测"], ["2xx", "2xx 成功"], ["4xx", "4xx 客户端错误"], ["5xx", "5xx 服务端错误"], ["0", "未收到 HTTP 响应"], ["other", "其他状态（含 1xx、3xx）"], ...codes])}</div>
    <details class="ce-more"><summary>更多条件</summary><div class="ce-fields">
    ${!multiTarget ? select("target", "目标", [...targets].sort()) : ""}${select("group", "探针组", [...groups].sort())}${select("layer", "探针分层", [["core", "核心协议兼容"], ["edge", "边缘特性与严格校验"], ["platform", "1P 平台特性"], ["auto", "自动字段探测"]])}${select("outcome", "结果分组", [["passed", "符合预期"], ["expected", "按预期拒绝"], ["difference", "有差异"], ["refused", "接入受阻"], ["pending", "待核或仅观察"], ["skipped", "已跳过"]])}
    ${select("sev", "影响等级", [["S1", "S1 流程"], ["S2", "S2 行为"], ["S3", "S3 结构"], ["S4", "S4 低影响"]])}${select("tier", "证据类型", [["deterministic", "规则检查"], ["baseline_diff", "基线对照"], ["behavioral", "行为采样"]])}
    ${select("timing", "耗时样本", [["total", "总耗时"], ["ttfb", "首字节"], ["stream", "有流式计时"], ["buffered", "疑似集中缓冲"]])}${select("wire", "结构核对", [["match", "样本匹配"], ["fail", "样本不匹配"]])}
    <label>规则索引<input type="number" name="rule" min="0" step="1" placeholder="从 0 开始"></label><label>轮次<input type="number" name="turn" min="1" step="1" placeholder="从 1 开始"></label>
    </div></details><div class="ce-actions"><label><input type="checkbox" name="hide200" value="1"> 隐藏纯 HTTP 200 用例（多轮含其他状态的保留）</label>
    <button type="submit" data-ce-apply>应用筛选</button><a href="#review">清除筛选</a></div>
  </form><div class="ce-active" role="group" aria-label="当前筛选"></div><p class="ce-count" role="status" tabindex="-1"></p>
  <div class="ce-list"></div><nav class="ce-pages" aria-label="用例分页"></nav>
  <noscript>离线用例调查需要启用 JavaScript。本页不需要网络连接。</noscript>
  <script type="application/json" class="ce-data">${data}</script></section>`;
}

export const caseExplorerCss = `
.case-explorer{min-width:0;overflow-wrap:anywhere;scroll-margin-top:calc(var(--top-h,56px) + 72px);line-height:1.6;font-size:var(--fs-base,14px)}
.case-explorer [hidden]{display:none!important}
.case-explorer h2{margin:0 0 8px;font-size:var(--fs-lg,20px);font-weight:600;letter-spacing:-0.01em}
.case-explorer h4,.case-explorer h5{margin:10px 0 6px;font-size:var(--fs-base,14px);font-weight:600}
.case-explorer a{color:var(--accent,#2f5bea);text-underline-offset:2px}
.case-explorer .ce-quick-tabs{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
.case-explorer .ce-qtab{display:inline-flex;align-items:center;gap:4px;padding:5px 12px;border-radius:var(--r-pill,999px);background:var(--surface-2,#f7f8fb);font-size:var(--fs-sm,13px);text-decoration:none;color:var(--ink-2,#3d444e);transition:background 120ms ease,color 120ms ease}
.case-explorer .ce-qtab:hover{background:var(--surface-3,#eceff4)}
.case-explorer .ce-qtab[aria-current="true"]{background:var(--accent-tint,#e6ebfd);color:var(--accent,#2f5bea);font-weight:600}
.case-explorer .ce-qtab.bad{background:var(--bad-tint,#fdecec);color:var(--bad-fg,#b91c1c)}
.case-explorer .ce-form{background:var(--surface,#fff);border-radius:var(--r-lg,10px);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05));margin:12px 0;padding:14px 16px}
.ce-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(11rem,100%),1fr));gap:10px 12px}
.case-explorer .ce-fields label{display:grid;align-content:start;gap:5px;font-size:var(--fs-sm,13px);font-weight:500;color:var(--ink-2,#3d444e)}
.ce-fields input,.ce-fields select{width:100%;min-width:0;box-sizing:border-box;font:inherit;font-size:var(--fs-base,14px);font-weight:400;padding:8px 10px;min-height:36px;border:1px solid var(--line,#e2e6ec);background:var(--surface-2,#f7f8fb);color:var(--ink,#15181d);border-radius:var(--r-md,8px)}
.ce-fields select{appearance:none;padding-right:30px;cursor:pointer;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%23808a97' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6.5 8 10.5l4-4'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 9px center;background-size:15px}
.ce-fields input:focus,.ce-fields select:focus{outline:none;border-color:var(--accent,#2f5bea);background:var(--surface,#fff);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent,#2f5bea) 18%,transparent)}
.case-explorer button,.case-explorer select,.case-explorer summary{cursor:pointer}
.case-explorer button{font:inherit;font-size:var(--fs-sm,13px);font-weight:500;color:var(--ink,#15181d);border:0;background:var(--surface-2,#f7f8fb);padding:7px 13px;border-radius:var(--r-md,8px);transition:background 120ms ease}
.case-explorer button:hover{background:var(--surface-3,#eceff4)}
.case-explorer button[data-ce-apply]{background:var(--accent,#2f5bea);color:var(--accent-ink,#fff);font-weight:600}
.case-explorer button[data-ce-apply]:hover{background:var(--accent-strong,#2447c4)}
.case-explorer .ce-more{margin:10px 0;border:0;padding:0}
.case-explorer .ce-more>summary{font-size:var(--fs-sm,13px);color:var(--muted,#626a76);font-weight:500}
.ce-actions,.ce-pages,.ce-active{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.ce-actions{margin-top:12px;padding-top:12px;border-top:1px solid var(--line,#e2e6ec)}
.ce-actions label{display:inline-flex;align-items:center;gap:7px;font-size:var(--fs-sm,13px);color:var(--ink-2,#3d444e)}
.ce-actions input[type=checkbox]{width:16px;height:16px;accent-color:var(--accent,#2f5bea)}
.ce-active{font-size:var(--fs-sm,13px);margin:8px 0}
.ce-active a{display:inline-flex;align-items:center;padding:3px 10px;border-radius:var(--r-pill,999px);background:var(--surface-3,#eceff4);color:var(--ink-2,#3d444e);text-decoration:none;font-size:var(--fs-xs,12px)}
.ce-active a:hover{background:var(--bad-tint,#fdecec);color:var(--bad-fg,#b91c1c)}
.ce-count{font-weight:600;font-variant-numeric:tabular-nums;font-size:var(--fs-sm,13px);color:var(--ink-2,#3d444e);margin:10px 0}
.case-explorer .ce-case{padding:12px 14px;margin:8px 0;border-radius:var(--r-lg,10px);background:var(--surface,#fff);box-shadow:var(--shadow-1,0 1px 2px rgb(16 22 32 / .05));border-inline-start:3px solid var(--line-strong,#cfd6df)}
.case-explorer .ce-case[data-verdict="access"],.case-explorer .ce-case[data-sev="S1"],.case-explorer .ce-case[data-sev="S2"]{border-inline-start-color:var(--bad-solid,#dc2626)}
.case-explorer .ce-case[data-verdict="setup"],.case-explorer .ce-case[data-sev="S3"]{border-inline-start-color:var(--warn-solid,#d97706)}
.case-explorer .ce-case[data-verdict="pass"],.case-explorer .ce-case[data-verdict="expected"]{border-inline-start-color:var(--ok-solid,#16a34a)}
.case-explorer .ce-case>summary{color:inherit;font-weight:600;font-size:var(--fs-base,14px);scroll-margin-top:calc(var(--top-h,56px) + 72px);list-style-position:outside}
.case-explorer .ce-sum-row{display:inline-flex;flex-wrap:wrap;align-items:center;gap:7px;vertical-align:middle}
.ce-badge{display:inline-flex;align-items:center;padding:2px 9px;border-radius:var(--r-pill,999px);font-size:var(--fs-xs,12px);font-weight:600;background:var(--accent-tint,#e6ebfd);color:var(--accent,#2f5bea)}
.ce-case[data-verdict="access"] .ce-badge,.ce-case[data-sev="S1"] .ce-badge,.ce-case[data-sev="S2"] .ce-badge{background:var(--bad-tint,#fdecec);color:var(--bad-fg,#b91c1c)}
.ce-case[data-verdict="pass"] .ce-badge,.ce-case[data-verdict="expected"] .ce-badge{background:var(--ok-tint,#e7f6ec);color:var(--ok-fg,#146c34)}
.ce-case[data-verdict="setup"] .ce-badge,.ce-case[data-sev="S3"] .ce-badge{background:var(--warn-tint,#fdf1e3);color:var(--warn-fg,#92400e)}
.case-explorer .sev{display:inline-flex;align-items:center;justify-content:center;min-width:28px;min-height:21px;padding:2px 7px;border-radius:var(--r-sm,6px);font-size:var(--fs-xs,12px);font-weight:700}
.case-explorer .sev.S1{background:var(--bad-tint,#fdecec);color:var(--bad-fg,#b91c1c)}
.case-explorer .sev.S2{background:var(--warn-tint,#fdf1e3);color:var(--warn-fg,#92400e)}
.case-explorer .sev.S3{background:color-mix(in srgb,var(--s3,#ca8a04) 16%,var(--surface,#fff));color:var(--warn-fg,#92400e)}
.case-explorer .sev.S4{background:var(--mute-tint,#eef1f5);color:var(--mute-fg,#475569)}
.ce-layer{display:inline-flex;padding:1px 7px;border-radius:var(--r-sm,6px);font-size:var(--fs-xs,12px);font-weight:500;background:var(--surface-3,#eceff4);color:var(--muted,#626a76)}
.ce-id{font-family:var(--mono,ui-monospace,monospace);font-size:var(--fs-xs,12px);color:var(--muted,#626a76);font-weight:400}
.ce-meta{display:block;text-wrap:pretty;font-weight:400;font-size:var(--fs-sm,13px);color:var(--muted,#626a76);margin-top:5px}
.ce-preview{display:block;font-weight:400;font-size:var(--fs-sm,13px);margin-top:5px;color:var(--ink-2,#3d444e)}
.case-explorer .ce-turn{border-inline-start:2px solid var(--line,#e2e6ec);padding-inline-start:14px;margin:14px 0;scroll-margin-top:calc(var(--top-h,56px) + 72px)}
.case-explorer .ce-hit{border-color:var(--accent,#2f5bea)}
.case-explorer .ce-hit>h5{color:var(--accent,#2f5bea)}
.case-explorer dl{margin:8px 0}
.case-explorer dl>div{display:grid;grid-template-columns:7em minmax(0,1fr);gap:10px;padding:4px 0}
.case-explorer dt{font-weight:600;color:var(--ink-2,#3d444e);font-size:var(--fs-sm,13px)}
.case-explorer dd{margin:0;min-width:0;white-space:pre-line;font-size:var(--fs-base,14px)}
.ce-pages{padding:12px 0;font-size:var(--fs-sm,13px)}
.ce-pages a{display:inline-flex;padding:5px 11px;border-radius:var(--r-md,8px);background:var(--surface-2,#f7f8fb);text-decoration:none;color:var(--ink-2,#3d444e)}
.ce-pages a:hover{background:var(--accent-tint,#e6ebfd);color:var(--accent,#2f5bea)}
.case-explorer :focus-visible{outline:2px solid var(--accent,#2f5bea);outline-offset:2px}
.case-explorer [tabindex="-1"]{scroll-margin-top:calc(var(--top-h,56px) + 72px)}
.ce-pages input[type="number"]{width:5.5em;font:inherit;font-size:var(--fs-sm,13px);padding:6px 8px;border:1px solid var(--line,#e2e6ec);background:var(--surface-2,#f7f8fb);border-radius:var(--r-md,8px);color:inherit}
.ce-pages form{margin:0;display:inline-flex;align-items:center;gap:6px}
.ce-pages label{display:inline-flex;align-items:center;gap:6px;font-size:var(--fs-sm,13px);color:var(--muted,#626a76)}
@media(max-width:500px){.ce-search{grid-column:1/-1}.case-explorer dl>div{display:block}.case-explorer dd{margin-bottom:8px}.ce-fields{grid-template-columns:1fr}}
@media print{.case-explorer .ce-form,.ce-quick-tabs,.ce-pages{display:none}.case-explorer .ce-case{box-shadow:none;break-inside:avoid}}
`;