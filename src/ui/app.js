// gwprobe 控制台前端：无构建、无依赖。四个页面：运行 / 结果 / 历史 / 目标。
const $ = (s, el = document) => el.querySelector(s);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "html") el.innerHTML = v;
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", "x-gwprobe": "1", ...(opts.headers || {}) } });
  const t = await r.text();
  const j = t ? JSON.parse(t) : null;
  if (!r.ok) throw new Error(j?.error || r.statusText);
  return j;
}
function toast(msg, err = false) {
  const el = h("div", { class: err ? "err" : "" }, msg);
  $("#toast").append(el);
  setTimeout(() => el.remove(), err ? 6000 : 3500);
}

const PROTO = { openai_chat: "OpenAI Chat", anthropic_messages: "Anthropic Messages", openai_responses: "OpenAI Responses", gemini_generate: "Gemini generateContent" };
const PROTO_SHORT = { openai_chat: "Chat", anthropic_messages: "Messages", openai_responses: "Responses", gemini_generate: "Gemini" };
const DEFAULT_PATH = { openai_chat: "/v1/chat/completions", anthropic_messages: "/v1/messages", openai_responses: "/v1/responses", gemini_generate: "/v1beta/models/{model}:generateContent" };
const SEV = ["S1", "S2", "S3", "S4"];
const SEV_TEXT = { S1: "中断 agent 循环", S2: "静默降级", S3: "形状偏差", S4: "外观差异" };
const LABEL = {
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
const COSTS = ["zero", "low", "high"];
const COST_TEXT = { zero: "零成本", low: "低成本", high: "高成本" };
const ORACLE_TEXT = { shape: "形状", baseline_diff: "基线差分", should_fail: "应失败", stat: "统计", timing: "时序" };
const TIER_ZH = { deterministic: "确定性实锤", baseline_diff: "基线差分", behavioral: "行为采样" };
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
    protocols: new Set(store.get("protocols", Object.keys(PROTO))),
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
    protocols: new Set(store.get("quick_protocols", ["openai_chat"])),
    preset: store.get("quick_preset", "compact"),
    groupTest: store.get("quick_groupTest", false),
    showKey: false,
    fetchingModels: false,
    advancedOpen: store.get("quick_advancedOpen", false),
  },
  job: null,
  report: null,
  reportName: store.get("reportName", null),
  filters: { sev: new Set(SEV), showInc: false, q: "" },
  groupFindings: true,
  view: "findings",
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
  if (S.sel.probes) store.set("probes", [...S.sel.probes]);
  store.set("baseline", S.sel.baseline);
  store.set("maxCost", S.sel.maxCost);
  store.set("concurrency", S.sel.concurrency);
};

// ---------- 通用渲染 ----------

function jsonView(v) {
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return h("pre", { class: "code" }, v);
    }
  }
  const s = JSON.stringify(v, null, 2) ?? "undefined";
  const esc = s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  const html = esc.replace(/("(\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g, (m) => {
    let c = "n";
    if (m.startsWith('"')) c = m.endsWith(":") ? "k" : "s";
    else if (m === "true" || m === "false") c = "b";
    else if (m === "null") c = "z";
    return `<span class="${c}">${m}</span>`;
  });
  return h("pre", { class: "json", html });
}
const card = (title, body, extra) => h("section", { class: "card" }, h("h3", {}, title, extra ? h("span", { class: "sp" }, extra) : null), h("div", { class: "body" }, body));
const sevBadge = (s) => h("span", { class: `sev ${s}` }, s);
const labelChip = (l) => h("span", { class: "chip", title: l }, LABEL[l] ?? l);
const cellKey = (r) => `${r.target}/${r.protocol}`;
function modal(title, body, onOk, okText = "确定") {
  const m = $("#modal");
  const close = () => {
    m.hidden = true;
    m.replaceChildren();
  };
  m.replaceChildren(
    h(
      "div",
      { class: "box" },
      h("h3", {}, title),
      body,
      h(
        "div",
        { class: "row", style: "justify-content:flex-end;margin-top:16px" },
        h("button", { class: "btn", onclick: close }, "取消"),
        h(
          "button",
          {
            class: "btn primary",
            onclick: async () => {
              try {
                await onOk();
                close();
              } catch (e) {
                toast(e.message, true);
              }
            },
          },
          okText,
        ),
      ),
    ),
  );
  m.hidden = false;
}

function svg(tag, attrs, ...kids) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v != null && v !== false) el.setAttribute(k, String(v));
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function summarize(run) {
  const turns = run.turns ?? [];
  const err = turns.find((t) => !t.ir.ok)?.ir.error;
  return {
    statuses: turns.map((t) => t.exchange.status),
    tool_calls: turns.map((t) => t.ir.tool_calls.length),
    finish: turns.at(-1)?.ir.finish_raw,
    error: err ? `${err.type ?? ""} ${err.message ?? ""}`.trim() : undefined,
    reasoning: turns.map((t) => t.ir.reasoning_field).find(Boolean),
    grammar: turns.find((t) => t.ir.stream)?.ir.stream.grammar,
    latency: Math.round(turns.reduce((n, t) => n + t.exchange.latency_ms, 0)),
    outcome: run.outcome,
    samples: 1 + (run.samples?.length ?? 0),
  };
}

function toCurl(ex) {
  const hs = Object.entries(ex.request_headers)
    .map(([k, v]) => `-H '${k}: ${v === "***" ? (k === "authorization" ? "Bearer $GWPROBE_KEY" : "$GWPROBE_KEY") : v}'`)
    .join(" \\\n  ");
  return `curl -sS ${ex.request_body.stream ? "-N " : ""}'${ex.url}' \\\n  ${hs} \\\n  -d '${JSON.stringify(ex.request_body).replace(/'/g, "'\\''")}'`;
}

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
          j.status === "running" ? `运行中 ${j.index}/${j.total || "…"}` : j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : "出错",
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

// ---------- 运行页 ----------

function effectiveProbes() {
  const all = S.config?.probes ?? [];
  const allowed = all.filter((p) => COSTS.indexOf(p.cost) <= COSTS.indexOf(S.sel.maxCost));
  return S.sel.probes ? allowed.filter((p) => S.sel.probes.has(p.id)) : allowed;
}
function estimate() {
  const probes = effectiveProbes();
  const targets = (S.config?.targets ?? []).filter((t) => S.sel.targets.has(t.name));
  const live = S.sel.baseline.startsWith("t:") ? S.config.targets.find((t) => t.name === S.sel.baseline.slice(2)) : null;
  let n = 0;
  for (const t of [...targets, ...(live ? [live] : [])]) {
    for (const p of probes) for (const pr of p.protocols) if (S.sel.protocols.has(pr) && t.protocols.includes(pr) && (!p.mock_only || t.upstream_mock)) n += Math.ceil(p.turns / 2) * (p.samples ?? 1);
  }
  return n;
}

function saveQuick() {
  store.set("quick_url", S.quick.url);
  store.set("quick_model", S.quick.model);
  store.set("quick_protocols", [...S.quick.protocols]);
  store.set("quick_preset", S.quick.preset);
  store.set("quick_groupTest", S.quick.groupTest);
  store.set("quick_advancedOpen", S.quick.advancedOpen);
}

function quickNormalizeLocal(raw) {
  let u = String(raw || "").trim().replace(/\/+$/, "");
  let proto;
  const rules = [
    [/\/v1\/chat\/completions$/i, "openai_chat"],
    [/\/v1\/responses$/i, "openai_responses"],
    [/\/v1\/messages$/i, "anthropic_messages"],
    [/\/v1$/i, undefined],
  ];
  for (const [re, pr] of rules) {
    if (re.test(u)) {
      u = u.replace(re, "").replace(/\/+$/, "");
      proto = pr;
      break;
    }
  }
  return { base_url: u, detected_protocol: proto };
}

function quickProbes() {
  const c = S.config;
  if (!c) return [];
  if (S.quick.preset === "__all__") {
    return c.probes.filter((p) => p.cost !== "high" && p.pack !== "auto" && !p.mock_only);
  }
  const ps = (c.presets ?? []).find((x) => x.id === S.quick.preset);
  const idSet = new Set(ps?.probes ?? []);
  return c.probes.filter((p) => idSet.has(p.id) && (ps?.allowHighCost || p.cost !== "high") && !p.mock_only);
}

async function fetchQuickModels() {
  const rawUrl = S.quick.url.trim();
  if (!/^https?:\/\//i.test(rawUrl)) return toast("请先填写以 http:// 或 https:// 开头的网关 URL", true);
  S.quick.fetchingModels = true;
  render();
  try {
    const res = await api("/api/probe-models", {
      method: "POST",
      body: JSON.stringify({
        base_url: rawUrl,
        api_key: S.quick.apiKey.trim(),
        protocol: [...S.quick.protocols][0],
      }),
    });
    if (res.normalized_base_url) S.quick.url = res.normalized_base_url;
    if (res.detected_protocol && S.quick.protocols.size <= 1) S.quick.protocols = new Set([res.detected_protocol]);
    if (!res.ok) {
      toast(`拉取模型失败：${res.error || "未知错误"}`, true);
    } else {
      S.quick.modelsList = res.models ?? [];
      if (!S.quick.model.trim() && S.quick.modelsList.length) S.quick.model = S.quick.modelsList[0];
      saveQuick();
      toast(`已拉取 ${S.quick.modelsList.length} 个模型`);
    }
  } catch (e) {
    toast(`拉取模型失败：${e.message}`, true);
  } finally {
    S.quick.fetchingModels = false;
    render();
  }
}

function startQuickRun() {
  const rawUrl = S.quick.url.trim();
  const model = S.quick.model.trim();
  if (!/^https?:\/\//i.test(rawUrl)) return toast("请填写以 http:// 或 https:// 开头的 Base URL", true);
  if (!model) return toast("请填写或拉取 Model ID", true);
  if (!S.quick.protocols.size) return toast("请至少勾选 1 个测试协议", true);
  const { base_url } = quickNormalizeLocal(rawUrl);
  S.quick.url = base_url;
  saveQuick();
  const probes = quickProbes().map((p) => p.id);
  if (!probes.length) return toast("当前预设下没有可用探针", true);
  const b = S.sel.baseline;
  postJob({
    kind: "run",
    inline_target: {
      base_url,
      api_key: S.quick.apiKey.trim(),
      model,
    },
    probes,
    protocols: [...S.quick.protocols],
    baseline: b.startsWith("t:") ? b.slice(2) : undefined,
    baseline_dir: b.startsWith("d:") ? b.slice(2) : undefined,
    concurrency: S.sel.concurrency,
    group_test: !!S.quick.groupTest,
  });
}

async function saveQuickTarget() {
  const rawUrl = S.quick.url.trim();
  const model = S.quick.model.trim();
  if (!/^https?:\/\//i.test(rawUrl)) return toast("请填写合法的 Base URL", true);
  const { base_url } = quickNormalizeLocal(rawUrl);
  S.quick.url = base_url;
  let host = "quick-target";
  try {
    host = new URL(base_url).hostname.replace(/[^A-Za-z0-9._-]/g, "-") || "quick-target";
  } catch {}
  const protos = [...S.quick.protocols];
  if (!protos.length) return toast("请至少选择一个协议", true);
  const models = Object.fromEntries(protos.map((p) => [p, model]));
  try {
    S.config = await api(`/api/targets/${encodeURIComponent(host)}`, {
      method: "PUT",
      body: JSON.stringify({
        base_url,
        protocols: protos,
        models,
        api_key: S.quick.apiKey.trim(),
      }),
    });
    S.sel.targets.add(host);
    saveSel();
    saveQuick();
    toast(`已保存常用目标「${host}」`);
    render();
  } catch (e) {
    toast(`保存失败：${e.message}`, true);
  }
}

function viewRun() {
  const c = S.config;
  if (!c) return h("div", { class: "empty" }, "加载中…");
  const running = S.job?.status === "running";
  const qProbes = quickProbes();
  const qPresetDef = (c.presets ?? []).find((x) => x.id === S.quick.preset);
  const qProtoList = [...S.quick.protocols];
  const qRunsEst = qProbes.reduce((n, p) => n + p.protocols.filter((pr) => S.quick.protocols.has(pr)).length, 0);

  const quickCard = h(
    "section",
    { class: "card quick-card" },
    h(
      "h3",
      {},
      "即填即测",
      
      h("span", { class: "sp small" }, S.quick.apiKey ? "API Key 仅保留在当前内存，不会写入配置或日志" : "输入 URL、API Key 与 Model ID 即可开测"),
    ),
    h(
      "div",
      { class: "body" },
      h(
        "div",
        { class: "quick-fields" },
        h(
          "div",
          { class: "quick-field" },
          h("label", {}, "Base URL（支持直接粘贴完整端点）"),
          h("input", {
            type: "url",
            value: S.quick.url,
            placeholder: "https://api.example.com 或 .../v1/chat/completions",
            oninput: (e) => {
              S.quick.url = e.target.value;
            },
            onblur: (e) => {
              const norm = quickNormalizeLocal(e.target.value);
              if (norm.base_url && norm.base_url !== S.quick.url) {
                S.quick.url = norm.base_url;
                if (norm.detected_protocol) {
                  S.quick.protocols = new Set([norm.detected_protocol]);
                  toast(`已识别端点并自动切换到 ${PROTO_SHORT[norm.detected_protocol]}`);
                }
                saveQuick();
                render();
              } else {
                saveQuick();
              }
            },
          }),
        ),
        h(
          "div",
          { class: "quick-field" },
          h("label", {}, "API Key"),
          h(
            "div",
            { class: "input-group" },
            h("input", {
              type: S.quick.showKey ? "text" : "password",
              value: S.quick.apiKey,
              placeholder: "sk-...（选填，留空测无鉴权/公开端口）",
              autocomplete: "off",
              oninput: (e) => {
                S.quick.apiKey = e.target.value;
              },
            }),
            h(
              "button",
              {
                class: "btn sm",
                type: "button",
                title: S.quick.showKey ? "隐藏 Key" : "显示 Key",
                onclick: () => {
                  S.quick.showKey = !S.quick.showKey;
                  render();
                },
              },
              S.quick.showKey ? "隐藏" : "显示",
            ),
          ),
        ),
        h(
          "div",
          { class: "quick-field" },
          h("label", {}, "Model ID"),
          h(
            "div",
            { class: "input-group" },
            h("input", {
              type: "text",
              list: "quick-models",
              value: S.quick.model,
              placeholder: S.quick.modelsList.length ? `已拉取 ${S.quick.modelsList.length} 个模型，输入或下拉选择` : "例如 gpt-4o / claude-sonnet-4-5 / deepseek-chat",
              oninput: (e) => {
                S.quick.model = e.target.value;
                saveQuick();
              },
            }),
            h("datalist", { id: "quick-models" }, ...S.quick.modelsList.map((m) => h("option", { value: m }))),
            h(
              "button",
              {
                class: "btn sm",
                type: "button",
                disabled: S.quick.fetchingModels,
                onclick: fetchQuickModels,
                title: "请求 /v1/models（或 Gemini /v1beta/models）自动填充可用模型列表",
              },
              S.quick.fetchingModels ? "拉取中…" : "拉取模型",
            ),
          ),
        ),
      ),
      h(
        "div",
        { class: "quick-opts" },
        h(
          "div",
          { class: "row" },
          h("span", { class: "small muted" }, "协议："),
          ...Object.entries(PROTO).map(([k, t]) =>
            h(
              "label",
              { class: "row small", style: "gap:5px;cursor:pointer" },
              h("input", {
                type: "checkbox",
                checked: S.quick.protocols.has(k),
                onchange: (e) => {
                  e.target.checked ? S.quick.protocols.add(k) : S.quick.protocols.delete(k);
                  saveQuick();
                  render();
                },
              }),
              PROTO_SHORT[k] ?? t,
            ),
          ),
        ),
        h(
          "div",
          { class: "row" },
          h("span", { class: "small muted" }, "套餐："),
          ...(c.presets ?? []).map((ps) =>
            h(
              "button",
              {
                class: `btn sm ${S.quick.preset === ps.id ? "primary" : ""}`,
                title: ps.description,
                onclick: () => {
                  S.quick.preset = ps.id;
                  if (ps.protocols?.length) S.quick.protocols = new Set(ps.protocols);
                  saveQuick();
                  render();
                },
              },
              ps.title,
            ),
          ),
          h(
            "button",
            {
              class: `btn sm ${S.quick.preset === "__all__" ? "primary" : ""}`,
              title: "全部常规低成本与零成本探针",
              onclick: () => {
                S.quick.preset = "__all__";
                saveQuick();
                render();
              },
            },
            "全量低成本",
          ),
        ),
        h(
          "label",
          { class: "row small muted", style: "gap:5px;cursor:pointer" },
          h("input", {
            type: "checkbox",
            checked: !!S.quick.groupTest,
            onchange: (e) => {
              S.quick.groupTest = e.target.checked;
              saveQuick();
              render();
            },
          }),
          "先合后拆省流",
        ),
      ),
      h(
        "div",
        { class: "row" },
        h(
          "button",
          { class: "btn primary", disabled: running, onclick: startQuickRun },
          running ? "正在运行中…" : "立即开始检测",
        ),
        h("button", { class: "btn", disabled: running, onclick: saveQuickTarget }, "保存为常用目标"),
        h(
          "button",
          {
            class: "btn",
            disabled: running,
            onclick: () => postJob({ kind: "selfcheck", probes: quickProbes().map((p) => p.id), protocols: qProtoList.length ? qProtoList : Object.keys(PROTO) }),
            title: "起一个临时 mock 自比：检验检测器自身零误报",
          },
          "mock 自检",
        ),
        running ? h("button", { class: "btn danger", onclick: cancelJob }, "取消") : null,
        h(
          "span",
          { class: "small muted", style: "margin-left:auto" },
          `${qPresetDef ? qPresetDef.title : "全量低成本"} · ${qProbes.length} 探针 · 约 ${qRunsEst} 个路由项`,
        ),
      ),
    ),
  );
  const targets = c.targets.length
    ? c.targets.map((t) =>
        h(
          "label",
          { class: "pick" },
          h("input", {
            type: "checkbox",
            checked: S.sel.targets.has(t.name),
            onchange: (e) => {
              e.target.checked ? S.sel.targets.add(t.name) : S.sel.targets.delete(t.name);
              saveSel();
              render();
            },
          }),
          h(
            "div",
            { class: "grow" },
            h("div", { class: "row" }, h("span", { class: "t" }, t.name), h("span", { class: `dot ${t.key_set ? "ok" : "bad"}`, title: t.key_set ? "key 已设置" : "缺少 key" }), ...t.protocols.map((p) => h("span", { class: "chip" }, PROTO_SHORT[p]))),
            h("div", { class: "d mono" }, t.base_url),
          ),
        ),
      )
    : h("div", { class: "muted" }, "还没有目标。", h("button", { class: "btn link", onclick: () => go("targets") }, "去添加"));

  const baselineSel = h(
    "select",
    {
      onchange: (e) => {
        S.sel.baseline = e.target.value;
        saveSel();
        render();
      },
    },
    h("option", { value: "" }, "不使用基线（只跑静态规则与探针期望）"),
    h("optgroup", { label: "实时：先直连该目标跑一遍" }, ...c.targets.map((t) => h("option", { value: `t:${t.name}` }, t.name))),
    S.baselines.length ? h("optgroup", { label: "快照：来自历史结果" }, ...S.baselines.map((b) => h("option", { value: `d:${b.name}` }, `${b.name}（${b.target}，${b.runs} 条）`))) : null,
  );
  baselineSel.value = S.sel.baseline;

  const protocols = h(
    "div",
    { class: "row" },
    h("span", { class: "small muted", style: "margin-right:4px" }, "并发"),
    h("input", { type: "number", min: 1, max: 16, value: S.sel.concurrency, style: "width:56px;margin-right:16px", onchange: (e) => { S.sel.concurrency = Math.max(1, Math.min(16, Number(e.target.value) || 4)); saveSel(); } }),
    ...Object.entries(PROTO).map(([k, t]) =>
      h(
        "label",
        { class: "row", style: "gap:6px;margin-right:12px" },
        h("input", {
          type: "checkbox",
          checked: S.sel.protocols.has(k),
          onchange: (e) => {
            e.target.checked ? S.sel.protocols.add(k) : S.sel.protocols.delete(k);
            saveSel();
            render();
          },
        }),
        t,
      ),
    ),
  );

  // 探针（按组）
  const allowed = c.probes.filter((p) => COSTS.indexOf(p.cost) <= COSTS.indexOf(S.sel.maxCost));
  const selected = (p) => !S.sel.probes || S.sel.probes.has(p.id);
  const setProbe = (id, on) => {
    if (!S.sel.probes) S.sel.probes = new Set(c.probes.map((p) => p.id));
    on ? S.sel.probes.add(id) : S.sel.probes.delete(id);
    saveSel();
    render();
  };
  const groups = {};
  for (const p of allowed) (groups[p.group || "其它"] ??= []).push(p);
  const presetBar = h(
    "div",
    { class: "preset-bar" },
    h("span", { class: "small muted", style: "margin-right:4px" }, "快捷预设："),
    ...(c.presets ?? []).map((ps) =>
      h(
        "button",
        {
          class: "btn sm",
          title: ps.description,
          onclick: () => {
            if (ps.allowHighCost && COSTS.indexOf(S.sel.maxCost) < COSTS.indexOf("high")) S.sel.maxCost = "high";
            S.sel.probes = new Set(ps.probes);
            if (ps.protocols?.length) S.sel.protocols = new Set(ps.protocols);
            saveSel();
            render();
            toast(`已选择「${ps.title}」（${ps.probes.length} 个探针）`);
          },
        },
        `${ps.title} (${ps.probes.length})`,
      ),
    ),
    h(
      "button",
      {
        class: "btn sm",
        onclick: () => {
          S.sel.probes = null;
          S.sel.protocols = new Set(Object.keys(PROTO));
          saveSel();
          render();
        },
      },
      "全部",
    ),
  );
  const probeList = [presetBar, ...Object.entries(groups).map(([g, ps]) => [
    h(
      "div",
      { class: "group-h" },
      g,
      h("button", { class: "btn link sm", onclick: () => ps.forEach((p) => setProbe(p.id, true)) }, "全选"),
      h("button", { class: "btn link sm", onclick: () => ps.forEach((p) => setProbe(p.id, false)) }, "清空"),
    ),
    ...ps.map((p) =>
      h(
        "label",
        { class: "pick", title: p.description ?? "" },
        h("input", { type: "checkbox", checked: selected(p), onchange: (e) => setProbe(p.id, e.target.checked) }),
        h(
          "div",
          { class: "grow" },
          h("div", { class: "row" }, h("span", { class: "mono" }, p.id), h("span", { class: `chip cost-${p.cost}` }, COST_TEXT[p.cost]), ...p.oracle.map((o) => h("span", { class: "chip" }, ORACLE_TEXT[o] ?? o)), p.mock_only ? h("span", { class: "chip", title: "只在 mock 上游目标上运行" }, "仅 mock") : null, p.samples > 1 ? h("span", { class: "chip" }, `×${p.samples} 采样`) : null, p.turns > 1 ? h("span", { class: "chip" }, `${p.turns > 2 ? "多轮" : "2 轮"}`) : null),
          h("div", { class: "d" }, p.title, " · ", p.protocols.map((x) => PROTO_SHORT[x]).join(" / ")),
        ),
      ),
    ),
  ])];
  const costSeg = h(
    "div",
    { class: "seg" },
    ...COSTS.map((k) =>
      h(
        "button",
        {
          class: S.sel.maxCost === k ? "on" : "",
          onclick: () => {
            S.sel.maxCost = k;
            saveSel();
            render();
          },
        },
        `≤ ${COST_TEXT[k]}`,
      ),
    ),
  );

  const nProbes = effectiveProbes().length;
  const est = estimate();
  const controls = h(
    "div",
    {},
    h(
      "div",
      { class: "kv", style: "margin-bottom:12px" },
      h("dt", {}, "目标"),
      h("dd", {}, [...S.sel.targets].join(", ") || "—"),
      h("dt", {}, "基线"),
      h("dd", {}, S.sel.baseline ? S.sel.baseline.slice(2) + (S.sel.baseline.startsWith("t:") ? "（实时）" : "（快照）") : "无"),
      h("dt", {}, "探针"),
      h("dd", {}, `${nProbes} 个 · 协议 ${[...S.sel.protocols].map((p) => PROTO_SHORT[p]).join(" / ") || "—"}`),
      h("dt", {}, "预计请求"),
      h("dd", {}, `约 ${est} 次`),
    ),
    S.sel.targets.size && [...S.sel.targets].some((n) => !c.targets.find((t) => t.name === n)?.key_set) ? h("div", { class: "notice bad" }, "有目标缺少 key，请到「目标」页设置。") : null,
    h(
      "label",
      { class: "row small muted", style: "margin-bottom:10px;cursor:pointer", title: "将可合并的 SM-* Schema 关键字探针打包一次请求，400 拒绝时自动二分还原原子定位" },
      h("input", {
        type: "checkbox",
        checked: !!S.sel.groupTest,
        onchange: (e) => {
          S.sel.groupTest = e.target.checked;
          store.set("groupTest", S.sel.groupTest);
          render();
        },
      }),
      "先合后拆（SM Schema Group Testing 省流）",
    ),
    h(
      "div",
      { class: "row" },
      h("button", { class: "btn primary", disabled: running || !S.sel.targets.size || !nProbes || !S.sel.protocols.size, onclick: startRun }, "开始检测"),
      h("button", { class: "btn", disabled: running || !nProbes, onclick: startSelfcheck, title: "起一个临时 mock，自己和自己比；任何发现都是检测器的误报" }, "mock 自检"),
      running ? h("button", { class: "btn danger", onclick: cancelJob }, "取消") : null,
    ),
  );

  return h(
    "div",
    {},
    quickCard,
    !S.quick.advancedOpen && S.job ? h("div", { id: "jobpanel" }, jobPanel()) : null,
    h(
      "details",
      {
        class: "adv-toggle",
        open: !!S.quick.advancedOpen,
        ontoggle: (e) => {
          const open = !!e.target.open;
          if (open !== S.quick.advancedOpen) {
            S.quick.advancedOpen = open;
            saveQuick();
            render();
          }
        },
      },
      h(
        "summary",
        {},
        "高级模式（多目标横向对比 / 直连基线对照 / 逐条自定义探针）",
        h("span", { class: "chip" }, `${c.targets.length} 个已存目标`),
      ),
      h(
        "div",
        { class: "run-grid" },
        h(
          "div",
          {},
          card("被测目标", targets, `${S.sel.targets.size} 个已选`),
          card("基线", h("div", {}, baselineSel, h("div", { class: "small muted", style: "margin-top:6px" }, "有基线才会做字段级差分。实时基线会把同样的探针直连一遍；快照可在「历史」里把某次结果存为基线。"))),
          card("协议", protocols),
          card("探针", probeList, costSeg),
        ),
        h("div", { class: "sticky" }, card("执行", controls), S.quick.advancedOpen ? h("div", { id: "jobpanel" }, S.job ? jobPanel() : null) : null),
      ),
    ),
  );
}

function jobPanel() {
  const j = S.job;
  const pct = j.total ? Math.round((j.index / j.total) * 100) : 0;
  const targetEvents = j.feed.filter((e) => e.phase === "target");
  const cols = [...new Set(targetEvents.map((e) => `${e.target}/${e.protocol}`))];
  const rows = [...new Set(targetEvents.map((e) => e.probe_id))];
  const mini = cols.length
    ? h(
        "div",
        { class: "matrix-wrap", style: "margin-top:12px" },
        h(
          "table",
          { class: "matrix" },
          h("thead", {}, h("tr", {}, h("th", {}, "探针"), ...cols.map((c) => h("th", {}, c.replace(/\/(.*)$/, (_, p) => " · " + (PROTO_SHORT[p] ?? p)))))),
          h(
            "tbody",
            {},
            ...rows.map((r) =>
              h(
                "tr",
                {},
                h("th", {}, h("span", { class: "id" }, r)),
                ...cols.map((c) => {
                  const e = targetEvents.find((x) => x.probe_id === r && `${x.target}/${x.protocol}` === c);
                  if (!e) return h("td", {}, h("div", { class: "cell c-na" }, "…"));
                  return h("td", {}, liveCell(e));
                }),
              ),
            ),
          ),
        ),
      )
    : null;
  const feed = h(
    "div",
    { class: "feed" },
    ...j.feed
      .slice(-60)
      .reverse()
      .map((e) =>
        h(
          "div",
          { class: "ev" },
          h("span", { class: "n" }, `${e.index}/${e.total}`),
          h("span", {}, e.phase === "baseline" ? h("span", { class: "chip" }, "基线") : null, " ", h("span", { class: "mono" }, e.probe_id), " ", h("span", { class: "muted" }, `${e.target}/${PROTO_SHORT[e.protocol]}`)),
          e.skipped ? h("span", { class: "muted" }, "跳过") : h("span", { class: "row", style: "gap:4px" }, h("span", { class: "mono" }, e.summary.statuses.join("→")), e.worst ? sevBadge(e.worst) : null),
        ),
      ),
  );
  return card(
    j.kind === "selfcheck" ? "mock 自检进度" : "进度",
    h(
      "div",
      {},
      h("div", { class: "row small", style: "margin-bottom:6px" }, h("span", {}, j.phaseText || "准备中…"), h("span", { class: "grow" }), h("span", { class: "muted" }, `${j.index}/${j.total || "?"} · ${pct}%`)),
      h("div", { class: "bar" }, h("i", { style: `width:${pct}%` })),
      j.status !== "running" && j.report ? h("div", { class: "row", style: "margin-top:10px" }, h("button", { class: "btn primary sm", onclick: () => openReport(j.report) }, "查看结果")) : null,
      j.error ? h("div", { class: "notice bad" }, j.error) : null,
      mini,
      feed,
    ),
  );
}
function liveCell(e) {
  if (e.skipped) return h("div", { class: "cell c-skip", title: e.skipped }, "—");
  if (e.worst) return h("div", { class: `cell c-${e.worst}` }, sevBadge(e.worst), h("span", { class: "labels" }, [...new Set(e.findings.filter((f) => f.severity === e.worst && f.label !== "INCONCLUSIVE").map((f) => LABEL[f.label] ?? f.label))].slice(0, 2).join(" · ")));
  const bad = e.summary.statuses.find((s) => s < 200 || s >= 300);
  if (bad) return h("div", { class: "cell c-rej" }, `⚪ ${bad}`);
  return h("div", { class: "cell c-ok" }, "✅");
}

function renderJobPanel() {
  const el = $("#jobpanel");
  if (el && S.tab === "run") el.replaceChildren(S.job ? jobPanel() : "");
  renderNav();
}

async function postJob(body) {
  try {
    const { id } = await api("/api/jobs", { method: "POST", body: JSON.stringify(body) });
    attachJob(id, body.kind);
    render();
  } catch (e) {
    toast(e.message, true);
  }
}
function startRun() {
  const b = S.sel.baseline;
  postJob({
    kind: "run",
    targets: [...S.sel.targets],
    baseline: b.startsWith("t:") ? b.slice(2) : undefined,
    baseline_dir: b.startsWith("d:") ? b.slice(2) : undefined,
    probes: effectiveProbes().map((p) => p.id),
    protocols: [...S.sel.protocols],
    concurrency: S.sel.concurrency,
    group_test: !!S.sel.groupTest,
  });
}
function startSelfcheck() {
  postJob({ kind: "selfcheck", probes: effectiveProbes().map((p) => p.id), protocols: [...S.sel.protocols] });
}
async function cancelJob() {
  if (S.job) await api(`/api/jobs/${S.job.id}/cancel`, { method: "POST" }).catch((e) => toast(e.message, true));
}

function attachJob(id, kind = "run") {
  S.job = { id, kind, status: "running", total: 0, index: 0, feed: [], phaseText: "" };
  const es = new EventSource(`/api/jobs/${id}/events`);
  es.onmessage = (m) => {
    const e = JSON.parse(m.data);
    const j = S.job;
    if (!j || j.id !== id) return es.close();
    if (e.type === "plan") j.total = e.total;
    else if (e.type === "phase") j.phaseText = `${e.phase === "baseline" ? "基线" : "目标"}：${e.target}`;
    else if (e.type === "log") toast(e.message);
    else if (e.type === "run") {
      j.feed.push(e);
      j.index = e.index;
      j.total = e.total;
    } else if (e.type === "done") {
      es.close();
      j.status = e.status;
      j.report = e.report;
      const c = e.counts;
      toast(`${kind === "selfcheck" ? "自检" : "检测"}完成：S1 ${c.S1} · S2 ${c.S2} · S3 ${c.S3} · S4 ${c.S4}`);
      if (S.tab === "run") openReport(e.report);
    } else if (e.type === "error") {
      es.close();
      j.status = "error";
      j.error = e.message;
      toast(e.message, true);
    }
    renderJobPanel();
  };
  es.onerror = () => {
    if (S.job?.status !== "running") es.close();
  };
}

// ---------- 结果页 ----------

async function openReport(name) {
  try {
    S.report = await api(`/api/reports/${encodeURIComponent(name)}`);
    S.reportName = name;
    store.set("reportName", name);
    S.drawer = null;
    go("results");
  } catch (e) {
    toast(`打不开报告：${e.message}`, true);
  }
}

function cellFindings(probeId, col) {
  return S.report.findings.filter((f) => f.probe_id === probeId && `${f.target}/${f.protocol}` === col);
}
function visible(f) {
  if (f.label === "INCONCLUSIVE") return S.filters.showInc;
  return S.filters.sev.has(f.severity);
}
function worstOf(fs) {
  return SEV.find((s) => fs.some((f) => f.severity === s && f.label !== "INCONCLUSIVE"));
}
function matchesQuery(p) {
  const q = S.filters.q.trim().toLowerCase();
  if (!q) return true;
  if (p.id.toLowerCase().includes(q) || (p.title ?? "").toLowerCase().includes(q)) return true;
  return S.report.findings.some((f) => f.probe_id === p.id && (f.message.toLowerCase().includes(q) || f.label.toLowerCase().includes(q)));
}

// ---------- 结论视图（给人看的：好不好 / 为什么 / 怎么办） ----------

const SEV_PLAIN = {
  S1: "agent 会直接报错或中断",
  S2: "不报错，但功能被悄悄降级",
  S3: "格式与官方不一致，严格客户端可能出错",
  S4: "仅外观差异，基本不影响使用",
};
const LABEL_WHAT = {
  REJECT_FLIP: { title: "正常请求被拒绝", why: "网关或上游无法处理这类合法请求（常见于消息/工具结构转换不完整）。", fix: "升级网关版本，或换用该协议的直连/原生入口。" },
  ACCEPT_FLIP: { title: "错误请求被放行", why: "网关没有按官方规则校验，或静默改写了请求，错误被掩盖。", fix: "确认网关是否做了请求改写；依赖严格校验的场景不要用此入口。" },
  MISSING: { title: "响应缺少官方字段", why: "网关做了协议转换，丢掉了上游/官方会返回的字段。", fix: "检查依赖这些字段的客户端（如 usage 统计、思考内容）是否受影响。" },
  EXTRA: { title: "响应多出非官方字段", why: "网关附加了自己的字段，严格 SDK 可能拒绝解析。", fix: "通常可忽略；严格校验的 SDK 需过滤这些字段。" },
  TYPE_CHANGED: { title: "字段类型与官方不同", why: "网关转换时改变了字段类型或把字段丢了。", fix: "检查客户端对该字段的读取逻辑。" },
  ENUM_REMAPPED: { title: "状态码/枚举值被改写", why: "网关把官方的状态码或枚举换成了另一个值。", fix: "客户端若按官方状态码做重试/鉴权判断，会误判。" },
  ORDER_CHANGED: { title: "事件/内容顺序与官方不同", why: "网关重排了返回内容的顺序。", fix: "依赖顺序解析的客户端需验证。" },
  ID_SHAPE: { title: "ID 格式与官方不同", why: "网关重新生成了 ID，没有保持官方前缀/格式。", fix: "仅在客户端校验 ID 格式时才会出问题。" },
  SEMANTIC_DEGRADED: { title: "能力被降级 / 表现不稳定", why: "请求的能力（并行、思考、结构化输出、前缀缓存）没有按要求稳定生效。", fix: "需要该能力时换入口；否则在提示词里自行约束。" },
  PARAM_IGNORED: { title: "参数被悄悄忽略", why: "你设置的参数没有传给上游或被上游忽略，但接口仍返回成功。", fix: "不要依赖该参数；或确认网关是否支持透传。" },
  STREAM_GRAMMAR: { title: "流式事件格式不标准", why: "流式返回的事件序列与官方不一致。", fix: "严格解析流式事件的客户端需验证。" },
  STREAM_BUFFERED: { title: "假流式", why: "网关先缓冲完整响应再一次性吐出，流式没有真正生效。", fix: "对首字延迟敏感的场景不要用此入口。" },
  USAGE_ARITH: { title: "计费用量异常", why: "token 数与文本长度对不上（虚高/虚低），或同一请求每次计费不同，或总数相加对不上。", fix: "按 token 计费时以本地分词估算为准自行核对。" },
  REQUEST_REWRITE: { title: "请求被偷偷加料 / 改写", why: "网关或上游往你的请求里加了内容（隐藏 system prompt、工具定义等），多出来的 token 会照常计费。", fix: "对比你发出的内容和实际计费的 input token；不接受就换渠道。" },
  RESPONSE_REWRITE: { title: "响应被网关改写", why: "返回内容与上游原始响应不同。", fix: "确认改写是否符合预期。" },
  UPSTREAM_INVALID: { title: "网关生成了上游会拒的请求", why: "网关转换后的请求不满足上游要求。", fix: "升级网关或反馈给网关维护者。" },
  SIGNATURE_FORGED: { title: "思考签名被伪造", why: "网关伪造了思考块签名，真实上游会拒绝。", fix: "多轮思考场景不要用此入口。" },
  LIMIT_DIFF: { title: "容量边界与官方不同", why: "实测的上限（如请求大小、数量）与官方不一致。", fix: "超大请求前先确认边界。" },
};

function probeTitleOf(d, pid) {
  return (d.probes ?? []).find((p) => p.id === pid)?.title ?? pid;
}

function colVerdicts(d) {
  const cols = [...new Set(d.runs.map(cellKey))];
  return cols.map((col) => {
    const [target, protocol] = col.split("/");
    const exec = d.runs.filter((r) => cellKey(r) === col && !r.skipped);
    let ok = 0, minor = 0, s2 = 0, s1 = 0, net = 0;
    for (const r of exec) {
      if ((r.turns ?? []).some((t) => t.exchange.status === 0)) {
        net++;
        continue;
      }
      const real = cellFindings(r.probe_id, col).filter((f) => f.label !== "INCONCLUSIVE");
      if (real.some((f) => f.severity === "S1")) s1++;
      else if (real.some((f) => f.severity === "S2")) s2++;
      else if (real.length) minor++;
      else ok++;
    }
    const total = ok + minor + s2 + s1;
    const level = !total ? "none" : s1 ? "bad" : s2 ? "warn" : minor ? "fine" : "good";
    return { col, target, protocol, total, ok, minor, s2, s1, net, level };
  });
}

const LEVEL_TEXT = {
  none: { icon: "—", word: "未检测" },
  bad: { icon: "❌", word: "有阻断问题" },
  warn: { icon: "⚠️", word: "能用，但有静默降级" },
  fine: { icon: "✅", word: "基本兼容" },
  good: { icon: "✅", word: "完全兼容" },
};

function verdictBanner(d, vs) {
  vs = vs.filter((v) => v.total);
  const worst = vs.some((v) => v.level === "bad") ? "bad" : vs.some((v) => v.level === "warn") ? "warn" : vs.some((v) => v.level === "fine") ? "fine" : "good";
  const total = vs.reduce((n, v) => n + v.total, 0);
  const s1 = vs.reduce((n, v) => n + v.s1, 0);
  const s2 = vs.reduce((n, v) => n + v.s2, 0);
  const minor = vs.reduce((n, v) => n + v.minor, 0);
  const okN = vs.reduce((n, v) => n + v.ok, 0);
  const bads = vs.filter((v) => v.level === "bad" || v.level === "warn").map((v) => `${v.target}（${PROTO_SHORT[v.protocol]}）`);
  const head = { bad: "存在会让 agent 报错的问题", warn: "能用，但有功能被悄悄降级", fine: "基本兼容，仅有格式差异", good: "完全兼容，未发现问题" }[worst];
  const parts = [];
  parts.push(`共检测 ${total} 项，${okN} 项无问题`);
  if (s1) parts.push(`${s1} 项会直接报错`);
  if (s2) parts.push(`${s2} 项功能被悄悄降级`);
  if (minor) parts.push(`${minor} 项仅格式差异`);
  const sub = parts.join("，") + "。" + (bads.length && vs.length > 1 ? ` 需关注：${bads.slice(0, 4).join("、")}${bads.length > 4 ? " 等" : ""}。` : "");
  return h(
    "section",
    { class: `verdict v-${worst}` },
    h("div", { class: "v-icon" }, LEVEL_TEXT[worst].icon),
    h("div", { class: "grow" }, h("div", { class: "v-head" }, head), h("div", { class: "v-sub" }, sub), !d.baseline ? h("div", { class: "v-note" }, "未对照官方直连基线：结论依据协议规范，不含与官方响应的字段级差分。") : null),
  );
}

function colCard(v) {
  const pct = (n) => (v.total ? (n / v.total) * 100 : 0).toFixed(1);
  return h(
    "div",
    { class: `colcard lv-${v.level}` },
    h("div", { class: "row", style: "justify-content:space-between" }, h("b", {}, v.target), h("span", { class: "small muted" }, PROTO[v.protocol] ?? v.protocol)),
    h("div", { class: "lv" }, `${LEVEL_TEXT[v.level].icon} ${LEVEL_TEXT[v.level].word}`),
    h(
      "div",
      { class: "stack", title: `无问题 ${v.ok} · 格式差异 ${v.minor} · 静默降级 ${v.s2} · 报错 ${v.s1}` },
      v.ok ? h("i", { class: "g", style: `width:${pct(v.ok)}%` }) : null,
      v.minor ? h("i", { class: "y", style: `width:${pct(v.minor)}%` }) : null,
      v.s2 ? h("i", { class: "o", style: `width:${pct(v.s2)}%` }) : null,
      v.s1 ? h("i", { class: "r", style: `width:${pct(v.s1)}%` }) : null,
    ),
    h("div", { class: "small muted" }, `${v.ok}/${v.total} 无问题` + (v.s1 ? ` · ${v.s1} 报错` : "") + (v.s2 ? ` · ${v.s2} 降级` : "") + (v.minor ? ` · ${v.minor} 格式差异` : "") + (v.net ? ` · ${v.net} 网络错误未计入` : "")),
  );
}

function agentStrip(d) {
  const list = d.insights?.readiness?.filter((a) => a.status !== "untested");
  if (!list?.length) return null;
  const icon = { ready: "✅", degraded: "⚠️", blocked: "❌" };
  const word = { ready: "可用", degraded: "有降级", blocked: "不可用" };
  return h(
    "div",
    { class: "agents" },
    h("span", { class: "small muted" }, "编码 agent 适配："),
    ...list.map((a) =>
      h("span", { class: `chip ag-${a.status}`, title: a.top_blockers?.length ? `主要原因：${a.top_blockers.join("；")}` : "" }, `${icon[a.status]} ${a.agent} ${word[a.status]}`, d.targets.length > 1 ? ` · ${a.target}` : ""),
    ),
  );
}

function mergeGroups(groups) {
  const m = new Map();
  for (const g of groups) {
    const k = `${g.severity}|${g.label}|${g.headline}`;
    let x = m.get(k);
    if (!x) m.set(k, (x = { severity: g.severity, label: g.label, headline: g.headline, cols: [], items: [] }));
    x.cols.push(`${g.target}/${g.protocol}`);
    for (const it of g.items) x.items.push({ ...it, col: `${g.target}/${g.protocol}` });
  }
  return [...m.values()];
}

function problemCard(g, d) {
  const info = LABEL_WHAT[g.label] ?? { title: LABEL[g.label] ?? g.label, why: "", fix: "" };
  const seen = new Set();
  const probes = g.items.filter((x) => (seen.has(x.probe_id) ? false : seen.add(x.probe_id)));
  return h(
    "div",
    { class: `prob s-${g.severity}` },
    h(
      "div",
      { class: "prob-h" },
      sevBadge(g.severity),
      h("b", {}, info.title),
      h("span", { class: "small muted" }, SEV_PLAIN[g.severity]),
      h("span", { class: "grow" }),
      ...g.cols.map((c) => h("span", { class: "chip" }, `${c.split("/")[0]} · ${PROTO_SHORT[c.split("/")[1]]}`)),
    ),
    h("div", { class: "prob-row" }, h("span", { class: "k" }, "实测"), h("span", { class: "mono small" }, g.headline)),
    info.why ? h("div", { class: "prob-row" }, h("span", { class: "k" }, "原因"), h("span", {}, info.why, info.fix ? ` ${info.fix}` : "")) : null,
    h(
      "div",
      { class: "prob-row" },
      h("span", { class: "k" }, "触发"),
      h("span", { class: "row small" }, ...probes.slice(0, 4).map((x) => h("button", { class: "probe-btn", title: x.probe_id, onclick: () => openDrawer(x.probe_id, x.col) }, probeTitleOf(d, x.probe_id))), probes.length > 4 ? h("span", { class: "muted" }, `等 ${probes.length} 项`) : null),
    ),
  );
}

function problemsSection(d) {
  const real = d.findings.filter((f) => f.label !== "INCONCLUSIVE");
  const groups = mergeGroups(clusterFindingsClient(d, real));
  const major = groups.filter((g) => g.severity === "S1" || g.severity === "S2");
  const minor = groups.filter((g) => g.severity === "S3" || g.severity === "S4");
  if (!groups.length) return h("section", { class: "card" }, h("div", { class: "body" }, h("b", {}, "没有发现任何问题。")));
  major.sort((x, y) => (x.severity === y.severity ? y.items.length - x.items.length : x.severity < y.severity ? -1 : 1));
  const SHOW = 6;
  return h(
    "section",
    {},
    h("h3", { class: "sec-title" }, major.length ? `关键问题（${major.length} 类）` : "没有关键问题"),
    ...major.slice(0, SHOW).map((g) => problemCard(g, d)),
    major.length > SHOW ? h("details", { class: "more" }, h("summary", {}, `还有 ${major.length - SHOW} 类关键问题`), ...major.slice(SHOW).map((g) => problemCard(g, d))) : null,
    minor.length ? h("details", { class: "more" }, h("summary", {}, `次要差异（${minor.length} 类，基本不影响使用）`), ...minor.slice(0, 40).map((g) => problemCard(g, d))) : null,
  );
}

function viewResults() {
  const d = S.report;
  if (!d)
    return h("div", { class: "card" }, h("div", { class: "empty" }, h("b", {}, "还没有结果"), "去「运行」页跑一次，或在「历史」里打开以前的结果。"));
  const real = d.findings.filter((f) => f.label !== "INCONCLUSIVE");
  const inc = d.findings.length - real.length;
  const cols = [...new Set(d.runs.map(cellKey))];
  const probeList = d.probes ?? [...new Set(d.runs.map((r) => r.probe_id))].map((id) => ({ id, title: id }));
  const probes = probeList.filter(matchesQuery);

  const summary = h(
    "div",
    { class: "summary" },
    ...SEV.map((s) =>
      h(
        "div",
        {
          class: `sumchip ${S.filters.sev.has(s) ? "" : "off"}`,
          title: "点击筛选",
          onclick: () => {
            S.filters.sev.has(s) ? S.filters.sev.delete(s) : S.filters.sev.add(s);
            render();
          },
        },
        sevBadge(s),
        h("b", {}, real.filter((f) => f.severity === s).length),
        h("span", { class: "small muted" }, SEV_TEXT[s]),
      ),
    ),
    h(
      "div",
      {
        class: `sumchip ${S.filters.showInc ? "" : "off"}`,
        onclick: () => {
          S.filters.showInc = !S.filters.showInc;
          render();
        },
      },
      h("span", { class: "sev INC" }, "?"),
      h("b", {}, inc),
      h("span", { class: "small muted" }, "待定"),
    ),
  );

  const matrix = h(
    "div",
    { class: "matrix-wrap" },
    h(
      "table",
      { class: "matrix" },
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          h("th", {}, "探针"),
          ...cols.map((c) => {
            const [t, p] = c.split("/");
            return h("th", {}, t, h("div", { class: "small muted", style: "font-weight:400" }, PROTO[p] ?? p));
          }),
        ),
      ),
      h(
        "tbody",
        {},
        ...probes.map((p) =>
          h(
            "tr",
            {},
            h("th", { title: p.description ?? "" }, h("div", { class: "id" }, p.id), h("div", { class: "ti" }, p.title)),
            ...cols.map((c) => h("td", {}, resultCell(p, c))),
          ),
        ),
      ),
    ),
    h("div", { class: "small muted", style: "padding:8px 10px" }, "✅ 无偏差 · ⚪ 被拒绝但未违反规则（点开看原因） · ❔ 仅有待定项 · — 跳过 · · 不适用该协议"),
  );

  const views = [
    ["findings", `发现 (${d.findings.filter(visible).length})`],
    ["obs", "运行观测"],
    ...(d.runs.some((r) => r.limit) ? [["limits", "实测边界"]] : []),
    ...(d.attribution || d.gateway ? [["attr", "来源归属"]] : []),
    ["fp", "指纹线索"],
  ];
  const sub = h(
    "div",
    { class: "card" },
    h("div", { class: "body" }, h("div", { class: "tabs" }, ...views.map(([k, t]) => h("button", { class: S.view === k ? "on" : "", onclick: () => ((S.view = k), render()) }, t))), S.view === "findings" ? findingsList(d) : S.view === "obs" ? observations(d) : S.view === "limits" ? limitsView(d) : S.view === "attr" ? attributionView(d) : fingerprints(d)),
  );

  const vs = colVerdicts(d);
  const head = h(
    "div",
    { class: "row", style: "margin-bottom:14px" },
    h(
      "div",
      { class: "grow" },
      h("div", { style: "font-size:16px;font-weight:700" }, d.targets.join(" + "), d.cancelled ? h("span", { class: "chip", style: "margin-left:8px" }, "已取消（部分结果）") : null),
      h("div", { class: "small muted" }, new Date(d.started).toLocaleString()),
    ),
    h("a", { class: "btn", href: `/api/reports/${encodeURIComponent(S.reportName)}/report.html`, target: "_blank" }, "完整网页报告"),
    h("a", { class: "btn", href: `/api/reports/${encodeURIComponent(S.reportName)}/report.md`, download: `${S.reportName}.md` }, "下载 Markdown"),
    h("button", { class: "btn", onclick: () => saveAsBaseline(S.reportName, d.targets) }, "存为基线…"),
  );
  const detail = h(
    "details",
    { class: "more detail-all" },
    h("summary", {}, "全部检测明细（矩阵 / 统计 / 可信度审计）"),
    h(
      "div",
      { class: "row", style: "margin:10px 0" },
      h("input", {
        type: "search",
        placeholder: "搜索探针 / 发现…",
        value: S.filters.q,
        oninput: (e) => {
          S.filters.q = e.target.value;
          const pos = e.target.selectionStart;
          render();
          const el = $('input[type="search"]');
          el.focus();
          el.setSelectionRange(pos, pos);
        },
      }),
      h("div", { class: "grow" }),
      summary,
    ),
    h("section", { class: "card" }, matrix),
    overviewPanel(d),
    sub,
  );
  const claimWarn = d.targets.flatMap((t) =>
    (d.attribution?.[t]?.claim_issues ?? []).map((issue) => h("div", { class: "notice bad", style: "margin-bottom:10px" }, `⚠ ${t} 疑似模型/来源冒充：${issue}`)),
  );
  return h("div", {}, head, verdictBanner(d, vs), ...claimWarn, agentStrip(d), h("div", { class: "colgrid" }, ...vs.filter((v) => v.total).map(colCard)), problemsSection(d), detail);
}

function normMsgClient(msg) {
  return String(msg ?? "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b(req|request|msg|resp|chatcmpl|toolu|call|rs|fc)[_-][A-Za-z0-9_-]{8,}\b/g, "<$1-id>")
    .replace(/\bat line \d+ column \d+\b/gi, "at line <n> column <n>")
    .replace(/\s*\(request_id:\s*[^)]+\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function rootKeyClient(f) {
  let m = normMsgClient(f.message);
  if (m.startsWith(f.probe_id + ": ")) m = m.slice(f.probe_id.length + 2);
  if (m.startsWith("fields missing vs baseline: ")) {
    const roots = [...new Set(m.slice(28).split(/,\s*/).map((p) => p.replace(/…$/, "").trim().split(".").slice(0, 2).join(".")).filter(Boolean))];
    return `fields missing vs baseline (${roots.slice(0, 3).join(", ")})`;
  }
  if (m.startsWith("extra fields vs baseline: ")) {
    const roots = [...new Set(m.slice(26).split(/,\s*/).map((p) => p.replace(/…$/, "").trim().split(".").slice(0, 2).join(".")).filter(Boolean))];
    return `extra fields vs baseline (${roots.slice(0, 3).join(", ")})`;
  }
  if (m.startsWith("same-protocol passthrough changed ")) return "same-protocol passthrough modified request fields";
  return m
    .replace(/expected success, got HTTP (\d+) ([^:]*): .*/, "expected success, got HTTP $1 $2")
    .replace(/tool call ids lack the official ([^\s]+) prefix.*/, "tool call ids lack the official $1 prefix")
    .replace(/final text is \d+ chars, expected ≤ \d+.*/, "final text exceeded max_chars limit");
}

function wilsonClient(k, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = Math.min(1, Math.max(0, k / n));
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [+Math.max(0, center - half).toFixed(4), +Math.min(1, center + half).toFixed(4)];
}

function clusterFindingsClient(d, fs) {
  const groups = new Map();
  for (const f of fs) {
    const headline = rootKeyClient(f);
    const k = `${f.target}|${f.protocol}|${f.severity}|${f.label}|${headline}`;
    let g = groups.get(k);
    if (!g) {
      g = { key: k, severity: f.severity, label: f.label, evidence_tier: f.evidence_tier, target: f.target, protocol: f.protocol, headline, items: [] };
      groups.set(k, g);
    }
    if (f.evidence_tier === "deterministic") g.evidence_tier = "deterministic";
    g.items.push(f);
  }
  const order = [...SEV, "INC"];
  return [...groups.values()].sort((a, b) => order.indexOf(a.label === "INCONCLUSIVE" ? "INC" : a.severity) - order.indexOf(b.label === "INCONCLUSIVE" ? "INC" : b.severity) || b.items.length - a.items.length);
}

function computeColStats(d) {
  const byCol = new Map();
  for (const r of d.runs) {
    const k = cellKey(r);
    if (!byCol.has(k)) byCol.set(k, []);
    byCol.get(k).push(r);
  }
  const out = [];
  for (const [k, runs] of byCol) {
    const exec = runs.filter((r) => !r.skipped);
    let passed = 0, rejected_ok = 0, network_errors = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, inc = 0, runs_s1 = 0, runs_s2 = 0, runs_s3 = 0, runs_s4 = 0, runs_inconclusive = 0, buf = 0;
    const lats = [], ttfbs = [];
    for (const r of exec) {
      const fs = cellFindings(r.probe_id, k);
      const real = fs.filter((f) => f.label !== "INCONCLUSIVE");
      const incFs = fs.filter((f) => f.label === "INCONCLUSIVE");
      inc += incFs.length;
      for (const f of real) {
        if (f.severity === "S1") s1++;
        else if (f.severity === "S2") s2++;
        else if (f.severity === "S3") s3++;
        else s4++;
      }
      if (fs.some((f) => f.label === "STREAM_BUFFERED")) buf++;
      const turns = r.turns ?? [];
      const hasNetErr = turns.some((t) => t.exchange.status === 0);
      if (hasNetErr) network_errors++;
      else if (real.length) {
        if (real.some((f) => f.severity === "S1")) runs_s1++;
        else if (real.some((f) => f.severity === "S2")) runs_s2++;
        else if (real.some((f) => f.severity === "S3")) runs_s3++;
        else runs_s4++;
      } else if (incFs.length) runs_inconclusive++;
      else if (turns.some((t) => !t.ir.ok)) rejected_ok++;
      else passed++;
      const lat = turns.reduce((n, t) => n + t.exchange.latency_ms, 0);
      if (turns.length && lat > 0) lats.push(lat);
      if (turns[0]?.exchange.ttfb_ms) ttfbs.push(turns[0].exchange.ttfb_ms);
    }
    lats.sort((a, b) => a - b);
    ttfbs.sort((a, b) => a - b);
    const q = (arr, p) => (arr.length ? Math.round(arr[Math.min(arr.length - 1, Math.floor((arr.length - 1) * p))]) : 0);
    const okCount = passed + rejected_ok;
    out.push({ key: k, executed: exec.length, passed, rejected_ok, network_errors, s1, s2, s3, s4, inconclusive: inc, runs_s1, runs_s2, runs_s3, runs_s4, runs_inconclusive, buffered_streams: buf, pass_rate: exec.length ? okCount / exec.length : 0, pass_rate_ci: wilsonClient(okCount, exec.length), p50_ms: q(lats, 0.5), p95_ms: q(lats, 0.95), p50_ttfb_ms: q(ttfbs, 0.5) });
  }
  return out;
}

function overviewPanel(d) {
  const ins = d.insights;
  const stats = ins?.stats ?? computeColStats(d);
  const cred = ins?.credibility;
  const exec = d.runs.filter((r) => !r.skipped);
  const netErr = cred?.network_error_runs ?? exec.filter((r) => (r.turns ?? []).some((t) => t.exchange.status === 0)).length;
  const modes = cred?.oracle_modes ?? d.meta?.oracle_modes ?? ["静态不变量", ...(d.baseline ? ["基线差分"] : []), ...(d.runs.some((r) => r.limit) ? ["边界二分搜索"] : [])];
  const validPct = cred ? Math.round(cred.valid_rate * 100) : (exec.length ? Math.round(((exec.length - netErr) / exec.length) * 100) : 0);
  const validCount = cred?.valid_runs ?? (exec.length - netErr);
  const execCount = cred?.executed_runs ?? exec.length;

  const compatSvg = (() => {
    if (!stats.length) return h("div", { class: "muted small" }, "无数据");
    const labelW = 185, barW = 220, rightW = 152, rowH = 28;
    const w = labelW + barW + rightW, hh = stats.length * rowH + 26;
    const cols = { ok: "var(--ok)", s1: "var(--s1)", s2: "var(--s2)", s3: "var(--s3)", s4: "var(--s4)", inc: "var(--inc)" };
    const els = [];
    [["通过", cols.ok], ["S1", cols.s1], ["S2", cols.s2], ["S3", cols.s3], ["S4", cols.s4]].forEach(([n, c], i) => {
      els.push(svg("rect", { x: labelW + i * 50, y: 2, width: 9, height: 9, rx: 2, fill: c }));
      els.push(svg("text", { x: labelW + i * 50 + 12, y: 10, "font-size": 10.5, fill: "var(--muted)" }, n));
    });
    stats.forEach((s, idx) => {
      const y = idx * rowH + 20;
      const okN = s.passed + s.rejected_ok;
      const denom = Math.max(1, s.executed);
      const barEnd = labelW + barW;
      els.push(svg("text", { x: 2, y: y + 12, "font-size": 11.5, fill: "currentColor" }, s.key.length > 24 ? s.key.slice(0, 23) + "…" : s.key));
      let cx = labelW;
      for (const [val, c, nm] of [[okN, cols.ok, "通过"], [s.runs_s1, cols.s1, "S1"], [s.runs_s2, cols.s2, "S2"], [s.runs_s3, cols.s3, "S3"], [s.runs_s4, cols.s4, "S4"], [s.runs_inconclusive + s.network_errors, cols.inc, "待定/错"]]) {
        if (!val) continue;
        const sw = Math.min(barEnd - cx, Math.max(2, (val / denom) * barW));
        if (sw <= 0) continue;
        els.push(svg("rect", { x: cx.toFixed(1), y, width: sw.toFixed(1), height: 15, rx: 2, fill: c }, svg("title", {}, `${s.key} ${nm}: ${val} 探针`)));
        cx += sw;
      }
      if (s.pass_rate_ci && s.executed > 0) {
        const lo = (labelW + s.pass_rate_ci[0] * barW).toFixed(1);
        const hi = (labelW + s.pass_rate_ci[1] * barW).toFixed(1);
        els.push(svg("line", { x1: lo, y1: y + 7.5, x2: hi, y2: y + 7.5, stroke: "currentColor", "stroke-width": 1.4, opacity: 0.72 }));
        els.push(svg("line", { x1: lo, y1: y + 4, x2: lo, y2: y + 11, stroke: "currentColor", "stroke-width": 1.4, opacity: 0.72 }));
        els.push(svg("line", { x1: hi, y1: y + 4, x2: hi, y2: y + 11, stroke: "currentColor", "stroke-width": 1.4, opacity: 0.72 }));
      }
      const ciTxt = s.pass_rate_ci ? ` [${Math.round(s.pass_rate_ci[0] * 100)}–${Math.round(s.pass_rate_ci[1] * 100)}%]` : "";
      els.push(svg("text", { x: labelW + barW + 6, y: y + 12, "font-size": 10.5, fill: "currentColor", class: "mono" }, `${Math.round(s.pass_rate * 100)}%${ciTxt} (${okN}/${s.executed})`));
    });
    return svg("svg", { viewBox: `0 0 ${w} ${hh}`, width: "100%", style: `max-width:${w}px;display:block` }, ...els);
  })();

  const latValid = stats.filter((s) => s.p50_ms > 0 || s.p95_ms > 0);
  const latSvg = (() => {
    if (!latValid.length) return h("div", { class: "muted small" }, "当前结果无耗时明细");
    const labelW = 185, barW = 220, rightW = 115, rowH = 28;
    const maxMs = Math.max(100, ...latValid.map((s) => s.p95_ms));
    const w = labelW + barW + rightW, hh = latValid.length * rowH + 26;
    const els = [
      svg("rect", { x: labelW, y: 2, width: 9, height: 9, rx: 2, fill: "#0ca678" }),
      svg("text", { x: labelW + 12, y: 10, "font-size": 10.5, fill: "var(--muted)" }, "TTFB"),
      svg("rect", { x: labelW + 58, y: 2, width: 9, height: 9, rx: 2, fill: "var(--accent)" }),
      svg("text", { x: labelW + 70, y: 10, "font-size": 10.5, fill: "var(--muted)" }, "P50"),
      svg("rect", { x: labelW + 106, y: 2, width: 9, height: 9, rx: 2, fill: "var(--accent)", opacity: 0.3 }),
      svg("text", { x: labelW + 118, y: 10, "font-size": 10.5, fill: "var(--muted)" }, "P95"),
    ];
    latValid.forEach((s, idx) => {
      const y = idx * rowH + 20;
      const w95 = Math.max(2, (s.p95_ms / maxMs) * barW);
      const w50 = Math.max(2, (s.p50_ms / maxMs) * barW);
      const wt = Math.min(w50, Math.max(2, (s.p50_ttfb_ms / maxMs) * barW));
      els.push(svg("text", { x: 2, y: y + 12, "font-size": 11.5, fill: "currentColor" }, s.key.length > 24 ? s.key.slice(0, 23) + "…" : s.key));
      els.push(svg("rect", { x: labelW, y: y + 2, width: w95.toFixed(1), height: 12, rx: 3, fill: "var(--accent)", opacity: 0.28 }, svg("title", {}, `P95: ${s.p95_ms}ms`)));
      els.push(svg("rect", { x: labelW, y: y + 2, width: w50.toFixed(1), height: 12, rx: 3, fill: "var(--accent)" }, svg("title", {}, `P50: ${s.p50_ms}ms`)));
      els.push(svg("rect", { x: labelW, y: y + 2, width: wt.toFixed(1), height: 12, rx: 3, fill: "#0ca678" }, svg("title", {}, `P50 TTFB: ${s.p50_ttfb_ms}ms`)));
      els.push(svg("text", { x: labelW + barW + 6, y: y + 12, "font-size": 11, fill: "currentColor", class: "mono" }, `${s.p50_ms}/${s.p95_ms}ms${s.buffered_streams ? ` ⚠×${s.buffered_streams}` : ""}`));
    });
    return svg("svg", { viewBox: `0 0 ${w} ${hh}`, width: "100%", style: `max-width:${w}px;display:block` }, ...els);
  })();

  const agents = [
    { name: "Claude Code", proto: "anthropic_messages", prefix: "K-CC" },
    { name: "Codex CLI", proto: "openai_responses", prefix: "K-CX" },
    { name: "opencode", proto: "openai_chat", prefix: "K-OC" },
    { name: "pi", proto: "openai_chat", prefix: "K-PI" },
  ];
  const agentList = ins?.readiness
    ? ins.readiness.filter((a) => a.status !== "untested").map((a) => ({ ...a, prefix: agents.find((x) => x.name === a.agent)?.prefix ?? "" }))
    : (() => {
        const list = [];
        for (const t of d.targets) {
          for (const ag of agents) {
            const runs = exec.filter((r) => r.target === t && r.protocol === ag.proto);
            const relIds = new Set(runs.filter((r) => r.probe_id.startsWith(ag.prefix) || /^[A-G]\d|^P\d|^R\d|^T\d|^KR-/.test(r.probe_id)).map((r) => r.probe_id));
            if (!relIds.size) continue;
            const fs = d.findings.filter((f) => f.label !== "INCONCLUSIVE" && f.target === t && f.protocol === ag.proto && relIds.has(f.probe_id));
            const s1 = fs.filter((f) => f.severity === "S1").length, s2 = fs.filter((f) => f.severity === "S2").length, s3 = fs.filter((f) => f.severity === "S3").length;
            list.push({ target: t, agent: ag.name, protocol: ag.proto, prefix: ag.prefix, status: s1 > 0 ? "blocked" : s2 > 0 ? "degraded" : "ready", tested_probes: relIds.size, s1, s2, s3 });
          }
        }
        return list;
      })();
  const agentCards = agentList.map((a) => {
    const status = a.status === "blocked" ? "❌ 阻断" : a.status === "degraded" ? "⚠ 降级" : "✅ 就绪";
    return h(
      "div",
      {
        class: "subcard click",
        title: "点击按该 Agent 专属探针筛选",
        onclick: () => {
          S.filters.q = a.prefix;
          render();
        },
      },
      h("div", { class: "row", style: "justify-content:space-between" }, h("b", {}, a.agent), h("span", { class: "chip" }, status)),
      h("div", { class: "small muted" }, `${a.target} · ${PROTO_SHORT[a.protocol]} · ${a.tested_probes} 探针`),
      h("div", { class: "mono small", style: "margin-top:4px" }, `S1:${a.s1} · S2:${a.s2} · S3:${a.s3}`),
    );
  });

  const ev = ins?.evidence;
  const ledger = ins?.ledger;
  const auditPanel =
    ev || ledger || cred?.validity?.length
      ? card(
          "证据分级（3-Tier Evidence）与科学效度审计",
          h(
            "div",
            { class: "small" },
            ev
              ? h(
                  "div",
                  { class: "row", style: "margin-bottom:8px" },
                  h("span", { class: "chip" }, `Tier 1 确定性实锤: ${ev.deterministic.total} (S1:${ev.deterministic.s1} S2:${ev.deterministic.s2})`),
                  h("span", { class: "chip" }, `Tier 2 基线差分: ${ev.baseline_diff.total} (S1:${ev.baseline_diff.s1} S2:${ev.baseline_diff.s2})`),
                  h("span", { class: "chip" }, `Tier 3 行为/采样: ${ev.behavioral.total} (S1:${ev.behavioral.s1} S2:${ev.behavioral.s2})`),
                )
              : null,
            ledger
              ? h(
                  "div",
                  { class: "mono muted", style: "margin-bottom:8px" },
                  `${ledger.probes_digest ? `sha256:${ledger.probes_digest} · ` : ""}${ledger.execution_mode === "group_test" ? `先合后拆(省${ledger.group_test_saved_requests}请求)` : "原子隔离"} · HTTP ${ledger.http_requests} 次 · In ${ledger.input_tokens.toLocaleString()} / Out ${ledger.output_tokens.toLocaleString()} / Cache ${ledger.cached_tokens.toLocaleString()} tok · k=${ledger.samples_max}`,
                )
              : null,
            cred?.validity?.length
              ? h(
                  "details",
                  {},
                  h("summary", { style: "cursor:pointer;font-weight:600" }, `展开效度声明（Threats to Validity · ${cred.validity.length} 项）`),
                  h("ul", { style: "margin:6px 0 0;padding-left:18px" }, ...cred.validity.map((v) => h("li", {}, h("b", {}, v.title), `（${v.category}）：${v.detail}`))),
                )
              : null,
          ),
        )
      : null;

  return h(
    "div",
    {},
    h(
      "div",
      { class: "row small", style: "margin-bottom:10px" },
      ...modes.map((m) => h("span", { class: "chip" }, m)),
      h("span", { class: "chip" }, `有效率 ${validPct}% (${validCount}/${execCount})`),
      !d.baseline ? h("span", { class: "chip", style: "color:var(--s3)" }, "未启用基线（未做字段级差分）") : null,
    ),
    ...(cred?.warnings ?? []).map((w) => h("div", { class: "notice", style: "margin-bottom:8px" }, `⚠ ${w}`)),
    h("div", { class: "dash-grid" }, card("目标兼容性分布（含 95% Wilson CI）", compatSvg), card("延迟与流式节奏（TTFB / P50 / P95）", latSvg)),
    auditPanel,
    agentCards.length ? card("Coding Agent 就绪度（点击卡片筛选）", h("div", { class: "agent-grid" }, ...agentCards)) : null,
  );
}

function resultCell(p, col) {
  const run = S.report.runs.find((r) => r.probe_id === p.id && cellKey(r) === col);
  if (!run) return h("div", { class: "cell c-na" }, "·");
  const open = () => openDrawer(p.id, col);
  if (run.skipped) return h("button", { class: "cell c-skip", title: run.skipped, onclick: open }, "—");
  const fs = cellFindings(p.id, col);
  const vis = fs.filter(visible);
  const worst = worstOf(vis);
  const s = summarize(run);
  if (worst) {
    const labels = [...new Set(vis.filter((f) => f.severity === worst && f.label !== "INCONCLUSIVE").map((f) => LABEL[f.label] ?? f.label))];
    const n = vis.filter((f) => f.label !== "INCONCLUSIVE").length;
    return h("button", { class: `cell c-${worst}`, onclick: open }, sevBadge(worst), h("span", { class: "labels" }, labels.slice(0, 2).join(" · "), n > 1 ? h("span", { class: "muted" }, ` +${n - 1}`) : null));
  }
  if (s.outcome) {
    const cls = s.outcome === "enforced" || s.outcome === "accepted" ? "c-ok" : s.outcome.startsWith("rejected") ? "c-rej" : "c-S3";
    return h("button", { class: `cell ${cls}`, onclick: open, title: s.error ?? "" }, h("span", { class: "small" }, s.outcome));
  }
  const bad = s.statuses.find((x) => x < 200 || x >= 300);
  if (bad !== undefined) return h("button", { class: "cell c-rej", onclick: open, title: s.error ?? "" }, `⚪ ${bad || "网络错误"}`);
  if (fs.some((f) => f.label === "INCONCLUSIVE")) return h("button", { class: "cell c-rej", onclick: open }, "❔");
  return h("button", { class: "cell c-ok", onclick: open }, "✅ ", h("span", { class: "small muted mono" }, s.statuses.join("→")));
}

function findingsList(d) {
  const fs = d.findings.filter(visible).filter((f) => matchesQuery((d.probes ?? []).find((p) => p.id === f.probe_id) ?? { id: f.probe_id }));
  if (!fs.length) return h("div", { class: "empty" }, "当前筛选下没有发现。");
  const modeBar = h(
    "div",
    { class: "row", style: "margin-bottom:10px" },
    h(
      "div",
      { class: "seg" },
      h("button", { class: S.groupFindings ? "on" : "", onclick: () => ((S.groupFindings = true), render()) }, "按根因聚合"),
      h("button", { class: !S.groupFindings ? "on" : "", onclick: () => ((S.groupFindings = false), render()) }, `明细条目 (${fs.length})`),
    ),
  );
  if (!S.groupFindings) {
    const order = [...SEV, "INC"];
    fs.sort((a, b) => order.indexOf(a.label === "INCONCLUSIVE" ? "INC" : a.severity) - order.indexOf(b.label === "INCONCLUSIVE" ? "INC" : b.severity));
    return h(
      "div",
      {},
      modeBar,
      h(
        "div",
        { class: "flist" },
        ...fs.map((f) =>
          h(
            "div",
            { class: "fitem", onclick: () => openDrawer(f.probe_id, `${f.target}/${f.protocol}`) },
            f.label === "INCONCLUSIVE" ? h("span", { class: "sev INC" }, "?") : sevBadge(f.severity),
            labelChip(f.label),
            h("div", {}, h("div", {}, f.message), h("div", { class: "where" }, `${f.probe_id} · ${f.target}/${PROTO[f.protocol]}${f.turn ? ` · 第 ${f.turn} 轮` : ""}`)),
          ),
        ),
      ),
    );
  }
  const groups = clusterFindingsClient(d, fs);
  return h(
    "div",
    {},
    modeBar,
    ...groups.map((g) => {
      const col = `${g.target}/${g.protocol}`;
      const uniqProbes = [...new Set(g.items.map((x) => x.probe_id))];
      return h(
        "div",
        { class: "rc-card" },
        h(
          "div",
          { class: "row" },
          g.label === "INCONCLUSIVE" ? h("span", { class: "sev INC" }, "?") : sevBadge(g.severity),
          labelChip(g.label),
          g.evidence_tier ? h("span", { class: "chip" }, TIER_ZH[g.evidence_tier] ?? g.evidence_tier) : null,
          h("span", { class: "mono small" }, `${g.target}/${PROTO_SHORT[g.protocol]}`),
          h("span", { class: "chip" }, `影响 ${g.items.length} 次`),
        ),
        h("div", { style: "margin:6px 0;font-weight:600" }, g.headline),
        h(
          "div",
          { class: "row small" },
          h("span", { class: "muted" }, "探针："),
          ...uniqProbes.slice(0, 8).map((pid) => h("button", { class: "probe-btn", onclick: () => openDrawer(pid, col) }, pid)),
          uniqProbes.length > 8 ? h("span", { class: "muted" }, `等共 ${uniqProbes.length} 个`) : null,
        ),
        g.items.length > 1
          ? h(
              "details",
              { style: "margin-top:6px" },
              h("summary", {}, `展开全部受影响条目 (${g.items.length})`),
              h(
                "div",
                { class: "flist" },
                ...g.items.slice(0, 40).map((f) =>
                  h(
                    "div",
                    { class: "fitem", onclick: () => openDrawer(f.probe_id, col) },
                    h("span", { class: "mono small" }, f.probe_id),
                    h("span", { class: "small muted" }, f.turn ? `第 ${f.turn} 轮` : ""),
                    h("div", { class: "small" }, f.message),
                  ),
                ),
              ),
            )
          : null,
      );
    }),
  );
}

function observations(d) {
  const runs = d.runs.filter((r) => !r.skipped);
  return h(
    "div",
    { class: "matrix-wrap" },
    h(
      "table",
      { class: "plain" },
      h("thead", {}, h("tr", {}, ...["探针", "目标 / 协议", "HTTP", "轮数", "工具调用", "结束", "推理字段", "归类", "流式语法", "耗时", "错误"].map((t) => h("th", {}, t)))),
      h(
        "tbody",
        {},
        ...runs.map((r) => {
          const s = summarize(r);
          return h(
            "tr",
            { class: "click", onclick: () => openDrawer(r.probe_id, cellKey(r)) },
            h("td", { class: "mono" }, r.probe_id),
            h("td", {}, `${r.target} / ${PROTO_SHORT[r.protocol]}`),
            h("td", { class: "mono" }, s.statuses.join("→")),
            h("td", { class: "mono" }, `${s.statuses.length}${s.samples > 1 ? `×${s.samples}` : ""}`),
            h("td", { class: "mono" }, s.tool_calls.join("→")),
            h("td", { class: "mono" }, s.finish ?? ""),
            h("td", { class: "mono" }, s.reasoning ?? ""),
            h("td", { class: "mono" }, s.outcome ?? ""),
            h("td", { class: "mono small", style: "max-width:260px" }, s.grammar ?? ""),
            h("td", { class: "mono" }, `${s.latency}ms`),
            h("td", { class: "small", style: "max-width:320px" }, s.error ?? ""),
          );
        }),
      ),
    ),
  );
}

function limitsView(d) {
  const runs = d.runs.filter((r) => r.limit && !r.skipped);
  const cols = [...new Set(runs.map((r) => `${r.target}/${r.protocol}`))];
  const ids = [...new Set(runs.map((r) => r.probe_id))];
  const palette = ["#2f5bea", "#0ca678", "#e8590c", "#ae3ec9", "#f59f00", "#1098ad"];
  const colColor = Object.fromEntries(cols.map((c, i) => [c, palette[i % palette.length]]));
  const probeTitle = (id) => (d.probes ?? []).find((p) => p.id === id)?.title ?? id;
  const labelOf = (l) => (l.ignored ? "被忽略" : l.bounded === "at_least_max" ? `≥ ${l.value}` : l.bounded === "below_min" ? `< ${l.first_reject}` : l.bounded === "inconclusive" ? `不确定${l.value !== undefined ? `(${l.value})` : ""}` : String(l.value));

  const cards = ids.map((id) => {
    const rowRuns = cols.map((c) => ({ c, r: runs.find((x) => x.probe_id === id && `${x.target}/${x.protocol}` === c) })).filter((x) => x.r);
    const sigs = new Set(rowRuns.map(({ r }) => `${r.limit.bounded}:${r.limit.ignored ? "ign" : ""}:${r.limit.value ?? ""}`));
    const differs = sigs.size > 1;
    const nums = rowRuns.map(({ r }) => (r.limit.ignored || r.limit.bounded === "inconclusive" || r.limit.bounded === "below_min" ? 0 : (r.limit.value ?? 0)));
    const maxV = Math.max(1, ...nums);
    return h(
      "div",
      { class: `lim-card ${differs ? "diff" : ""}` },
      h("div", { class: "row" }, h("button", { class: "probe-btn", onclick: () => rowRuns[0] && openDrawer(id, rowRuns[0].c) }, id), differs ? h("span", { class: "sev S2" }, "差异") : h("span", { class: "chip" }, "一致")),
      h("div", { class: "small muted", style: "margin:2px 0 6px" }, probeTitle(id)),
      ...rowRuns.map(({ c, r }) => {
        const l = r.limit;
        const v = l.ignored || l.bounded === "inconclusive" || l.bounded === "below_min" ? 0 : (l.value ?? 0);
        const pct = v > 0 ? Math.max(4, Math.round((Math.log10(v + 1) / Math.log10(maxV + 1)) * 100)) : 0;
        return h(
          "div",
          { class: "lim-row", title: l.reject_message ?? "", style: "cursor:pointer", onclick: () => openDrawer(id, c) },
          h("span", { class: "mono small muted" }, c),
          h("div", { class: "lim-track" }, h("div", { class: "lim-fill", style: `width:${pct}%;background:${colColor[c]}` })),
          h("span", { class: "mono small" }, labelOf(l)),
        );
      }),
    );
  });

  const cell = (id, c) => {
    const r = runs.find((x) => x.probe_id === id && `${x.target}/${x.protocol}` === c);
    if (!r) return "·";
    const l = r.limit;
    return h("button", { class: "probe-btn", title: l.reject_message ?? "", onclick: () => openDrawer(id, c) }, labelOf(l));
  };
  return h(
    "div",
    {},
    h("div", { class: "lim-grid" }, ...cards),
    h("table", { class: "plain" }, h("thead", {}, h("tr", {}, h("th", {}, "边界"), ...cols.map((c) => h("th", {}, c)))), h("tbody", {}, ...ids.map((id) => h("tr", {}, h("td", {}, h("span", { class: "mono" }, id)), ...cols.map((c) => h("td", {}, cell(id, c))))))),
    h("div", { class: "small muted", style: "margin-top:8px" }, "点击任意数值或边界 ID 可在抽屉中查看二分搜索收敛轨迹与拒绝原文；≥ = 搜索上限也没被拒；< = 搜索下限就被拒。"),
  );
}

function renderAttrLayer(title, map, d) {
  const entries = Object.entries(map ?? {});
  if (!entries.length) return null;
  const colFor = (target, probeId) => {
    const r = d.runs.find((x) => x.target === target && x.probe_id === probeId) ?? d.runs.find((x) => x.target === target);
    return r ? cellKey(r) : null;
  };
  return h(
    "div",
    { style: "margin-bottom:20px" },
    h("h4", { style: "margin:0 0 10px" }, title),
    ...entries.map(([t, a]) => {
      const top5 = a.ranked.slice(0, 5);
      const labelW = 180, barW = 220, hh = Math.max(1, top5.length) * 24 + 20;
      const threshX = labelW + barW * 0.6;
      const chart = svg(
        "svg",
        { viewBox: `0 0 ${labelW + barW + 130} ${hh}`, width: "100%", style: `max-width:${labelW + barW + 130}px;display:block;margin:6px 0` },
        svg("line", { x1: threshX, y1: 10, x2: threshX, y2: hh - 2, stroke: "var(--s2)", "stroke-dasharray": "3 3" }),
        svg("text", { x: threshX + 3, y: 10, "font-size": 10, fill: "var(--s2)" }, "60% 门槛"),
        ...top5.flatMap((r, i) => {
          const y = i * 24 + 16;
          const sw = Math.max(2, r.support * barW);
          const cw = Math.max(2, r.coverage * barW);
          const color = r.excluded ? "var(--rej)" : r.id === a.best?.id ? "var(--ok)" : "var(--accent)";
          return [
            svg("text", { x: 2, y: y + 10, "font-size": 11, fill: "currentColor", class: "mono" }, r.id.length > 23 ? r.id.slice(0, 22) + "…" : r.id),
            svg("rect", { x: labelW, y, width: barW, height: 11, rx: 2, fill: "var(--line)", opacity: 0.45 }),
            svg("rect", { x: labelW, y, width: sw.toFixed(1), height: 7, rx: 2, fill: color, opacity: r.excluded ? 0.45 : 0.95 }),
            svg("rect", { x: labelW, y: y + 8, width: cw.toFixed(1), height: 3, rx: 1, fill: "var(--inc)", opacity: 0.85 }),
            svg("text", { x: labelW + barW + 6, y: y + 10, "font-size": 10.5, fill: "currentColor", class: "mono" }, `${(r.support * 100).toFixed(0)}% / 覆${(r.coverage * 100).toFixed(0)}%${r.excluded ? " 排除" : ""}`),
          ];
        }),
      );
      const verified = a.best ? a.best.matched.length - a.best.unverified_matched : 0;
      const total = a.best?.matched.length ?? 0;
      const probeBtns = (m) =>
        (m.probes ?? []).slice(0, 3).map((pid) => {
          const col = colFor(t, pid);
          return col ? h("button", { class: "probe-btn", style: "margin-right:4px", onclick: () => openDrawer(pid, col) }, pid) : h("span", { class: "mono small" }, pid);
        });
      return h(
        "div",
        { class: "subcard", style: "margin-bottom:12px" },
        h(
          "div",
          { class: "row", style: "margin-bottom:6px" },
          h("b", {}, t),
          a.best
            ? h("span", { class: "chip", style: "color:var(--ok)" }, `${a.best.title} · 置信度 ${a.confidence} · ✔ ${verified}/${total}`)
            : h("span", { class: "chip" }, a.closest ? `未达门槛（最接近 ${a.closest.id} ${(a.closest.support * 100).toFixed(0)}%）` : "没有档案得到支持"),
        ),
        ...a.notes.map((n) => h("div", { class: "small", style: "color:var(--s3)" }, `⚠ ${n}`)),
        ...a.claim_issues.map((n) => h("div", { class: "small", style: "color:var(--s1)" }, `❗ ${n}`)),
        ...(a.behavioral_hints ?? []).map((bh) => h("div", { class: "small", style: "color:var(--s2)" }, `🔍 剥头行为线索：疑似 ${bh.title}（${bh.signals.join(", ")}）`)),
        chart,
        h("table", { class: "plain" }, h("thead", {}, h("tr", {}, ...["档案", "来源", "得分", "支持度", "覆盖率", ""].map((x) => h("th", {}, x)))), h("tbody", {}, ...a.ranked.slice(0, 6).map((r) => h("tr", {}, h("td", {}, r.id), h("td", {}, r.family), h("td", { class: "mono" }, r.score.toFixed(1)), h("td", { class: "mono" }, `${(r.support * 100).toFixed(0)}%`), h("td", { class: "mono" }, `${(r.coverage * 100).toFixed(0)}%`), h("td", { class: "small" }, r.excluded ? `排除：${r.excluded}` : ""))))),
        a.best
          ? h(
              "details",
              { style: "margin-top:8px" },
              h("summary", { class: "small" }, `证据与探针溯源：命中 ${a.best.matched.length} · 不符 ${a.best.mismatched.length}（✔ 实测规则 · ◌ 文档假设）`),
              h(
                "table",
                { class: "plain" },
                h("thead", {}, h("tr", {}, ...["", "信号", "规则", "观测值", "来源探针（点击查往返）", "说明"].map((x) => h("th", {}, x)))),
                h(
                  "tbody",
                  {},
                  ...a.best.matched.map((m) => h("tr", {}, h("td", {}, m.verified ? "✔" : "◌"), h("td", { class: "mono small" }, m.signal), h("td", { class: "small" }, `${m.op} ${JSON.stringify(m.value) ?? ""}`), h("td", { class: "small" }, JSON.stringify(m.observed).slice(0, 60)), h("td", {}, ...probeBtns(m)), h("td", { class: "small" }, m.why ?? ""))),
                  ...a.best.mismatched.map((m) => h("tr", {}, h("td", {}, "✘"), h("td", { class: "mono small" }, m.signal), h("td", { class: "small" }, `${m.op} ${JSON.stringify(m.value) ?? ""}`), h("td", { class: "small" }, JSON.stringify(m.observed).slice(0, 60)), h("td", {}, ...probeBtns(m)), h("td", { class: "small" }, m.why ?? ""))),
                ),
              ),
            )
          : null,
      );
    }),
  );
}

function attributionView(d) {
  if (!d.attribution && !d.gateway) return h("div", { class: "empty" }, "没有来源归属：没有加载任何档案。");
  return h("div", {}, renderAttrLayer("上游来源归属（模型 / 云部署面）", d.attribution, d), renderAttrLayer("中间层网关归属（LiteLLM / CLIProxyAPI / new-api …）", d.gateway, d));
}

function fingerprints(d) {
  const entries = Object.entries(d.fingerprints ?? {}).filter(([, hs]) => hs.length);
  if (!entries.length) return h("div", { class: "empty" }, "没有命中任何指纹规则。", h("div", { class: "small" }, "指纹是概率性信号，黑盒无法单独证明网关身份或模型替换。"));
  return h(
    "div",
    {},
    ...entries.map(([t, hs]) =>
      h(
        "div",
        { style: "margin-bottom:14px" },
        h("div", { style: "font-weight:700;margin-bottom:6px" }, t),
        h("table", { class: "plain" }, h("tbody", {}, ...hs.map(({ hint, count }) => h("tr", {}, h("td", {}, hint.family), h("td", {}, h("span", { class: "chip" }, hint.strength === "strong" ? "强" : "弱")), h("td", { class: "small" }, hint.signal), h("td", { class: "mono" }, `×${count}`))))),
      ),
    ),
    h("div", { class: "small muted" }, "指纹是概率性信号，黑盒无法单独证明网关身份或模型替换。"),
  );
}

function saveAsBaseline(reportName, targets) {
  const sel = h("select", {}, ...targets.map((t) => h("option", { value: t }, t)));
  const name = h("input", { type: "text", value: `${targets[0]}-${new Date().toISOString().slice(0, 10)}`, style: "width:100%" });
  modal(
    "存为基线快照",
    h("div", { class: "form" }, h("label", { class: "l" }, "取哪个目标的结果"), sel, h("label", { class: "l" }, "快照名称"), name, h("div", { class: "full small muted" }, "之后在「运行」页的基线下拉里选它，就能把别的网关和这次结果逐字段对比，不用再花一次请求。")),
    async () => {
      S.baselines = await api(`/api/reports/${encodeURIComponent(reportName)}/baseline`, { method: "POST", body: JSON.stringify({ target: sel.value, name: name.value.trim() }) });
      toast(`已保存基线 ${name.value.trim()}`);
    },
    "保存",
  );
}

// ---------- 详情抽屉 ----------

function openDrawer(probeId, col) {
  S.drawer = { probeId, col };
  S.drawerTurn = 0;
  S.drawerTab = "summary";
  renderDrawer();
}
function closeDrawer() {
  S.drawer = null;
  renderDrawer();
}

function renderDrawer() {
  const dr = $("#drawer");
  const scrim = $("#scrim");
  if (!S.drawer || !S.report) {
    dr.hidden = true;
    scrim.hidden = true;
    dr.replaceChildren();
    return;
  }
  const { probeId, col } = S.drawer;
  const d = S.report;
  const run = d.runs.find((r) => r.probe_id === probeId && cellKey(r) === col);
  const probe = (d.probes ?? []).find((p) => p.id === probeId) ?? { id: probeId };
  const fs = cellFindings(probeId, col);
  const [target, protocol] = col.split("/");

  const head = h(
    "div",
    { class: "dhead" },
    h("div", { class: "row" }, h("h2", { class: "grow" }, h("span", { class: "mono" }, probe.id), "  ", probe.title ?? ""), h("button", { class: "btn sm", onclick: closeDrawer }, "关闭 Esc")),
    h("div", { class: "small muted" }, `${target} · ${PROTO[protocol] ?? protocol}${run?.model ? ` · 模型 ${run.model}` : ""}${run ? ` · run ${run.run_id}` : ""}`),
  );

  const body = h("div", { class: "dbody" });
  if (probe.description) body.append(h("div", { class: "small muted" }, probe.description));
  if (!run) body.append(h("div", { class: "empty" }, "没有这次运行。"));
  else if (run.skipped) body.append(h("div", { class: "notice" }, `跳过：${run.skipped}`));
  else {
    body.append(h("h4", {}, `发现（${fs.length}）`));
    if (!fs.length) body.append(h("div", { class: "notice ok" }, "没有发现偏差。"));
    for (const f of fs) {
      body.append(
        h(
          "div",
          { class: "finding" },
          h("div", { class: "row" }, f.label === "INCONCLUSIVE" ? h("span", { class: "sev INC" }, "?") : sevBadge(f.severity), labelChip(f.label), f.turn ? h("span", { class: "small muted" }, `第 ${f.turn} 轮`) : null),
          h("div", { class: "msg" }, f.message),
          f.evidence !== undefined ? h("details", {}, h("summary", {}, "证据"), jsonView(f.evidence)) : null,
        ),
      );
    }
    for (const n of run.notes ?? []) body.append(h("div", { class: "notice" }, n === "agent_incomplete" ? "agent 没有在 max_turns 内结束" : n));
    if (run.outcome) body.append(h("div", { class: "notice ok" }, "归类结果：", h("b", {}, run.outcome)));
    if (run.limit) {
      const l = run.limit;
      const ts = l.trials ?? [];
      const w = 520, hh = 150, padL = 52, padR = 16, padT = 14, padB = 24;
      const plotW = w - padL - padR, plotH = hh - padT - padB;
      const maxN = Math.max(1, ...ts.map((x) => x.n));
      const useLog = maxN > 100;
      const yOf = (val) => {
        const ratio = useLog ? Math.log10(val + 1) / Math.log10(maxN + 1) : val / maxN;
        return padT + plotH - ratio * plotH;
      };
      const xOf = (i) => padL + (ts.length <= 1 ? plotW / 2 : (i / (ts.length - 1)) * plotW);
      const pts = ts.map((tr, i) => `${xOf(i).toFixed(1)},${yOf(tr.n).toFixed(1)}`).join(" ");
      const limitTrace = h(
        "div",
        { class: "chart-box" },
        h("div", { class: "row small", style: "margin-bottom:6px" }, h("b", {}, `边界二分收敛轨迹 (${l.bounded})`), l.value !== undefined ? h("span", { class: "chip" }, `最大通过 ${l.value}`) : null, l.first_reject !== undefined ? h("span", { class: "chip" }, `最小被拒 ${l.first_reject}`) : null),
        svg(
          "svg",
          { viewBox: `0 0 ${w} ${hh}`, width: "100%", style: `max-width:${w}px;display:block` },
          svg("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: "var(--line)" }),
          svg("line", { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, stroke: "var(--line)" }),
          l.value !== undefined ? svg("line", { x1: padL, y1: yOf(l.value), x2: padL + plotW, y2: yOf(l.value), stroke: "var(--ok)", "stroke-dasharray": "4 3" }) : null,
          ts.length > 1 ? svg("polyline", { fill: "none", stroke: "var(--accent)", "stroke-width": 1.5, points: pts }) : null,
          ...ts.map((tr, i) => {
            const c = tr.verdict === "ok" ? "var(--ok)" : tr.verdict === "reject" ? "var(--s1)" : "var(--inc)";
            return svg("circle", { cx: xOf(i).toFixed(1), cy: yOf(tr.n).toFixed(1), r: 4, fill: c }, svg("title", {}, `#${i + 1} n=${tr.n} → HTTP ${tr.status} (${tr.verdict}) ${tr.message ?? ""}`));
          }),
          svg("text", { x: 4, y: padT + 8, "font-size": 10, fill: "var(--muted)", class: "mono" }, String(maxN)),
          svg("text", { x: 4, y: padT + plotH, "font-size": 10, fill: "var(--muted)", class: "mono" }, "0"),
          svg("text", { x: padL, y: hh - 4, "font-size": 10, fill: "var(--muted)" }, `#1 → #${ts.length} 次试验`),
        ),
        l.reject_message ? h("div", { class: "small muted", style: "margin-top:4px" }, "拒绝原文：", h("code", {}, l.reject_message)) : null,
      );
      body.append(limitTrace);
    }

    if (run.samples?.length) {
      const turns0 = run.turns ?? [];
      const all = [turns0.at(-1)?.ir, ...run.samples.map((s) => s.ir.at(-1))].filter(Boolean);
      body.append(
        h("h4", {}, `采样（${all.length} 次）`),
        h("table", { class: "plain" }, h("thead", {}, h("tr", {}, ...["#", "HTTP", "工具调用", "推理 tokens", "推理字符", "输出 tokens", "文本长度", "结束"].map((x) => h("th", {}, x)))), h("tbody", {}, ...all.map((ir, i) => h("tr", {}, h("td", { class: "mono" }, i + 1), h("td", { class: "mono" }, ir.status), h("td", { class: "mono" }, ir.tool_calls.length), h("td", { class: "mono" }, ir.metrics?.reasoning ?? "—"), h("td", { class: "mono" }, ir.reasoning_chars), h("td", { class: "mono" }, ir.metrics?.output ?? "—"), h("td", { class: "mono" }, ir.text.length), h("td", { class: "mono" }, ir.finish_raw ?? "—"))))),
      );
    }

    // 轮次
    const turns = run.turns ?? [];
    body.append(h("h4", {}, "请求与响应"));
    if (!turns.length) {
      body.append(h("div", { class: "small muted" }, "当前结果文件为精简版（不含原始请求/响应体）。"));
    } else {
      body.append(h("div", { class: "tabs" }, ...turns.map((t, i) => h("button", { class: S.drawerTurn === i ? "on" : "", onclick: () => ((S.drawerTurn = i), renderDrawer()) }, `第 ${i + 1} 轮 · HTTP ${t.exchange.status || "ERR"} · ${Math.round(t.exchange.latency_ms)}ms`))));
      const t = turns[S.drawerTurn];
      if (t) body.append(turnView(t));
    }

    if (run.mock?.length) {
      body.append(h("h4", {}, `mock 上游日志（${run.mock.length}）`));
      for (const e of run.mock) {
        body.append(
          h(
            "div",
            { class: "finding" },
            h("div", { class: "row small" }, h("span", { class: "chip" }, `第 ${e.turn} 轮`), h("span", { class: "mono" }, `${PROTO_SHORT[e.protocol]} ${e.path}`), h("span", { class: "mono" }, `→ ${e.status}`), e.signature_check ? h("span", { class: "chip" }, `签名：${e.signature_check}`) : null, h("span", { class: "muted" }, `剧本 ${e.script}`)),
            ...e.violations.map((v) => h("div", { class: `notice ${v.startsWith("error") ? "bad" : ""}` }, v)),
            e.emitted?.length ? h("div", { class: "small", style: "margin-top:6px" }, "mock 吐出：", ...e.emitted.map((c) => h("code", { style: "margin-left:6px" }, `${c.name}(${c.args})`))) : null,
            h("details", {}, h("summary", {}, "网关发给上游的请求体"), jsonView(e.body)),
            h("details", {}, h("summary", {}, "请求头"), jsonView(e.headers)),
          ),
        );
      }
    }
  }
  dr.replaceChildren(head, body);
  dr.hidden = false;
  scrim.hidden = false;
}

function turnView(t) {
  const ex = t.exchange;
  const ir = t.ir;
  const tabs = [
    ["summary", "解析结果"],
    ["request", "请求"],
    ["response", ex.events ? `响应（${ex.events.length} 个事件）` : "响应"],
    ...(ir.stream ? [["stream", `流式校验${ir.stream.violations.length ? `（${ir.stream.violations.length} 违规）` : ""}`]] : []),
  ];
  const bar = h("div", { class: "seg", style: "margin-bottom:10px" }, ...tabs.map(([k, l]) => h("button", { class: S.drawerTab === k ? "on" : "", onclick: () => ((S.drawerTab = k), renderDrawer()) }, l)));
  let content;
  if (S.drawerTab === "request") {
    content = h(
      "div",
      {},
      h("div", { class: "mono small", style: "margin-bottom:8px" }, `POST ${ex.url}`),
      h("details", {}, h("summary", {}, "请求头（已脱敏）"), jsonView(ex.request_headers)),
      jsonView(ex.request_body),
      h("div", { class: "row", style: "margin-top:8px" }, h("button", { class: "btn sm", onclick: () => navigator.clipboard.writeText(toCurl(ex)).then(() => toast("已复制 curl（key 用 $GWPROBE_KEY 占位）")) }, "复制 curl")),
    );
  } else if (S.drawerTab === "response") {
    content = h(
      "div",
      {},
      h("div", { class: "kv", style: "margin-bottom:8px" }, h("dt", {}, "状态"), h("dd", { class: "mono" }, ex.status || `网络错误 ${ex.error ?? ""}`), h("dt", {}, "首字节"), h("dd", { class: "mono" }, `${Math.round(ex.ttfb_ms)}ms`), h("dt", {}, "总耗时"), h("dd", { class: "mono" }, `${Math.round(ex.latency_ms)}ms`)),
      h("details", {}, h("summary", {}, "响应头"), jsonView(ex.headers)),
      ex.events
        ? h(
            "table",
            { class: "plain" },
            h("thead", {}, h("tr", {}, h("th", {}, "t"), h("th", {}, "event"), h("th", {}, "data"))),
            h("tbody", {}, ...ex.events.map((e) => h("tr", {}, h("td", { class: "mono" }, `${e.t}ms`), h("td", { class: "mono" }, e.event ?? ""), h("td", {}, e.data === "[DONE]" ? h("code", {}, "[DONE]") : jsonView(e.data))))),
          )
        : jsonView(ex.json ?? ex.raw),
    );
  } else if (S.drawerTab === "stream" && ir.stream) {
    const timing = ir.stream.timing;
    const evs = ex.events ?? [];
    const timeline = evs.length
      ? (() => {
          const w = 520, hh = 110, padL = 36, padR = 12, padT = 12, padB = 22;
          const plotW = w - padL - padR, plotH = hh - padT - padB;
          const maxT = Math.max(1, timing?.total_ms ?? Math.round(ex.latency_ms), ...evs.map((e) => e.t));
          const xOf = (t) => padL + (t / maxT) * plotW;
          const yOf = (i) => padT + plotH - ((i + 1) / evs.length) * plotH;
          return h(
            "div",
            { class: "chart-box" },
            h("div", { class: "small muted", style: "margin-bottom:4px" }, "SSE 事件到达时间轴（横轴 t ms，纵轴累计事件数；虚线为 TTFB）"),
            svg(
              "svg",
              { viewBox: `0 0 ${w} ${hh}`, width: "100%", style: `max-width:${w}px;display:block` },
              svg("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: "var(--line)" }),
              svg("line", { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, stroke: "var(--line)" }),
              svg("line", { x1: xOf(ex.ttfb_ms).toFixed(1), y1: padT, x2: xOf(ex.ttfb_ms).toFixed(1), y2: padT + plotH, stroke: "#0ca678", "stroke-dasharray": "3 3" }),
              svg("polyline", { fill: "none", stroke: "var(--accent)", "stroke-width": 1.6, points: evs.map((e, i) => `${xOf(e.t).toFixed(1)},${yOf(i).toFixed(1)}`).join(" ") }),
              ...evs.map((e, i) => svg("circle", { cx: xOf(e.t).toFixed(1), cy: yOf(i).toFixed(1), r: 2.5, fill: e.data === "[DONE]" ? "var(--ok)" : "var(--accent)" }, svg("title", {}, `#${i + 1} t=${e.t}ms ${e.event ?? ""}`))),
              svg("text", { x: padL, y: hh - 4, "font-size": 10, fill: "var(--muted)", class: "mono" }, "0ms"),
              svg("text", { x: padL + plotW - 42, y: hh - 4, "font-size": 10, fill: "var(--muted)", class: "mono" }, `${maxT}ms`),
            ),
            timing
              ? h("div", { class: "row small mono", style: "margin-top:6px" }, h("span", { class: "chip" }, `TTFB ${timing.ttfb_ms}ms (${Math.round(timing.ttfb_ratio * 100)}%)`), h("span", { class: "chip" }, `总耗时 ${timing.total_ms}ms`), h("span", { class: "chip" }, `内容跨度 ${timing.span_ms}ms (${Math.round(timing.span_ratio * 100)}%)`), h("span", { class: "chip" }, `最大间隔 ${timing.max_gap_ms}ms`), h("span", { class: "chip" }, `尾部爆发 ${Math.round(timing.tail_burst_ratio * 100)}%`))
              : null,
          );
        })()
      : null;
    content = h(
      "div",
      {},
      timeline,
      h("div", { class: "small muted", style: "margin-bottom:6px" }, "事件语法串（连续相同事件折叠为 +）"),
      h("div", { class: "grammar" }, ...ir.stream.grammar.split(" ").map((g) => h("span", {}, g))),
      h("h4", {}, "违规"),
      ir.stream.violations.length ? ir.stream.violations.map((v) => h("div", { class: "notice bad" }, v)) : h("div", { class: "notice ok" }, "无"),
      h("h4", {}, "警告"),
      ir.stream.warnings.length ? ir.stream.warnings.map((v) => h("div", { class: "notice" }, v)) : h("div", { class: "small muted" }, "无"),
    );
  } else {
    content = h(
      "div",
      {},
      h(
        "dl",
        { class: "kv" },
        h("dt", {}, "成功"),
        h("dd", {}, ir.ok ? "是" : "否"),
        h("dt", {}, "结束"),
        h("dd", { class: "mono" }, ir.finish_raw ? `${ir.finish_raw} → ${ir.finish}` : "—"),
        h("dt", {}, "推理"),
        h("dd", { class: "mono" }, ir.reasoning_field ? `${ir.reasoning_field}${ir.reasoning_present ? "" : "（空）"}` : "—"),
        ir.error ? [h("dt", {}, "错误"), h("dd", {}, `[${ir.error.envelope} 信封] ${ir.error.type ?? ""} ${ir.error.message ?? ""}`)] : null,
      ),
      ir.text ? [h("h4", {}, "文本"), h("pre", { class: "code" }, ir.text)] : null,
      ir.tool_calls.length
        ? [
            h("h4", {}, `工具调用（${ir.tool_calls.length}）`),
            h(
              "table",
              { class: "plain" },
              h("thead", {}, h("tr", {}, ...["id", "name", "参数类型", "参数", "合法"].map((x) => h("th", {}, x)))),
              h("tbody", {}, ...ir.tool_calls.map((tc) => h("tr", {}, h("td", { class: "mono small" }, tc.id ?? "—", tc.item_id ? h("div", { class: "muted" }, tc.item_id) : null), h("td", { class: "mono" }, tc.name ?? "—"), h("td", { class: "mono" }, tc.arguments_type), h("td", {}, jsonView(tc.arguments_raw)), h("td", {}, tc.arguments_valid ? "✓" : "✗")))),
            ),
          ]
        : null,
      ir.usage ? [h("h4", {}, "usage"), jsonView(ir.usage)] : null,
    );
  }
  return h("div", {}, bar, content);
}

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
  const reports = S.reports.length
    ? h(
        "table",
        { class: "plain" },
        h("thead", {}, h("tr", {}, ...["时间", "目标", "基线", "运行", "S1", "S2", "S3", "S4", "待定", ""].map((t) => h("th", {}, t)))),
        h(
          "tbody",
          {},
          ...S.reports.map((r) =>
            h(
              "tr",
              { class: "click", onclick: () => openReport(r.name) },
              h("td", {}, new Date(r.started).toLocaleString(), r.cancelled ? h("span", { class: "chip", style: "margin-left:6px" }, "已取消") : null),
              h("td", {}, r.targets.join(" + ")),
              h("td", { class: "small" }, r.baseline ?? "—"),
              h("td", { class: "mono" }, r.runs),
              ...SEV.map((s) => h("td", {}, r.counts[s] ? h("span", { class: `sev ${s}` }, r.counts[s]) : h("span", { class: "muted" }, "0"))),
              h("td", { class: "muted" }, r.counts.inconclusive),
              h("td", {}, h("button", { class: "btn sm", onclick: (e) => (e.stopPropagation(), saveAsBaseline(r.name, r.targets)) }, "存为基线")),
            ),
          ),
        ),
      )
    : h("div", { class: "empty" }, "还没有历史结果。");
  const baselines = S.baselines.length
    ? h("table", { class: "plain" }, h("thead", {}, h("tr", {}, ...["名称", "目标", "创建时间", "条数", "来源"].map((t) => h("th", {}, t)))), h("tbody", {}, ...S.baselines.map((b) => h("tr", {}, h("td", { class: "mono" }, b.name), h("td", {}, b.target), h("td", {}, b.created ? new Date(b.created).toLocaleString() : ""), h("td", { class: "mono" }, b.runs), h("td", { class: "small muted" }, b.from_report ?? "")))))
    : h("div", { class: "small muted" }, "还没有基线快照。在上面的某次结果上点「存为基线」。");
  return h("div", {}, card("历史结果", reports, h("button", { class: "btn sm", onclick: loadHistory }, "刷新")), card("基线快照", baselines));
}

// ---------- 目标页 ----------

function blankTarget() {
  return { name: "", base_url: "", protocols: [...Object.keys(PROTO)], models: {}, paths: {}, api_key_env: "", anthropic_version: "", upstream_mock_url: "", isNew: true };
}

function viewTargets() {
  const c = S.config;
  const list = c.targets.length
    ? c.targets.map((t) =>
        h(
          "div",
          { class: "tcard" },
          h(
            "div",
            { class: "row" },
            h("span", { class: "name" }, t.name),
            h("span", { class: "chip" }, h("span", { class: `dot ${t.key_set ? "ok" : "bad"}` }), t.key_set ? `key 已设置（${t.key_inline ? "写在配置里" : t.api_key_env}）` : `缺少 key（${t.api_key_env ?? "未指定变量"}）`),
            t.upstream_mock ? h("span", { class: "chip" }, "mock 上游") : null,
            h("span", { class: "grow" }),
            h("button", { class: "btn sm", onclick: () => ((S.edit = { ...t, upstream_mock_url: t.upstream_mock?.journal_url ?? "", isNew: false }), render()) }, "编辑"),
            h("button", { class: "btn sm danger", onclick: () => deleteTarget(t.name) }, "删除"),
          ),
          h("div", { class: "mono small muted", style: "margin:4px 0 6px" }, t.base_url),
          h("div", { class: "small" }, ...t.protocols.map((p) => h("div", {}, h("span", { class: "chip" }, PROTO_SHORT[p]), " ", h("span", { class: "mono" }, t.models[p] ?? "（未配置模型，会跳过）"), t.paths[p] ? h("span", { class: "muted mono" }, `  ${t.paths[p]}`) : null))),
        ),
      )
    : h("div", { class: "empty" }, "还没有目标。");

  const presetSel = h(
    "select",
    {
      onchange: (e) => {
        const p = PRESETS[e.target.value];
        if (p) S.edit = { ...blankTarget(), ...structuredClone(p) };
        render();
      },
    },
    h("option", { value: "" }, "从预设开始…"),
    ...Object.keys(PRESETS).map((k) => h("option", { value: k }, k)),
  );

  return h(
    "div",
    { class: "run-grid" },
    h("div", {}, card("已配置的目标", list, h("button", { class: "btn sm primary", onclick: () => ((S.edit = blankTarget()), render()) }, "新增目标"))),
    h("div", { class: "sticky" }, S.edit ? card(S.edit.isNew ? "新增目标" : `编辑 ${S.edit.name}`, targetForm(S.edit), presetSel) : card("说明", h("div", { class: "small" }, h("p", {}, "目标就是一个被测的 API 入口：原厂、网关、中转站，或者指向 mock 上游的自建网关。"), h("p", {}, "key 只保存在本机 ", h("code", {}, ".env"), "，配置文件里只记变量名，页面不会回显 key。"), h("p", {}, "mock 模式：先运行 ", h("code", {}, "npm run mock"), "，把网关渠道的地址指向 ", h("code", {}, "http://127.0.0.1:8787"), "，再在目标里填「mock 日志地址」。")), presetSel)),
  );
}

function targetForm(t) {
  const f = {
    name: h("input", { type: "text", value: t.name, disabled: !t.isNew, placeholder: "例如 deepseek" }),
    base_url: h("input", { type: "url", value: t.base_url, placeholder: "https://api.example.com" }),
    api_key_env: h("input", { type: "text", value: t.api_key_env ?? "", placeholder: "留空则用 <名称>_API_KEY" }),
    api_key: h("input", { type: "password", value: "", placeholder: t.key_set ? "已设置；留空则不修改" : "粘贴 key（只写入本机 .env）", autocomplete: "off" }),
    anthropic_version: h("input", { type: "text", value: t.anthropic_version ?? "", placeholder: "2023-06-01" }),
    upstream_mock_url: h("input", { type: "url", value: t.upstream_mock_url ?? "", placeholder: "http://127.0.0.1:8787（仅 mock 模式）" }),
  };
  const protoRows = Object.keys(PROTO).map((p) => {
    const on = h("input", { type: "checkbox", checked: t.protocols.includes(p) });
    const model = h("input", { type: "text", value: t.models[p] ?? "", placeholder: "模型名" });
    const path = h("input", { type: "text", value: t.paths[p] ?? "", placeholder: DEFAULT_PATH[p] });
    return { p, on, model, path };
  });
  const save = async () => {
    const name = f.name.value.trim();
    if (!name) return toast("请填写名称", true);
    const body = {
      base_url: f.base_url.value.trim(),
      protocols: protoRows.filter((r) => r.on.checked).map((r) => r.p),
      models: Object.fromEntries(protoRows.map((r) => [r.p, r.model.value.trim()])),
      paths: Object.fromEntries(protoRows.map((r) => [r.p, r.path.value.trim()])),
      api_key_env: f.api_key_env.value.trim(),
      api_key: f.api_key.value,
      anthropic_version: f.anthropic_version.value.trim(),
      upstream_mock_url: f.upstream_mock_url.value.trim(),
    };
    try {
      S.config = await api(`/api/targets/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(body) });
      S.edit = null;
      toast(`已保存目标 ${name}`);
      render();
    } catch (e) {
      toast(e.message, true);
    }
  };
  return h(
    "div",
    {},
    h(
      "div",
      { class: "form" },
      h("label", { class: "l" }, "名称"),
      f.name,
      h("label", { class: "l" }, "Base URL"),
      f.base_url,
      h("div", { class: "full" }, h("div", { class: "proto-rows" }, h("span", { class: "small muted" }, "协议"), h("span", { class: "small muted" }, "模型"), h("span", { class: "small muted" }, "路径（留空用默认）"), ...protoRows.flatMap((r) => [h("label", { class: "row", style: "gap:6px" }, r.on, PROTO[r.p]), r.model, r.path]))),
      h("label", { class: "l" }, "key 环境变量"),
      f.api_key_env,
      h("label", { class: "l" }, "API key"),
      f.api_key,
      h("label", { class: "l" }, "anthropic-version"),
      f.anthropic_version,
      h("label", { class: "l" }, "mock 日志地址"),
      f.upstream_mock_url,
    ),
    h("div", { class: "row", style: "margin-top:14px;justify-content:flex-end" }, h("button", { class: "btn", onclick: () => ((S.edit = null), render()) }, "取消"), h("button", { class: "btn primary", onclick: save }, "保存")),
  );
}

function deleteTarget(name) {
  modal(
    `删除目标 ${name}？`,
    h("div", { class: "small" }, "只从 targets.yaml 里移除配置；.env 里的 key 和历史结果不受影响。"),
    async () => {
      S.config = await api(`/api/targets/${encodeURIComponent(name)}`, { method: "DELETE" });
      S.sel.targets.delete(name);
      saveSel();
      render();
    },
    "删除",
  );
}

// ---------- 入口 ----------

function render() {
  renderNav();
  const main = $("#main");
  const v = S.tab === "results" ? viewResults() : S.tab === "history" ? viewHistory() : S.tab === "targets" ? viewTargets() : viewRun();
  main.replaceChildren(v);
  renderDrawer();
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && S.drawer) closeDrawer();
});
$("#scrim").addEventListener("click", closeDrawer);

(async function init() {
  try {
    const [config, baselines, current] = await Promise.all([api("/api/config"), api("/api/baselines"), api("/api/jobs/current")]);
    S.config = config;
    S.baselines = baselines;
    // 清理已不存在的选中目标
    for (const t of [...S.sel.targets]) if (!config.targets.some((x) => x.name === t)) S.sel.targets.delete(t);
    if (current?.status === "running") attachJob(current.id, current.kind);
    if (S.reportName) {
      try {
        S.report = await api(`/api/reports/${encodeURIComponent(S.reportName)}`);
      } catch {
        S.reportName = null;
      }
    }
    render();
    if (S.tab === "history") loadHistory();
  } catch (e) {
    $("#main").replaceChildren(h("div", { class: "empty" }, h("b", {}, "连接控制台后端失败"), e.message));
  }
})();
