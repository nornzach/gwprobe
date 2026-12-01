// gwprobe 控制台前端：无构建、无依赖。四个页面：运行 / 结果 / 历史 / 目标。
import { $, h, api, toast, safeText } from "./ui_utils.js";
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
  ORDER_CHANGED: "顺序改变",
  ID_SHAPE: "标识符命名",
  SEMANTIC_DEGRADED: "行为差异",
  PARAM_IGNORED: "参数效果待核对",
  STREAM_GRAMMAR: "流式语法",
  STREAM_BUFFERED: "流式片段集中到达",
  USAGE_ARITH: "用量计算",
  REQUEST_REWRITE: "请求改写",
  RESPONSE_REWRITE: "响应改写",
  UPSTREAM_INVALID: "上游会拒",
  SIGNATURE_FORGED: "签名伪造",
  LIMIT_DIFF: "边界不同",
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
    localStorage.setItem("gwprobe:" + k, JSON.stringify(v));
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
    modelsList: [],
    showKey: false,
    fetchingModels: false,
  },
  run: { step: 0, kind: "", preset: "compatibility", source: "inline", agent: "claude", level: "default", scenario: "config-port", target: "", localProtocols: new Set(Object.keys(PROTO)), review: null, busy: false, error: "" },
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

const card = (title, body, extra) => h("section", { class: "card" }, h("h3", {}, title, extra ? h("span", { class: "sp" }, extra) : null), h("div", { class: "body" }, body));
const sevBadge = (s) => h("span", { class: `sev ${s}` }, s);
const labelChip = (l) => h("span", { class: "chip", title: l }, LABEL[l] ?? l);
const cellKey = (r) => JSON.stringify([r.target, r.protocol]);
const protocolName = (id) => Object.hasOwn(PROTO, id) ? PROTO[id] : "协议未记录";
const protocolLink = (id) => Object.hasOwn(PROTO_DOC, id)
  ? h("a", { href: PROTO_DOC[id], target: "_blank", rel: "noopener noreferrer" }, protocolName(id))
  : protocolName(id);

// ---------- 顶栏 ----------

function renderNav() {
  const tabs = [
    ["run", "运行"],
    ["results", "结果"],
    ["history", "历史"],
    ["targets", "目标"],
  ];
  $("#nav").replaceChildren(...tabs.map(([k, t]) => h("button", { class: S.tab === k ? "on" : "", onclick: () => go(k) }, t)));
  const j = S.job;
  $("#jobpill").replaceChildren(...[
    window.gwprobeDesktop?.isDesktop
      ? h("button", { class: "btn sm", style: "margin-right:8px", onclick: () => window.gwprobeDesktop.openReportsFolder() }, "打开报告目录")
      : null,
    j
      ? h(
          "span",
          { class: "pill", onclick: () => go("run") },
          h("span", { class: `dot ${j.status === "running" ? "live" : j.status === "done" ? "ok" : "bad"}` }),
          j.status === "running" ? j.kind === "agent_eval" ? "CLI 执行中" : `运行中 ${j.index}/${j.total || "…"}` : j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : "出错",
        )
      : null,
  ].filter(Boolean));
}

function go(tab) {
  S.tab = tab;
  store.set("tab", tab);
  render();
  if (tab === "history") loadHistory();
}

function activateReview() {
  if (S.tab === "results" || !S.report?.insights?.customer_html || !/^#review(?:\?|$)/.test(location.hash)) return false;
  go("results");
  return true;
}
window.addEventListener("hashchange", activateReview, { capture: true });

// ---------- 历史页 ----------

async function loadHistory() {
  try {
    [S.reports, S.baselines] = await Promise.all([api("/api/reports"), api("/api/baselines")]);
    if (S.tab === "history") render();
  } catch (e) {
    toast(e.message, true);
  }
}

function viewHistory() {
  const docker = S.reports.filter((r) => r.agent_eval);
  const probeReports = S.reports.filter((r) => !r.agent_eval);
  const reports = probeReports.length
    ? h(
        "table",
        { class: "plain" },
        h("thead", {}, h("tr", {}, ...["时间", "目标", "基线", "运行数", ""].map((t) => h("th", {}, t)))),
        h(
          "tbody",
          {},
          ...probeReports.map((r) =>
            h(
              "tr",
              {},
              h("td", {}, new Date(r.started).toLocaleString(), r.cancelled ? h("span", { class: "chip", style: "margin-left:6px" }, "已取消") : null),
              h("td", {}, (r.targets ?? []).map(safeText).join("、")),
              h("td", { class: "small" }, safeText(r.baseline) || "—"),
              h("td", { class: "mono" }, r.runs),
              h("td", {}, h("div", { class: "row" }, h("button", { class: "btn sm", onclick: () => openReport(r.name, ctx) }, "打开报告"),
                r.targets?.length ? h("button", { class: "btn sm", onclick: () => saveAsBaseline(r.name, r.targets, ctx) }, "存为基线") : null)),
            ),
          ),
        ),
      )
    : h("div", { class: "empty" }, "还没有历史结果。");
  const baselines = S.baselines.length
    ? h("table", { class: "plain" }, h("thead", {}, h("tr", {}, ...["名称", "目标", "创建时间", "条数", "来源"].map((t) => h("th", {}, t)))), h("tbody", {}, ...S.baselines.map((b) => h("tr", {}, h("td", { class: "mono" }, b.name), h("td", {}, b.target), h("td", {}, b.created ? new Date(b.created).toLocaleString() : ""), h("td", { class: "mono" }, b.runs), h("td", { class: "small muted" }, b.from_report ?? "")))))
    : h("div", { class: "small muted" }, "还没有基线快照。在上面的某次结果上点「存为基线」。");
  return h("div", {}, card("历史结果", reports, h("button", { class: "btn sm", onclick: loadHistory }, "刷新")),
    docker.length ? card("真实 CLI 历史", docker.map(({ agent_eval: r, name }) => h("div", { class: "row", style: "margin-bottom:8px" },
      h("button", { class: "btn sm", onclick: () => openReport(name, ctx) }, S.config.agent_eval_agents[r.agent]?.title ?? r.agent),
      h("span", {}, `${r.status === "passed" ? "任务通过" : "任务未通过"} · ${safeText(r.target)} · ${cliScenario(r.scenario, S.config)?.title ?? safeText(r.scenario)} · ${new Date(r.started).toLocaleString()}`)))) : null,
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
  try {
    const [config, baselines, current] = await Promise.all([api("/api/config"), api("/api/baselines"), api("/api/jobs/current")]);
    S.config = config;
    S.baselines = baselines;
    // 清理已不存在的选中目标
    for (const t of [...S.sel.targets]) if (!config.targets.some((x) => x.name === t)) S.sel.targets.delete(t);
    if (current?.status === "running") attachJob(current.id, current.kind, ctx);
    if (S.reportName) {
      try {
        S.report = await api(`/api/reports/${encodeURIComponent(S.reportName)}/overview`);
      } catch {
        S.reportName = null;
      }
    }
    if (!activateReview()) {
      render();
      if (S.tab === "history") loadHistory();
    }
  } catch (e) {
    $("#main").replaceChildren(h("div", { class: "empty" }, h("b", {}, "连接控制台后端失败"), e.message));
  }
})();
