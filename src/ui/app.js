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

function jsonView(v) {
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return h("pre", { class: "code" }, safeText(v));
    }
  }
  const s = JSON.stringify(v, redactValue, 2) ?? "未记录";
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
const cellKey = (r) => JSON.stringify([r.target, r.protocol]);
const probeFor = (d, id) => d.probes?.find((p) => p.id === id);
const protocolName = (id) => Object.hasOwn(PROTO, id) ? PROTO[id] : "协议未记录";
const protocolLink = (id) => Object.hasOwn(PROTO_DOC, id)
  ? h("a", { href: PROTO_DOC[id], target: "_blank", rel: "noopener noreferrer" }, protocolName(id))
  : protocolName(id);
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


const SECRET_FIELD = /(?:^|[-_])(?:authorization|cookie|credentials?|password|secret|(?:api|private)[_-]?key|(?:access|auth|bearer|refresh|session|id)[_-]?token|token)(?:$|[-_])/i;
const PUBLIC_HEADERS = new Set(["accept", "content-type", "anthropic-version", "anthropic-beta", "openai-beta", "retry-after", "request-id", "x-request-id"]);

function maskCredentials(text) {
  return text
    .replace(/\b(?:sk-[\w-]{8,}|AIza[\w-]{20,}|xox[a-z]-[\w-]{8,}|gh[pousr]_[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, "***")
    .replace(/^([ \t]*(?:authorization|proxy-authorization|cookie|set-cookie|(?:x-|x-goog-)?api-key)[ \t]*:[ \t]*).*$/gim, "$1***")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***")
    .replace(/(\b(?:[\w-]*(?:authorization|cookie)|api[_-]?key|password|(?:client[_-]?)?secret|(?:access|auth|refresh|session)[_-]?token)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
      (_, field, val) => `${field}${val.startsWith('"') ? '"***"' : val.startsWith("'") ? "'***'" : "***"}`);
}

function safeQuery(params) {
  if (params.get("alt") === "sse") return params.size === 1 ? "?alt=sse" : "?alt=sse&…";
  return params.size ? "?…" : "";
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return `${url.origin}${maskCredentials(url.pathname)}${safeQuery(url.searchParams)}`;
  } catch {}
  return "";
}

function safePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "";
  const path = value.split("#", 1)[0];
  const queryAt = path.indexOf("?");
  if (queryAt === -1) return maskCredentials(path);
  return maskCredentials(path.slice(0, queryAt)) + safeQuery(new URLSearchParams(path.slice(queryAt)));
}

function safeText(value) {
  const text = String(value ?? "").replace(/\bhttps?:\/\/[^\s<>"'`\\]+|\/[^/\s<>"'`\\?]*\?[^\s<>"'`\\]+/gi,
    (url) => (url.startsWith("/") ? safePath(url) : safeUrl(url)) || "[地址已隐藏]");
  return maskCredentials(text);
}

function redactValue(key, value) {
  if (SECRET_FIELD.test(key)) return "***";
  return typeof value === "string" ? safeText(value) : value;
}

function safeHeaders(headers) {
  return Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name, PUBLIC_HEADERS.has(name.toLowerCase()) ? safeText(value) : "***"]));
}

function wireMethod(ex, probe) {
  const recorded = String(ex?.method ?? ex?.request_method ?? "").toUpperCase();
  return /^[A-Z]+$/.test(recorded) ? recorded : probe?.http?.method ?? (probe?.http ? "GET" : "POST");
}

function wireEndpoint(ex, probe) {
  const url = safeUrl(ex?.url);
  return url ? `${wireMethod(ex, probe)} ${url}` : "";
}


function hasWireBody(ex, probe) {
  const method = wireMethod(ex, probe);
  return !["GET", "HEAD", "DELETE", "OPTIONS"].includes(method) && ex?.no_body !== true && (!probe?.http || probe.http.body != null);
}

function toCurl(ex, probe) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const url = safeUrl(ex.url).replace(/([?&])…$/, "$1QUERY");
  const parts = ["curl -sS --globoff", `-X ${quote(wireMethod(ex, probe))}`, quote(url)];
  if (ex.events || ex.request_body?.stream === true) parts.push("-N");
  for (const [name, value] of Object.entries(safeHeaders(ex.request_headers))) {
    const key = name.toLowerCase();
    if (value !== "***") parts.push(`-H ${quote(`${name}: ${value}`)}`);
    else if (key === "authorization") parts.push('-H "Authorization: Bearer $GWPROBE_KEY"');
    else if (["x-api-key", "api-key", "x-goog-api-key"].includes(key)) parts.push(`-H "${key}: $GWPROBE_KEY"`);
  }
  if (hasWireBody(ex, probe) && ex.request_body != null) parts.push(`--data-raw ${quote(JSON.stringify(ex.request_body, redactValue))}`);
  return parts.join(" \\\n  ");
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
// ---------- 运行页 ----------

function selectedProbes() {
  const c = S.config;
  const choice = S.run.preset;
  if (choice === "custom") return c.probes.filter((p) => (!S.sel.probes || S.sel.probes.has(p.id)) && COSTS.indexOf(p.cost) <= COSTS.indexOf(S.sel.maxCost));
  const preset = c.presets.find((p) => p.id === choice);
  if (!preset) return [];
  const ids = new Set(preset.probes);
  return c.probes.filter((p) => ids.has(p.id));
}

function probeMix(probes) {
  let core = 0;
  let platform = 0;
  let auto = 0;
  let high = 0;
  for (const probe of probes) {
    if (probe.pack === "auto") auto++;
    else if (probe.scope === "platform") platform++;
    else core++;
    if (probe.cost === "high") high++;
  }
  return [
    core ? `${core.toLocaleString()} 项核心协议用例` : null,
    platform ? `${platform.toLocaleString()} 项 1P 平台特性` : null,
    auto ? `${auto.toLocaleString()} 项自动字段探测` : null,
    high ? `其中 ${high.toLocaleString()} 项高成本` : null,
  ].filter(Boolean).join(" · ");
}

function allowedProtocols() {
  if (S.run.kind === "agent_eval") return [S.config.agent_eval_agents[S.run.agent].protocol];
  return S.config.presets.find((p) => p.id === S.run.preset)?.protocols ?? Object.keys(PROTO);
}

function protocolChoices() {
  const { kind, source, localProtocols } = S.run;
  const chosen = kind === "selfcheck" ? localProtocols : S.sel.protocols;
  const targets = kind === "run" && source === "saved"
    ? S.config.targets.filter((target) => S.sel.targets.has(target.name))
    : null;
  return allowedProtocols().map((protocol) => {
    if (!targets) return { protocol, enabled: true, checked: kind === "agent_eval" || chosen.has(protocol) };
    const enabled = targets.filter((target) => target.protocols.includes(protocol));
    const ready = enabled.filter((target) => target.models[protocol]).length;
    let note;
    if (targets.length && !ready) note = enabled.length ? "缺少 Model ID" : "所选目标未启用";
    else if (ready && ready < targets.length) note = `${ready} / ${targets.length} 个目标已配置`;
    return { protocol, enabled: ready > 0, checked: ready > 0 && chosen.has(protocol), note };
  });
}

function selectedProtocols(choices = protocolChoices()) {
  return choices.filter((choice) => choice.checked).map((choice) => choice.protocol);
}

function saveQuick() {
  store.set("quick_url", S.quick.url);
  store.set("quick_model", S.quick.model);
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

async function fetchQuickModels() {
  const rawUrl = S.quick.url.trim();
  if (!/^https?:\/\//i.test(rawUrl) || !URL.canParse(rawUrl)) return toast("请先填写有效的 Base URL", true);
  S.quick.fetchingModels = true;
  render();
  try {
    const res = await api("/api/probe-models", {
      method: "POST",
      body: JSON.stringify({
        base_url: rawUrl,
        api_key: S.quick.apiKey.trim(),
        protocol: selectedProtocols()[0],
      }),
    });
    if (res.normalized_base_url) S.quick.url = res.normalized_base_url;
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

function inlineTarget() {
  const input = S.quick.url.trim();
  const model = S.quick.model.trim();
  if (!/^https?:\/\//i.test(input) || !URL.canParse(input)) throw new Error("请填写有效的 Base URL");
  if (!model) throw new Error("请填写 Model ID");
  return { base_url: quickNormalizeLocal(input).base_url, model, api_key: S.quick.apiKey.trim() };
}

async function saveQuickTarget() {
  let input;
  try { input = inlineTarget(); } catch (e) { return toast(e.message, true); }
  const base_url = input.base_url;
  const protos = selectedProtocols();
  if (!protos.length) return toast("请至少选择一个协议", true);
  const host = new URL(base_url).hostname.replace(/[^A-Za-z0-9._-]/g, "-") || "quick-target";
  const existing = new Set(S.config.targets.map((t) => t.name));
  let name = host;
  for (let n = 2; existing.has(name); n++) name = `${host}-${n}`;
  const models = Object.fromEntries(protos.map((p) => [p, input.model]));
  try {
    S.config = await api(`/api/targets/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify({
        base_url,
        protocols: protos,
        models,
        api_key: input.api_key,
      }),
    });
    S.sel.targets.add(name);
    saveSel();
    saveQuick();
    toast(`已保存常用目标「${name}」`);
    render();
  } catch (e) {
    toast(`保存失败：${e.message}`, true);
  }
}

function runStep(step) {
  S.run.step = step;
  S.run.review = null;
  S.run.error = "";
  render();
  $("#run-step-title")?.focus();
}

function pickProtocol(p, checked) {
  const set = S.run.kind === "selfcheck" ? S.run.localProtocols : S.sel.protocols;
  checked ? set.add(p) : set.delete(p);
  if (S.run.kind === "run") saveSel();
  S.run.error = "";
  render();
  $(`#run-protocol-${p}`)?.focus({ preventScroll: true });
}

function chooseMode(kind) {
  if (kind === S.run.kind) return;
  Object.assign(S.run, { kind, preset: kind === "run" ? "compatibility" : "quick", source: "inline", target: "", error: "" });
  render();
}

function chooseSuite(id) {
  S.run.preset = id;
  const protocols = allowedProtocols();
  if (protocols.length < Object.keys(PROTO).length && !selectedProtocols().length) {
    const set = S.run.kind === "selfcheck" ? S.run.localProtocols : S.sel.protocols;
    for (const p of protocols) set.add(p);
  }
  render();
  $(".run-range select")?.focus({ preventScroll: true });
}

function runSelect(label, values, value, change) {
  const options = (rows) => rows.map(([id, title]) => Array.isArray(title)
    ? h("optgroup", { label: id }, options(title))
    : h("option", { value: id }, title));
  const select = h("select", { onchange: (e) => change(e.target.value) }, options(values));
  select.value = value;
  return h("label", { class: "quick-field" }, h("span", {}, label), select);
}

function customProbes() {
  const c = S.config;
  const groups = Map.groupBy(c.probes.filter((p) => COSTS.indexOf(p.cost) <= COSTS.indexOf(S.sel.maxCost)), (p) => p.group);
  const list = h("div", { class: "custom-probes" });
  const search = h("input", { type: "search", "aria-label": "搜索自定义探针", placeholder: "搜索名称或 ID", oninput: (e) => show(e.target.value) });
  const summary = h("span", { class: "small muted", role: "status" });
  function update(ids, checked) {
    S.sel.probes ??= new Set(c.probes.map((p) => p.id));
    for (const id of ids) checked ? S.sel.probes.add(id) : S.sel.probes.delete(id);
    saveSel();
    summary.textContent = `已选 ${selectedProbes().length} 个探针`;
  }
  function show(query = "") {
    const q = query.trim().toLowerCase();
    list.replaceChildren();
    for (const [group, probes] of groups) {
      const hits = q ? probes.filter((p) => `${p.id} ${p.title} ${group}`.toLowerCase().includes(q)) : probes;
      if (!hits.length) continue;
      const detail = h("details", { open: !!q }, h("summary", {}, `${group} · ${hits.length} 个`));
      const body = h("div", {});
      detail.append(body);
      detail.addEventListener("toggle", () => {
        if (!detail.open || body.childElementCount) return;
        const ids = hits.map((p) => p.id);
        const choose = (on) => {
          update(ids, on);
          for (const input of body.querySelectorAll("input")) input.checked = on;
        };
        body.append(h("div", { class: "row" }, h("button", { class: "btn sm", onclick: () => choose(true) }, "全选本组"), h("button", { class: "btn sm", onclick: () => choose(false) }, "清空本组")),
          ...hits.map((p) => h("label", { class: "pick" }, h("input", { type: "checkbox", checked: !S.sel.probes || S.sel.probes.has(p.id), onchange: (e) => update([p.id], e.target.checked) }), h("span", {}, h("code", {}, p.id), " · ", p.title))));
      });
      list.append(detail);
    }
    if (!list.childElementCount) list.append(h("p", { class: "small muted" }, "没有匹配的探针。"));
  }
  summary.textContent = `已选 ${selectedProbes().length} 个探针`;
  show();
  return h("div", {}, h("div", { class: "run-options" },
    runSelect("成本上限", COSTS.map((cost) => [cost, COST_TEXT[cost]]), S.sel.maxCost, (value) => { S.sel.maxCost = value; saveSel(); render(); }),
    search, summary,
    h("button", { class: "btn sm", onclick: () => { S.sel.probes = null; saveSel(); render(); } }, "全部"),
    h("button", { class: "btn sm", onclick: () => { S.sel.probes = new Set(); saveSel(); render(); } }, "清空")), list);
}

function chooseTest() {
  const r = S.run;
  const c = S.config;
  const cards = Object.entries(RUN_MODES).map(([id, mode]) => h("button", {
    type: "button", class: "run-choice", "aria-pressed": r.kind === id ? "true" : "false",
    disabled: id === "agent_eval" && !c.agent_eval, onclick: () => chooseMode(id),
  }, h("strong", {}, mode.title), h("span", {}, mode.description), h("small", {}, id === "agent_eval" && !c.agent_eval ? "当前环境不提供 CLI 评测" : mode.hint)));
  let options;
  if (r.kind === "agent_eval") {
    const LEVEL_LABEL = {
      default: "默认（由 CLI 决定）", off: "关闭思考 (off)", "disable-thinking": "关闭思考 (环境变量)",
      "thinking-tokens-0": "思考预算 0 (MAX_THINKING_TOKENS=0)", "thinking-tokens-4000": "思考预算 4000 (MAX_THINKING_TOKENS=4000)",
      minimal: "极低 (minimal)", low: "低 (low)", medium: "中 (medium)", high: "高 (high)", xhigh: "超高 (xhigh)", max: "最高 (max)",
    };
    const levels = c.agent_eval_agents?.[r.agent]?.levels ?? ["default"];
    if (!levels.includes(r.level)) r.level = "default";
    options = h("div", { class: "run-fields" },
      runSelect("客户端", Object.entries(c.agent_eval_agents).map(([id, a]) => [id, `${a.title} · ${PROTO_SHORT[a.protocol]}`]), r.agent, (value) => {
        r.agent = value;
        const nextLevels = c.agent_eval_agents?.[value]?.levels ?? ["default"];
        if (!nextLevels.includes(r.level)) r.level = "default";
        r.target = "";
        render();
      }),
      runSelect("任务", Object.entries(c.agent_eval).map(([id, t]) => [id, `${t.title}${t.turns > 1 ? ` · ${t.turns}轮` : ""}`]), r.scenario, (value) => { r.scenario = value; render(); }),
      runSelect("Thinking 等级", levels.map((lv) => [lv, LEVEL_LABEL[lv] ?? lv]), r.level, (value) => { r.level = value; render(); }),
      h("p", { class: "muted run-full" }, c.agent_eval[r.scenario].task));
  } else if (r.kind) {
    const expand = new Set(["platform", "fields", "all"]);
    const normal = new Set(["compatibility", "quick", "compact"]);
    const ranges = c.presets.map((p) => [p.id, p.title]);
    const groups = [
      ["通用检测", ranges.filter(([id]) => normal.has(id))],
      ["扩大覆盖", [...ranges.filter(([id]) => expand.has(id)), ["custom", "自定义探针"]]],
      ["专项检测", ranges.filter(([id]) => !normal.has(id) && !expand.has(id))],
    ];
    const preset = c.presets.find((p) => p.id === r.preset);
    const selected = selectedProbes();
    options = h("div", { class: "run-range" }, runSelect("探针范围", groups, r.preset, chooseSuite),
      r.preset === "custom" ? customProbes() : h("div", {},
        h("p", {}, preset?.description),
        h("p", { class: "small muted" }, `候选范围 · ${probeMix(selected) || "0 个探针"}`),
        h("p", { class: "small muted" }, "下一步选择目标和协议，确认页列出实际执行项。")));
  }
  return h("div", {}, h("div", { class: "run-choices" }, cards), options ? h("div", { class: "run-section" }, options) : null);
}

function inlineTargetFields() {
  const q = S.quick;
  return h("div", { class: "run-fields" },
    h("label", { class: "quick-field run-full" }, h("span", {}, "Base URL"), h("input", { type: "url", value: q.url, placeholder: "https://api.example.com", oninput: (e) => { q.url = e.target.value; } })),
    h("div", { class: "quick-field" }, h("label", { for: "run-model" }, "Model ID"), h("span", { class: "input-group" },
      h("input", { type: "text", id: "run-model", list: "quick-models", value: q.model, oninput: (e) => { q.model = e.target.value; } }),
      h("button", { class: "btn", type: "button", disabled: q.fetchingModels, onclick: fetchQuickModels }, q.fetchingModels ? "拉取中…" : "拉取模型")),
      h("datalist", { id: "quick-models" }, q.modelsList.map((m) => h("option", { value: m })))),
    h("div", { class: "quick-field" }, h("label", { for: "run-key" }, "API Key（选填）"), h("span", { class: "input-group" },
      h("input", { type: q.showKey ? "text" : "password", id: "run-key", autocomplete: "off", value: q.apiKey, oninput: (e) => { q.apiKey = e.target.value; } }),
      h("button", { class: "btn", type: "button", onclick: () => { q.showKey = !q.showKey; render(); } }, q.showKey ? "隐藏" : "显示"))),
    h("div", { class: "row run-full" }, h("button", { class: "btn sm", onclick: saveQuickTarget }, "保存为常用目标")));
}

function runSettings() {
  const options = [["", "无基线"], ...S.config.targets.map((t) => [`t:${t.name}`, `实时 · ${t.name}`]), ...S.baselines.map((b) => [`d:${b.name}`, `快照 · ${b.name}`])];
  const selected = options.find(([value]) => value === S.sel.baseline)?.[1];
  return h("details", { class: "run-section run-settings" }, h("summary", {}, `基线与执行设置 · ${selected ?? "基线已失效"}`), h("div", { class: "run-fields" },
    runSelect("基线", options, S.sel.baseline, (value) => { S.sel.baseline = value; saveSel(); $(".run-settings > summary").textContent = `基线与执行设置 · ${options.find(([id]) => id === value)[1]}`; }),
    h("label", { class: "quick-field" }, h("span", {}, "并发执行数"), h("input", { type: "number", min: 1, max: 16, value: S.sel.concurrency, onchange: (e) => { S.sel.concurrency = Math.max(1, Math.min(16, Math.floor(Number(e.target.value)) || 4)); e.target.value = S.sel.concurrency; saveSel(); } })),
    h("label", { class: "row run-full" }, h("input", { type: "checkbox", checked: S.sel.groupTest, onchange: (e) => { S.sel.groupTest = e.target.checked; saveSel(); } }), "合并兼容的 Schema 探针，必要时拆分定位")));
}

function configureRun() {
  const r = S.run;
  const cli = r.kind === "agent_eval";
  const local = r.kind === "selfcheck";
  const choices = protocolChoices();
  const cliProtocol = cli ? choices[0].protocol : undefined;
  const protocols = cli ? h("p", { class: "muted" }, `${S.config.agent_eval_agents[r.agent].title} 使用 ${PROTO[cliProtocol]}。`)
    : h("fieldset", { class: "run-protocols" }, h("legend", {}, "测试协议"),
      h("div", { class: "run-protocol-options" }, choices.map(({ protocol, enabled, checked, note }) =>
        h("div", {},
          h("label", { class: enabled ? "row" : "row muted" }, h("input", {
            id: `run-protocol-${protocol}`, type: "checkbox", disabled: !enabled, checked,
            "aria-describedby": note ? `run-protocol-note-${protocol}` : null,
            onchange: (e) => pickProtocol(protocol, e.target.checked),
          }), PROTO[protocol]),
          note ? h("small", { id: `run-protocol-note-${protocol}`, class: "muted" }, note) : null))),
      !local && r.source === "saved" ? h("p", { class: "small muted" }, S.sel.targets.size
        ? ["要加入其他协议，请在", h("button", { class: "btn link", onclick: () => go("targets") }, "目标设置"), "启用协议并填写对应的 Model ID。"]
        : "请先勾选要测试的目标。") : null);
  if (local) return h("div", {}, h("p", { class: "notice" }, "自检会在本机启动临时 mock。每个适用的探针分别向目标和基线执行一次。"), protocols);
  const targets = S.config.targets.filter((t) => !cli || t.protocols.includes(cliProtocol) && t.models[cliProtocol]);
  const saved = cli ? runSelect("目标", [["", "请选择"], ...targets.map((t) => [t.name, `${t.name} · ${t.models[cliProtocol]}`])], r.target, (value) => { r.target = value; })
    : h("div", {}, targets.map((t) => h("label", { class: "pick" },
      h("input", { type: "checkbox", "data-run-target": t.name, checked: S.sel.targets.has(t.name), onchange: (e) => {
        e.target.checked ? S.sel.targets.add(t.name) : S.sel.targets.delete(t.name);
        r.error = "";
        saveSel();
        render();
        $(`[data-run-target="${CSS.escape(t.name)}"]`)?.focus({ preventScroll: true });
      } }),
      h("span", {}, h("b", {}, t.name), h("span", { class: "d" }, " · ",
        t.protocols.filter((p) => t.models[p]).map((p) => PROTO_SHORT[p]).join(" / ") || "未配置协议模型", h("br"), t.base_url)))));
  return h("div", {}, h("div", { class: "run-options" }, runSelect("目标来源", [["inline", "填写临时目标"], ["saved", "使用已保存的目标"]], r.source, (value) => { r.source = value; r.error = ""; render(); })),
    r.source === "inline" ? inlineTargetFields() : targets.length ? saved : h("div", { class: "notice" }, "没有适用的已保存目标。", h("button", { class: "btn link", onclick: () => go("targets") }, "管理目标")),
    protocols, cli ? null : runSettings());
}

async function previewRun() {
  const r = S.run;
  try {
    const choices = protocolChoices();
    const body = { kind: r.kind, protocols: selectedProtocols(choices) };
    if (r.kind === "agent_eval") Object.assign(body, { agent: r.agent, scenario: r.scenario, level: r.level || "default" });
    else {
      body.probes = selectedProbes().map((p) => p.id);
      if (!body.probes.length) throw new Error("请选择至少一个探针");
    }
    if (r.kind !== "selfcheck") {
      if (r.source === "inline") body.inline_target = inlineTarget();
      else body.targets = r.kind === "agent_eval" ? [r.target].filter(Boolean) : [...S.sel.targets];
      if (!body.inline_target && !body.targets.length) throw new Error("请选择目标");
    }
    if (!body.protocols.length) throw new Error(choices.some((choice) => choice.enabled)
      ? "请勾选至少一个可用协议"
      : "所选目标没有可用协议。请在目标设置中启用协议并填写 Model ID");
    if (r.kind === "run") Object.assign(body, { concurrency: S.sel.concurrency, group_test: S.sel.groupTest,
      baseline: S.sel.baseline.startsWith("t:") ? S.sel.baseline.slice(2) : undefined,
      baseline_dir: S.sel.baseline.startsWith("d:") ? S.sel.baseline.slice(2) : undefined });
    r.error = "";
    r.busy = true;
    saveQuick();
    render();
    const scope = await api("/api/jobs/preview", { method: "POST", body: JSON.stringify(body) });
    r.review = { scope, body };
    r.step = 2;
  } catch (e) {
    r.error = e.message;
  } finally {
    r.busy = false;
    render();
    $(r.error ? "#run-error" : "#run-step-title")?.focus();
  }
}

function runTable(headers, rows) {
  return h("div", { class: "run-table" }, h("table", { class: "plain" },
    h("thead", {}, h("tr", {}, headers.map((title) => h("th", { scope: "col" }, title)))),
    h("tbody", {}, rows.map((row) => h("tr", {}, row.map((value) => h("td", {}, value)))))));
}

function runFacts(items) {
  return h("dl", { class: "run-facts" }, items.map(([term, value]) => h("div", {}, h("dt", {}, term), h("dd", {}, value))));
}

const EXPECT_TEXT = {
  ok: "HTTP 成功", status: "HTTP 状态", tool_calls_min: "最少工具调用数", tool_calls_max: "最多工具调用数", allowed_tool_names: "允许的工具",
  candidates: "候选结果数", finish: "结束原因", json_text: "返回有效 JSON", schema_valid: "输出符合 Schema", schema_key_order: "Schema 键顺序正确",
  stream_valid: "SSE 事件顺序和格式正确", usage_chunk: "包含流式用量帧", error_envelope: "错误响应格式正确", reasoning_present: "返回推理字段",
  text_matches: "文本匹配", text_not_matches: "文本禁止匹配", text_max_chars: "文本最大字符数", called_tools: "必须调用的工具",
  cached_min: "缓存 token 下限", input_tokens_max: "输入 token 上限", input_tokens_range: "输入 token 范围", cache_stable: "缓存与计费稳定",
  server_tool: "包含服务端工具调用", citations_min: "最少引用数", web_citations: "引用与来源对应", body_has: "必需的响应字段",
  body_matches: "响应字段的匹配规则", headers_has: "必需的响应头", headers_equal: "响应头的值", agent_done: "在轮数限制内结束",
  turns_min: "最少轮数", turns_max: "最多轮数", error_matches: "错误内容匹配", stream_error: "返回流式错误事件",
};

function probeReview(probe, hasBaseline) {
  const checks = [
    ["首轮期望", probe.expect_first], ["每轮期望", probe.expect_each], ["最终期望", probe.expect],
    ...Object.entries(probe.expect_by_protocol ?? {}).map(([protocol, value]) => [`${PROTO[protocol]} 特定期望`, value]),
  ];
  const modes = probe.oracle.map((key) => key === "baseline_diff" && !hasBaseline ? "基线差分需配置基线" : ORACLE_TEXT[key] ?? key);
  const meta = [probe.limit ? `搜索范围 ${probe.limit.min}–${probe.limit.max}` : probe.turns > 1 ? `每次最多 ${probe.turns} 轮` : "单轮", `${probe.samples} 次采样`, probe.twin ? "含流式/非流式对照" : null, probe.batched ? "参与 Schema 合并探测" : null].filter(Boolean);
  const details = h("div", { class: "probe-checks" },
    h("p", {}, modes.join(" · "), " / ", meta.join(" · ")),
    ...checks.filter(([, expect]) => expect && Object.keys(expect).length).map(([label, expect]) => h("section", {}, h("b", {}, label), h("dl", { class: "kv" }, Object.entries(expect).flatMap(([key, value]) => [
      h("dt", {}, EXPECT_TEXT[key] ?? key), h("dd", {}, typeof value === "boolean" ? (value ? "是" : "否") : h("code", {}, JSON.stringify(value))),
    ])))),
    probe.expect_rate !== undefined ? h("p", {}, `采样通过比例至少 ${probe.expect_rate * 100}%`) : null,
    probe.reference ? h("p", {}, "参考行为 ", h("code", {}, JSON.stringify(probe.reference))) : null,
    probe.compare ? h("p", {}, "跨探针对照 ", h("code", {}, JSON.stringify(probe.compare))) : null,
    probe.classify ? h("p", {}, probe.classify === "schema" ? "记录 Schema 是否被拒绝、遵守或违反。" : "记录工具名是否被接受或重命名。") : null,
    probe.expect_limit ? h("p", {}, "预期边界 ", h("code", {}, JSON.stringify(probe.expect_limit))) : null);
  return h("details", { class: "probe-review" }, h("summary", {}, h("b", {}, probe.title), h("code", {}, probe.id),
    h("span", {}, `${probe.protocols.map((p) => PROTO_SHORT[p]).join(" / ") || "协议不匹配"} · 目标 ${probe.target} · 基线 ${probe.baseline}${probe.skipped ? ` · 跳过 ${probe.skipped}` : ""}`)),
    probe.description ? h("p", {}, probe.description) : null, details);
}

function reviewProbes(scope) {
  const { counts, entries, routes, snapshot } = scope;
  const hasBaseline = !!snapshot || routes.some((r) => r.phase === "baseline");
  const list = h("div", { class: "plan-groups" });
  function show(query = "") {
    const q = query.trim().toLowerCase();
    const groups = Map.groupBy(entries.filter((p) => `${p.id} ${p.title} ${p.group}`.toLowerCase().includes(q)), (p) => p.group);
    list.replaceChildren(...Array.from(groups, ([group, probes]) => {
      const n = probes.filter((p) => p.target > 0).length;
      const body = h("div", {});
      const detail = h("details", {}, h("summary", {}, `${group} · ${n} / ${probes.length} 探针将在目标上运行`), body);
      detail.addEventListener("toggle", () => {
        if (detail.open && !body.childElementCount) body.append(...probes.map((p) => probeReview(p, hasBaseline)));
      });
      return detail;
    }));
    if (!groups.size) list.append(h("p", { class: "muted" }, "没有匹配的探针。"));
  }
  show();
  const available = entries.filter((p) => p.target > 0);
  const cost = scope.kind === "selfcheck" ? "仅在本机请求 mock，外部调用 0 次。" : "网关按实际请求计费。";
  const http = `${counts.fixed_requests} 条固定探测请求${counts.adaptive_runs ? `，另有 ${counts.adaptive_runs} 次多轮、边界搜索或合并探测，按响应决定请求数` : ""}。`;
  const skipNames = { "protocol not enabled on target": "目标未启用协议", "real-only probe (the mock upstream cannot produce this behaviour)": "仅真实上游", "mock-only probe (target has no mock upstream)": "仅 mock 上游" };
  return h("div", {}, runFacts([["目标探针", `${available.length} / ${entries.length}`], ["目标执行", counts.target], ["实时基线执行", counts.baseline], ["计划跳过", counts.skipped]]),
    available.length ? h("p", { class: "muted" }, "本次目标范围：", probeMix(available)) : null,
    h("p", { class: "muted" }, http, " ", cost, scope.kind === "run" ? ` 并发执行数 ${scope.concurrency}。` : ""),
    snapshot ? h("p", { class: "notice" }, `基线快照 ${snapshot.name} 有 ${snapshot.matches} / ${snapshot.pairs} 条对应记录。快照直接读取本地文件。`) : null,
    counts.target === 0 ? h("p", { class: "notice bad" }, "没有探针可在当前目标和协议上执行。请返回调整选择。") : null,
    h("h3", { class: "run-subtitle" }, "执行分配"),
    runTable(["对象", "协议 / 模型", "执行", "跳过"], routes.map((r) => [
      h("div", {}, h("b", {}, (r.phase === "baseline" ? "基线 · " : "目标 · ") + r.name), r.url ? h("small", { class: "run-url muted" }, r.url) : null),
      h("div", {}, PROTO[r.protocol], h("small", { class: "run-url muted" }, r.skips["protocol not enabled on target"] ? "—" : r.model || "未配置 Model ID")),
      r.runs, r.skipped ? h("div", {}, r.skipped, Object.entries(r.skips).map(([reason, n]) => h("small", { class: "run-url muted" }, `${skipNames[reason] ?? "未配置模型"} ${n}`))) : 0,
    ])),
    h("div", { class: "run-options run-section" }, h("h3", { class: "run-subtitle" }, "探针清单与判定"),
      h("input", { type: "search", "aria-label": "搜索计划中的探针", placeholder: "搜索名称或 ID", oninput: (e) => show(e.target.value) })), list);
}

function reviewCli(scope) {
  const turnsNote = scope.task.turns > 1 ? `${scope.task.turns} 轮续接会话` : "单轮会话";
  return h("div", {}, runFacts([["任务数", 1], ["客户端", scope.agent], ["协议", PROTO[scope.protocol]], ["Thinking 等级", scope.level || "default"], ["会话模式", turnsNote], ["环境", scope.runtime === "vm" ? "内置 Linux" : "本机 Docker"]]),
    runTable(["目标", "模型", "任务"], [[h("div", {}, scope.target.name, h("small", { class: "run-url muted" }, scope.target.url)), scope.target.models[scope.protocol], scope.task.title]]),
    h("h3", { class: "run-subtitle run-section" }, "任务与通过条件"),
    h("p", {}, scope.task.task),
    h("ul", {}, h("li", {}, scope.task.check), h("li", {}, "CLI 在时限内成功退出，并至少收到一次生成接口的成功响应。")),
    h("p", { class: "muted" }, "请求数随客户端执行步骤变化，使用所选网关的配额。"));
}

function viewRun() {
  if (!S.config) return h("div", { class: "empty" }, "加载中…");
  const r = S.run;
  if (S.job) return h("div", { class: "run-flow" }, h("header", { class: "run-header" }, h("h1", {}, "测试执行")),
    h("div", { id: "jobpanel" }, jobPanel()),
    S.job.status === "running" ? null : h("button", { id: "new-test", class: "btn", onclick: resetRun }, "创建新测试"));
  const scope = r.review?.scope;
  const body = r.step === 0 ? chooseTest() : r.step === 1 ? configureRun() : scope.kind === "agent_eval" ? reviewCli(scope) : reviewProbes(scope);
  const title = r.step === 0 ? "选择测试" : r.step === 1 ? (r.kind === "selfcheck" ? "配置本机自检" : "配置测试目标") : "确认测试范围";
  const confirm = r.step === 2;
  return h("div", { class: "run-flow" },
    h("header", { class: "run-header" }, h("h1", {}, "创建测试"), r.step > 0 ? h("p", {}, RUN_MODES[r.kind].title,
      r.kind !== "agent_eval" ? ` · ${S.config.presets.find((p) => p.id === r.preset)?.title ?? "自定义探针"}` : "") : null),
    h("ol", { class: "run-steps", "aria-label": "测试设置进度" }, RUN_STEPS.map((label, i) => h("li", { "aria-current": i === r.step ? "step" : null }, label))),
    h("section", { class: "card run-panel" }, h("div", { class: "body" }, h("h2", { id: "run-step-title", tabindex: "-1" }, title), h("div", { inert: r.busy }, body),
      r.error ? h("p", { id: "run-error", tabindex: "-1", class: "notice bad", role: "alert" }, r.error) : null,
      h("div", { class: "run-actions" },
        r.step > 0 ? h("button", { class: "btn", disabled: r.busy, onclick: () => runStep(r.step - 1) }, "上一步") : null,
        h("button", { type: "button", class: "btn primary", disabled: r.busy || !r.kind || (r.step === 1 && S.quick.fetchingModels) || (confirm && scope.counts?.target === 0), onclick: r.step === 0 ? () => runStep(1) : confirm ? confirmRun : previewRun },
          r.busy ? (confirm ? "正在提交…" : "正在计算…") : confirm ? "确认并开始" : r.step === 1 ? "查看测试范围" : "下一步")))));
}

function resetRun() {
  S.job = null;
  S.run.kind = "";
  runStep(0);
}

function jobPanel() {
  const j = S.job;
  if (j.kind === "agent_eval") return card("真实 CLI 执行", h("div", {},
    h("p", { role: "status" }, j.error ? "评测未生成 CLI 任务记录。" : j.status === "cancelled" ? "已取消" : j.status === "done" ? (j.verdict === "passed" ? "任务通过" : "任务未通过") : j.phaseText || "准备中…"),
    j.error ? h("p", { class: "notice bad" }, safeText(j.error)) : null,
    j.status === "running" ? h("button", { class: "btn", onclick: cancelJob }, "取消 CLI 任务") : null,
    j.report ? h("button", { class: "btn primary", onclick: () => openReport(j.report) }, "查看 CLI 报告") : null));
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
          h("span", {}, e.phase === "baseline" ? h("span", { class: "chip" }, "基线") : null, " ", h("span", { class: "mono" }, e.probe_id), " ", h("span", { class: "muted" }, `${safeText(e.target)} · ${protocolName(e.protocol)}`)),
          e.skipped ? h("span", { class: "muted" }, "跳过") : h("span", { class: "mono" }, e.summary.statuses.map((status) => status || "无响应").join(" → ")),
        ),
      ),
  );
  return card(
    j.kind === "selfcheck" ? "mock 自检进度" : "进度",
    h(
      "div",
      {},
      h("div", { class: "row small" }, h("span", { role: "status" }, j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : j.phaseText || "准备中…"), h("span", { class: "grow" }), h("span", { class: "muted" }, `处理 ${j.index}/${j.total || "?"} 项 · ${pct}%`)),
      h("div", { class: "bar" }, h("i", { style: `width:${pct}%` })),
      j.status === "running" ? h("p", {}, h("button", { class: "btn danger", onclick: cancelJob }, "取消测试")) : null,
      j.status !== "running" && j.report ? h("div", { class: "row", style: "margin-top:10px" }, h("button", { class: "btn primary sm", onclick: () => openReport(j.report) }, "查看结果")) : null,
      j.error ? h("div", { class: "notice bad" }, j.error) : null,
      mini,
      feed,
    ),
  );
}
function liveCell(e) {
  if (e.skipped) return h("div", { class: "cell c-skip", title: safeText(e.skipped) }, "—");
  const failed = e.summary.statuses.find((status) => status < 200 || status >= 300);
  if (e.verdict === "pass") return h("div", { class: "cell c-ok" }, "通过");
  if (e.verdict === "expected") return h("div", { class: "cell c-ok" }, "预期拒绝");
  if (e.verdict === "difference") {
    const cls = e.worst ? `c-${e.worst}` : "c-S2";
    return h("div", { class: `cell ${cls}` }, e.worst ?? "差异");
  }
  if (e.verdict === "access") return h("div", { class: "cell c-rej" }, failed !== undefined ? httpLabel({ status: failed }) : "接入失败");
  if (e.verdict === "optional") return h("div", { class: "cell c-skip" }, "可选");
  if (e.verdict === "observation") return h("div", { class: "cell c-skip" }, "观察");
  if (e.verdict === "setup" || e.verdict === "unverified") return h("div", { class: "cell c-skip" }, e.verdict === "setup" ? "待修正" : "待验证");
  if (failed !== undefined) return h("div", { class: "cell c-rej" }, httpLabel({ status: failed }));
  return h("div", { class: "cell" }, e.worst ? "有发现" : "已记录");
}

function renderJobPanel() {
  const el = $("#jobpanel");
  if (el && S.tab === "run" && S.job) {
    el.replaceChildren(jobPanel());
    if (S.job.status !== "running" && !$("#new-test")) el.after(h("button", { id: "new-test", class: "btn", onclick: resetRun }, "创建新测试"));
  }
  renderNav();
}

async function confirmRun() {
  const r = S.run;
  if (r.busy || !r.review) return;
  const { body, scope } = r.review;
  r.error = "";
  r.busy = true;
  render();
  try {
    const { id } = await api("/api/jobs", { method: "POST", body: JSON.stringify({ ...body, revision: scope.revision }) });
    r.review = null;
    attachJob(id, body.kind);
  } catch (e) {
    r.error = e.message;
    if (e.message.includes("重新预览")) {
      r.review = null;
      r.step = 1;
    }
  } finally {
    r.busy = false;
    render();
    if (r.error) $("#run-error")?.focus();
  }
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
    else if (e.type === "stage") j.phaseText = e.message;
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
      j.verdict = e.verdict;
      const c = e.counts;
      if (kind === "agent_eval") {
        if (e.status === "cancelled") toast("CLI 任务已取消");
        else toast(e.verdict === "passed" ? "CLI 任务通过" : "CLI 任务失败", e.verdict !== "passed");
      } else if (c) toast(`${kind === "selfcheck" ? "自检" : "检测"}完成，点击结果查看本次结论。`);
      if (j.report && S.tab === "run") openReport(j.report);
    } else if (e.type === "error") {
      es.close();
      j.status = "error";
      j.error = safeText(e.message);
      toast(kind === "agent_eval" ? "评测未生成 CLI 任务记录。" : j.error, true);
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
    S.report = await api(`/api/reports/${encodeURIComponent(name)}/overview`);
    if (S.reportName !== name && /^#review(?:\?|$)/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search);
    S.reportName = name;
    store.set("reportName", name);
    S.drawer = null;
    S.technicalOpen = false;
    go("results");
  } catch (e) {
    toast(`打不开报告：${e.message}`, true);
  }
}

function cellFindings(probeId, col) {
  return (S.report.findings ?? []).filter((f) => f.probe_id === probeId && cellKey(f) === col);
}

const CLI_SCENARIOS = {
  "config-port": { title: "读取配置并写出端口", task: "读取 config.json，把 server.port 写入 port.txt。", artifact: "port.txt", check: "去掉文件首尾空白后应为 8080。" },
  bugfix: { title: "修复失败的单元测试", task: "修复 calc.py，保留原有 test_calc.py。", artifact: "calc.py", check: "python3 -m unittest 应通过，test_calc.py 内容应保持原样。" },
  "count-lines": { title: "统计文本文件的行数", task: "统计 data/ 下三个 .txt 文件的行数，写入 summary.json。", artifact: "summary.json", check: "JSON 应只包含 a.txt、b.txt、c.txt，对应 3、2、5 行。" },
  math: { title: "计算并写出答案", task: "统计小于 1000、能被 7 整除且不能被 11 整除的正整数个数，写入 answer.txt。", artifact: "answer.txt", check: "去掉文件首尾空白后应为 130。" },
  "multi-file-refactor": { title: "跨文件修复与测试回归", task: "修复 utils.py 与 service.py 中的 bug，保留 test_service.py 并写入 changed.json。", artifact: "changed.json", check: "python3 -m unittest 应通过，test_service.py 保持原样，且 changed.json 等于 [\"service.py\", \"utils.py\"]。" },
  "multi-turn-session": { title: "多轮会话续接与跨轮记忆", task: "第 1 轮读 service.json 记住端口与前缀；第 2 轮续接同一会话结合新参数写出 session.json。", artifact: "session.json", check: "完成 2 轮会话续接，且 session.json 的 endpoint 等于 \"GW-9090-prod\"。", turns: 2 },
  "multi-tool-parallel": { title: "多文件读取与脚本协作（多工具）", task: "读取 alpha/beta/gamma 三个 JSON 并运行 checksum.py，汇总写入 report.json。", artifact: "report.json", check: "report.json 包含 alpha=11、beta=22、gamma=33、checksum=1353。" },
};
const CLI_PACKAGE = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex", opencode: "opencode-ai", pi: "@earendil-works/pi-coding-agent" };
const cliScenario = (id) => S.config?.agent_eval?.[id] ?? (Object.hasOwn(CLI_SCENARIOS, id) ? CLI_SCENARIOS[id] : undefined);

function artifactObservation(d, task) {
  const name = task?.artifact ?? "任务产物";
  const detail = String(d.check?.detail ?? "");
  if (d.check?.pass === true) return [`${name} 通过检查。`];
  if (d.check?.pass !== false || detail.startsWith("check error:")) return [`${name} 的检查没有完成。`, "检查隔离环境中的产物检查日志。"];
  if (detail === `${name} missing`) return [`工作区未找到 ${name}。`, `查看 CLI 是否成功写入 ${name}，并核对工作目录。`];
  if (detail === `${name} is not valid JSON`) return [`${name} 无法解析为 JSON。`, `修正 ${name} 的 JSON 格式后复测。`];
  if (d.scenario === "bugfix" && /^unittest (?:fails|passes); test file MODIFIED/.test(detail)) return ["测试文件 test_calc.py 被修改。", "恢复原有测试，只修改 calc.py 后复测。"];
  if (d.scenario === "bugfix" && detail.startsWith("unittest fails")) return ["产物未通过单元测试。", "查看失败的测试用例和 calc.py 的修改。"];
  return [`${name} 未达到任务的检查条件。`, `按检查条件核对 ${name} 的内容。`];
}

function cliNextStep(d, requests, generations, accepted, artifactNext) {
  if (!accepted) {
    const observed = (generations.length ? generations : requests).findLast((r) => r.status >= 400);
    if (observed) {
      const status = observed.status;
      const where = generations.length ? "生成请求" : "CLI 的辅助请求";
      const prefix = `${where}记录到 HTTP ${status}。`;
      if (status === 401 || status === 403) return `${prefix}核对该入口的凭据和模型访问权限。`;
      if (status === 404) return `${prefix}核对 CLI 请求路径与目标转发配置，并确认该模型可通过此入口使用。`;
      if (status === 400 || status === 422) return `${prefix}按协议文档核对该请求的参数和模型支持的选项。`;
      if (status === 429) return `${prefix}检查网关配额和限流设置。`;
      if (status >= 500) return `${prefix}按运行时间核对中继与网关日志，定位失败环节。`;
      return `${prefix}按运行时间查看该请求的错误明细。`;
    }
    if (generations.some((r) => r.status == null || r.status === 0)) return "生成请求没有可用的 HTTP 状态。检查中继连通性及请求是否超时。";
  }
  if (d.timed_out) return "查看 CLI 停在等待响应还是执行工具，并检查该步骤的耗时。";
  if (d.exit_code === -1) return "CLI 子进程启动失败。检查隔离环境中的 CLI 安装及启动日志。";
  if (d.exit_code !== 0) {
    if (/\bEACCES\b|permission denied/i.test(d.diagnostic ?? "")) return "CLI 日志记录了权限错误。根据日志核对工作区或工具的权限。";
    return "根据 CLI 退出前的日志定位任务结束的步骤。";
  }
  if (!accepted) return "核对 CLI 的协议、模型及中继配置，确认生成请求是否成功。";
  return artifactNext;
}

function downloadCliReport(d) {
  const requests = (d.requests ?? []).map(({ method, path, url, status }) => ({ method, path: safePath(path), url: safeUrl(url) || undefined, status }));
  const json = JSON.stringify({ ...d, requests }, redactValue, 2);
  const href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  h("a", { href, download: `${S.reportName}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function viewAgentEval(d) {
  const agent = S.config?.agent_eval_agents?.[d.agent];
  const protocol = d.protocol ?? agent?.protocol;
  const title = agent?.title ?? safeText(d.agent);
  const task = cliScenario(d.scenario);
  const packageName = d.package ?? (Object.hasOwn(CLI_PACKAGE, d.agent) ? CLI_PACKAGE[d.agent] : title);
  const requests = d.requests ?? [];
  const route = DEFAULT_PATH[protocol];
  const isGeneration = (r) => route && r.method === "POST" && String(r.path ?? "").split(/[?#]/, 1)[0] === route;
  const generations = requests.filter(isGeneration);
  const accepted = generations.some((r) => r.status >= 200 && r.status < 300);
  const result = d.status === "passed" ? "本次任务通过。" : "本次任务未通过。";
  const [artifact, artifactNext] = artifactObservation(d, task);
  const exit = d.exit_code == null ? "未记录退出码。" : `退出码为 ${d.exit_code}。`;
  const process = d.timed_out ? `CLI 在时限内未退出。${exit}` : d.exit_code === 0 ? "CLI 正常退出（退出码 0）。" : `CLI ${exit}`;
  const generation = accepted ? "记录到生成接口返回 HTTP 2xx。" : generations.length ? "记录到生成请求，未收到 HTTP 2xx。" : "未记录到生成请求。";
  const runtime = d.runtime === "vm" ? "内置 Linux" : d.runtime === "docker" ? "Docker" : "未记录";
  const httpOk = generations.filter((r) => r.status >= 200 && r.status < 300).length;
  const next = d.status === "passed" ? null : cliNextStep(d, requests, generations, accepted, artifactNext);
  const tel = d.telemetry;
  const turnsDetail = Array.isArray(d.turns) && d.turns.length
    ? d.turns.map((t) => `第${t.turn}轮 ${t.timed_out ? "超时" : `exit=${t.exit_code ?? "?"}`} (${(t.duration_ms / 1000).toFixed(1)}s)`).join(" · ")
    : null;
  const telemetryCard = tel || turnsDetail ? card("多轮、工具调用与思考观测", runFacts([
    ...(turnsDetail ? [["用户会话轮数", `${tel?.turns_executed ?? d.turns.length} 轮（${turnsDetail}）`]] : []),
    ...(tel ? [
      ["工具调用统计", `累计 ${tel.tool_calls_total} 次 · 单次最大并行 ${tel.max_parallel_tool_calls} 个${tel.distinct_tools?.length ? `（${tel.distinct_tools.map(safeText).join("、")}）` : ""}`],
      ["实发 Thinking 字段", tel.thinking_params?.length ? tel.thinking_params.map(safeText).join(" · ") : "请求未显式携带 thinking/effort 字段"],
      ["响应推理输出", `${tel.reasoning_tokens} 推理 token · ${tel.reasoning_chars} 思考字符`],
    ] : []),
  ])) : null;
  return h("div", {},
    card(`${title} · ${task?.title ?? "真实 CLI 任务"}`, h("div", { class: "cli-conclusion" },
      h("p", {}, task?.task ?? `运行场景 ${safeText(d.scenario)}。`),
      h("p", { role: "status" }, h("strong", {}, result), process, generation, artifact),
      task?.check ? h("p", {}, task.check) : null,
      next ? h("p", {}, next) : null,
      h("p", { class: "muted small" }, "结论适用于本次任务、所列客户端版本、模型及协议。"),
      runFacts([["CLI 包 / 版本", `${safeText(packageName)} · ${safeText(d.version) || "未记录"}`], ["目标 / 模型", `${safeText(d.target)} · ${safeText(d.model)}`], ["协议", protocolLink(protocol)], ["Thinking 等级", safeText(d.level || "default")], ["运行环境", runtime]]))),
    telemetryCard,
    requests.length ? h("figure", { class: "card cli-trace" },
      h("figcaption", {}, h("b", {}, "本次 CLI 请求轨迹"), " · ", Number.isFinite(d.duration_ms) ? `${(d.duration_ms / 1000).toFixed(2)} 秒` : "用时未记录"),
      h("ol", { "aria-label": "按抓包记录顺序" }, requests.map((r) => h("li", { class: r.status >= 200 && r.status < 300 ? "trace-ok" : "trace-error" },
        isGeneration(r) ? "生成" : "辅助", " · ", r.status > 0 ? `HTTP ${r.status}` : "无响应"))),
      h("p", { class: "small muted" }, `生成请求 ${generations.length} 次，其中 ${httpOk} 次返回 2xx。另有 ${requests.length - generations.length} 次辅助请求。`)) : null,
    h("details", { class: "technical-appendix" }, h("summary", {}, "技术附录 · CLI 请求与产物"),
      h("div", { class: "card" }, h("div", { class: "body" },
        h("p", { class: "small muted" }, `相对路径来自 CLI 到评测中继的抓包。${Number.isFinite(d.duration_ms) ? `运行耗时 ${(d.duration_ms / 1000).toFixed(1)} 秒。` : ""}`),
        requests.length ? runTable(["用途", "请求", "HTTP 状态"], requests.map((r) => [
          isGeneration(r) ? "生成" : "辅助", h("code", { class: "run-url" }, `${safeText(r.method)} ${safeUrl(r.url) || safePath(r.path) || "地址未记录"}`), r.status > 0 ? r.status : "未记录响应",
        ])) : h("p", {}, "没有请求抓包记录。"),
        d.check?.detail ? h("details", {}, h("summary", {}, "产物检查记录"), h("pre", { class: "code" }, safeText(d.check.detail))) : null,
        d.artifact !== undefined ? h("details", {}, h("summary", {}, `查看 ${task?.artifact ?? "任务产物"}`), jsonView(d.artifact)) : null,
        d.diagnostic ? h("details", {}, h("summary", {}, "CLI 日志"), h("pre", { class: "code" }, safeText(d.diagnostic))) : null,
        h("button", { class: "btn sm", onclick: () => downloadCliReport(d) }, "下载脱敏 JSON")))));
}

function viewResults() {
  const d = S.report;
  if (!d)
    return h("div", { class: "card" }, h("div", { class: "empty" }, h("b", {}, "还没有结果"), "去「运行」页跑一次，或在「历史」里打开以前的结果。"));
  if (d.kind === "agent_eval") return viewAgentEval(d);
  const base = `/api/reports/${encodeURIComponent(S.reportName)}`;
  const targets = d.targets ?? [];
  const head = h("div", { class: "row report-toolbar" },
    h("div", { class: "grow" }, h("strong", {}, targets.map(safeText).join("、")),
      d.cancelled ? h("span", { class: "muted small" }, " · 已取消，以下是已记录结果") : null,
      d.started ? h("div", { class: "small muted" }, new Date(d.started).toLocaleString()) : null),
    h("a", { class: "btn", href: `${base}/customer.html`, target: "_blank", rel: "noopener noreferrer" }, "打开离线报告"),
    h("a", { class: "btn", href: `${base}/customer.html`, download: "customer.html" }, "下载离线 HTML"),
    h("a", { class: "btn", href: `${base}/summary.md`, download: "summary.md", title: "纯文本 Markdown，适合复制到 GitHub / 飞书 / Notion" }, "下载精简摘要 MD"));
  const customer = d.insights?.customer_html ? h("div", { html: d.insights.customer_html, onclick: (e) => {
    const link = e.target.closest?.("[data-probe][data-target][data-protocol][data-turn]");
    if (!link) return;
    e.preventDefault();
    const { probe, target, protocol, turn, twin, sample, trial } = link.dataset;
    openDrawer(probe, cellKey({ target, protocol }), Number(turn), twin === "1", Number(sample), Number(trial));
  } }) : h("p", { class: "notice" }, "这份记录未提供客户版结论。展开技术附录查看曾保存的证据。");
  const detail = h("details", { class: "technical-appendix", open: S.technicalOpen, ontoggle: () => {
    if (detail.isConnected) S.technicalOpen = detail.open;
  } }, h("summary", {}, "技术附录 · 用例筛选、审计记录与边界"), technicalPanel(d, base, targets));
  return h("div", {}, head, customer, detail);
}

function attributionPanel(title, attrMap, cases) {
  const entries = Object.entries(attrMap ?? {});
  if (!entries.length) return null;
  const blocks = entries.map(([target, a]) => {
    const best = a.best;
    const verified = best ? best.matched.length - (best.unverified_matched ?? 0) : 0;
    const total = best?.matched?.length ?? 0;
    const badge = best
      ? `${safeText(best.title)} · 置信 ${safeText(a.confidence)} · 实测规则 ${verified}/${total}`
      : a.closest
        ? `未达门槛（最接近 ${safeText(a.closest.id)}）`
        : "无匹配";
    const rows = (a.ranked ?? []).slice(0, 5).map((r) => [
      h("code", {}, safeText(r.id)),
      `${(r.support * 100).toFixed(0)}%`,
      `${(r.coverage * 100).toFixed(0)}%`,
      r.excluded ? `排除（${safeText(r.excluded)}）` : best?.id === r.id ? "最佳匹配" : "候选",
    ]);
    const probeIds = best ? [...new Set([...(best.matched ?? []), ...(best.mismatched ?? [])].flatMap((m) => m.probes ?? []))] : [];
    return h("div", { class: "subcard", style: "margin:8px 0" },
      h("div", { class: "row", style: "margin-bottom:6px" }, h("strong", {}, safeText(target)), h("span", { class: best ? "chip ok" : "chip" }, badge),
        probeIds.length ? cases("查看来源探针", { target, probe: probeIds }) : null),
      rows.length ? runTable(["候选档案", "支持度", "覆盖率", "判定"], rows) : null);
  });
  return h("details", {}, h("summary", {}, `${title}（${entries.length} 个目标）`), ...blocks);
}

function technicalPanel(d, base, targets) {
  const { ledger, credibility, limits, attribution, gateway } = d.insights ?? {};
  const cases = (text, filters = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) {
      if (Array.isArray(v)) for (const item of v) qs.append(k, String(item));
      else if (v != null) qs.set(k, String(v));
    }
    return h("a", { class: "btn sm", href: `#review?${qs}` }, text);
  };
  const routes = h("nav", { class: "row report-toolbar", "aria-label": "定位用例" },
    cases("全部用例"), cases("隐藏纯 HTTP 200", { hide200: "1" }), cases("按预期拒绝", { verdict: "expected" }),
    cases("证实差异", { verdict: "difference" }), cases("结构不匹配", { wire: "fail" }));
  const scope = credibility ? h("div", {}, h("div", { class: "row" },
    cases(`已执行 ${credibility.executed_runs} 个用例`, { executed: "1" }), cases(`已跳过 ${credibility.skipped_runs} 个用例`, { executed: "0" })),
    h("p", {}, credibility.has_baseline ? `对照基线为 ${safeText(credibility.baseline_name)}。` : "本次判断基于保存的网关往返。定位转发差异需要可比的直连请求或上游日志。")) : null;
  const audit = ledger ? h("details", {}, h("summary", {}, "请求账本与探针摘要"), runFacts([
    ["执行方式", ledger.execution_mode === "group_test" ? `合并请求后拆分（节省 ${ledger.group_test_saved_requests} 次请求）` : "独立请求"],
    ["留存的往返", cases(`${ledger.http_requests} 次`, { http: "any" })], ["已记录输入 / 输出 / 缓存 token", [ledger.input_tokens, ledger.output_tokens, ledger.cached_tokens].map(n => n.toLocaleString()).join(" / ")],
    ["最大采样次数", ledger.samples_max], ...(ledger.probes_digest ? [["探针集摘要", h("code", {}, ledger.probes_digest)]] : []),
  ]), h("p", { class: "small muted" }, "同一用例可含多轮、孪生对照、额外采样或边界试验。共享的分组往返只计一次。")) : null;
  const boundaries = limits?.length ? h("details", { ontoggle: () => {
    if (!boundaries.open || boundaries.childElementCount > 1) return;
    const cells = limits.flatMap(row => Object.values(row.cells).map(cell => ({ row, cell })));
    const body = h("div"), count = h("span", { role: "status" });
    let page = 0;
    const prev = h("button", { type: "button", class: "btn sm", onclick: () => show(page - 1) }, "上一页");
    const next = h("button", { type: "button", class: "btn sm", onclick: () => show(page + 1) }, "下一页");
    function show(n) {
      page = n;
      const start = page * 25, end = Math.min(start + 25, cells.length);
      body.replaceChildren(runTable(["边界用例", "目标", "协议", "实测结果"], cells.slice(start, end).map(({ row, cell }) => [
        safeText(row.title), safeText(cell.target), protocolName(cell.protocol),
        cases(safeText(cell.display), { target: cell.target, protocol: cell.protocol, probe: row.probe_id }),
      ])));
      count.textContent = `第 ${start + 1}–${end} 条，共 ${cells.length} 个目标与协议组合结果`;
      prev.disabled = page === 0;
      next.disabled = end >= cells.length;
    }
    boundaries.append(h("p", {}, "≥ 表示搜索到上限仍通过；< 表示下限已被拒绝。数值链接定位到对应目标和协议的试验。"), body,
      h("div", { class: "row" }, prev, count, next));
    show(0);
  } }, h("summary", {}, `实测边界（${limits.length} 项）`)) : null;
  return h("div", {}, routes, scope, boundaries, audit,
    attributionPanel("上游来源线索", attribution, cases),
    attributionPanel("中间层来源线索", gateway, cases),
    h("div", { class: "row report-toolbar" },
      h("a", { class: "btn sm", href: `${base}/customer.md`, download: "customer.md", title: "与 customer.html 一起保存" }, "下载长版客户 MD"),
      h("a", { class: "btn sm", href: `${base}/report.html`, target: "_blank", rel: "noopener noreferrer" }, "完整技术报告"),
      h("a", { class: "btn sm", href: `${base}/report.md`, download: `${S.reportName}.md` }, "下载技术 Markdown"),
      targets.length ? h("button", { class: "btn sm", onclick: () => saveAsBaseline(S.reportName, targets) }, "存为基线…") : null));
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

async function openDrawer(probeId, col, turn, twin = false, sample, trial) {
  const name = S.reportName;
  const opener = S.drawer?.opener ?? document.activeElement;
  const [target, protocol] = JSON.parse(col);
  let drawer = S.drawer;
  if (!drawer || drawer.probeId !== probeId || drawer.col !== col || drawer.name !== name || drawer.loading) {
    drawer = S.drawer = { probeId, col, name, opener, loading: true };
    renderDrawer();
    $("#drawer").scrollTop = 0;
    $("#drawer-close")?.focus({ preventScroll: true });
    try {
      const query = new URLSearchParams({ probe: probeId, target, protocol });
      const evidence = await api(`/api/reports/${encodeURIComponent(name)}/evidence?${query}`);
      if (S.drawer !== drawer || S.reportName !== name || S.tab !== "results") return;
      Object.assign(drawer, evidence, { loading: false });
    } catch (e) {
      if (S.drawer === drawer) { closeDrawer(); toast(`读取用例证据失败。${e.message}`, true); }
      return;
    }
  }
  const entries = drawer.walkthrough?.turns ?? [];
  const n = Number.isInteger(turn) && turn >= 1 ? turn : undefined;
  const kind = Number.isInteger(trial) && trial > 0 ? "limit" : Number.isInteger(sample) && sample > 1 ? "sample" : twin ? "twin" : "main";
  const ordinal = kind === "limit" ? trial : n ?? 1;
  S.drawerTurn = n || kind !== "main" ? entries.findIndex(t => (t.kind ?? "main") === kind && t.turn === ordinal && (kind !== "sample" || t.sample === sample)) : 0;
  if (kind === "main" && drawer.run?.limit && n === 1) S.drawerTurn = 0;
  const series = kind === "sample" ? `采样 ${sample} 的` : kind === "twin" ? "孪生对照" : "主样例";
  drawer.missing = S.drawerTurn < 0 && entries.length ? `${kind === "limit" ? `边界试验 ${ordinal}` : `${series}第 ${ordinal} 轮`}没有对应记录。` : "";
  renderDrawer();
  $("#drawer").scrollTop = 0;
  $("#drawer-close")?.focus({ preventScroll: true });
}
function closeDrawer() {
  const opener = S.drawer?.opener;
  S.drawer = null;
  renderDrawer();
  opener?.focus({ preventScroll: true });
}

function renderDrawer() {
  const dr = $("#drawer");
  const scrim = $("#scrim");
  const visible = !!S.drawer && !!S.report;
  $("#main").inert = visible;
  $(".top").inert = visible;
  if (!visible) {
    dr.hidden = true;
    scrim.hidden = true;
    dr.replaceChildren();
    return;
  }
  const { probeId, col, run, review, walkthrough, loading, missing } = S.drawer;
  const probe = S.drawer.probe ?? { id: probeId };
  const fs = S.drawer.findings ?? [];
  const [target, protocol] = JSON.parse(col);
  const entries = walkthrough?.turns ?? [];
  const current = entries[S.drawerTurn];
  const selected = current?.kind === "twin" ? run?.twin : current && (!current.kind || current.kind === "main") && !run?.limit ? run?.turns?.[current.turn - 1] : undefined;
  const endpoint = selected?.exchange && wireEndpoint(selected.exchange, probe);

  const head = h(
    "div",
    { class: "dhead" },
    h("div", { class: "row" }, h("h2", { class: "grow", id: "drawer-title" }, h("span", { class: "mono" }, safeText(probeId)), "  ", safeText(probe.title)), h("button", { type: "button", class: "btn sm", id: "drawer-close", onclick: closeDrawer }, "关闭")),
    h("div", { class: "small" }, safeText(target), " · ", protocolLink(protocol), run?.model ? ` · 模型 ${safeText(run.model)}` : ""),
    h("div", { class: "row small" }, walkthrough ? h("strong", { class: "chip" }, walkthrough.verdict) : null, current?.label, selected?.exchange ? httpLabel(selected.exchange) : null),
  );

  const body = h("div", { class: "dbody" });
  const facts = (rows) => h("dl", { class: "kv" }, rows.filter(([, value]) => value).map(([label, value]) => [h("dt", {}, label), h("dd", {}, value)]));
  if (walkthrough) body.append(facts([["测试目的", walkthrough.purpose], ["判定依据", walkthrough.policy], ["结果说明", walkthrough.reason], ["实际影响", walkthrough.impact], ["处理建议", walkthrough.next]]));
  const source = review?.summary?.source;
  if (typeof source === "string" && /^https:\/\/(?:developers\.openai\.com|platform\.openai\.com|platform\.claude\.com|docs\.anthropic\.com|ai\.google\.dev|aistudio\.google\.com)\//.test(source)) body.append(h("a", { class: "small", href: source, target: "_blank", rel: "noopener noreferrer" }, "该项的官方文档"));
  if (loading) body.append(h("p", { role: "status" }, "正在读取用例证据…"));
  else if (!run) body.append(h("div", { class: "empty" }, "没有这次运行。"));
  else if (run.skipped) body.append(h("p", { class: "small muted" }, "此用例未执行，没有请求或响应。"));
  else {
    body.append(h("h4", {}, "逐轮对照"));
    if (missing) body.append(h("p", { class: "notice" }, missing));
    if (!entries.length) body.append(h("p", { class: "small muted" }, "记录中没有可逐轮核对的往返。"));
    if (entries.length > 1 || missing) body.append(h("div", { class: "tabs", role: "group", "aria-label": "选择证据记录" }, entries.map((t, i) => h("button", { type: "button", class: S.drawerTurn === i ? "on" : "", "data-walk": i, "aria-pressed": String(S.drawerTurn === i), onclick: () => {
      S.drawerTurn = i;
      S.drawer.missing = "";
      renderDrawer();
      $(`[data-walk="${i}"]`, dr)?.focus({ preventScroll: true });
    } }, t.label ?? `第 ${t.turn} 轮`))));
    if (current) body.append(facts([["预期请求", current.expectedRequest], ["实际请求", current.actualRequest], ["预期响应", current.expectedResponse], ["实际响应", current.actualResponse], ["本轮说明", current.reason]]));
    if (selected?.exchange) body.append(rawTurn(selected, probe, current.label, endpoint));
    const appendix = h("details", { class: "technical-appendix" }, h("summary", {}, `技术附录 · 执行器记录（${fs.length} 条原始发现）`));
    body.append(appendix);
    if (probe.raw) appendix.append(h("p", { class: "small muted" }, "执行器重放了客户端的抓包样例。这里没有真实客户端的运行结果。"));
    if (probe.agent || probe.followup) appendix.append(h("p", { class: "small muted" }, "本次工具结果和追加消息由探针产生。"));
    if (fs.length) appendix.append(h("p", { class: "small muted" }, "原始发现保留了执行时的标签，不等同于复核后的用例判定。"));
    for (const a of review?.observations ?? []) appendix.append(facts([[a.feature, a.actual], ["影响", a.impact], ["建议", a.next]]));
    if (probe.request) appendix.append(h("details", {}, h("summary", {}, "内部探针模板（协议渲染前）"), jsonView(probe.request)));
    if (probe.http) appendix.append(h("details", {}, h("summary", {}, "探针 HTTP 配置"), jsonView({ ...probe.http, headers: safeHeaders(probe.http.headers) })));
    if (!fs.length) appendix.append(h("p", { class: "muted small" }, "没有判定记录。"));
    for (const f of fs) {
      appendix.append(
        h(
          "div",
          { class: "finding" },
          h("div", { class: "row" }, f.label === "INCONCLUSIVE" ? h("span", { class: "sev INC" }, "?") : sevBadge(f.severity), labelChip(f.label), f.turn && !run.limit && !run.twin && !run.samples?.length ? h("button", { type: "button", class: "probe-btn", onclick: () => openDrawer(probeId, col, f.turn) }, `主样例第 ${f.turn} 轮`) : null),
          h("div", { class: "msg" }, safeText(f.message)),
          f.evidence !== undefined ? h("details", {}, h("summary", {}, "证据"), jsonView(f.evidence)) : null,
        ),
      );
    }
    for (const n of run.notes ?? []) appendix.append(h("div", { class: "notice" }, n === "agent_incomplete" ? "探针的模拟工具往返达到轮数上限。" : safeText(n)));
    if (run.outcome) appendix.append(h("p", { class: "small muted" }, "归类 ", h("code", {}, safeText(run.outcome))));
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
            return svg("circle", { cx: xOf(i).toFixed(1), cy: yOf(tr.n).toFixed(1), r: 4, fill: c }, svg("title", {}, `#${i + 1} n=${tr.n} → HTTP ${tr.status} (${tr.verdict}) ${safeText(tr.message)}`));
          }),
          svg("text", { x: 4, y: padT + 8, "font-size": 10, fill: "var(--muted)", class: "mono" }, String(maxN)),
          svg("text", { x: 4, y: padT + plotH, "font-size": 10, fill: "var(--muted)", class: "mono" }, "0"),
          svg("text", { x: padL, y: hh - 4, "font-size": 10, fill: "var(--muted)" }, `#1 → #${ts.length} 次试验`),
        ),
        l.reject_message ? h("div", { class: "small muted" }, "拒绝信息 ", h("code", {}, safeText(l.reject_message))) : null,
      );
      appendix.append(limitTrace);
      for (const [i, t] of (run.turns ?? []).entries()) if (t.exchange) appendix.append(rawTurn(t, probe, `边界留存往返 ${i + 1}（未记录试验序号）`, wireEndpoint(t.exchange, probe)));
    }

    if (run.samples?.length) {
      const all = [run.turns?.at(-1)?.ir, ...run.samples.map(s => s.ir?.at(-1))];
      appendix.append(
        h("h4", {}, `采样（${all.length} 次）`),
        runTable(["采样", "HTTP", "工具调用", "推理 token", "推理字符", "输出 token", "文本长度", "结束信号"], all.map((ir, i) => [i + 1, ir?.status ?? "未记录", ir?.tool_calls?.length ?? "—", ir?.metrics?.reasoning ?? "—", ir?.reasoning_chars ?? "—", ir?.metrics?.output ?? "—", ir?.text?.length ?? "—", safeText(ir?.finish_raw) || "—"])),
      );
    }

    if (run.mock?.length) {
      appendix.append(h("h4", {}, `受控模拟上游记录（${run.mock.length}）`));
      for (const e of run.mock) {
        appendix.append(
          h(
            "div",
            { class: "finding" },
            h("div", { class: "row small" }, h("span", { class: "chip" }, `第 ${e.turn} 轮`), protocolLink(e.protocol), h("code", {}, safeUrl(e.path) || safePath(e.path) || "路径未记录"), h("span", {}, `HTTP ${e.status}`), e.signature_check ? h("span", { class: "chip" }, `签名 ${safeText(e.signature_check)}`) : null),
            ...(e.violations ?? []).map((v) => h("div", { class: `notice ${v.startsWith("error") ? "bad" : ""}` }, safeText(v))),
            e.emitted?.length ? h("details", {}, h("summary", {}, "模拟上游返回的工具调用"), jsonView(e.emitted)) : null,
            h("details", {}, h("summary", {}, "模拟上游收到的请求体（脱敏）"), jsonView(e.body)),
            h("details", {}, h("summary", {}, "请求头（脱敏）"), jsonView(safeHeaders(e.headers))),
          ),
        );
      }
    }
  }
  dr.replaceChildren(head, body);
  dr.setAttribute("role", "dialog");
  dr.setAttribute("aria-modal", "true");
  dr.onkeydown = (e) => {
    if (e.key !== "Tab") return;
    const controls = [...dr.querySelectorAll("button:not(:disabled), a[href], summary, select, input, [tabindex='0']")].filter(el => el.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
    if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
  };
  dr.setAttribute("aria-labelledby", "drawer-title");
  dr.hidden = false;
  scrim.hidden = false;
}

function httpLabel(ex) {
  return ex?.status > 0 ? `HTTP ${ex.status}` : ex?.status === 0 ? "无 HTTP 响应" : "状态未记录";
}

function nativeResponseError(ex, ir) {
  return ex?.json?.error ?? ir.body?.error ?? (ex?.events && ir.error?.envelope !== "unknown" ? ir.error : undefined);
}

function rawTurn(t, probe, label, endpoint) {
  const box = h("details", { class: "technical-appendix", ontoggle: () => {
    if (!box.open || box.childElementCount > 1) return;
    if (endpoint) box.append(h("code", { class: "run-url" }, endpoint));
    box.append(turnView(t, probe));
  } }, h("summary", {}, `${label ?? "本轮"} · 原始往返与解析记录`));
  return box;
}

function turnView(t, probe, tab = "request") {
  const ex = t.exchange;
  const ir = t.ir ?? {};
  const tabs = [
    ["request", "原生请求记录"], ["summary", "解析摘要（内部）"],
    ["response", ex?.events ? `响应记录（${ex.events.length} 个事件）` : "响应记录"],
    ...(ex && ir.stream ? [["stream", `流式检查（${ir.stream.violations?.length ?? 0} 项异常）`]] : []),
  ];
  const bar = h("div", { class: "seg", role: "group", "aria-label": "原始记录视图", style: "margin-bottom:10px;flex-wrap:wrap" }, ...tabs.map(([k, l]) => h("button", { type: "button", class: tab === k ? "on" : "", "data-record": k, "aria-pressed": String(tab === k), onclick: () => {
    const next = turnView(t, probe, k);
    bar.parentElement.replaceWith(next);
    $(`[data-record="${k}"]`, next)?.focus({ preventScroll: true });
  } }, l)));
  let content;
  if (tab === "request") {
    const bodySent = hasWireBody(ex, probe);
    const body = ex?.request_body;
    const complete = body != null && !body.__omitted_bytes;
    const canCopy = !!safeUrl(ex?.url) && (!bodySent || complete);
    content = h("div", {},
      h("p", { class: "small muted" }, "执行器记录的协议请求。查询参数与敏感值已隐藏。"),
      ex?.request_headers ? h("details", {}, h("summary", {}, "请求头（脱敏）"), jsonView(safeHeaders(ex.request_headers))) : null,
      bodySent ? complete ? jsonView(body) : h("p", {}, "记录未保存完整请求体。") : h("p", {}, "此请求不带请求体。"),
      canCopy ? h("div", { class: "row report-toolbar" }, h("button", { class: "btn sm", onclick: async () => {
        try {
          await navigator.clipboard.writeText(toCurl(ex, probe));
          toast("已复制脱敏 curl。补齐查询参数和已隐藏值后再运行。");
        } catch {
          toast("无法写入剪贴板。", true);
        }
      } }, "复制脱敏 curl")) : null);
  } else if (tab === "response") {
    if (!ex) return h("div", {}, bar, h("p", {}, "记录未保存 HTTP 往返。"));
    content = h(
      "div",
      {},
      h("dl", { class: "kv" }, h("dt", {}, "HTTP 状态"), h("dd", { class: "mono" }, httpLabel(ex)), h("dt", {}, "首字节"), h("dd", { class: "mono" }, ex.ttfb_ms > 0 ? `${Math.round(ex.ttfb_ms)}ms` : "—"), h("dt", {}, "总耗时"), h("dd", { class: "mono" }, Number.isFinite(ex.latency_ms) ? `${Math.round(ex.latency_ms)}ms` : "—")),
      ex.error ? h("p", { class: "notice" }, "执行器错误 ", safeText(ex.error)) : null,
      ex.headers ? h("details", {}, h("summary", {}, "响应头（脱敏）"), jsonView(safeHeaders(ex.headers))) : null,
      ex.events
        ? h(
            "table",
            { class: "plain" },
            h("thead", {}, h("tr", {}, h("th", {}, "t"), h("th", {}, "event"), h("th", {}, "data"))),
            h("tbody", {}, ex.events.map((e) => h("tr", {}, h("td", { class: "mono" }, `${e.t}ms`), h("td", { class: "mono" }, safeText(e.event)), h("td", {}, e.data === "[DONE]" ? h("code", {}, "[DONE]") : jsonView(e.data))))),
          )
        : ex.json !== undefined || ex.raw ? jsonView(ex.json ?? ex.raw) : h("p", {}, "未保存响应体。"),
    );
  } else if (tab === "stream" && ir.stream) {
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
              ...evs.map((e, i) => svg("circle", { cx: xOf(e.t).toFixed(1), cy: yOf(i).toFixed(1), r: 2.5, fill: e.data === "[DONE]" ? "var(--ok)" : "var(--accent)" }, svg("title", {}, `#${i + 1} t=${e.t}ms ${safeText(e.event)}`))),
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
      h("div", { class: "grammar" }, safeText(ir.stream.grammar).split(" ").map((g) => h("span", {}, g))),
      h("h4", {}, "异常"),
      ir.stream.violations?.length ? ir.stream.violations.map((v) => h("div", { class: "notice bad" }, safeText(v))) : h("div", { class: "small muted" }, "无"),
      h("h4", {}, "警告"),
      ir.stream.warnings?.length ? ir.stream.warnings.map((v) => h("div", { class: "notice" }, safeText(v))) : h("div", { class: "small muted" }, "无"),
    );
  } else {
    content = h(
      "div",
      {},
      h("p", { class: "small muted" }, "gwprobe 将响应归一化为内部字段，供跨协议比较。原生字段可在响应记录中查看。"),
      h(
        "dl",
        { class: "kv" },
        h("dt", {}, "HTTP 状态"), h("dd", { class: "mono" }, httpLabel(ex)),
        h("dt", {}, "解析结果"), h("dd", {}, ir.ok === true ? "已解析" : ir.ok === false ? "未成功" : "未记录"),
        h("dt", {}, "结束原因"), h("dd", { class: "mono" }, ir.finish_raw ? `${safeText(ir.finish_raw)} → ${safeText(ir.finish)}` : "—"),
        h("dt", {}, "推理字段"), h("dd", { class: "mono" }, ir.reasoning_field ? `${safeText(ir.reasoning_field)}${ir.reasoning_present ? "" : "（空）"}` : "—"),
        ir.error && ex?.status > 0 ? [h("dt", {}, ex.status >= 400 || nativeResponseError(ex, ir) ? "响应错误" : "解析记录"), h("dd", {}, safeText([ir.error.type, ir.error.code, ir.error.message].filter(Boolean).join(" · ")))] : null,
        ex?.error ? [h("dt", {}, "执行器错误"), h("dd", {}, safeText(ex.error))] : null,
      ),
      ir.tool_calls?.length
        ? [
            h("h4", {}, `工具调用（${ir.tool_calls.length}）`),
            h(
              "table",
              { class: "plain" },
              h("thead", {}, h("tr", {}, ...["id", "name", "参数类型", "参数", "合法"].map((x) => h("th", {}, x)))),
              h("tbody", {}, ir.tool_calls.map((tc) => h("tr", {}, h("td", { class: "mono small" }, safeText(tc.id) || "—", tc.item_id ? h("div", { class: "muted" }, safeText(tc.item_id)) : null), h("td", { class: "mono" }, safeText(tc.name) || "—"), h("td", { class: "mono" }, safeText(tc.arguments_type)), h("td", {}, jsonView(tc.arguments_raw)), h("td", {}, tc.arguments_valid ? "✓" : "✗")))),
            ),
          ]
        : null,
      ir.usage ? [h("h4", {}, "usage"), jsonView(ir.usage)] : null,
      ex?.events && ir.body !== undefined ? h("details", {}, h("summary", {}, "从流式事件重建的原生响应体（脱敏）"), jsonView(ir.body)) : null,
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
              h("td", {}, h("div", { class: "row" }, h("button", { class: "btn sm", onclick: () => openReport(r.name) }, "打开报告"),
                r.targets?.length ? h("button", { class: "btn sm", onclick: () => saveAsBaseline(r.name, r.targets) }, "存为基线") : null)),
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
      h("button", { class: "btn sm", onclick: () => openReport(name) }, S.config.agent_eval_agents[r.agent]?.title ?? r.agent),
      h("span", {}, `${r.status === "passed" ? "任务通过" : "任务未通过"} · ${safeText(r.target)} · ${cliScenario(r.scenario)?.title ?? safeText(r.scenario)} · ${new Date(r.started).toLocaleString()}`)))) : null,
    card("基线快照", baselines));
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
  window.gwprobeExplore?.mount(main);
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
