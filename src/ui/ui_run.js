// Run configuration, scope preview, and live job progress view extracted from app.js.
import { $, h, api, toast, safeText, runTable, runFacts, httpLabel } from "./ui_utils.js";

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

function selectedProbes(ctx) {
  const { S, COSTS } = ctx;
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

function allowedProtocols(ctx) {
  const { S, PROTO } = ctx;
  if (S.run.kind === "agent_eval") return [S.config.agent_eval_agents[S.run.agent].protocol];
  return S.config.presets.find((p) => p.id === S.run.preset)?.protocols ?? Object.keys(PROTO);
}

function protocolChoices(ctx) {
  const { S } = ctx;
  const { kind, source, localProtocols } = S.run;
  const chosen = kind === "selfcheck" ? localProtocols : S.sel.protocols;
  const targets = kind === "run" && source === "saved"
    ? S.config.targets.filter((target) => S.sel.targets.has(target.name))
    : null;
  return allowedProtocols(ctx).map((protocol) => {
    if (!targets) return { protocol, enabled: true, checked: kind === "agent_eval" || chosen.has(protocol) };
    const enabled = targets.filter((target) => target.protocols.includes(protocol));
    const ready = enabled.filter((target) => target.models[protocol]).length;
    let note;
    if (targets.length && !ready) note = enabled.length ? "缺少 Model ID" : "所选目标未启用";
    else if (ready && ready < targets.length) note = `${ready} / ${targets.length} 个目标已配置`;
    return { protocol, enabled: ready > 0, checked: ready > 0 && chosen.has(protocol), note };
  });
}

function selectedProtocols(ctx, choices = protocolChoices(ctx)) {
  return choices.filter((choice) => choice.checked).map((choice) => choice.protocol);
}

function saveQuick(ctx) {
  const { S, store } = ctx;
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

async function fetchQuickModels(ctx) {
  const { S, render } = ctx;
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
        protocol: selectedProtocols(ctx)[0],
      }),
    });
    if (res.normalized_base_url) S.quick.url = res.normalized_base_url;
    if (!res.ok) {
      toast(`拉取模型失败：${res.error || "未知错误"}`, true);
    } else {
      S.quick.modelsList = res.models ?? [];
      if (!S.quick.model.trim() && S.quick.modelsList.length) S.quick.model = S.quick.modelsList[0];
      saveQuick(ctx);
      toast(`已拉取 ${S.quick.modelsList.length} 个模型`);
    }
  } catch (e) {
    toast(`拉取模型失败：${e.message}`, true);
  } finally {
    S.quick.fetchingModels = false;
    render();
  }
}

function inlineTarget(ctx) {
  const { S } = ctx;
  const input = S.quick.url.trim();
  const model = S.quick.model.trim();
  if (!/^https?:\/\//i.test(input) || !URL.canParse(input)) throw new Error("请填写有效的 Base URL");
  if (!model) throw new Error("请填写 Model ID");
  return { base_url: quickNormalizeLocal(input).base_url, model, api_key: S.quick.apiKey.trim() };
}

async function saveQuickTarget(ctx) {
  const { S, saveSel, render } = ctx;
  let input;
  try { input = inlineTarget(ctx); } catch (e) { return toast(e.message, true); }
  const base_url = input.base_url;
  const protos = selectedProtocols(ctx);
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
    saveQuick(ctx);
    toast(`已保存常用目标「${name}」`);
    render();
  } catch (e) {
    toast(`保存失败：${e.message}`, true);
  }
}

function runStep(step, ctx) {
  const { S, render } = ctx;
  S.run.step = step;
  S.run.review = null;
  S.run.error = "";
  render();
  $("#run-step-title")?.focus();
}

function pickProtocol(p, checked, ctx) {
  const { S, saveSel, render } = ctx;
  const set = S.run.kind === "selfcheck" ? S.run.localProtocols : S.sel.protocols;
  checked ? set.add(p) : set.delete(p);
  if (S.run.kind === "run") saveSel();
  S.run.error = "";
  render();
  $(`#run-protocol-${p}`)?.focus({ preventScroll: true });
}

function chooseMode(kind, ctx) {
  const { S, render } = ctx;
  if (kind === S.run.kind) return;
  Object.assign(S.run, { kind, preset: kind === "run" ? "compatibility" : "quick", source: "inline", target: "", error: "" });
  render();
}

function chooseSuite(id, ctx) {
  const { S, PROTO, render } = ctx;
  S.run.preset = id;
  const protocols = allowedProtocols(ctx);
  if (protocols.length < Object.keys(PROTO).length && !selectedProtocols(ctx).length) {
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

function customProbes(ctx) {
  const { S, COSTS, COST_TEXT, saveSel, render } = ctx;
  const c = S.config;
  const groups = Map.groupBy(c.probes.filter((p) => COSTS.indexOf(p.cost) <= COSTS.indexOf(S.sel.maxCost)), (p) => p.group);
  const list = h("div", { class: "custom-probes" });
  const search = h("input", { type: "search", "aria-label": "搜索自定义探针", placeholder: "搜索名称或 ID", oninput: (e) => show(e.target.value) });
  const summary = h("span", { class: "small muted", role: "status" });
  function update(ids, checked) {
    S.sel.probes ??= new Set(c.probes.map((p) => p.id));
    for (const id of ids) checked ? S.sel.probes.add(id) : S.sel.probes.delete(id);
    saveSel();
    summary.textContent = `已选 ${selectedProbes(ctx).length} 个探针`;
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
  summary.textContent = `已选 ${selectedProbes(ctx).length} 个探针`;
  show();
  return h("div", {}, h("div", { class: "run-options" },
    runSelect("成本上限", COSTS.map((cost) => [cost, COST_TEXT[cost]]), S.sel.maxCost, (value) => { S.sel.maxCost = value; saveSel(); render(); }),
    search, summary,
    h("button", { class: "btn sm", onclick: () => { S.sel.probes = null; saveSel(); render(); } }, "全部"),
    h("button", { class: "btn sm", onclick: () => { S.sel.probes = new Set(); saveSel(); render(); } }, "清空")), list);
}

function chooseTest(ctx) {
  const { S, RUN_MODES, PROTO_SHORT, render } = ctx;
  const r = S.run;
  const c = S.config;
  const cards = Object.entries(RUN_MODES).map(([id, mode]) => h("button", {
    type: "button", class: "run-choice", "aria-pressed": r.kind === id ? "true" : "false",
    disabled: id === "agent_eval" && !c.agent_eval, onclick: () => chooseMode(id, ctx),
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
    const expand = new Set(["compatibility-full", "platform", "fields", "all"]);
    const normal = new Set(["compatibility", "quick", "compact"]);
    const ranges = c.presets.map((p) => [p.id, p.title]);
    const groups = [
      ["通用检测", ranges.filter(([id]) => normal.has(id))],
      ["扩大覆盖", [...ranges.filter(([id]) => expand.has(id)), ["custom", "自定义探针"]]],
      ["专项检测", ranges.filter(([id]) => !normal.has(id) && !expand.has(id))],
    ];
    const preset = c.presets.find((p) => p.id === r.preset);
    const selected = selectedProbes(ctx);
    options = h("div", { class: "run-range" }, runSelect("探针范围", groups, r.preset, (id) => chooseSuite(id, ctx)),
      r.preset === "custom" ? customProbes(ctx) : h("div", {},
        h("p", {}, preset?.description),
        h("p", { class: "small muted" }, `候选范围 · ${probeMix(selected) || "0 个探针"}`),
        h("p", { class: "small muted" }, "下一步选择目标和协议，确认页列出实际执行项。")));
  }
  return h("div", {}, h("div", { class: "run-choices" }, cards), options ? h("div", { class: "run-section" }, options) : null);
}

function inlineTargetFields(ctx) {
  const { S, render } = ctx;
  const q = S.quick;
  return h("div", { class: "run-fields" },
    h("label", { class: "quick-field run-full" }, h("span", {}, "Base URL"), h("input", { type: "url", value: q.url, placeholder: "https://api.example.com", oninput: (e) => { q.url = e.target.value; } })),
    h("div", { class: "quick-field" }, h("label", { for: "run-model" }, "Model ID"), h("span", { class: "input-group" },
      h("input", { type: "text", id: "run-model", list: "quick-models", value: q.model, oninput: (e) => { q.model = e.target.value; } }),
      h("button", { class: "btn", type: "button", disabled: q.fetchingModels, onclick: () => fetchQuickModels(ctx) }, q.fetchingModels ? "拉取中…" : "拉取模型")),
      h("datalist", { id: "quick-models" }, q.modelsList.map((m) => h("option", { value: m })))),
    h("div", { class: "quick-field" }, h("label", { for: "run-key" }, "API Key（选填）"), h("span", { class: "input-group" },
      h("input", { type: q.showKey ? "text" : "password", id: "run-key", autocomplete: "off", value: q.apiKey, oninput: (e) => { q.apiKey = e.target.value; } }),
      h("button", { class: "btn", type: "button", onclick: () => { q.showKey = !q.showKey; render(); } }, q.showKey ? "隐藏" : "显示"))),
    h("div", { class: "row run-full" }, h("button", { class: "btn sm", onclick: () => saveQuickTarget(ctx) }, "保存为常用目标")));
}

function runSettings(ctx) {
  const { S, saveSel } = ctx;
  const options = [["", "无基线"], ...S.config.targets.map((t) => [`t:${t.name}`, `实时 · ${t.name}`]), ...S.baselines.map((b) => [`d:${b.name}`, `快照 · ${b.name}`])];
  const selected = options.find(([value]) => value === S.sel.baseline)?.[1];
  return h("details", { class: "run-section run-settings" }, h("summary", {}, `基线与执行设置 · ${selected ?? "基线已失效"}`), h("div", { class: "run-fields" },
    runSelect("基线", options, S.sel.baseline, (value) => { S.sel.baseline = value; saveSel(); $(".run-settings > summary").textContent = `基线与执行设置 · ${options.find(([id]) => id === value)[1]}`; }),
    h("label", { class: "quick-field" }, h("span", {}, "并发执行数"), h("input", { type: "number", min: 1, max: 16, value: S.sel.concurrency, onchange: (e) => { S.sel.concurrency = Math.max(1, Math.min(16, Math.floor(Number(e.target.value)) || 4)); e.target.value = S.sel.concurrency; saveSel(); } })),
    h("label", { class: "row run-full" }, h("input", { type: "checkbox", checked: S.sel.groupTest, onchange: (e) => { S.sel.groupTest = e.target.checked; saveSel(); } }), "合并兼容的 Schema 探针，必要时拆分定位")));
}

function configureRun(ctx) {
  const { S, PROTO, PROTO_SHORT, saveSel, render, go } = ctx;
  const r = S.run;
  const cli = r.kind === "agent_eval";
  const local = r.kind === "selfcheck";
  const choices = protocolChoices(ctx);
  const cliProtocol = cli ? choices[0].protocol : undefined;
  const protocols = cli ? h("p", { class: "muted" }, `${S.config.agent_eval_agents[r.agent].title} 使用 ${PROTO[cliProtocol]}。`)
    : h("fieldset", { class: "run-protocols" }, h("legend", {}, "测试协议"),
      h("div", { class: "run-protocol-options" }, choices.map(({ protocol, enabled, checked, note }) =>
        h("div", {},
          h("label", { class: enabled ? "row" : "row muted" }, h("input", {
            id: `run-protocol-${protocol}`, type: "checkbox", disabled: !enabled, checked,
            "aria-describedby": note ? `run-protocol-note-${protocol}` : null,
            onchange: (e) => pickProtocol(protocol, e.target.checked, ctx),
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
    r.source === "inline" ? inlineTargetFields(ctx) : targets.length ? saved : h("div", { class: "notice" }, "没有适用的已保存目标。", h("button", { class: "btn link", onclick: () => go("targets") }, "管理目标")),
    protocols, cli ? null : runSettings(ctx));
}

async function previewRun(ctx) {
  const { S, render } = ctx;
  const r = S.run;
  try {
    const choices = protocolChoices(ctx);
    const body = { kind: r.kind, protocols: selectedProtocols(ctx, choices) };
    if (r.kind === "agent_eval") Object.assign(body, { agent: r.agent, scenario: r.scenario, level: r.level || "default" });
    else {
      body.probes = selectedProbes(ctx).map((p) => p.id);
      if (!body.probes.length) throw new Error("请选择至少一个探针");
    }
    if (r.kind !== "selfcheck") {
      if (r.source === "inline") body.inline_target = inlineTarget(ctx);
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
    saveQuick(ctx);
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

function probeReview(probe, hasBaseline, ctx) {
  const { PROTO, PROTO_SHORT, ORACLE_TEXT } = ctx;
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

function reviewProbes(scope, ctx) {
  const { PROTO } = ctx;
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
        if (detail.open && !body.childElementCount) body.append(...probes.map((p) => probeReview(p, hasBaseline, ctx)));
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

function reviewCli(scope, ctx) {
  const { PROTO } = ctx;
  const turnsNote = scope.task.turns > 1 ? `${scope.task.turns} 轮续接会话` : "单轮会话";
  return h("div", {}, runFacts([["任务数", 1], ["客户端", scope.agent], ["协议", PROTO[scope.protocol]], ["Thinking 等级", scope.level || "default"], ["会话模式", turnsNote], ["环境", scope.runtime === "vm" ? "内置 Linux" : "本机 Docker"]]),
    runTable(["目标", "模型", "任务"], [[h("div", {}, scope.target.name, h("small", { class: "run-url muted" }, scope.target.url)), scope.target.models[scope.protocol], scope.task.title]]),
    h("h3", { class: "run-subtitle run-section" }, "任务与通过条件"),
    h("p", {}, scope.task.task),
    h("ul", {}, h("li", {}, scope.task.check), h("li", {}, "CLI 在时限内成功退出，并至少收到一次生成接口的成功响应。")),
    h("p", { class: "muted" }, "请求数随客户端执行步骤变化，使用所选网关的配额。"));
}

function resetRun(ctx) {
  const { S } = ctx;
  S.job = null;
  S.run.kind = "";
  runStep(0, ctx);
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

async function cancelJob(ctx) {
  const { S } = ctx;
  if (S.job) await api(`/api/jobs/${S.job.id}/cancel`, { method: "POST" }).catch((e) => toast(e.message, true));
}

function jobPanel(ctx) {
  const { S, PROTO_SHORT, card, protocolName, openReport } = ctx;
  const j = S.job;
  if (j.kind === "agent_eval") return card("真实 CLI 执行", h("div", {},
    h("p", { role: "status" }, j.error ? "评测未生成 CLI 任务记录。" : j.status === "cancelled" ? "已取消" : j.status === "done" ? (j.verdict === "passed" ? "任务通过" : "任务未通过") : j.phaseText || "准备中…"),
    j.error ? h("p", { class: "notice bad" }, safeText(j.error)) : null,
    j.status === "running" ? h("button", { class: "btn", onclick: () => cancelJob(ctx) }, "取消 CLI 任务") : null,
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
      j.status === "running" ? h("p", {}, h("button", { class: "btn danger", onclick: () => cancelJob(ctx) }, "取消测试")) : null,
      j.status !== "running" && j.report ? h("div", { class: "row", style: "margin-top:10px" }, h("button", { class: "btn primary sm", onclick: () => openReport(j.report) }, "查看结果")) : null,
      j.error ? h("div", { class: "notice bad" }, j.error) : null,
      mini,
      feed,
    ),
  );
}

function renderJobPanel(ctx) {
  const { S, renderNav } = ctx;
  const el = $("#jobpanel");
  if (el && S.tab === "run" && S.job) {
    el.replaceChildren(jobPanel(ctx));
    if (S.job.status !== "running" && !$("#new-test")) el.after(h("button", { id: "new-test", class: "btn", onclick: () => resetRun(ctx) }, "创建新测试"));
  }
  renderNav();
}

export function attachJob(id, kind = "run", ctx) {
  const { S, openReport } = ctx;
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
    renderJobPanel(ctx);
  };
  es.onerror = () => {
    if (S.job?.status !== "running") es.close();
  };
}

async function confirmRun(ctx) {
  const { S, render } = ctx;
  const r = S.run;
  if (r.busy || !r.review) return;
  const { body, scope } = r.review;
  r.error = "";
  r.busy = true;
  render();
  try {
    const { id } = await api("/api/jobs", { method: "POST", body: JSON.stringify({ ...body, revision: scope.revision }) });
    r.review = null;
    attachJob(id, body.kind, ctx);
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

export function renderRunView(ctx) {
  const { S, RUN_MODES, RUN_STEPS } = ctx;
  if (!S.config) return h("div", { class: "empty" }, "加载中…");
  const r = S.run;
  if (S.job) return h("div", { class: "run-flow" }, h("header", { class: "run-header" }, h("h1", {}, "测试执行")),
    h("div", { id: "jobpanel" }, jobPanel(ctx)),
    S.job.status === "running" ? null : h("button", { id: "new-test", class: "btn", onclick: () => resetRun(ctx) }, "创建新测试"));
  const scope = r.review?.scope;
  const body = r.step === 0 ? chooseTest(ctx) : r.step === 1 ? configureRun(ctx) : scope.kind === "agent_eval" ? reviewCli(scope, ctx) : reviewProbes(scope, ctx);
  const title = r.step === 0 ? "选择测试" : r.step === 1 ? (r.kind === "selfcheck" ? "配置本机自检" : "配置测试目标") : "确认测试范围";
  const confirm = r.step === 2;
  return h("div", { class: "run-flow" },
    h("header", { class: "run-header" }, h("h1", {}, "创建测试"), r.step > 0 ? h("p", {}, RUN_MODES[r.kind].title,
      r.kind !== "agent_eval" ? ` · ${S.config.presets.find((p) => p.id === r.preset)?.title ?? "自定义探针"}` : "") : null),
    h("ol", { class: "run-steps", "aria-label": "测试设置进度" }, RUN_STEPS.map((label, i) => h("li", { "aria-current": i === r.step ? "step" : null }, label))),
    h("section", { class: "card run-panel" }, h("div", { class: "body" }, h("h2", { id: "run-step-title", tabindex: "-1" }, title), h("div", { inert: r.busy }, body),
      r.error ? h("p", { id: "run-error", tabindex: "-1", class: "notice bad", role: "alert" }, r.error) : null,
      h("div", { class: "run-actions" },
        r.step > 0 ? h("button", { class: "btn", disabled: r.busy, onclick: () => runStep(r.step - 1, ctx) }, "上一步") : null,
        h("button", { type: "button", class: "btn primary", disabled: r.busy || !r.kind || (r.step === 1 && S.quick.fetchingModels) || (confirm && scope.counts?.target === 0), onclick: r.step === 0 ? () => runStep(1, ctx) : confirm ? () => confirmRun(ctx) : () => previewRun(ctx) },
          r.busy ? (confirm ? "正在提交…" : "正在计算…") : confirm ? "确认并开始" : r.step === 1 ? "查看测试范围" : "下一步")))));
}
