// Shared DOM, HTTP, SVG, redaction, and cURL utilities for the gwprobe Web UI.
export const $ = (s, el = document) => el.querySelector(s);

export function h(tag, attrs, ...kids) {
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

export async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", "x-gwprobe": "1", ...(opts.headers || {}) } });
  const t = await r.text();
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = JSON.parse(t)?.error || msg; } catch {}
    throw new Error(SERVER_ERROR_TEXT[msg] ?? msg);
  }
  return t ? JSON.parse(t) : null;
}

const SERVER_ERROR_TEXT = {
  "no such report": "没有这份报告",
  "bad name": "名称不合法",
  "no such job": "任务不存在或已结束",
  "method not allowed": "请求方法不允许",
  "forbidden host header": "主机头不被允许",
  "cross-origin request blocked": "跨域请求被拒绝",
  "missing x-gwprobe header": "缺少控制台请求头",
  "Failed to fetch": "连不上控制台服务。",
  "Load failed": "连不上控制台服务。",
};

export function skipReasonText(reason) {
  if (reason === "cancelled") return "测试取消，未执行。";
  if (reason.startsWith("no model configured")) return "这一协议没有配置模型。";
  if (reason === "protocol not enabled on target") return "这一目标没有启用此协议。";
  if (reason.startsWith("mock-only probe")) return "用例需要受控的模拟上游，当前目标没有配置。";
  if (reason.startsWith("real-only probe")) return "用例需要真实上游，当前目标使用模拟上游。";
  return reason;
}

export function toast(msg, err = false) {
  const wrap = $("#toast");
  const el = h("div", { class: err ? "err" : "", role: err ? "alert" : "status" }, msg);
  wrap.append(el);
  while (wrap.children.length > 4) wrap.firstElementChild.remove();
  setTimeout(() => el.remove(), err ? 6000 : 3500);
}

const SECRET_FIELD = /(?:^|[-_])(?:authorization|cookie|credentials?|password|secret|(?:api|private)[_-]?key|(?:access|auth|bearer|refresh|session|id)[_-]?token|token)(?:$|[-_])/i;
const PUBLIC_HEADERS = new Set(["accept", "content-type", "anthropic-version", "anthropic-beta", "openai-beta", "retry-after", "request-id", "x-request-id"]);

export function maskCredentials(text) {
  return text
    .replace(/\b(?:sk-[\w-]{8,}|AIza[\w-]{20,}|xox[a-z]-[\w-]{8,}|gh[pousr]_[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g, "***")
    .replace(/^([ \t]*(?:authorization|proxy-authorization|cookie|set-cookie|(?:x-|x-goog-)?api-key)[ \t]*:[ \t]*).*$/gim, "$1***")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 ***")
    .replace(/(\b(?:[\w-]*(?:authorization|cookie)|api[_-]?key|password|(?:client[_-]?)?secret|(?:access|auth|refresh|session)[_-]?token)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
      (_, field, val) => `${field}${val.startsWith('"') ? '"***"' : val.startsWith("'") ? "'***'" : "***"}`);
}

export function safeQuery(params) {
  if (params.get("alt") === "sse") return params.size === 1 ? "?alt=sse" : "?alt=sse&…";
  return params.size ? "?…" : "";
}

export function safeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return `${url.origin}${maskCredentials(url.pathname)}${safeQuery(url.searchParams)}`;
  } catch {}
  return "";
}

export function safePath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "";
  const path = value.split("#", 1)[0];
  const queryAt = path.indexOf("?");
  if (queryAt === -1) return maskCredentials(path);
  return maskCredentials(path.slice(0, queryAt)) + safeQuery(new URLSearchParams(path.slice(queryAt)));
}

export function safeText(value) {
  const text = String(value ?? "").replace(/\bhttps?:\/\/[^\s<>"'`\\]+|\/[^/\s<>"'`\\?]*\?[^\s<>"'`\\]+/gi,
    (url) => (url.startsWith("/") ? safePath(url) : safeUrl(url)) || "[地址已隐藏]");
  return maskCredentials(text);
}

export function redactValue(key, value) {
  if (SECRET_FIELD.test(key)) return "***";
  return typeof value === "string" ? safeText(value) : value;
}

export function safeHeaders(headers) {
  return Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name, PUBLIC_HEADERS.has(name.toLowerCase()) ? safeText(value) : "***"]));
}

export function jsonView(v) {
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return h("pre", { class: "code", tabindex: "0", role: "region", "aria-label": "原始记录" }, safeText(v));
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
  return h("pre", { class: "json", html, tabindex: "0", role: "region", "aria-label": "JSON 记录" });
}

export function modal(title, body, onOk, okText = "确定", cancelText = "取消") {
  const m = $("#modal");
  const opener = document.activeElement;
  const close = () => {
    m.hidden = true;
    m.replaceChildren();
    document.removeEventListener("keydown", onKey);
    m.onclick = null;
    m._gwModalClose = null;
    const drawerOpen = !$("#drawer")?.hidden;
    $("#main").inert = drawerOpen;
    $(".top").inert = drawerOpen;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  };
  m._gwModalClose = close;
  let busy = false;
  const ok = h(
    "button",
    {
      class: "btn primary",
      onclick: async () => {
        if (busy) return;
        busy = true;
        ok.disabled = true;
        try {
          await onOk();
          close();
        } catch (e) {
          toast(e.message, true);
        } finally {
          busy = false;
          ok.disabled = false;
        }
      },
    },
    okText,
  );
  const box = h(
    "div",
    { class: "box", role: "dialog", "aria-modal": "true", "aria-label": title },
    h("h3", {}, title),
    body,
    h("div", { class: "row", style: "justify-content:flex-end;margin-top:16px" }, h("button", { class: "btn", onclick: close }, cancelText), ok),
  );
  const focusables = () => [...box.querySelectorAll("button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1'])")].filter((e) => !e.disabled && e.getClientRects().length);
  function onKey(e) {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key !== "Tab") return;
    const items = focusables();
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !box.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !box.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
  }
  m.replaceChildren(box);
  if (m._gwModalKey) document.removeEventListener("keydown", m._gwModalKey);
  m._gwModalKey = onKey;
  document.addEventListener("keydown", onKey);
  m.onclick = (e) => { if (e.target === m) close(); };
  m.hidden = false;
  $("#main").inert = true;
  $(".top").inert = true;
  (box.querySelector("input, select, textarea") ?? ok).focus({ preventScroll: true });
}

export function closeModal() {
  const m = $("#modal");
  if (m && !m.hidden) m._gwModalClose?.();
}

export function svg(tag, attrs, ...kids) {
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

const ICON_PATHS = {
  sun: ["M12 4V2.5M12 21.5V20M4 12H2.5M21.5 12H20M6.3 6.3 5.2 5.2M18.8 18.8l-1.1-1.1M6.3 17.7l-1.1 1.1M18.8 5.2l-1.1 1.1", "M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6z"],
  moon: ["M20.5 13.4A8.6 8.6 0 1 1 10.6 3.5a6.8 6.8 0 0 0 9.9 9.9z"],
  monitor: ["M4 5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM9 20h6M12 16v4"],
  search: ["M11 4.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zM20 20l-4.4-4.4"],
  plus: ["M12 5v14M5 12h14"],
  edit: ["M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"],
  trash: ["M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10.5 11v5M13.5 11v5"],
  refresh: ["M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5"],
  external: ["M14 4h6v6M20 4l-8.5 8.5M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"],
  download: ["M12 4v11M8 11.5l4 4 4-4M5 20h14"],
  folder: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
  check: ["M5 13l4.5 4.5L19 7"],
  alert: ["M12 4.5 21 20H3zM12 10.5v4M12 17.2h.01"],
  network: ["M12 8.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2.5v6M12 14.5v6M2.5 12h6M15.5 12h6"],
  terminal: ["M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM7.5 9.5l3 2.5-3 2.5M13 15h4"],
  flask: ["M9.5 3h5M10.5 3v6l-5.2 8.6A2 2 0 0 0 7 20.5h10a2 2 0 0 0 1.7-2.9L13.5 9V3M7.8 14h8.4"],
  inbox: ["M4 13h4l2 3h4l2-3h4M4 13l2.2-8h11.6L20 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"],
  chevron: ["M9.5 6l6 6-6 6"],
  close: ["M6.5 6.5l11 11M17.5 6.5l-11 11"],
  copy: ["M9 9h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V10a1 1 0 0 1 1-1zM15 9V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h4"],
  filter: ["M4 6.5h16M7 12h10M10 17.5h4"],
  clock: ["M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 7.5V12l3 2"],
  layers: ["M12 3.5l8.5 4.5-8.5 4.5L3.5 8zM3.5 13l8.5 4.5 8.5-4.5"],
  target: ["M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 11.2a.8.8 0 1 0 0 1.6.8.8 0 0 0 0-1.6z"],
  history: ["M3.5 12a8.5 8.5 0 1 0 2.6-6.1M3.5 4.5V10H9M12 8v4.3l3 1.8"],
  doc: ["M6 3.5h7l5 5V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1zM13 3.5V9h5"],
};

export function icon(name) {
  const paths = ICON_PATHS[name] ?? ICON_PATHS.doc;
  return svg("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    paths.map((d) => svg("path", { d })));
}

export function emptyState(title, hint, action, iconName = "inbox") {
  return h("div", { class: "empty" },
    h("span", { class: "empty-icon" }, icon(iconName)),
    h("b", {}, title),
    hint ? h("p", {}, hint) : null,
    action ?? null);
}

export function wireMethod(ex, probe) {
  const recorded = String(ex?.method ?? ex?.request_method ?? "").toUpperCase();
  return /^[A-Z]+$/.test(recorded) ? recorded : probe?.http?.method ?? (probe?.http ? "GET" : "POST");
}

export function wireEndpoint(ex, probe) {
  const url = safeUrl(ex?.url);
  return url ? `${wireMethod(ex, probe)} ${url}` : "";
}

export function hasWireBody(ex, probe) {
  const method = wireMethod(ex, probe);
  return !["GET", "HEAD", "DELETE", "OPTIONS"].includes(method) && ex?.no_body !== true && (!probe?.http || probe.http.body != null);
}

export function toCurl(ex, probe) {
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

export function runTable(headers, rows) {
  return h("div", { class: "run-table" }, h("table", { class: "plain" },
    h("thead", {}, h("tr", {}, headers.map((title) => h("th", { scope: "col" }, title)))),
    h("tbody", {}, rows.map((row) => h("tr", {}, row.map((value) => h("td", {}, value)))))));
}

export function runFacts(items) {
  return h("dl", { class: "run-facts" }, items.map(([term, value]) => h("div", {}, h("dt", {}, term), h("dd", {}, value))));
}

export function httpLabel(ex) {
  return ex?.status > 0 ? `HTTP ${ex.status}` : ex?.status === 0 ? "无 HTTP 响应" : "状态未记录";
}

export const PRICING_FIELDS = [
  ["prompt", "Prompt", "例如 3.0"],
  ["completions", "Completions", "例如 15.0"],
  ["cache_read", "Cache Read", "例如 0.3"],
  ["cache_write", "Cache Write", "例如 3.75"],
];

export function formatUsd(usd) {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.0001) return "< $0.0001";
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatMTokens(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0 M tokens";
  if (tokens < 100) return `${Math.round(tokens)} tokens`;
  const m = tokens / 1_000_000;
  return m < 1 ? `${m.toFixed(4)} M tokens` : `${m.toFixed(2)} M tokens`;
}

export function parsePricingDraft(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key] of PRICING_FIELDS) {
    const v = raw[key];
    if (v === "" || v === null || v === undefined) continue;
    const n = typeof v === "number" ? v : Number(String(v).trim());
    if (Number.isFinite(n) && n >= 0 && n <= 100_000) out[key] = n;
  }
  return out;
}

export function hasPricing(p) {
  return PRICING_FIELDS.some(([k]) => typeof p?.[k] === "number" && Number.isFinite(p[k]) && p[k] >= 0);
}

export function pricingSummaryText(p) {
  if (!hasPricing(p)) return "未配置单价";
  return PRICING_FIELDS
    .filter(([k]) => typeof p?.[k] === "number" && Number.isFinite(p[k]))
    .map(([k, label]) => `${label} $${p[k]}/M`)
    .join(" · ");
}

export function pricingGrid(draft, onUpdate, compact = false) {
  return h("div", { class: compact ? "pricing-grid compact" : "pricing-grid" },
    PRICING_FIELDS.map(([key, label, placeholder]) => {
      const val = draft?.[key];
      return h("label", { class: "pricing-cell" },
        h("span", {}, `${label} (USD/M)`),
        h("input", {
          type: "number",
          step: "any",
          min: "0",
          placeholder,
          value: val === undefined || val === null ? "" : String(val),
          oninput: (e) => {
            onUpdate(key, e.target.value);
          },
        }),
      );
    }),
  );
}
