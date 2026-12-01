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
  const j = t ? JSON.parse(t) : null;
  if (!r.ok) throw new Error(j?.error || r.statusText);
  return j;
}

export function toast(msg, err = false) {
  const el = h("div", { class: err ? "err" : "" }, msg);
  $("#toast").append(el);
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

export function modal(title, body, onOk, okText = "确定") {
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
