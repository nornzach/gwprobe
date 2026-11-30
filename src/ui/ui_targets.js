// Target configuration view & form extracted from app.js.
import { api, h, modal, toast } from "./ui_utils.js";

function blankTarget(protocols) {
  return { name: "", base_url: "", protocols: [...protocols], models: {}, paths: {}, api_key_env: "", anthropic_version: "", upstream_mock_url: "", isNew: true };
}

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

function deleteTarget(name, ctx) {
  const { S, saveSel, render } = ctx;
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

export function renderTargetsView(ctx) {
  const { S, PROTO, PROTO_SHORT, PRESETS, card, render } = ctx;
  const c = S.config;
  const protos = Object.keys(PROTO);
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
            h("button", { class: "btn sm danger", onclick: () => deleteTarget(t.name, ctx) }, "删除"),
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
        if (p) S.edit = { ...blankTarget(protos), ...structuredClone(p) };
        render();
      },
    },
    h("option", { value: "" }, "从预设开始…"),
    ...Object.keys(PRESETS).map((k) => h("option", { value: k }, k)),
  );

  return h(
    "div",
    { class: "run-grid" },
    h("div", {}, card("已配置的目标", list, h("button", { class: "btn sm primary", onclick: () => ((S.edit = blankTarget(protos)), render()) }, "新增目标"))),
    h("div", { class: "sticky" }, S.edit ? card(S.edit.isNew ? "新增目标" : `编辑 ${S.edit.name}`, targetForm(S.edit, ctx), presetSel) : card("说明", h("div", { class: "small" }, h("p", {}, "目标就是一个被测的 API 入口：原厂、网关、中转站，或者指向 mock 上游的自建网关。"), h("p", {}, "key 只保存在本机 ", h("code", {}, ".env"), "，配置文件里只记变量名，页面不会回显 key。"), h("p", {}, "mock 模式：先运行 ", h("code", {}, "npm run mock"), "，把网关渠道的地址指向 ", h("code", {}, "http://127.0.0.1:8787"), "，再在目标里填「mock 日志地址」。")), presetSel)),
  );
}
