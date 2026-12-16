// Evidence drawer, per-turn exchange inspection, and SSE timeline extracted from app.js.
import {
  $, h, api, toast, jsonView, svg,
  safeText, safeUrl, safePath, safeHeaders, wireMethod, wireEndpoint, hasWireBody, toCurl, runTable, httpLabel, skipReasonText,
} from "./ui_utils.js";

function nativeResponseError(ex, ir) {
  return ex?.json?.error ?? ir.body?.error ?? (ex?.events && ir.error?.envelope !== "unknown" ? ir.error : undefined);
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
      h("p", { class: "small muted" }, "查询参数与敏感值已隐藏。"),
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
            "div",
            { class: "table-scroll" },
            h(
              "table",
              { class: "plain" },
              h("thead", {}, h("tr", {}, h("th", {}, "t"), h("th", {}, "event"), h("th", {}, "data"))),
              h("tbody", {}, ex.events.map((e) => h("tr", {}, h("td", { class: "mono" }, `${e.t}ms`), h("td", { class: "mono" }, safeText(e.event)), h("td", {}, e.data === "[DONE]" ? h("code", {}, "[DONE]") : jsonView(e.data))))),
            ),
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
            { class: "chart-box", tabindex: "0", role: "region", "aria-label": "SSE 事件到达时间轴图" },
            h("div", { class: "small muted", style: "margin-bottom:4px" }, "SSE 事件到达时间轴（横轴 t ms，纵轴累计事件数；虚线为 TTFB）"),
            svg(
              "svg",
              { viewBox: `0 0 ${w} ${hh}`, width: "100%", style: `width:${w}px;display:block`, role: "img", "aria-label": `SSE 事件到达时间轴，共 ${evs.length} 个事件，最长 ${maxT} 毫秒` },
              svg("title", {}, "SSE 事件到达时间轴"),
              svg("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: "var(--line)" }),
              svg("line", { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, stroke: "var(--line)" }),
              svg("line", { x1: xOf(ex.ttfb_ms).toFixed(1), y1: padT, x2: xOf(ex.ttfb_ms).toFixed(1), y2: padT + plotH, stroke: "var(--teal-fg)", "stroke-dasharray": "3 3" }),
              svg("polyline", { fill: "none", stroke: "var(--accent)", "stroke-width": 1.6, points: evs.map((e, i) => `${xOf(e.t).toFixed(1)},${yOf(i).toFixed(1)}`).join(" ") }),
              ...evs.map((e, i) => svg("circle", { cx: xOf(e.t).toFixed(1), cy: yOf(i).toFixed(1), r: 2.5, fill: e.data === "[DONE]" ? "var(--ok)" : "var(--accent)" }, svg("title", {}, `#${i + 1} t=${e.t}ms ${safeText(e.event)}`))),
              svg("text", { x: padL, y: hh - 4, "font-size": 12, fill: "var(--muted)", class: "mono" }, "0ms"),
              svg("text", { x: padL + plotW - 42, y: hh - 4, "font-size": 12, fill: "var(--muted)", class: "mono" }, `${maxT}ms`),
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
      h("h3", {}, "异常"),
      ir.stream.violations?.length ? ir.stream.violations.map((v) => h("div", { class: "notice bad" }, safeText(v))) : h("div", { class: "small muted" }, "无"),
      h("h3", {}, "警告"),
      ir.stream.warnings?.length ? ir.stream.warnings.map((v) => h("div", { class: "notice" }, safeText(v))) : h("div", { class: "small muted" }, "无"),
    );
  } else {
    content = h(
      "div",
      {},
      h("p", { class: "small muted" }, "原生字段可在响应记录中查看。"),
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
            h("h3", {}, `工具调用（${ir.tool_calls.length}）`),
            h(
              "div",
              { class: "table-scroll" },
              h(
                "table",
                { class: "plain" },
                h("thead", {}, h("tr", {}, ...["id", "name", "参数类型", "参数", "合法"].map((x) => h("th", {}, x)))),
                h("tbody", {}, ir.tool_calls.map((tc) => h("tr", {}, h("td", { class: "mono small" }, safeText(tc.id) || "—", tc.item_id ? h("div", { class: "muted" }, safeText(tc.item_id)) : null), h("td", { class: "mono" }, safeText(tc.name) || "—"), h("td", { class: "mono" }, safeText(tc.arguments_type)), h("td", {}, jsonView(tc.arguments_raw)), h("td", {}, tc.arguments_valid ? "✓" : "✗")))),
              ),
            ),
          ]
        : null,
      ir.usage ? [h("h3", {}, "usage"), jsonView(ir.usage)] : null,
      ex?.events && ir.body !== undefined ? h("details", {}, h("summary", {}, "从流式事件重建的原生响应体（脱敏）"), jsonView(ir.body)) : null,
    );
  }
  return h("div", {}, bar, content);
}

function rawTurn(t, probe, label, endpoint) {
  const box = h("details", { class: "technical-appendix", ontoggle: () => {
    if (!box.open || box.childElementCount > 1) return;
    if (endpoint) box.append(h("code", { class: "run-url" }, endpoint));
    box.append(turnView(t, probe));
  } }, h("summary", {}, `${label ?? "本轮"} · 原始往返与解析记录`));
  return box;
}

export async function openDrawer(probeId, col, turn, twin = false, sample, trial, ctx) {
  const { S } = ctx;
  const name = S.reportName;
  const opener = S.drawer?.opener ?? document.activeElement;
  const [target, protocol] = JSON.parse(col);
  let drawer = S.drawer;
  if (!drawer || drawer.probeId !== probeId || drawer.col !== col || drawer.name !== name || drawer.loading) {
    drawer = S.drawer = { probeId, col, name, opener, loading: true };
    renderDrawer(ctx);
    $("#drawer").scrollTop = 0;
    $("#drawer-close")?.focus({ preventScroll: true });
    try {
      const query = new URLSearchParams({ probe: probeId, target, protocol });
      const evidence = await api(`/api/reports/${encodeURIComponent(name)}/evidence?${query}`);
      if (S.drawer !== drawer || S.reportName !== name || S.tab !== "results") return;
      Object.assign(drawer, evidence, { loading: false });
    } catch (e) {
      if (S.drawer === drawer) { closeDrawer(ctx); toast(`读取用例证据失败。${e.message}`, true); }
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
  renderDrawer(ctx);
  $("#drawer").scrollTop = 0;
  $("#drawer-close")?.focus({ preventScroll: true });
}

export function closeDrawer(ctx) {
  const { S } = ctx;
  const opener = S.drawer?.opener;
  S.drawer = null;
  renderDrawer(ctx);
  if (opener?.isConnected) opener.focus({ preventScroll: true });
  else $("#main [data-probe]")?.focus({ preventScroll: true });
}

const BOUNDED_TEXT = { exact: "已收敛", range: "试验用完仍未收敛", at_least_max: "上限仍通过", below_min: "下限即被拒", inconclusive: "不确定" };

export function renderDrawer(ctx) {
  const { S, sevBadge, labelChip, protocolLink } = ctx;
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
    h("div", { class: "row" }, h("h2", { class: "grow", id: "drawer-title" }, h("span", { class: "mono" }, safeText(probeId)), "  ", safeText(probe.title)), h("button", { type: "button", class: "btn sm", id: "drawer-close", onclick: () => closeDrawer(ctx) }, "关闭")),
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
  else if (run.skipped) body.append(h("p", { class: "small muted" }, `已跳过：${skipReasonText(run.skipped)}`));
  else {
    body.append(h("h3", {}, "逐轮对照"));
    if (missing) body.append(h("p", { class: "notice" }, missing));
    if (!entries.length) body.append(h("p", { class: "small muted" }, "记录中没有可逐轮核对的往返。"));
    if (entries.length > 1 || missing) body.append(h("div", { class: "tabs", role: "group", "aria-label": "选择证据记录" }, entries.map((t, i) => h("button", { type: "button", class: S.drawerTurn === i ? "on" : "", "data-walk": i, "aria-pressed": String(S.drawerTurn === i), onclick: () => {
      S.drawerTurn = i;
      S.drawer.missing = "";
      renderDrawer(ctx);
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
          h("div", { class: "row" }, f.label === "INCONCLUSIVE" ? h("span", { class: "sev INC" }, "?") : sevBadge(f.severity), labelChip(f.label), f.turn && !run.limit && !run.twin && !run.samples?.length ? h("button", { type: "button", class: "probe-btn", onclick: () => openDrawer(probeId, col, f.turn, false, undefined, undefined, ctx) }, `主样例第 ${f.turn} 轮`) : null),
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
        { class: "chart-box", tabindex: "0", role: "region", "aria-label": "边界二分收敛轨迹图" },
        h("div", { class: "row small", style: "margin-bottom:6px" }, h("b", {}, `边界二分收敛轨迹（${BOUNDED_TEXT[l.bounded] ?? l.bounded}）`), l.value !== undefined ? h("span", { class: "chip" }, `最大通过 ${l.value}`) : null, l.first_reject !== undefined ? h("span", { class: "chip" }, `最小被拒 ${l.first_reject}`) : null),
        svg(
          "svg",
          { viewBox: `0 0 ${w} ${hh}`, width: "100%", style: `width:${w}px;display:block`, role: "img", "aria-label": `边界二分收敛轨迹，${ts.length} 次试验，${BOUNDED_TEXT[l.bounded] ?? l.bounded}` },
          svg("title", {}, "边界二分收敛轨迹"),
          svg("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: "var(--line)" }),
          svg("line", { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, stroke: "var(--line)" }),
          l.value !== undefined ? svg("line", { x1: padL, y1: yOf(l.value), x2: padL + plotW, y2: yOf(l.value), stroke: "var(--ok)", "stroke-dasharray": "4 3" }) : null,
          ts.length > 1 ? svg("polyline", { fill: "none", stroke: "var(--accent)", "stroke-width": 1.5, points: pts }) : null,
          ...ts.map((tr, i) => {
            const c = tr.verdict === "ok" ? "var(--ok)" : tr.verdict === "reject" ? "var(--s1)" : "var(--inc)";
            return svg("circle", { cx: xOf(i).toFixed(1), cy: yOf(tr.n).toFixed(1), r: 4, fill: c }, svg("title", {}, `#${i + 1} n=${tr.n} → HTTP ${tr.status} (${tr.verdict}) ${safeText(tr.message)}`));
          }),
          svg("text", { x: 4, y: padT + 8, "font-size": 12, fill: "var(--muted)", class: "mono" }, String(maxN)),
          svg("text", { x: 4, y: padT + plotH, "font-size": 12, fill: "var(--muted)", class: "mono" }, "0"),
          svg("text", { x: padL, y: hh - 4, "font-size": 12, fill: "var(--muted)" }, `#1 → #${ts.length} 次试验`),
        ),
        l.reject_message ? h("div", { class: "small muted" }, "拒绝信息 ", h("code", {}, safeText(l.reject_message))) : null,
        ts.length ? runTable(["试验", "取值", "HTTP", "判定", "说明"], ts.map((tr, i) => [`#${i + 1}`, tr.n, tr.status, tr.verdict, safeText(tr.message)])) : null,
      );
      appendix.append(limitTrace);
      for (const [i, t] of (run.turns ?? []).entries()) if (t.exchange) appendix.append(rawTurn(t, probe, `边界留存往返 ${i + 1}（未记录试验序号）`, wireEndpoint(t.exchange, probe)));
    }

    if (run.samples?.length) {
      const all = [run.turns?.at(-1)?.ir, ...run.samples.map(s => s.ir?.at(-1))];
      appendix.append(
        h("h3", {}, `采样（${all.length} 次）`),
        runTable(["采样", "HTTP", "工具调用", "推理 token", "推理字符", "输出 token", "文本长度", "结束信号"], all.map((ir, i) => [i + 1, ir?.status ?? "未记录", ir?.tool_calls?.length ?? "—", ir?.metrics?.reasoning ?? "—", ir?.reasoning_chars ?? "—", ir?.metrics?.output ?? "—", ir?.text?.length ?? "—", safeText(ir?.finish_raw) || "—"])),
      );
    }

    if (run.mock?.length) {
      appendix.append(h("h3", {}, `受控模拟上游记录（${run.mock.length}）`));
      for (const e of run.mock) {
        appendix.append(
          h(
            "div",
            { class: "finding" },
            h("div", { class: "row small" }, h("span", { class: "chip" }, `第 ${e.turn} 轮`), protocolLink(e.protocol), h("code", {}, safeUrl(e.path) || safePath(e.path) || "路径未记录"), h("span", {}, httpLabel(e)), e.signature_check ? h("span", { class: "chip" }, `签名 ${safeText(e.signature_check)}`) : null),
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
