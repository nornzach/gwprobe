// gwprobe 控制台前端：无构建、无依赖。四个页面：运行 / 结果 / 历史 / 目标。
import { $, h, api, toast, safeText, closeModal, icon, emptyState } from "./ui_utils.js";
import { renderTargetsView } from "./ui_targets.js";
import { renderRunView, attachJob } from "./ui_run.js";
import { renderResultsView, openReport, saveAsBaseline, cliScenario } from "./ui_results.js";
import { openDrawer, closeDrawer, renderDrawer } from "./ui_drawer.js";

const PROTO = { openai_chat: "OpenAI Chat Completions", anthropic_messages: "Anthropic Messages", openai_responses: "OpenAI Responses", gemini_generate: "Gemini GenerateContent" };
const PROTO_SHORT = { openai_chat: "Chat", anthropic_messages: "Messages", openai_responses: "Responses", gemini_generate: "Gemini" };
const PROTO_DOC = {
  openai_chat: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
  anthropic_messages: "https://platform.claude.com/docs/en/api/messages",
  openai_responses: "https://developers.openai.com/api/reference/resources/responses/methods/create",
  gemini_generate: "https://aistudio.google.com/api-reference/generate-content/generate-content",
};
const DEFAULT_PATH = { openai_chat: "/v1/chat/completions", anthropic_messages: "/v1/messages", openai_responses: "/v1/responses", gemini_generate: "/v1beta/models/{model}:generateContent" };
const LABEL = {
  ACCEPT_FLIP: "拒绝预期未满足",
  REJECT_FLIP: "成功预期未满足",
  MISSING: "字段缺失",
  EXTRA: "额外字段",
  TYPE_CHANGED: "类型不同",
  ENUM_REMAPPED: "枚举不同",
  ORDER_CHANGED: "顺序不同",
  ID_SHAPE: "标识符命名",
  SEMANTIC_DEGRADED: "行为差异",
  PARAM_IGNORED: "参数效果待核",
  STREAM_GRAMMAR: "流式事件结构",
  STREAM_BUFFERED: "流式片段集中到达",
  USAGE_ARITH: "用量计算",
  REQUEST_REWRITE: "请求改写",
  RESPONSE_REWRITE: "响应改写",
  UPSTREAM_INVALID: "上游校验",
  SIGNATURE_FORGED: "签名被改写",
  LIMIT_DIFF: "实测边界差异",
  INCONCLUSIVE: "证据不足",
};
const COSTS = ["zero", "low", "high"];
const COST_TEXT = { zero: "零成本", low: "低成本", high: "高成本" };
const ORACLE_TEXT = { shape: "形状", baseline_diff: "基线差分", should_fail: "应失败", stat: "统计", timing: "时序" };
const RUN_MODES = {
  run: { title: "网关兼容性", description: "检查网关的请求与响应行为，默认使用通用兼容性套餐。", hint: "支持多个目标和基线对照" },
  agent_eval: { title: "真实 CLI 测试", description: "运行 Claude Code、Codex、opencode 或 pi，检查它完成任务的实际产物。", hint: "每次运行一个客户端和一个任务" },
  selfcheck: { title: "本机 mock 自检", description: "把本机模拟服务同时当作目标和基线，检查 gwprobe 的判定。", hint: "本地执行，无需 API Key" },
};
const RUN_STEPS = ["选择测试", "配置目标", "确认范围"];
const PRESETS = {
  DeepSeek: { name: "deepseek", base_url: "https://api.deepseek.com", protocols: ["openai_chat", "anthropic_messages", "openai_responses"], models: { openai_chat: "deepseek-flash", anthropic_messages: "deepseek-flash", openai_responses: "deepseek-flash" }, paths: { anthropic_messages: "/anthropic/v1/messages" }, api_key_env: "DEEPSEEK_API_KEY" },
  OpenRouter: { name: "openrouter", base_url: "https://openrouter.ai/api", protocols: ["openai_chat", "openai_responses"], models: {}, paths: {}, api_key_env: "OPENROUTER_API_KEY" },
  OpenAI: { name: "openai", base_url: "https://api.openai.com", protocols: ["openai_chat", "openai_responses"], models: {}, paths: {}, api_key_env: "OPENAI_API_KEY" },
  Anthropic: { name: "anthropic", base_url: "https://api.anthropic.com", protocols: ["anthropic_messages"], models: { anthropic_messages: "claude-sonnet-5-5" }, paths: {}, api_key_env: "ANTHROPIC_API_KEY", anthropic_version: "2023-06-01" },
  "Gemini 原生": { name: "gemini", base_url: "https://generativelanguage.googleapis.com", protocols: ["gemini_generate"], models: { gemini_generate: "gemini-3.6-flash" }, paths: {}, api_key_env: "GEMINI_API_KEY" },
  "Gemini 兼容层": { name: "gemini-compat", base_url: "https://generativelanguage.googleapis.com", protocols: ["openai_chat"], models: {}, paths: { openai_chat: "/v1beta/openai/chat/completions" }, api_key_env: "GEMINI_API_KEY" },
  "new-api（本地）": { name: "newapi", base_url: "http://127.0.0.1:3000", protocols: ["openai_chat", "anthropic_messages", "openai_responses"], models: {}, paths: {}, api_key_env: "NEWAPI_KEY" },
  "CLIProxyAPI（本地）": { name: "cliproxy", base_url: "http://127.0.0.1:8317", protocols: ["openai_chat", "anthropic_messages", "openai_responses"], models: {}, paths: {}, api_key_env: "CLIPROXY_KEY" },
  "LiteLLM（本地）": { name: "litellm", base_url: "http://127.0.0.1:4000", protocols: ["openai_chat", "anthropic_messages", "openai_responses"], models: {}, paths: {}, api_key_env: "LITELLM_KEY" },
};

const store = {
  get(k, d) {
    try {
      return JSON.parse(localStorage.getItem("gwprobe:" + k)) ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem("gwprobe:" + k, JSON.stringify(v));
    } catch {}
  },
};

const S = {
  tab: store.get("tab", "run"),
  config: null,
  sel: {
    targets: new Set(store.get("targets", [])),
    protocols: new Set(store.get("protocols", store.get("quick_protocols", ["openai_chat"]))),
    probes: store.get("probes", null) ? new Set(store.get("probes", [])) : null,
    baseline: store.get("baseline", ""),
    maxCost: store.get("maxCost", "low"),
    concurrency: store.get("concurrency", 4),
    groupTest: store.get("groupTest", false),
  },
  quick: {
    url: store.get("quick_url", ""),
    apiKey: "",
    model: store.get("quick_model", ""),
    pricing: store.get("quick_pricing", { prompt: "", completions: "", cache_read: "", cache_write: "" }),
    modelPricingCache: store.get("model_pricing_cache", {}),
    fetchedPricing: {},
    modelsList: [],
    showKey: false,
    fetchingModels: false,
  },
  run: { step: 0, kind: "", preset: "compatibility", source: "inline", agent: "claude", level: "default", scenario: "config-port", target: "", localProtocols: new Set(Object.keys(PROTO)), pricingOverrides: {}, review: null, busy: false, error: "" },
  job: null,
  report: null,
  reportName: store.get("reportName", null),
  technicalOpen: false,
  reports: [],
  baselines: [],
  drawer: null,
  drawerTurn: 0,
  drawerTab: "summary",
  edit: null,
  history: { q: "", sort: "new" },
  historyLoading: false,
  historyError: "",
  reportLoading: false,
};
const saveSel = () => {
  store.set("targets", [...S.sel.targets]);
  store.set("protocols", [...S.sel.protocols]);
  store.set("probes", S.sel.probes ? [...S.sel.probes] : null);
  store.set("baseline", S.sel.baseline);
  store.set("maxCost", S.sel.maxCost);
  store.set("concurrency", S.sel.concurrency);
  store.set("groupTest", S.sel.groupTest);
};

// ---------- 通用渲染 ----------

const card = (title, body, extra) => h("section", { class: "card" }, h("h2", {}, title, extra ? h("span", { class: "sp" }, extra) : null), h("div", { class: "body" }, body));
const sevBadge = (s) => h("span", { class: `sev ${s}` }, s);
const labelChip = (l) => h("span", { class: "chip", title: l }, LABEL[l] ?? l);
const cellKey = (r) => JSON.stringify([r.target, r.protocol]);
const protocolName = (id) => Object.hasOwn(PROTO, id) ? PROTO[id] : "协议未记录";
const protocolLink = (id) => Object.hasOwn(PROTO_DOC, id)
  ? h("a", { href: PROTO_DOC[id], target: "_blank", rel: "noopener noreferrer" }, protocolName(id))
  : protocolName(id);

// ---------- 顶栏 ----------

// 打印前展开折叠的证据、打印后恢复，否则纸面会丢掉全部用例内容。
const printOpened = [];
addEventListener("beforeprint", () => {
  printOpened.length = 0;
  for (const d of document.querySelectorAll("details:not([open])")) { d.open = true; printOpened.push(d); }
});
addEventListener("afterprint", () => {
  for (const d of printOpened) d.open = false;
  printOpened.length = 0;
});

const THEMES = [["light", "浅色", "sun"], ["system", "跟随系统", "monitor"], ["dark", "深色", "moon"]];
let themeGen = 0;
function applyTheme(mode) {
  const root = document.documentElement;
  const gen = ++themeGen;
  root.dataset.themeSwitching = "";
  if (mode === "light" || mode === "dark") root.dataset.theme = mode;
  else delete root.dataset.theme;
  requestAnimationFrame(() => requestAnimationFrame(() => { if (gen === themeGen) delete root.dataset.themeSwitching; }));
}
function renderTheme() {
  const current = store.get("theme", "system");
  applyTheme(current);
  $("#theme").replaceChildren(...THEMES.map(([mode, label, glyph]) => h("button", {
    type: "button", title: label, "aria-label": label, "aria-pressed": current === mode ? "true" : "false",
    onclick: () => { store.set("theme", mode); renderTheme(); },
  }, icon(glyph))));
}

const NAV_ICONS = { run: "network", results: "doc", history: "history", targets: "target" };
let navTab = null;
function renderNav() {
  const tabs = [
    ["run", "运行"],
    ["results", "结果"],
    ["history", "历史"],
    ["targets", "目标"],
  ];
  // SSE 每条事件都会调用这里；重建导航会销毁键盘焦点，只在切换页签时重建。
  if (navTab !== S.tab) {
    navTab = S.tab;
    $("#nav").replaceChildren(...tabs.map(([k, t]) => h("button", {
      class: S.tab === k ? "on" : "", "aria-current": S.tab === k ? "page" : null, onclick: () => go(k),
    }, icon(NAV_ICONS[k]), t)));
  }
  const j = S.job;
  const pillWrap = $("#jobpill");
  const pillFocused = pillWrap.contains(document.activeElement);
  pillWrap.replaceChildren(...[
    window.gwprobeDesktop?.isDesktop
      ? h("button", { class: "btn sm", style: "margin-right:8px", onclick: () => window.gwprobeDesktop.openReportsFolder() }, "打开报告目录")
      : null,
    j
      ? h(
          "button",
          { type: "button", class: "pill", onclick: () => go("run") },
          h("span", { class: `dot ${j.status === "running" ? "live" : j.status === "done" ? "ok" : "bad"}` }),
          j.status === "running" ? j.kind === "agent_eval" ? "CLI 执行中" : `运行中 ${j.index}/${j.total || "…"}` : j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : "出错",
        )
      : null,
  ].filter(Boolean));
  if (pillFocused) pillWrap.querySelector(".pill")?.focus({ preventScroll: true });
}

function go(tab, push = true) {
  if (S.drawer) closeDrawer(ctx);
  closeModal();
  S.tab = tab;
  store.set("tab", tab);
  if (push) history.pushState({ gwprobeTab: tab }, "", tab === "results" && /^#review(?:\?|$)/.test(location.hash) ? location.hash : `#${tab}`);
  render();
  if (tab === "history") loadHistory();
}

function activateReview() {
  if (S.tab === "results" || !S.report?.insights?.customer_html || !/^#review(?:\?|$)/.test(location.hash)) return false;
  go("results");
  return true;
}
window.addEventListener("hashchange", activateReview, { capture: true });
window.addEventListener("popstate", (e) => {
  const t = e.state?.gwprobeTab;
  if (t && t !== S.tab) go(t, false);
});

// ---------- 历史页 ----------

async function loadHistory() {
  S.historyLoading = true;
  S.historyError = "";
  if (S.tab === "history") render();
  try {
    // 报告与基线各自降级：基线读取失败不应连带丢掉运行记录列表。
    const [rep, base] = await Promise.allSettled([api("/api/reports"), api("/api/baselines")]);
    if (rep.status === "fulfilled") S.reports = rep.value;
    else {
      S.historyError = rep.reason?.message ?? String(rep.reason);
      toast(S.historyError, true);
    }
    if (base.status === "fulfilled") S.baselines = base.value;
    else toast("基线快照列表读取失败，本次先不显示基线。", true);
  } finally {
    S.historyLoading = false;
    if (S.tab === "history") render();
  }
}

function viewHistory() {
  const f = S.history;
  const docker = S.reports.filter((r) => r.agent_eval);
  const probeReports = S.reports.filter((r) => !r.agent_eval);
  const count = h("span", { class: "history-count", role: "status" });
  const listWrap = h("div", {});
  const cliWrap = h("div", {});
  const search = h("input", { type: "search", placeholder: "搜索报告名、目标或基线", "aria-label": "搜索历史", value: f.q, oninput: (e) => { f.q = e.target.value; refresh(); } });

  const matches = (r) => {
    const q = f.q.trim().toLowerCase();
    const cliTitle = r.agent_eval ? `${S.config?.agent_eval_agents?.[r.agent_eval.agent]?.title ?? ""} ${cliScenario(r.agent_eval.scenario, S.config)?.title ?? ""}` : "";
    return !q || `${r.name} ${(r.targets ?? []).join(" ")} ${r.baseline ?? ""} ${r.agent_eval?.target ?? ""} ${cliTitle}`.toLowerCase().includes(q);
  };
  const sortRows = (rows) => rows.sort((a, b) => f.sort === "runs"
    ? (b.runs ?? 0) - (a.runs ?? 0)
    : f.sort === "old" ? new Date(a.started) - new Date(b.started) : new Date(b.started) - new Date(a.started));

  function refresh() {
    const rows = sortRows(probeReports.filter(matches));
    count.textContent = probeReports.length ? `显示 ${rows.length} / ${probeReports.length} 次运行` : "";
    listWrap.replaceChildren(rows.length
      ? h("div", { class: "table-scroll" }, h("table", { class: "plain" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "时间"), h("th", { scope: "col" }, "目标"), h("th", { scope: "col" }, "基线"),
          h("th", { class: "num", scope: "col" }, "运行数"), h("th", { class: "num", scope: "col" }, "操作"))),
        h("tbody", {}, rows.map((r) => h("tr", { class: "click", title: r.name, onclick: () => openReport(r.name, ctx) },
          h("td", {}, h("div", { class: "report-name" }, new Date(r.started).toLocaleString()), h("div", { class: "small muted" }, r.name),
            r.cancelled ? h("span", { class: "chip bad" }, "已取消") : null),
          h("td", {}, h("div", { class: "row" }, ...(r.targets ?? []).map((t) => h("span", { class: "chip" }, safeText(t))))),
          h("td", { class: "small muted" }, safeText(r.baseline) || "—"),
          h("td", { class: "num mono" }, r.runs),
          h("td", {}, h("div", { class: "cell-actions" },
            h("button", { class: "btn sm", onclick: (e) => { e.stopPropagation(); openReport(r.name, ctx); } }, "打开报告"),
            r.targets?.length ? h("button", { class: "btn sm link", onclick: (e) => { e.stopPropagation(); saveAsBaseline(r.name, r.targets, ctx); } }, "存为基线") : null)))))))
      : S.historyError
        ? emptyState("读不到本机运行记录", S.historyError, h("button", { class: "btn sm", onclick: () => loadHistory() }, "重试"), "alert")
        : S.historyLoading
          ? h("p", { class: "small muted", role: "status" }, "正在读取本机运行记录…")
          : probeReports.length
            ? emptyState("没有匹配的运行", "换个关键词，或清空搜索条件。", h("button", { class: "btn sm", onclick: () => { f.q = ""; search.value = ""; refresh(); } }, "清空搜索"), "search")
            : emptyState("还没有历史结果", "在「运行」页跑一次测试，结果会自动出现在这里。", h("button", { class: "btn sm primary", onclick: () => go("run") }, "去运行"), "history"));

    const cliRows = sortRows(docker.filter(matches));
    cliWrap.replaceChildren(...(cliRows.length ? cliRows.map(({ agent_eval: r, name }) => h("div", {
      class: "target-item", role: "button", tabindex: "0", onclick: () => openReport(name, ctx),
      onkeydown: (e) => { if (e.target !== e.currentTarget) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openReport(name, ctx); } },
    },
      h("div", { class: "name" }, h("span", { class: `dot ${r.status === "passed" ? "ok" : "bad"}` }), S.config.agent_eval_agents[r.agent]?.title ?? r.agent),
      h("div", { class: "small muted" }, `${r.status === "passed" ? "任务通过" : "任务未通过"} · ${safeText(r.target)} · ${cliScenario(r.scenario, S.config)?.title ?? safeText(r.scenario)}`),
      h("div", { class: "report-sub" }, new Date(r.started).toLocaleString()))) : [h("p", { class: "small muted" }, S.historyLoading ? "正在读取 CLI 运行记录…" : "没有匹配的 CLI 运行。")]));
  }

  const sort = h("select", { "aria-label": "排序", onchange: (e) => { f.sort = e.target.value; refresh(); } },
    h("option", { value: "new" }, "最新优先"), h("option", { value: "old" }, "最早优先"), h("option", { value: "runs" }, "运行数最多"));
  sort.value = f.sort;

  const baselines = S.baselines.length
    ? h("div", { class: "table-scroll" }, h("table", { class: "plain" },
      h("thead", {}, h("tr", {}, ...["名称", "目标", "创建时间", "用例数", "来源"].map((t) => h("th", { scope: "col" }, t)))),
      h("tbody", {}, S.baselines.map((b) => h("tr", {},
        h("td", { class: "mono" }, b.name), h("td", {}, b.target),
        h("td", { class: "small" }, b.created ? new Date(b.created).toLocaleString() : ""),
        h("td", { class: "num mono" }, b.runs), h("td", { class: "small muted" }, b.from_report ?? ""))))))
    : S.historyError ? h("div", { class: "notice bad" }, `读不到基线快照：${S.historyError}`, h("button", { class: "btn sm", style: "margin-left:8px", onclick: () => loadHistory() }, "重试"))
      : S.historyLoading ? h("p", { class: "small muted", role: "status" }, "正在读取基线快照…")
        : probeReports.length ? h("p", { class: "small muted" }, "还没有基线快照。在上面的某次结果上点「存为基线」。")
          : h("p", { class: "small muted" }, "还没有基线快照。先去「运行」页跑一次，再在结果上点「存为基线」。");

  refresh();
  return h("div", {},
    h("div", { class: "page-head" }, h("div", { class: "grow" }, h("h1", {}, "历史"), h("p", {}, "本机保存的运行记录与基线快照。"))),
    card("运行记录", h("div", {}, h("div", { class: "history-toolbar" }, search, sort, count), listWrap),
      h("button", { class: "btn sm", onclick: loadHistory }, icon("refresh"), "刷新")),
    docker.length ? card("真实 CLI 运行", cliWrap) : null,
    card("基线快照", baselines));
}

// ---------- 入口 ----------

const ctx = {
  S, PROTO, PROTO_SHORT, PROTO_DOC, DEFAULT_PATH, LABEL, COSTS, COST_TEXT, ORACLE_TEXT, RUN_MODES, RUN_STEPS, PRESETS,
  store, saveSel, card, sevBadge, labelChip, cellKey, protocolName, protocolLink,
  render, renderNav, go,
  openReport: (name) => openReport(name, ctx),
  saveAsBaseline: (reportName, targets) => saveAsBaseline(reportName, targets, ctx),
  openDrawer: (probeId, col, turn, twin = false, sample, trial) => openDrawer(probeId, col, turn, twin, sample, trial, ctx),
};

function render() {
  renderNav();
  const main = $("#main");
  const v = S.tab === "results" ? renderResultsView(ctx)
    : S.tab === "history" ? viewHistory()
    : S.tab === "targets" ? renderTargetsView(ctx)
    : renderRunView(ctx);
  main.replaceChildren(v);
  window.gwprobeExplore?.mount(main);
  renderDrawer(ctx);
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && S.drawer) closeDrawer(ctx);
});
$("#scrim").addEventListener("click", () => closeDrawer(ctx));

(async function init() {
  renderTheme();
  try {
    const [cfg, base, cur] = await Promise.allSettled([api("/api/config"), api("/api/baselines"), api("/api/jobs/current")]);
    if (cfg.status !== "fulfilled") throw cfg.reason;
    const config = cfg.value;
    S.config = config;
    S.baselines = base.status === "fulfilled" ? base.value : [];
    if (base.status !== "fulfilled") toast("基线快照列表读取失败，本次先不显示基线。", true);
    const current = cur.status === "fulfilled" ? cur.value : null;
    // 清理已不存在的选中目标
    for (const t of [...S.sel.targets]) if (!config.targets.some((x) => x.name === t)) S.sel.targets.delete(t);
    if (current?.status === "running") attachJob(current.id, current.kind, ctx);
    if (S.reportName) {
      try {
        S.report = await api(`/api/reports/${encodeURIComponent(S.reportName)}/overview`);
      } catch (e) {
        S.reportName = null;
        toast(`上次的报告读取失败：${e.message}`, true);
      }
    }
    history.replaceState({ gwprobeTab: S.tab }, "", location.hash || `#${S.tab}`);
    if (!activateReview()) {
      render();
      if (S.tab === "history") loadHistory();
    }
  } catch (e) {
    $("#main").replaceChildren(emptyState("连接控制台后端失败", e.message, h("button", { class: "btn sm", onclick: () => location.reload() }, "重试"), "alert"));
  }
})();
