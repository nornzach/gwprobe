// Run configuration, scope preview, and live job progress view extracted from app.js.
import { $, h, api, toast, safeText, runTable, runFacts, httpLabel, PRICING_FIELDS, formatUsd, formatMTokens, parsePricingDraft, hasPricing, pricingSummaryText, pricingGrid, icon, modal } from "./ui_utils.js";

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
  store.set("quick_pricing", S.quick.pricing);
  store.set("model_pricing_cache", S.quick.modelPricingCache);
}

function quickPricingDraft(ctx) {
  return parsePricingDraft(ctx.S.quick.pricing);
}

function applyModelPricingPreset(model, ctx, pricingBox) {
  const { S } = ctx;
  const cached = S.quick.fetchedPricing?.[model] ?? S.quick.modelPricingCache?.[model];
  if (!cached || !hasPricing(cached)) return;
  S.quick.pricing = {
    prompt: cached.prompt ?? "",
    completions: cached.completions ?? "",
    cache_read: cached.cache_read ?? "",
    cache_write: cached.cache_write ?? "",
  };
  saveQuick(ctx);
  if (pricingBox) {
    const inputs = pricingBox.querySelectorAll("input[type='number']");
    PRICING_FIELDS.forEach(([k], idx) => {
      if (inputs[idx]) inputs[idx].value = S.quick.pricing[k] === "" ? "" : String(S.quick.pricing[k]);
    });
  }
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
      if (res.model_pricing) {
        Object.assign(S.quick.fetchedPricing, res.model_pricing);
        Object.assign(S.quick.modelPricingCache, res.model_pricing);
      }
      if (!S.quick.model.trim() && S.quick.modelsList.length) S.quick.model = S.quick.modelsList[0];
      if (S.quick.model.trim() && !hasPricing(quickPricingDraft(ctx))) {
        applyModelPricingPreset(S.quick.model.trim(), ctx);
      }
      saveQuick(ctx);
      const pricedN = res.model_pricing ? Object.keys(res.model_pricing).length : 0;
      toast(`已拉取 ${S.quick.modelsList.length} 个模型${pricedN ? `（含 ${pricedN} 个参考单价）` : ""}`);
    }
  } catch (e) {
    toast(`拉取模型失败：${e.message}`, true);
  } finally {
    S.quick.fetchingModels = false;
    if (S.tab === "run") render();
  }
}

function inlineTarget(ctx) {
  const { S } = ctx;
  const input = S.quick.url.trim();
  const model = S.quick.model.trim();
  if (!/^https?:\/\//i.test(input) || !URL.canParse(input)) throw new Error("请填写有效的 Base URL");
  if (!model) throw new Error("请填写 Model ID");
  const pricing = quickPricingDraft(ctx);
  return {
    base_url: quickNormalizeLocal(input).base_url,
    model,
    api_key: S.quick.apiKey.trim(),
    ...(hasPricing(pricing) ? { pricing } : {}),
  };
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
  const pricing = input.pricing ? Object.fromEntries(protos.map((p) => [p, input.pricing])) : undefined;
  try {
    S.config = await api(`/api/targets/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify({
        base_url,
        protocols: protos,
        models,
        ...(pricing ? { pricing } : {}),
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
  document.querySelector('.run-choice[aria-pressed="true"]')?.focus({ preventScroll: true });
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
    if (!list.childElementCount) list.append(h("p", { class: "small muted" }, search.value.trim() ? "没有匹配的探针。" : "当前成本上限下没有可选探针。"));
  }
  summary.textContent = `已选 ${selectedProbes(ctx).length} 个探针`;
  show();
  return h("div", {}, h("div", { class: "run-options" },
    runSelect("成本上限", COSTS.map((cost) => [cost, COST_TEXT[cost]]), S.sel.maxCost, (value) => { S.sel.maxCost = value; saveSel(); render(); }),
    search, summary,
    h("button", { class: "btn sm", onclick: () => { S.sel.probes = null; saveSel(); render(); } }, "全选"),
    h("button", { class: "btn sm", onclick: () => { S.sel.probes = new Set(); saveSel(); render(); } }, "清空")), list);
}

function chooseTest(ctx) {
  const { S, RUN_MODES, PROTO_SHORT, render } = ctx;
  const r = S.run;
  const c = S.config;
  const MODE_ICONS = { run: "network", agent_eval: "terminal", selfcheck: "flask" };
  const cards = Object.entries(RUN_MODES).map(([id, mode]) => h("button", {
    type: "button", class: "run-choice", "aria-pressed": r.kind === id ? "true" : "false",
    disabled: id === "agent_eval" && !c.agent_eval, onclick: () => chooseMode(id, ctx),
  }, h("span", { class: "choice-icon" }, icon(MODE_ICONS[id])), h("strong", {}, mode.title), h("span", {}, mode.description), h("small", {}, id === "agent_eval" && !c.agent_eval ? "当前环境不提供 CLI 评测" : mode.hint)));
  let options;
  if (r.kind === "agent_eval") {
    const LEVEL_LABEL = {
      default: "默认（由 CLI 决定）", off: "关闭思考（off）", "disable-thinking": "关闭思考（环境变量）",
      "thinking-tokens-0": "思考预算 0 (MAX_THINKING_TOKENS=0)", "thinking-tokens-4000": "思考预算 4000 (MAX_THINKING_TOKENS=4000)",
      minimal: "极低（minimal）", low: "低（low）", medium: "中（medium）", high: "高（high）", xhigh: "超高（xhigh）", max: "最高（max）",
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
        h("p", { class: "small muted" }, "")));
  }
  return h("div", {}, h("div", { class: "run-choices" }, cards), options ? h("div", { class: "run-section" }, options) : null);
}

function inlineTargetFields(ctx) {
  const { S, render } = ctx;
  const q = S.quick;
  let pricingBox;
  pricingBox = h("div", { class: "pricing-box run-full" },
    h("div", { class: "row", style: "margin-bottom:6px" },
      h("strong", { class: "small" }, "模型单价（USD / M tokens，选填）"),
      h("span", { class: "small muted" }, "")),
    pricingGrid(q.pricing, (k, val) => {
      q.pricing[k] = val;
      const m = q.model.trim();
      if (m) {
        const cleaned = parsePricingDraft(q.pricing);
        if (hasPricing(cleaned)) q.modelPricingCache[m] = cleaned;
      }
      saveQuick(ctx);
    }));
  const onModelChange = (raw) => {
    q.model = raw;
    applyModelPricingPreset(raw.trim(), ctx, pricingBox);
    saveQuick(ctx);
  };
  return h("div", { class: "run-fields" },
    h("label", { class: "quick-field run-full" }, h("span", {}, "Base URL"), h("input", { type: "url", value: q.url, placeholder: "https://api.example.com", oninput: (e) => { q.url = e.target.value; } })),
    h("div", { class: "quick-field" }, h("label", { for: "run-model" }, "Model ID"), h("span", { class: "input-group" },
      h("input", { type: "text", id: "run-model", list: "quick-models", value: q.model, oninput: (e) => onModelChange(e.target.value), onchange: (e) => onModelChange(e.target.value) }),
      h("button", { class: "btn", type: "button", disabled: q.fetchingModels, onclick: () => fetchQuickModels(ctx) }, q.fetchingModels ? "拉取中…" : "拉取模型")),
      h("datalist", { id: "quick-models" }, q.modelsList.map((m) => h("option", { value: m })))),
    h("div", { class: "quick-field" }, h("label", { for: "run-key" }, "API Key（选填）"), h("span", { class: "input-group" },
      h("input", { type: q.showKey ? "text" : "password", id: "run-key", autocomplete: "off", value: q.apiKey, oninput: (e) => { q.apiKey = e.target.value; } }),
      h("button", { class: "btn", type: "button", onclick: () => { q.showKey = !q.showKey; render(); } }, q.showKey ? "隐藏" : "显示"))),
    pricingBox,
    h("div", { class: "row run-full" }, h("button", { class: "btn sm", onclick: () => saveQuickTarget(ctx) }, "保存为常用目标")));
}

function runSettings(ctx) {
  const { S, saveSel } = ctx;
  const options = [["", "无基线"], ...S.config.targets.map((t) => [`t:${t.name}`, `实时 · ${t.name}`]), ...S.baselines.map((b) => [`d:${b.name}`, `快照 · ${b.name}`])];
  let selected = options.find(([value]) => value === S.sel.baseline)?.[1];
  if (S.sel.baseline && !selected) {
    S.sel.baseline = "";
    saveSel();
    selected = "无基线";
    toast("原先选择的基线已不存在，已改为无基线。");
  }
  return h("details", { class: "run-section run-settings" }, h("summary", {}, `基线与执行设置 · ${selected}`), h("div", { class: "run-fields" },
    runSelect("基线", options, S.sel.baseline, (value) => { S.sel.baseline = value; saveSel(); $(".run-settings > summary").textContent = `基线与执行设置 · ${options.find(([id]) => id === value)[1]}`; }),
    h("label", { class: "quick-field" }, h("span", {}, "并发执行数"), h("input", { type: "number", min: 1, max: 16, value: S.sel.concurrency, onchange: (e) => { S.sel.concurrency = Math.max(1, Math.min(16, Math.floor(Number(e.target.value)) || 4)); e.target.value = S.sel.concurrency; saveSel(); } })),
    h("label", { class: "row run-full" }, h("input", { type: "checkbox", checked: S.sel.groupTest, onchange: (e) => { S.sel.groupTest = e.target.checked; saveSel(); } }), "合并兼容的 Schema 探针，必要时拆分定位"),
    S.baselines.length ? null : h("p", { class: "small muted" }, "还没有基线快照：在结果页对某次运行点「存为基线」。")));
}

function ensureOverrideDraft(target, protocol, ctx) {
  const { S } = ctx;
  S.run.pricingOverrides[target.name] ??= {};
  if (!S.run.pricingOverrides[target.name][protocol]) {
    const base = target.pricing?.[protocol] ?? {};
    S.run.pricingOverrides[target.name][protocol] = {
      prompt: base.prompt ?? "",
      completions: base.completions ?? "",
      cache_read: base.cache_read ?? "",
      cache_write: base.cache_write ?? "",
    };
  }
  return S.run.pricingOverrides[target.name][protocol];
}

async function persistTargetPricing(target, ctx) {
  const { S, render } = ctx;
  const overrides = S.run.pricingOverrides[target.name] ?? {};
  const merged = { ...(target.pricing ?? {}) };
  for (const [proto, draft] of Object.entries(overrides)) {
    const cleaned = parsePricingDraft(draft);
    if (hasPricing(cleaned)) merged[proto] = cleaned;
    else delete merged[proto];
  }
  try {
    S.config = await api(`/api/targets/${encodeURIComponent(target.name)}`, {
      method: "PUT",
      body: JSON.stringify({
        base_url: target.base_url,
        protocols: target.protocols,
        models: target.models ?? {},
        pricing: merged,
        paths: target.paths ?? {},
        api_key_env: target.api_key_env,
        anthropic_version: target.anthropic_version,
        upstream_mock_url: target.upstream_mock?.journal_url,
      }),
    });
    toast(`已保存「${target.name}」的模型单价`);
    render();
  } catch (e) {
    toast(`保存单价失败：${e.message}`, true);
  }
}

function savedTargetPricingSection(ctx, selectedProtoList) {
  const { S, PROTO_SHORT } = ctx;
  const r = S.run;
  const targetNames = r.kind === "agent_eval"
    ? [r.target].filter(Boolean)
    : [...new Set([
        ...S.sel.targets,
        ...(S.sel.baseline.startsWith("t:") ? [S.sel.baseline.slice(2)] : []),
      ])];
  const rows = [];
  for (const name of targetNames) {
    const t = S.config.targets.find((x) => x.name === name);
    if (!t) continue;
    const isBase = r.kind === "run" && S.sel.baseline === `t:${name}` && !S.sel.targets.has(name);
    for (const p of selectedProtoList) {
      if (!t.protocols.includes(p) || !t.models?.[p]) continue;
      const draft = ensureOverrideDraft(t, p, ctx);
      rows.push({ target: t, protocol: p, model: t.models[p], draft, isBase });
    }
  }
  if (!rows.length) return null;
  const byTarget = Map.groupBy(rows, (row) => row.target.name);
  return h("div", { class: "run-section" },
    h("div", { class: "row", style: "margin-bottom:8px" },
      h("strong", {}, "模型单价（USD / M tokens，选填）"),
      h("span", { class: "small muted" }, "")),
    ...[...byTarget.values()].map((tRows) => {
      const target = tRows[0].target;
      return h("div", { class: "pricing-box", style: "margin-bottom:8px" },
        h("div", { class: "row", style: "margin-bottom:6px" },
          h("b", {}, target.name),
          tRows[0].isBase ? h("span", { class: "chip" }, "基线") : null,
          h("span", { class: "grow" }),
          h("button", { type: "button", class: "btn sm", onclick: () => persistTargetPricing(target, ctx) }, "保存到目标")),
        ...tRows.map((row) => h("div", { style: "margin-top:6px" },
          h("div", { class: "small muted", style: "margin-bottom:4px" }, `${PROTO_SHORT[row.protocol]} · `, h("code", {}, row.model)),
          pricingGrid(row.draft, (k, val) => { row.draft[k] = val; }, true))));
    }));
}

function collectPricingOverrides(ctx) {
  const { S } = ctx;
  const out = {};
  for (const [tName, protoMap] of Object.entries(S.run.pricingOverrides ?? {})) {
    const cleanedMap = {};
    for (const [proto, draft] of Object.entries(protoMap ?? {})) {
      const cleaned = parsePricingDraft(draft);
      if (hasPricing(cleaned)) cleanedMap[proto] = cleaned;
    }
    if (Object.keys(cleanedMap).length) out[tName] = cleanedMap;
  }
  return out;
}

function configureRun(ctx) {
  const { S, PROTO, PROTO_SHORT, saveSel, render, go } = ctx;
  const r = S.run;
  const cli = r.kind === "agent_eval";
  const local = r.kind === "selfcheck";
  const choices = protocolChoices(ctx);
  const cliProtocol = cli ? choices[0].protocol : undefined;
  const activeProtocols = cli ? [cliProtocol] : selectedProtocols(ctx, choices);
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
  if (local) return h("div", {}, h("p", { class: "notice" }, "自检会在本机启动临时 mock。"), protocols);
  const targets = S.config.targets.filter((t) => !cli || t.protocols.includes(cliProtocol) && t.models[cliProtocol]);
  const saved = cli ? runSelect("目标", [["", "请选择"], ...targets.map((t) => [t.name, `${t.name} · ${t.models[cliProtocol]}`])], r.target, (value) => { r.target = value; render(); })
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
    protocols,
    r.source === "saved" ? savedTargetPricingSection(ctx, activeProtocols) : null,
    cli ? null : runSettings(ctx));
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
      else {
        body.targets = r.kind === "agent_eval" ? [r.target].filter(Boolean) : [...S.sel.targets];
        const overrides = collectPricingOverrides(ctx);
        if (Object.keys(overrides).length) body.pricing_overrides = overrides;
      }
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
    probe.expect_rate !== undefined ? h("p", {}, `采样通过比例至少 ${Math.round(probe.expect_rate * 1000) / 10}%`) : null,
    probe.reference ? h("p", {}, "参考行为 ", h("code", {}, JSON.stringify(probe.reference))) : null,
    probe.compare ? h("p", {}, "跨探针对照 ", h("code", {}, JSON.stringify(probe.compare))) : null,
    probe.classify ? h("p", {}, probe.classify === "schema" ? "记录 Schema 是否被拒绝、遵守或违反。" : "记录工具名是否被接受或重命名。") : null,
    probe.expect_limit ? h("p", {}, "预期边界 ", h("code", {}, JSON.stringify(probe.expect_limit))) : null);
  return h("details", { class: "probe-review" }, h("summary", {}, h("b", {}, probe.title), h("code", {}, probe.id),
    h("span", {}, `${probe.protocols.map((p) => PROTO_SHORT[p]).join(" / ") || "协议不匹配"} · 目标 ${probe.target} · 基线 ${probe.baseline}${probe.skipped ? ` · 跳过 ${probe.skipped}` : ""}`)),
    probe.description ? h("p", {}, probe.description) : null, details);
}

function costFactLabel(est) {
  if (!est) return "—";
  if (est.selfcheck) return "$0.00（本地 mock）";
  const hasUsd = est.priced_routes !== undefined ? est.priced_routes > 0 : !!est.priced;
  if (!hasUsd || !est.usd) return "未填单价";
  return `约 ${formatUsd(est.usd.expected.total_usd)}${est.unpriced_routes ? "（部分）" : ""}`;
}

function renderCostEstimate(est, ctx) {
  const { PROTO_SHORT } = ctx;
  if (!est) return null;
  const tLow = est.tokens.low;
  const tExp = est.tokens.expected;
  const tHigh = est.tokens.high;
  const hasUsd = est.selfcheck || (est.priced_routes !== undefined ? est.priced_routes > 0 : !!est.priced);
  const usdExp = est.usd?.expected;
  const usdRange = hasUsd && est.usd
    ? `${formatUsd(est.usd.expected.total_usd)}（预估区间 ${formatUsd(est.usd.low.total_usd)} – ${formatUsd(est.usd.high.total_usd)}）`
    : "未配置模型单价（仅估算 token 用量；返回上一步填入 USD / M tokens 单价即可计算美元费用）";

  const bucketRows = [
    ["Prompt", tLow.prompt, tExp.prompt, tHigh.prompt, usdExp?.prompt_usd],
    ["Completions", tLow.completions, tExp.completions, tHigh.completions, usdExp?.completions_usd],
    ["Cache Read", tLow.cache_read, tExp.cache_read, tHigh.cache_read, usdExp?.cache_read_usd],
    ["Cache Write", tLow.cache_write, tExp.cache_write, tHigh.cache_write, usdExp?.cache_write_usd],
  ].map(([label, low, exp, high, usd]) => [
    label,
    formatMTokens(exp),
    `${formatMTokens(low)} – ${formatMTokens(high)}`,
    hasUsd && usd !== undefined ? formatUsd(usd) : "—",
  ]);

  const routeTable = Array.isArray(est.routes) && est.routes.length
    ? runTable(["对象", "协议 / 模型", "单价（USD / M tokens）", "预计用量（M tokens）", "预计费用（USD）"], est.routes.map((r) => {
        const totExp = r.tokens.expected.prompt + r.tokens.expected.completions + r.tokens.expected.cache_read + r.tokens.expected.cache_write;
        return [
          `${r.phase === "baseline" ? "基线 · " : "目标 · "}${r.target}`,
          h("div", {}, PROTO_SHORT[r.protocol] ?? r.protocol, r.model ? h("small", { class: "run-url muted" }, r.model) : null),
          h("span", { class: "small" }, est.selfcheck ? "$0 / M" : pricingSummaryText(r.pricing)),
          formatMTokens(totExp),
          est.selfcheck ? "$0.00" : r.priced && r.usd ? `${formatUsd(r.usd.expected.total_usd)} (${formatUsd(r.usd.low.total_usd)}–${formatUsd(r.usd.high.total_usd)})` : "未填单价",
        ];
      }))
    : null;

  return h("div", { class: "cost-card run-section" },
    h("div", { class: "row", style: "margin-bottom:8px" },
      h("h3", { class: "run-subtitle", style: "margin:0" }, "成本预估（USD / M tokens）"),
      h("strong", { class: hasUsd ? "cost-total" : "small muted" }, usdRange)),
    runTable(["用量类别", "预计用量（M tokens）", "波动区间（M tokens）", "预计费用（USD）"], bucketRows),
    routeTable ? h("div", { style: "margin-top:10px" }, routeTable) : null,
    h("p", { class: "small muted", style: "margin:8px 0 0" }, "实际花费取决于模型真实输出/推理长度与上游缓存命中情况。"));
}

function reviewProbes(scope, ctx) {
  const { PROTO } = ctx;
  const { counts, entries, routes, snapshot, cost_estimate } = scope;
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
    if (!groups.size) list.append(h("p", { class: "muted" }, "当前范围内没有可执行探针。请返回调整目标、协议或成本上限。"));
  }
  show();
  const available = entries.filter((p) => p.target > 0);
  const cost = scope.kind === "selfcheck" ? "仅在本机请求 mock，外部调用 0 次。" : "";
  const http = `${counts.fixed_requests} 条固定探测请求${counts.adaptive_runs ? `，另有 ${counts.adaptive_runs} 次多轮、边界搜索或合并探测，按响应决定请求数` : ""}。`;
  const skipNames = { "protocol not enabled on target": "目标未启用协议", "real-only probe (the mock upstream cannot produce this behaviour)": "仅真实上游", "mock-only probe (target has no mock upstream)": "仅 mock 上游" };
  return h("div", {}, runFacts([["目标探针", `${available.length} / ${entries.length}`], ["目标执行", counts.target], ["实时基线执行", counts.baseline], ["预估费用 (USD)", costFactLabel(cost_estimate)]]),
    available.length ? h("p", { class: "muted" }, "本次目标范围：", probeMix(available), counts.skipped ? ` · 计划跳过 ${counts.skipped} 项` : "") : null,
    h("p", { class: "muted" }, http, " ", cost, scope.kind === "run" ? ` 并发执行数 ${scope.concurrency}。` : ""),
    snapshot ? h("p", { class: snapshot.matches ? "notice" : "notice bad" }, snapshot.matches ? `基线快照 ${snapshot.name} 有 ${snapshot.matches} / ${snapshot.pairs} 条对应记录。` : `基线快照 ${snapshot.name} 里没有可比记录，基线差分将全部判为证据不足。`) : null,
    counts.target === 0 ? h("p", { class: "notice bad" }, "没有探针可在当前目标和协议上执行。请返回调整选择。") : null,
    renderCostEstimate(cost_estimate, ctx),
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
  return h("div", {}, runFacts([["任务数", 1], ["客户端", scope.agent], ["协议", PROTO[scope.protocol]], ["Thinking 等级", scope.level || "default"], ["会话模式", turnsNote], ["环境", scope.runtime === "vm" ? "内置 Linux" : "本机 Docker"], ["预估费用 (USD)", costFactLabel(scope.cost_estimate)]]),
    runTable(["目标", "模型", "任务"], [[h("div", {}, scope.target.name, h("small", { class: "run-url muted" }, scope.target.url)), scope.target.models[scope.protocol], scope.task.title]]),
    renderCostEstimate(scope.cost_estimate, ctx),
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
  if (e.verdict === "setup" || e.verdict === "unverified") return h("div", { class: "cell c-skip" }, e.verdict === "setup" ? "样例需修正" : "证据不足");
  if (failed !== undefined) return h("div", { class: "cell c-rej" }, httpLabel({ status: failed }));
  return h("div", { class: "cell" }, e.worst ? "有发现" : "已记录");
}

function cancelJob(ctx) {
  const { S } = ctx;
  if (!S.job) return;
  const cli = S.job.kind === "agent_eval";
  modal(
    cli ? "取消这次 CLI 任务？" : "取消这次测试？",
    h("p", { class: "small" }, cli ? "已完成的步骤会保留，但任务产物可能不完整。" : "已完成的用例会保留并生成报告，未执行的不再运行。"),
    async () => {
      await api(`/api/jobs/${S.job.id}/cancel`, { method: "POST" }).catch((e) => toast(e.message, true));
    },
    cli ? "取消任务" : "取消测试",
    "继续运行",
  );
}

function feedRows(j, ctx) {
  const { protocolName } = ctx;
  return j.feed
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
    );
}

// 进度矩阵按 probe|target/protocol 建持久 DOM 索引，只追加新行/列、只改命中的 cell，
// 避免每条 SSE 事件全量重建 rows×cols 导致主线程冻结。
function syncMatrix(wrap, j, ctx) {
  if (!wrap) return;
  const { PROTO_SHORT } = ctx;
  let st = wrap._mx;
  if (!st || st.jobId !== j.id) {
    wrap.replaceChildren();
    st = wrap._mx = { jobId: j.id, cols: [], rows: [], colIdx: new Map(), rowIdx: new Map(), filled: new Set(), feedLen: 0, headRow: null, tbody: null };
  }
  const start = st.feedLen;
  st.feedLen = j.feed.length;
  for (let i = start; i < j.feed.length; i++) {
    const e = j.feed[i];
    if (e.phase !== "target") continue;
    if (!st.headRow) {
      st.headRow = h("tr", {}, h("th", { scope: "col" }, "探针"));
      st.tbody = h("tbody", {});
      const table = h("table", { class: "matrix" }, h("thead", {}, st.headRow), st.tbody);
      wrap.replaceChildren(h("div", { class: "matrix-wrap", style: "margin-top:12px" }, table));
    }
    const colKey = `${e.target}/${e.protocol}`;
    const rowKey = e.probe_id;
    let ci = st.colIdx.get(colKey);
    if (ci === undefined) {
      ci = st.cols.length;
      st.cols.push(colKey);
      st.colIdx.set(colKey, ci);
      st.headRow.append(h("th", { scope: "col" }, colKey.replace(/\/(.*)$/, (_, p) => " · " + (PROTO_SHORT[p] ?? p))));
      for (const tr of st.rows) tr.append(h("td", {}, h("div", { class: "cell c-na" }, "…")));
    }
    let tr;
    const ri = st.rowIdx.get(rowKey);
    if (ri === undefined) {
      st.rowIdx.set(rowKey, st.rows.length);
      tr = h("tr", {}, h("th", { scope: "row" }, h("span", { class: "id" }, rowKey)));
      for (let c = 0; c < st.cols.length; c++) tr.append(h("td", {}, h("div", { class: "cell c-na" }, "…")));
      st.rows.push(tr);
      st.tbody.append(tr);
    } else {
      tr = st.rows[ri];
    }
    const cellKey = `${rowKey}|${colKey}`;
    if (!st.filled.has(cellKey)) {
      st.filled.add(cellKey);
      const td = tr.children[ci + 1];
      if (td) td.replaceChildren(liveCell(e));
    }
  }
}

function jobPanel(ctx) {
  const { S, card, openReport } = ctx;
  const j = S.job;
  if (j.kind === "agent_eval") return card("真实 CLI 执行", h("div", {},
    h("p", { role: "status" }, j.error ? "评测未生成 CLI 任务记录。" : j.status === "cancelled" ? "已取消" : j.status === "done" ? (j.verdict === "passed" ? "任务通过" : "任务未通过") : j.phaseText || "准备中…"),
    j.error ? h("p", { class: "notice bad" }, safeText(j.error)) : null,
    j.status === "running" ? h("button", { class: "btn", onclick: () => cancelJob(ctx) }, "取消 CLI 任务") : null,
    j.report ? h("button", { class: "btn primary", onclick: () => openReport(j.report) }, "查看 CLI 报告") : null));
  const pct = j.total ? Math.round((j.index / j.total) * 100) : 0;
  const mini = h("div", { "data-jp": "mini" });
  syncMatrix(mini, j, ctx);
  const feed = h("div", { class: "feed", "data-jp": "feed", tabindex: "0", role: "log", "aria-label": "运行日志" }, ...feedRows(j, ctx));
  return card(
    j.kind === "selfcheck" ? "mock 自检进度" : "进度",
    h(
      "div",
      {},
      h("div", { class: "row small" }, h("span", { role: "status", "data-jp": "status", tabindex: "-1" }, j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : j.phaseText || "准备中…"), h("span", { class: "grow" }), h("span", { class: "muted", "data-jp": "count" }, `处理 ${j.index}/${j.total || "…"} 项 · ${pct}%`)),
      h("div", { class: "bar", "data-jp": "bar", role: "progressbar", "aria-label": "测试进度", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) }, h("i", { style: `width:${pct}%` })),
      j.status === "running" ? h("p", {}, h("button", { class: "btn danger", "data-jp": "cancel", onclick: () => cancelJob(ctx) }, "取消测试")) : null,
      j.status !== "running" && j.report ? h("div", { class: "row", style: "margin-top:10px" }, h("button", { class: "btn primary sm", "data-jp": "view", onclick: () => openReport(j.report) }, "打开报告")) : null,
      j.error ? h("div", { class: "notice bad" }, j.error) : null,
      mini,
      feed,
    ),
  );
}

let jpCooling = false;
let jpPending = false;
function renderJobPanel(ctx) {
  // SSE 高频事件合并到 ~12.5 次/秒，避免每条事件都重排面板。
  if (jpCooling) { jpPending = true; return; }
  paintJobPanel(ctx);
  jpCooling = true;
  setTimeout(() => {
    jpCooling = false;
    if (jpPending) { jpPending = false; renderJobPanel(ctx); }
  }, 80);
}

function paintJobPanel(ctx) {
  const { S, renderNav } = ctx;
  const el = $("#jobpanel");
  if (el && S.tab === "run" && S.job) {
    const j = S.job;
    const sig = j.kind === "agent_eval"
      ? `${j.id}|${j.status}|${j.report ?? ""}|${j.error ?? ""}|${j.phaseText ?? ""}|${j.verdict ?? ""}`
      : `${j.id}|${j.status}|${j.report ?? ""}|${j.error ?? ""}`;
    if (el._sig !== sig) {
      // 结构变化（开始/完成/取消/出错）才整体重建：复用 status 节点（读屏 live region 不能换节点），并按 key 还焦点。
      const prevStatus = el.querySelector("[data-jp=status]");
      const active = document.activeElement;
      const focusKey = active && el.contains(active) ? (active.dataset.jp ?? active.textContent) : null;
      const fresh = jobPanel(ctx);
      const newStatus = fresh.querySelector("[data-jp=status]");
      if (prevStatus && newStatus) {
        prevStatus.textContent = newStatus.textContent;
        newStatus.replaceWith(prevStatus);
      }
      el.replaceChildren(fresh);
      el._sig = sig;
      if (focusKey) [...el.querySelectorAll("button,[tabindex]")].find((n) => (n.dataset.jp ?? n.textContent) === focusKey)?.focus({ preventScroll: true });
      if (j.status !== "running" && !$("#new-test")) el.after(h("button", { id: "new-test", class: "btn", onclick: () => resetRun(ctx) }, "创建新测试"));
    } else {
      // 运行中热路径：只更新进度文本/条形、增量同步矩阵、替换 feed 子节点，容器与按钮节点保持稳定。
      const pct = j.total ? Math.round((j.index / j.total) * 100) : 0;
      const st = el.querySelector("[data-jp=status]");
      if (st) st.textContent = j.status === "done" ? "已完成" : j.status === "cancelled" ? "已取消" : j.phaseText || "准备中…";
      const ct = el.querySelector("[data-jp=count]");
      if (ct) ct.textContent = `处理 ${j.index}/${j.total || "…"} 项 · ${pct}%`;
      const bar = el.querySelector("[data-jp=bar]");
      if (bar) {
        bar.setAttribute("aria-valuenow", String(pct));
        const fill = bar.firstElementChild;
        if (fill) fill.style.width = `${pct}%`;
      }
      syncMatrix(el.querySelector("[data-jp=mini]"), j, ctx);
      const feed = el.querySelector("[data-jp=feed]");
      if (feed) feed.replaceChildren(...feedRows(j, ctx));
    }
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
      // 断线重连时服务端会全量回放，index 单调递增才能避免重复入列与进度回退。
      if (e.index > j.index) {
        j.feed.push(e);
        j.index = e.index;
        j.total = e.total;
      }
    } else if (e.type === "done") {
      es.close();
      j.status = e.status;
      j.report = e.report;
      j.verdict = e.verdict;
      if (e.final) {
        if (typeof e.final.index === "number") j.index = e.final.index;
        if (typeof e.final.total === "number" && e.final.total) j.total = e.final.total;
      }
      const c = e.counts;
      if (kind === "agent_eval") {
        if (e.status === "cancelled") toast("CLI 任务已取消");
        else toast(e.verdict === "passed" ? "CLI 任务通过" : "CLI 任务失败", e.verdict !== "passed");
      } else if (e.status === "cancelled") toast("已取消，仅保留已完成用例。");
      else if (c) toast("运行完成，已打开结果。");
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
    const j = S.job;
    if (!j || j.id !== id || j.status !== "running") return es.close();
    if (es.readyState === EventSource.CLOSED) {
      es.close();
      j.status = "error";
      j.error = "与服务器的连接已中断，无法确认任务是否仍在执行。请查看历史或重新运行。";
      renderJobPanel(ctx);
    }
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
    h("ol", { class: "run-steps", "aria-label": "测试设置进度" }, RUN_STEPS.map((label, i) => h("li", { class: i < r.step ? "done" : "", "aria-current": i === r.step ? "step" : null }, label))),
    h("section", { class: "card run-panel" }, h("div", { class: "body" }, h("h2", { id: "run-step-title", tabindex: "-1" }, title), h("div", { inert: r.busy }, body),
      r.error ? h("p", { id: "run-error", tabindex: "-1", class: "notice bad", role: "alert" }, r.error) : null,
      h("div", { class: "run-actions" },
        r.step > 0 ? h("button", { class: "btn", disabled: r.busy, onclick: () => runStep(r.step - 1, ctx) }, "上一步") : null,
        h("button", { type: "button", class: "btn primary", disabled: r.busy || !r.kind || (r.step === 0 && selectedProbes(ctx).length === 0) || (r.step === 1 && S.quick.fetchingModels) || (confirm && scope.counts?.target === 0), onclick: r.step === 0 ? () => runStep(1, ctx) : confirm ? () => confirmRun(ctx) : () => previewRun(ctx) },
          r.busy ? (confirm ? "正在提交…" : "正在计算…") : confirm ? "确认并开始" : r.step === 1 ? "查看测试范围" : "下一步")))));
}
