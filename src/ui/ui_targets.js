// Target configuration view & form extracted from app.js.
import { api, h, modal, toast, hasPricing, parsePricingDraft, pricingGrid, icon, emptyState } from "./ui_utils.js";

function blankTarget(protocols) {
  return { name: "", base_url: "", protocols: [...protocols], models: {}, pricing: {}, paths: {}, api_key_env: "", anthropic_version: "", upstream_mock_url: "", isNew: true };
}

const field = (label, input, hint) => h("label", { class: "field" }, h("span", { class: "field-label" }, label), input, hint ? h("span", { class: "hint" }, hint) : null);

function targetForm(t, ctx) {
  const { S, PROTO, DEFAULT_PATH, render } = ctx;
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
    const pricing = { ...(t.pricing?.[p] ?? {}) };
    const card = h("div", { class: "proto-card", "data-on": on.checked ? "true" : "false" },
      h("label", { class: "proto-head" }, on, h("span", { class: `proto-dot ${p}` }), PROTO[p]),
      h("div", { class: "proto-fields" }, field("Model ID", model), field("路径", path, "留空使用协议默认路径")),
      h("div", {}, h("div", { class: "small muted", style: "margin-bottom:6px" }, "模型单价（USD / M tokens，选填）"),
        pricingGrid(pricing, (k, val) => { pricing[k] = val; }, true)));
    on.addEventListener("change", () => { card.dataset.on = on.checked ? "true" : "false"; });
    return { p, on, model, path, pricing, card };
  });
  const save = async () => {
    const name = f.name.value.trim();
    if (!name) {
      f.name.setAttribute("aria-invalid", "true");
      f.name.focus();
      return toast("请填写名称", true);
    }
    f.name.removeAttribute("aria-invalid");
    const chosen = protoRows.filter((r) => r.on.checked);
    if (!chosen.length) {
      protoRows[0].on.focus();
      return toast("至少勾选一个要测试的协议", true);
    }
    const missingModel = chosen.find((r) => !r.model.value.trim());
    if (missingModel) {
      missingModel.model.setAttribute("aria-invalid", "true");
      missingModel.model.focus();
      return toast(`请填写 ${PROTO[missingModel.p]} 的 Model ID`, true);
    }
    for (const r of chosen) r.model.removeAttribute("aria-invalid");
    const pricing = {};
    for (const r of protoRows) {
      const cleaned = parsePricingDraft(r.pricing);
      const rawKeys = Object.keys(r.pricing).filter((k) => r.pricing[k] !== "" && r.pricing[k] != null);
      if (rawKeys.some((k) => cleaned[k] === undefined)) return toast(`${PROTO[r.p]} 单价需为 0–100000 之间的数字`, true);
      if (hasPricing(cleaned)) pricing[r.p] = cleaned;
    }
    const baseUrl = f.base_url.value.trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      f.base_url.setAttribute("aria-invalid", "true");
      f.base_url.focus();
      return toast("Base URL 必须以 http(s):// 开头", true);
    }
    f.base_url.removeAttribute("aria-invalid");
    const body = {
      base_url: baseUrl,
      protocols: chosen.map((r) => r.p),
      models: Object.fromEntries(protoRows.map((r) => [r.p, r.model.value.trim()])),
      ...(Object.keys(pricing).length ? { pricing } : {}),
      paths: Object.fromEntries(protoRows.map((r) => [r.p, r.path.value.trim()])),
      api_key_env: f.api_key_env.value.trim(),
      api_key: f.api_key.value,
      anthropic_version: f.anthropic_version.value.trim(),
      upstream_mock_url: f.upstream_mock_url.value.trim(),
    };
    const doSave = async () => {
      try {
        S.config = await api(`/api/targets/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(body) });
        S.edit = null;
        toast(`已保存目标 ${name}`);
        render();
        focusTargetRow(name);
      } catch (e) {
        toast(e.message, true);
      }
    };
    // 新增时撞名会静默覆盖旧目标：先确认，与基线覆盖同一套警示语义。
    if (t.isNew && S.config.targets.some((x) => x.name === name)) {
      modal(`覆盖同名目标 ${name}？`, h("p", { class: "small" }, `已存在目标 ${name}，保存会整体覆盖它的协议、模型与单价配置。`), doSave, "覆盖保存");
      return;
    }
    await doSave();
  };
  return h("div", { class: "target-form" },
    h("section", { class: "form-section" },
      h("h4", {}, "基本信息"),
      h("div", { class: "grid-2" }, field("名称", f.name), field("Base URL", f.base_url))),
    h("section", { class: "form-section" },
      h("h4", {}, "协议与模型", h("span", { class: "hint" }, "勾选要测试的协议，并填写对应 Model ID")),
      ...protoRows.map((r) => r.card)),
    h("section", { class: "form-section" },
      h("h4", {}, "凭据与高级"),
      h("div", { class: "grid-2" },
        field("key 环境变量", f.api_key_env),
        field("API key", f.api_key, "只写入本机 .env，页面不回显"),
        field("anthropic-version", f.anthropic_version),
        field("mock 日志地址", f.upstream_mock_url))),
    h("div", { class: "form-actions" },
      h("button", { class: "btn", onclick: () => ((S.edit = null), render()) }, "取消"),
      h("button", { class: "btn primary", onclick: save }, icon("check"), "保存目标")));
}

function focusTargetRow(name) {
  const row = [...document.querySelectorAll(".target-item")].find((r) => r.querySelector(".name")?.textContent.includes(name));
  row?.focus({ preventScroll: true });
}

function deleteTarget(name, ctx) {
  const { S, saveSel, render } = ctx;
  modal(
    `删除目标 ${name}？`,
    h("div", { class: "small" }, "只从 targets.yaml 里移除配置；.env 里的 key 和历史结果不受影响。"),
    async () => {
      S.config = await api(`/api/targets/${encodeURIComponent(name)}`, { method: "DELETE" });
      S.sel.targets.delete(name);
      // 正在编辑被删目标时清掉表单，否则保存会把已删目标复活。
      if (S.edit && !S.edit.isNew && S.edit.name === name) S.edit = null;
      saveSel();
      render();
      // modal close() 在 onOk 之后才还焦点，而 opener（垃圾桶按钮）已随 render 移除：稍后把焦点交给稳定入口。
      setTimeout(() => document.querySelector(".page-head .btn.primary")?.focus({ preventScroll: true }), 0);
    },
    "删除",
  );
}

export function renderTargetsView(ctx) {
  const { S, PROTO, PROTO_SHORT, PRESETS, card, render } = ctx;
  const c = S.config;
  const protos = Object.keys(PROTO);
  const editing = S.edit && !S.edit.isNew ? S.edit.name : null;

  const list = c.targets.length
    ? h("div", { class: "target-list" }, ...c.targets.map((t) =>
      h("div", {
        class: "target-item", role: "button", tabindex: "0", "aria-current": editing === t.name ? "true" : null,
        onclick: () => ((S.edit = { ...t, upstream_mock_url: t.upstream_mock?.journal_url ?? "", isNew: false }), render()),
        onkeydown: (e) => { if (e.target !== e.currentTarget) return; if (e.key === "Enter" || e.key === " ") { e.preventDefault(); S.edit = { ...t, upstream_mock_url: t.upstream_mock?.journal_url ?? "", isNew: false }; render(); } },
      },
        h("div", { class: "name" }, h("span", { class: `dot ${t.key_set ? "ok" : "bad"}` }), h("span", { class: "name-text" }, t.name),
          t.upstream_mock ? h("span", { class: "chip" }, "mock") : null,
          h("span", { class: "grow" }),
          h("button", { class: "btn sm danger", title: `删除 ${t.name}`, onclick: (e) => { e.stopPropagation(); deleteTarget(t.name, ctx); } }, icon("trash"))),
        h("div", { class: "url" }, t.base_url),
        h("div", { class: "protos" }, ...t.protocols.map((p) => h("span", { class: "chip", title: `${PROTO[p]}${t.models[p] ? ` · ${t.models[p]}` : " · 未配置模型"}` },
          h("span", { class: `proto-dot ${p}` }), PROTO_SHORT[p]))),
        h("div", { class: "small muted" }, t.key_set ? `key：${t.key_inline ? "写在配置里" : t.api_key_env}` : `缺少 key：${t.api_key_env ?? "未指定变量"}`))))
    : emptyState("还没有目标", "新增一个被测入口，或从右侧预设快速开始。", null, "target");

  const presetRow = h("div", { class: "preset-row" },
    h("span", { class: "small muted", style: "align-self:center;margin-right:2px" }, "从预设开始"),
    ...Object.keys(PRESETS).map((k) => h("button", {
      type: "button", onclick: () => {
        const apply = () => { S.edit = { ...blankTarget(protos), ...structuredClone(PRESETS[k]) }; render(); };
        // 表单已打开时切换预设会丢弃未保存修改：先确认。
        if (S.edit) modal("切换预设？", h("p", { class: "small" }, "当前表单里未保存的修改会被丢弃。"), apply, "切换预设");
        else apply();
      },
    }, k)));

  const main = S.edit
    ? card(S.edit.isNew ? "新增目标" : `编辑 ${S.edit.name}`, h("div", {}, presetRow, h("div", { style: "margin-top:16px" }, targetForm(S.edit, ctx))))
    : card("开始配置", h("div", {},
      presetRow,
      h("div", { class: "small", style: "margin-top:16px;display:grid;gap:10px" },
        h("p", { style: "margin:0" }, "目标就是一个被测的 API 入口：原厂、网关、中转站，或者指向 mock 上游的自建网关。"),
        h("p", { style: "margin:0" }, "key 只保存在本机 ", h("code", {}, ".env"), "，配置文件里只记变量名，页面不会回显 key。"),
        h("p", { style: "margin:0" }, "mock 模式：先运行 ", h("code", {}, "npm run mock"), "，把网关渠道的地址指向 ", h("code", {}, "http://127.0.0.1:8787"), "，再在目标里填「mock 日志地址」。"))));

  return h("div", {},
    h("div", { class: "page-head" },
      h("div", { class: "grow" }, h("h1", {}, "目标"), h("p", {}, `${c.targets.length} 个已配置入口 · 协议、模型、路径与单价`)),
      h("button", { class: "btn primary", onclick: () => ((S.edit = blankTarget(protos)), render()) }, icon("plus"), "新增目标")),
    h("div", { class: "targets-layout" },
      h("div", { class: "sticky" }, card("已配置的目标", list)),
      h("div", {}, main)));
}