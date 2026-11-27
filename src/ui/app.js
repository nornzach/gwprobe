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
  },
  job: null,
  report: null,
  reportName: store.get("reportName", null),
  filters: { sev: new Set(SEV), showInc: false, q: "" },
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

function summarize(run) {
  const err = run.turns.find((t) => !t.ir.ok)?.ir.error;
  return {
    statuses: run.turns.map((t) => t.exchange.status),
    tool_calls: run.turns.map((t) => t.ir.tool_calls.length),
    finish: run.turns.at(-1)?.ir.finish_raw,
    error: err ? `${err.type ?? ""} ${err.message ?? ""}`.trim() : undefined,
    reasoning: run.turns.map((t) => t.ir.reasoning_field).find(Boolean),
    grammar: run.turns.find((t) => t.ir.stream)?.ir.stream.grammar,
    latency: Math.round(run.turns.reduce((n, t) => n + t.exchange.latency_ms, 0)),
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
  $("#jobpill").replaceChildren(
    j
      ? h(
          "span",
          { class: "pill", onclick: () => go("run") },
          h("span", { class: `dot ${j.status === "running" ? "live" : j.status === "done" ? "ok" : "bad"}` }),
          j.status === "running" ? `运行中 ${j.index}/${j.total || "…"}` : j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : "出错",
        )
      : "",
  );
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

function viewRun() {
  const c = S.config;
  if (!c) return h("div", { class: "empty" }, "加载中…");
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
  const probeList = Object.entries(groups).map(([g, ps]) => [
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
  ]);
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

  const running = S.job?.status === "running";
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
      "div",
      { class: "row" },
      h("button", { class: "btn primary", disabled: running || !S.sel.targets.size || !nProbes || !S.sel.protocols.size, onclick: startRun }, "开始检测"),
      h("button", { class: "btn", disabled: running || !nProbes, onclick: startSelfcheck, title: "起一个临时 mock，自己和自己比；任何发现都是检测器的误报" }, "mock 自检"),
      running ? h("button", { class: "btn danger", onclick: cancelJob }, "取消") : null,
    ),
  );

  return h(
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
    h("div", { class: "sticky" }, card("执行", controls), h("div", { id: "jobpanel" }, S.job ? jobPanel() : null)),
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

function viewResults() {
  const d = S.report;
  if (!d)
    return h("div", { class: "card" }, h("div", { class: "empty" }, h("b", {}, "还没有结果"), "去「运行」页跑一次，或在「历史」里打开以前的结果。"));
  const real = d.findings.filter((f) => f.label !== "INCONCLUSIVE");
  const inc = d.findings.length - real.length;
  const cols = [...new Set(d.runs.map(cellKey))];
  const probes = d.probes.filter(matchesQuery);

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
    ...(d.attribution ? [["attr", "来源归属"]] : []),
    ["fp", "指纹线索"],
  ];
  const sub = h(
    "div",
    { class: "card" },
    h("div", { class: "body" }, h("div", { class: "tabs" }, ...views.map(([k, t]) => h("button", { class: S.view === k ? "on" : "", onclick: () => ((S.view = k), render()) }, t))), S.view === "findings" ? findingsList(d) : S.view === "obs" ? observations(d) : S.view === "limits" ? limitsView(d) : S.view === "attr" ? attributionView(d) : fingerprints(d)),
  );

  return h(
    "div",
    {},
    h(
      "div",
      { class: "row", style: "margin-bottom:14px" },
      h(
        "div",
        { class: "grow" },
        h("div", { style: "font-size:16px;font-weight:700" }, d.targets.join(" + "), d.cancelled ? h("span", { class: "chip", style: "margin-left:8px" }, "已取消（部分结果）") : null),
        h("div", { class: "small muted" }, `${new Date(d.started).toLocaleString()} · 基线：${d.baseline ?? "无"} · ${d.runs.filter((r) => !r.skipped).length} 次运行 · ${S.reportName}`),
      ),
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
      h("a", { class: "btn", href: `/api/reports/${encodeURIComponent(S.reportName)}/report.md`, download: `${S.reportName}.md` }, "下载 report.md"),
      h("button", { class: "btn", onclick: () => saveAsBaseline(S.reportName, d.targets) }, "存为基线…"),
    ),
    h("div", { style: "margin-bottom:14px" }, summary),
    h("section", { class: "card" }, matrix),
    sub,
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
  const fs = d.findings.filter(visible).filter((f) => matchesQuery(d.probes.find((p) => p.id === f.probe_id) ?? { id: f.probe_id }));
  if (!fs.length) return h("div", { class: "empty" }, "当前筛选下没有发现。");
  const order = [...SEV, "INC"];
  fs.sort((a, b) => order.indexOf(a.label === "INCONCLUSIVE" ? "INC" : a.severity) - order.indexOf(b.label === "INCONCLUSIVE" ? "INC" : b.severity));
  return h(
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
  const cell = (r) => {
    if (!r) return "·";
    const l = r.limit;
    if (l.ignored) return h("span", { class: "muted", title: l.trials.at(-1)?.message }, "被忽略");
    if (l.bounded === "at_least_max") return h("span", { class: "mono" }, `≥ ${l.value}`);
    if (l.bounded === "below_min") return h("span", { class: "mono", title: l.reject_message }, `< ${l.first_reject}`);
    if (l.bounded === "inconclusive") return h("span", { class: "muted", title: l.trials.map((t) => `${t.n}→${t.status}`).join(" ") }, `不确定${l.value !== undefined ? `（≥${l.value}）` : ""}`);
    return h("b", { class: "mono", title: l.reject_message ?? "" }, String(l.value));
  };
  return h(
    "div",
    {},
    h("table", { class: "plain" }, h("thead", {}, h("tr", {}, h("th", {}, "边界"), ...cols.map((c) => h("th", {}, c)))), h("tbody", {}, ...ids.map((id) => h("tr", {}, h("td", {}, h("span", { class: "mono" }, id)), ...cols.map((c) => h("td", {}, cell(runs.find((r) => r.probe_id === id && `${r.target}/${r.protocol}` === c)))))))),
    h("div", { class: "small muted", style: "margin-top:8px" }, "数字 = 最大被接受的取值（悬停看拒绝时的错误消息）；≥ = 搜索上限也没被拒；< = 搜索下限就被拒（通常是该功能整个不被支持）；被忽略 = 返回 2xx 但功能没有生效。"),
  );
}

function attributionView(d) {
  const entries = Object.entries(d.attribution ?? {});
  if (!entries.length) return h("div", { class: "empty" }, "没有来源归属：没有加载任何档案。");
  return h(
    "div",
    {},
    ...entries.map(([t, a]) =>
      h(
        "div",
        { style: "margin-bottom:18px" },
        h("div", { style: "font-weight:700;margin-bottom:6px" }, t, a.best ? h("span", { class: "chip", style: "margin-left:8px" }, `${a.best.title} · 置信度 ${a.confidence}`) : h("span", { class: "chip", style: "margin-left:8px" }, "没有档案得到支持")),
        ...a.notes.map((n) => h("div", { class: "small", style: "color:var(--warn,#b36b00)" }, `⚠ ${n}`)),
        ...a.claim_issues.map((n) => h("div", { class: "small", style: "color:var(--bad,#c0392b)" }, `❗ ${n}`)),
        h("table", { class: "plain" }, h("thead", {}, h("tr", {}, ...["档案", "来源", "得分", "支持度", "覆盖率", ""].map((x) => h("th", {}, x)))), h("tbody", {}, ...a.ranked.slice(0, 6).map((r) => h("tr", {}, h("td", {}, r.id), h("td", {}, r.family), h("td", { class: "mono" }, r.score.toFixed(1)), h("td", { class: "mono" }, `${(r.support * 100).toFixed(0)}%`), h("td", { class: "mono" }, `${(r.coverage * 100).toFixed(0)}%`), h("td", { class: "small" }, r.excluded ? `排除：${r.excluded}` : ""))))),
        a.best ? h("details", {}, h("summary", { class: "small" }, `证据：命中 ${a.best.matched.length} · 不符 ${a.best.mismatched.length}（✔ 实测规则 · ◌ 文档假设）`), h("table", { class: "plain" }, h("tbody", {}, ...a.best.matched.map((m) => h("tr", {}, h("td", {}, m.verified ? "✔" : "◌"), h("td", { class: "mono small" }, m.signal), h("td", { class: "small" }, `${m.op} ${JSON.stringify(m.value) ?? ""}`), h("td", { class: "small" }, JSON.stringify(m.observed).slice(0, 60)), h("td", { class: "small" }, m.why ?? ""))), ...a.best.mismatched.map((m) => h("tr", {}, h("td", {}, "✘"), h("td", { class: "mono small" }, m.signal), h("td", { class: "small" }, `${m.op} ${JSON.stringify(m.value) ?? ""}`), h("td", { class: "small" }, JSON.stringify(m.observed).slice(0, 60)), h("td", { class: "small" }, m.why ?? "")))))) : "",
      ),
    ),
  );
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
  const probe = d.probes.find((p) => p.id === probeId) ?? { id: probeId };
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
    if (run.samples?.length) {
      const all = [run.turns.at(-1).ir, ...run.samples.map((s) => s.ir.at(-1))];
      body.append(
        h("h4", {}, `采样（${all.length} 次）`),
        h("table", { class: "plain" }, h("thead", {}, h("tr", {}, ...["#", "HTTP", "工具调用", "推理 tokens", "推理字符", "输出 tokens", "文本长度", "结束"].map((x) => h("th", {}, x)))), h("tbody", {}, ...all.map((ir, i) => h("tr", {}, h("td", { class: "mono" }, i + 1), h("td", { class: "mono" }, ir.status), h("td", { class: "mono" }, ir.tool_calls.length), h("td", { class: "mono" }, ir.metrics?.reasoning ?? "—"), h("td", { class: "mono" }, ir.reasoning_chars), h("td", { class: "mono" }, ir.metrics?.output ?? "—"), h("td", { class: "mono" }, ir.text.length), h("td", { class: "mono" }, ir.finish_raw ?? "—"))))),
      );
    }

    // 轮次
    body.append(h("h4", {}, "请求与响应"));
    body.append(h("div", { class: "tabs" }, ...run.turns.map((t, i) => h("button", { class: S.drawerTurn === i ? "on" : "", onclick: () => ((S.drawerTurn = i), renderDrawer()) }, `第 ${i + 1} 轮 · HTTP ${t.exchange.status || "ERR"} · ${Math.round(t.exchange.latency_ms)}ms`))));
    const t = run.turns[S.drawerTurn];
    if (t) body.append(turnView(t));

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
    content = h(
      "div",
      {},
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
