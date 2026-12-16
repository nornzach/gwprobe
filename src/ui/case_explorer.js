// Shared by the desktop report and standalone HTML. All user/report text is inserted as text, never markup.
(() => {
  "use strict";
  if (window.gwprobeExplore) return;
  const mounted = new WeakMap(), detailsData = new WeakMap();
  const tiers = { deterministic: "规则检查", baseline_diff: "基线对照", behavioral: "行为采样" };
  const labels = { ACCEPT_FLIP: "拒绝预期未满足", REJECT_FLIP: "成功预期未满足", MISSING: "字段缺失", EXTRA: "额外字段", TYPE_CHANGED: "类型不同", ENUM_REMAPPED: "枚举不同", ORDER_CHANGED: "顺序不同", ID_SHAPE: "标识符命名", SEMANTIC_DEGRADED: "行为差异", PARAM_IGNORED: "参数效果待核", STREAM_GRAMMAR: "流式事件结构", STREAM_BUFFERED: "流式片段集中到达", USAGE_ARITH: "用量计算", REQUEST_REWRITE: "请求改写", RESPONSE_REWRITE: "响应改写", UPSTREAM_INVALID: "上游校验", SIGNATURE_FORGED: "签名被改写", LIMIT_DIFF: "实测边界差异", INCONCLUSIVE: "证据不足" };
  const names = { target: "目标", protocol: "协议", http: "HTTP", verdict: "用例结论", sev: "记录等级", tier: "证据类型", rule: "规则索引", wire: "结构核对", turn: "轮次", twin: "流式对照", sample: "采样序号", trial: "边界试验", probe: "探针", outcome: "图表分组", timing: "计时", q: "搜索", hide200: "隐藏纯 HTTP 200", group: "探针组", layer: "探针分层", capability: "能力索引", generated: "成功生成", executed: "执行状态" };
  const isReview = hash => hash === "#review" || hash.startsWith("#review?");
  const paramsOf = hash => new URLSearchParams(isReview(hash) ? hash.slice(8) : "");
  function caseHref(params, changes) {
    const p = new URLSearchParams(params);
    p.delete("wireStatus"); // A named rule group is a chart destination, never a case-list filter.
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === "") p.delete(key); else p.set(key, String(value));
    }
    return p.size ? `#review?${p}` : "#review";
  }
  const formatStatus = s => s === 0 ? "无 HTTP 响应" : `HTTP ${s}`;
  const ms = v => `${Number(v.toFixed(2))} ms`;
  const sameOrigin = (a, b) => a.turn === b.turn && !!a.twin === !!b.twin && (a.sample ?? 1) === (b.sample ?? 1) && a.trial === b.trial;
  const originOf = t => ({ turn: t.turn, twin: t.kind === "twin", sample: t.sample, trial: t.kind === "limit" ? t.turn : undefined });
  function httpMatches(s, value) {
    if (!Number.isInteger(s)) return false;
    if (value === "any") return true;
    if (value === "other") return s !== 0 && (s < 200 || (s >= 300 && s < 400) || s >= 600);
    return /^[1-5]xx$/.test(value) ? Math.floor(s / 100) === Number(value[0]) : String(s) === value;
  }
  function options(params) {
    const f = Object.fromEntries(params);
    f.probes = new Set(params.getAll("probe"));
    f.verdicts = new Set(params.getAll("verdict").flatMap(v => v.split(",")).filter(Boolean));
    f.q = f.q?.trim().toLowerCase();
    if (f.timing === "latency") f.timing = "total";
    f.byWire = !!(f.rule || f.wire);
    f.byFinding = !!(f.sev || f.tier);
    f.byExchange = !!(f.http || f.timing || f.turn || f.twin || f.sample || f.trial);
    return f;
  }
  function hit(row, f) {
    if ((f.target && row.target !== f.target) || (f.protocol && row.protocol !== f.protocol) || (f.group && row.group !== f.group) ||
        (f.layer && (row.layer ?? "core") !== f.layer) ||
        (f.probes.size && !f.probes.has(row.id)) || (f.verdicts.size && !f.verdicts.has(row.verdict)) || (f.outcome && row.outcome !== f.outcome) ||
        (f.executed && f.executed !== (row.skipped ? "0" : "1")) || (f.generated && f.generated !== (row.generated ? "1" : "0")) ||
        (f.capability && !row.capabilities?.some(i => String(i) === f.capability)) ||
        (f.hide200 === "1" && row.exchanges.length && row.exchanges.every(x => x.status === 200))) return;
    if (f.q) {
      const includes = s => typeof s === "string" && s.toLowerCase().includes(f.q);
      const w = row.walkthrough;
      if (![row.id, row.title, row.feature, row.label, row.group, w.purpose, w.policy, w.verdict, w.reason, w.impact, w.next].some(includes) && !row.notes.some(includes) &&
          !w.turns.some(t => [t.reason, t.expectedRequest, t.actualRequest, t.expectedResponse, t.actualResponse].some(includes)) && !row.wire.some(s => includes(s.detail))) return;
    }
    // Join typed evidence on the same occurrence. Turn 1 of a twin, sample or boundary trial is not main turn 1.
    let wires, findings, exchanges;
    if (f.byWire) {
      wires = row.wire.filter(w => (!f.rule || String(w.rule) === f.rule) && (!f.wire || f.wire === (w.ok ? "match" : "fail")));
      if (!wires.length) return;
    }
    if (f.byFinding) {
      findings = row.findings.filter(v => (!f.sev || v.severity === f.sev) && (!f.tier || v.tier === f.tier));
      if (wires) {
        findings = findings.filter(v => wires.some(w => sameOrigin(v, w)));
        wires = wires.filter(w => findings.some(v => sameOrigin(v, w)));
      }
      if (!findings.length) return;
    }
    if (f.byExchange) {
      const recorded = row.exchanges ?? [];
      const origins = f.http || f.timing ? recorded : row.walkthrough.turns.map(originOf);
      exchanges = origins.filter(x => (!f.turn || String(x.turn) === f.turn) && (!f.twin || (x.twin ? "1" : "0") === f.twin) &&
        (!f.sample || String(x.sample ?? 1) === f.sample) && (!f.trial || (x.trial !== undefined && String(x.trial) === f.trial)) &&
        (!f.http || httpMatches(x.status, f.http)) && (!f.timing || (x.counted !== false && (f.timing === "total" || f.timing === "ttfb"
          ? Number.isFinite(x[f.timing]) && x[f.timing] > 0 : (f.timing === "stream" || f.timing === "buffered") && x[f.timing] === true))) &&
        (!wires || wires.some(w => sameOrigin(w, x))) && (!findings || findings.some(v => sameOrigin(v, x))));
      if (!exchanges.length) return;
      if (wires) wires = wires.filter(w => exchanges.some(x => sameOrigin(w, x)));
      if (findings) findings = findings.filter(v => exchanges.some(x => sameOrigin(v, x)));
    }
    return { row, exchanges, wires, findings };
  }
  const SEV_RANK = { S1: 0, S2: 1, S3: 2, S4: 3 };
  const LAYER_NAME = { core: "核心", edge: "边缘", platform: "平台", auto: "自动" };
  const worstSeverityOf = row => {
    let best = null, bestRank = 9;
    for (const s of row.severity ?? []) {
      if (Object.hasOwn(SEV_RANK, s) && SEV_RANK[s] < bestRank) { bestRank = SEV_RANK[s]; best = s; }
    }
    return best;
  };
  const rowPriority = row => {
    if (row.skipped) return 100;
    if (row.verdict === "access") return 0;
    const sevOffset = (row.layer ?? "core") === "core" ? 0 : 0.5;
    if (row.verdict === "difference") {
      const s = worstSeverityOf(row);
      return 1 + (s ? SEV_RANK[s] : 4) + sevOffset;
    }
    if (row.verdict === "setup") return 10;
    if (row.verdict === "unverified") return 12;
    if (row.verdict === "optional" || row.verdict === "observation") return 20;
    if (row.verdict === "expected") return 30;
    if (row.verdict === "pass") return 40;
    return 50;
  };
  // Shared page model: the case count is distinct from a chart's deduplicated exchange, rule or finding count.
  function select(rows, params) {
    const f = options(params), hits = [];
    let observations = 0, wireSamples = 0, findingCount = 0;
    for (const row of rows) {
      const result = hit(row, f);
      if (!result) continue;
      hits.push(result);
      if (!f.http && (f.timing === "stream" || f.timing === "buffered")) observations++;
      else if (f.http || f.timing) for (const x of result.exchanges) if (x.counted !== false) observations++;
      if (result.wires) wireSamples += result.wires.length;
      if (result.findings) findingCount += result.findings.length;
      if (f.timing === "total" || f.timing === "ttfb") result.peak = result.exchanges.reduce((n, x) => Math.max(n, x[f.timing]), 0);
    }
    if (f.timing === "total" || f.timing === "ttfb") hits.sort((a, b) => b.peak - a.peak);
    else hits.sort((a, b) => rowPriority(a.row) - rowPriority(b.row));
    const size = f.size === "50" ? 50 : 25, pages = Math.max(1, Math.ceil(hits.length / size));
    const page = Math.max(1, Math.min(pages, Number.isSafeInteger(Number(f.page)) ? Number(f.page) : 1));
    return { total: hits.length, observations, wireSamples, findingCount, page, pages, size, items: hits.slice((page - 1) * size, page * size), f };
  }
  function el(tag, text, cls) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    if (cls) element.className = cls;
    return element;
  }
  function link(text, href) {
    const a = el("a", text); a.setAttribute("href", href); return a;
  }
  function facts(items) {
    const dl = el("dl");
    for (const [key, value] of items) if (value !== undefined && value !== "") {
      const line = el("div"); line.append(el("dt", key), el("dd", value)); dl.append(line);
    }
    return dl;
  }
  function explain(details) {
    const context = detailsData.get(details);
    if (!context) return;
    detailsData.delete(details);
    const { result, desktop } = context, { row, exchanges, wires, findings } = result, w = row.walkthrough;
    details.append(facts([["测试目的", w.purpose], ["实测入口", row.endpoint], ["判定条件", w.policy], ["本次结论", w.verdict], ["判断原因", w.reason], ["实际影响", w.impact], ["建议操作", w.next], ["跳过原因", row.skipped]]));
    if (row.notes.length) {
      const notes = el("ul"); for (const n of row.notes) notes.append(el("li", n));
      details.append(el("h4", "附带观察"), notes);
    }
    const detailsFor = (title, lines, open = false) => {
      const group = el("details"), list = el("ul"); group.open = open;
      for (const line of lines) { const li = el("li"); li.append(line); list.append(li); }
      group.append(el("summary", title), list); return group;
    };
    if (row.findings.length) details.append(detailsFor("已复核的发现", row.findings.map(v => {
      const round = v.twin ? "孪生对照" : v.turn ? `主样例第 ${v.turn} 轮` : "用例整体";
      const title = `${findings?.includes(v) ? "命中筛选 · " : ""}${round} · ${Object.hasOwn(labels, v.label) ? labels[v.label] : v.label} · ${v.severity} · ${Object.hasOwn(tiers, v.tier) ? tiers[v.tier] : v.tier}`;
      const item = el("div", title);
      item.append(facts([["预期", v.expected], ["实测", v.actual], ["影响", v.impact], ["建议操作", v.next]]));
      return item;
    }), !!findings));
    if (!w.turns.length) { details.append(el("p", "未保存可核对的轮次。")); return; }
    details.append(el("h4", "逐轮请求与响应"));
    for (const t of w.turns) {
      const origin = originOf(t), matches = x => sameOrigin(x, origin);
      const selected = exchanges?.some(matches) || wires?.some(matches) || findings?.some(matches);
      const group = el("section", undefined, `ce-turn${selected ? " ce-hit" : ""}`);
      const x = row.exchanges?.find(matches);
      const timing = [x?.status === undefined ? "" : formatStatus(x.status), x?.total ? `总耗时 ${ms(x.total)}` : "", x?.ttfb ? `首字节 ${ms(x.ttfb)}` : "",
        x?.stream ? "有流式计时" : "", x?.buffered ? "疑似集中缓冲" : "", x?.counted === false ? "此观测不重复计入图表" : ""].filter(Boolean);
      group.append(el("h5", `${selected ? "命中筛选 · " : ""}${t.label || `第 ${t.turn} 轮`}`));
      if (timing.length) group.append(el("p", timing.join(" · "), "ce-meta"));
      group.append(facts([["预期请求", t.expectedRequest], ["实发请求", t.actualRequest], ["预期响应", t.expectedResponse], ["实测响应", t.actualResponse], ["本轮解释", t.reason]]));
      const rules = row.wire.filter(matches);
      if (rules.length) group.append(detailsFor(`本轮结构核对（${rules.length} 项）`, rules.map(v => {
        const id = `case-rule-${encodeURIComponent(JSON.stringify([row.target, row.protocol, v.rule]))}`;
        const title = document.getElementById(id)?.querySelector("summary")?.textContent;
        const item = el("span", wires?.includes(v) ? "命中筛选 · " : "");
        item.append(title ? link(title, `#${id}`) : `规则 ${v.rule}`, ` · ${v.ok ? "匹配" : "不匹配"}${v.detail ? `：${v.detail}` : ""}`);
        return item;
      }), !!wires?.some(matches)));
      if (desktop && (!t.kind || t.kind === "main" || t.kind === "twin")) {
        const b = el("button", "查看本轮原始请求与响应", "customer-probe"); b.type = "button";
        Object.assign(b.dataset, { probe: row.id, target: row.target, protocol: row.protocol, turn: String(t.turn) });
        if (origin.twin) b.dataset.twin = "1";
        group.append(b);
      }
      details.append(group);
    }
  }
  function optionText(form, key, value) {
    const field = form.elements.namedItem(key);
    return field?.options && Array.from(field.options).find(o => o.value === value)?.textContent || value;
  }
  function draw(root, hash) {
    const state = mounted.get(root);
    if (!state) return;
    const params = paramsOf(hash), form = root.querySelector("form");
    const model = select(state.rows, params), { total, page, pages, size, f } = model;
    for (const field of form.elements) if (field.name) {
      const value = params.getAll(field.name).join(",");
      if (field.type === "checkbox") field.checked = value === field.value;
      else {
        if (field.options) {
          field.querySelector("[data-ce-temp]")?.remove();
          if (value && !Array.from(field.options).some(o => o.value === value)) {
            const opt = el("option", value.split(",").map(v => optionText(form, field.name, v)).join("、")); opt.value = value; opt.dataset.ceTemp = ""; field.append(opt);
          }
        }
        field.value = value;
      }
    }
    const qTabs = root.querySelector(".ce-quick-tabs");
    if (qTabs) {
      qTabs.replaceChildren();
      const allN = state.rows.length;
      const errN = state.rows.filter(r => r.verdict === "access" || r.verdict === "difference").length;
      const coreErrN = state.rows.filter(r => (r.layer ?? "core") === "core" && (r.verdict === "access" || r.verdict === "difference")).length;
      const accessN = state.rows.filter(r => r.verdict === "access").length;
      const passN = state.rows.filter(r => r.verdict === "pass" || r.verdict === "expected").length;
      const edgeN = state.rows.filter(r => r.layer === "edge").length;
      const hasLayered = state.rows.some(r => r.layer && r.layer !== "core");
      const curVerdict = params.get("verdict") || "";
      const curLayer = params.get("layer") || "";
      const tabs = [
        { text: `全部（${allN}）`, changes: { verdict: null, layer: null, outcome: null, sev: null, http: null, q: null, page: null }, active: !curVerdict && !curLayer && !params.get("http") && !params.get("outcome") },
        { text: `报错与差异（${errN}）`, changes: { verdict: "access,difference", layer: null, page: null }, active: curVerdict === "access,difference" && !curLayer, cls: errN ? "bad" : "" },
        ...(hasLayered ? [{ text: `核心问题 (${coreErrN})`, changes: { verdict: "access,difference", layer: "core", page: null }, active: curVerdict === "access,difference" && curLayer === "core", cls: coreErrN ? "bad" : "" }] : []),
        ...(accessN ? [{ text: `接入失败 (${accessN})`, changes: { verdict: "access", layer: null, page: null }, active: curVerdict === "access", cls: "bad" }] : []),
        { text: `通过 (${passN})`, changes: { verdict: "pass,expected", layer: null, page: null }, active: curVerdict === "pass,expected" },
        ...(edgeN ? [{ text: `边缘/校验 (${edgeN})`, changes: { verdict: null, layer: "edge", page: null }, active: curLayer === "edge" && !curVerdict }] : []),
      ];
      for (const tab of tabs) {
        const a = link(tab.text, caseHref(params, tab.changes));
        a.className = `ce-qtab${tab.cls ? " " + tab.cls : ""}`;
        if (tab.active) a.setAttribute("aria-current", "true");
        qTabs.append(a);
      }
    }
    const active = root.querySelector(".ce-active"); active.replaceChildren();
    for (const key of new Set(params.keys())) {
      if (!Object.hasOwn(names, key)) continue;
      const raw = params.getAll(key).join(key === "verdict" ? "," : "、");
      const value = key === "executed" ? (raw === "1" ? "已执行" : "已跳过") : key === "generated" ? (raw === "1" ? "有生成结果" : "无生成结果") : ["hide200", "twin"].includes(key) ? (raw === "1" ? "是" : "否") : optionText(form, key, raw);
      const chip = link(`${names[key]}：${value} ×`, caseHref(params, { [key]: null, page: null })); chip.setAttribute("aria-label", `移除条件：${names[key]}，${value}`); active.append(chip);
    }
    const source = history.state?.gwprobeSource, back = root.querySelector("[data-ce-return]");
    back.hidden = !source; back.href = source?.hash || "#"; back.textContent = source ? `返回来源：${source.label}` : "返回来源";
    const from = (page - 1) * size + 1, to = Math.min(page * size, total);
    const counts = [`命中 ${total} / ${state.rows.length} 个用例（按问题优先级排序）`];
    if (f.http) counts.push(`计入图表的状态观测 ${model.observations} 次`);
    if (f.timing === "total" || f.timing === "ttfb") counts.push(`有效计时样本 ${model.observations} 次，按用例最慢样本排列`);
    if (!f.http && (f.timing === "stream" || f.timing === "buffered")) counts.push(`计入图表的流式用例 ${model.observations} 个`);
    if (f.byWire) counts.push(`结构核对 ${model.wireSamples} 次`);
    if (f.byFinding) counts.push(`发现记录 ${model.findingCount} 条`);
    if (total) counts.push(`当前 ${from}–${to}`);
    root.querySelector(".ce-count").textContent = counts.join(" · ");
    const list = root.querySelector(".ce-list"); list.replaceChildren();
    if (!total) list.append(el("p", state.rows.length ? "没有同时符合这些条件的用例。" : "报告中没有用例记录。"));
    for (const result of model.items) {
      const { row } = result, summary = el("summary"), details = el("details", undefined, "ce-case");
      const worstSev = worstSeverityOf(row);
      details.dataset.verdict = row.verdict;
      if (worstSev) details.dataset.sev = worstSev;
      const sumRow = el("span", undefined, "ce-sum-row");
      sumRow.append(el("span", row.label, "ce-badge"));
      if (worstSev) sumRow.append(el("span", worstSev, `sev ${worstSev}`));
      if (row.layer && row.layer !== "core") sumRow.append(el("span", LAYER_NAME[row.layer] ?? row.layer, "ce-layer"));
      sumRow.append(el("span", row.title || row.feature), el("code", row.id, "ce-id"));
      summary.append(sumRow);
      const codes = [...new Set(row.statuses)].map(formatStatus);
      const meta = [row.target, optionText(form, "protocol", row.protocol), row.group, row.feature !== row.title ? row.feature : "", codes.join(" / "),
        row.notes.length ? `附带观察 ${row.notes.length} 条` : "",
        result.peak !== undefined ? `${f.timing === "ttfb" ? "最长首字节等待" : "最长耗时"} ${ms(result.peak)}` : ""].filter(Boolean);
      summary.append(el("span", meta.join(" · "), "ce-meta"));
      if (row.verdict === "access" || row.verdict === "difference" || row.verdict === "setup" || row.verdict === "unverified") {
        const preview = row.findings?.find(x => x.actual)?.actual || row.walkthrough?.reason;
        if (preview) summary.append(el("span", preview.length > 140 ? `${preview.slice(0, 140)}…` : preview, "ce-preview"));
      }
      details.append(summary); detailsData.set(details, { result, desktop: root.dataset.desktop === "1" });
      if (total === 1) { explain(details); details.open = true; }
      list.append(details);
    }
    const pagesNav = root.querySelector(".ce-pages"); pagesNav.replaceChildren();
    const pageLink = (text, n, limit = size) => {
      const a = link(text, caseHref(params, { page: n > 1 ? n : null, size: limit === 50 ? 50 : null })); a.dataset.cePage = ""; return a;
    };
    if (pages > 1 && page > 1) pagesNav.append(pageLink("首页", 1), pageLink("上一页", page - 1));
    if (total) pagesNav.append(el("span", `第 ${page} / ${pages} 页 · 每页 ${size} 条`));
    if (page < pages) pagesNav.append(pageLink("下一页", page + 1), pageLink("末页", pages));
    if (total) pagesNav.append(pageLink(`每页 ${size === 25 ? 50 : 25} 条`, 1, size === 25 ? 50 : 25));
    if (pages > 2) {
      const jump = el("form"), label = el("label", "页码 "), field = el("input"), submit = el("button", "跳转");
      Object.assign(field, { type: "number", name: "page", min: "1", max: String(pages), value: String(page), required: true });
      submit.type = "submit"; submit.dataset.ceJump = ""; label.append(field); jump.append(label, " ", submit); pagesNav.append(jump);
    }
  }
  function destination(hash, root, selector) {
    const p = paramsOf(hash), status = p.get("wireStatus");
    const group = status && document.getElementById(`case-rules-${encodeURIComponent(JSON.stringify([p.get("target"), p.get("protocol"), status]))}`);
    document.querySelector("[data-ce-group-return]")?.remove();
    if (group) {
      const source = history.state?.gwprobeSource;
      if (source) {
        const back = link(`返回来源：${source.label}`, source.hash || "#"); back.dataset.ceReturn = ""; back.dataset.ceGroupReturn = "";
        (group.querySelector(":scope>summary") || group).after(back);
      }
      return group;
    }
    if (!root) return null;
    if (!selector && p.has("probe")) {
      const selected = root.querySelector(".ce-case[open]");
      if (selected) return p.has("turn") && selected.querySelector(".ce-hit h5") || selected.querySelector("summary");
    }
    return root.querySelector(selector || "h2");
  }
  function switchReportView(report, view) {
    if (!report) return;
    for (const pane of report.querySelectorAll?.("[data-report-pane]") ?? []) {
      pane.hidden = pane.dataset.reportPane !== view;
    }
    for (const btn of report.querySelectorAll?.('[role="tab"][data-report-tab]') ?? []) {
      const on = btn.dataset.reportTab === view;
      btn.setAttribute("aria-selected", String(on));
      btn.tabIndex = on ? 0 : -1;
    }
    const act = document.activeElement;
    const head = report.querySelector?.(`[data-report-pane="${view}"] h2`);
    if (head && act && act !== document.body && !act.getClientRects().length) { head.tabIndex = -1; head.focus({ preventScroll: true }); }
    const app = report.closest?.(".results-shell")?.querySelector?.(".technical-appendix");
    if (app) app.hidden = view !== "technical";
  }
  function reveal(node, focus) {
    if (!node) return;
    const pane = node.closest?.("[data-report-pane]");
    if (pane?.hidden) switchReportView(pane.closest(".customer-report"), pane.dataset.reportPane);
    for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) if (ancestor.tagName === "DETAILS") ancestor.open = true;
    if (focus) { if (!node.hasAttribute("tabindex") && !node.matches("a,button,summary,input,select")) node.tabIndex = -1; node.focus({ preventScroll: true }); }
    node.scrollIntoView({ block: "start" });
  }
  const historyKey = () => JSON.stringify([location.hash, history.state?.gwprobeSource, history.state?.gwprobeFocus]);
  let initialJump = true, currentEntry = historyKey();
  function mount(container = document) {
    const reports = container.matches?.(".customer-report") ? [container] : container.querySelectorAll?.(".customer-report") ?? [];
    const wantTech = isReview(location.hash) || /^#(?:section-|case-rule|tech)/.test(location.hash);
    for (const report of reports) switchReportView(report, wantTech ? "technical" : "executive");
    const roots = container.matches?.(".case-explorer") ? [container] : container.querySelectorAll(".case-explorer");
    for (const root of roots) {
      const script = root.querySelector(".ce-data");
      if (mounted.get(root)?.script === script) continue;
      let rows;
      try { rows = JSON.parse(script?.textContent); } catch { rows = null; }
      if (!Array.isArray(rows)) {
        root.querySelector(".ce-count").textContent = "无法读取本页的用例索引。";
        mounted.set(root, { script }); root.querySelector("form").hidden = true; continue;
      }
      root.querySelector("form").hidden = false;
      mounted.set(root, { rows, script }); draw(root, location.hash);
      if (initialJump && root.isConnected) {
        initialJump = false;
        if (isReview(location.hash)) reveal(destination(location.hash, root), false);
      }
    }
  }
  function sourceLinks(href) {
    return Array.from(document.querySelectorAll(`a[href="${CSS.escape(href)}"]:not([data-ce-return])`)).filter(a => !a.closest(".case-explorer"));
  }
  function restore(source) {
    if (!source) return;
    const node = sourceLinks(source.href)[source.index];
    if (node) reveal(node, true); else window.scrollTo(0, source.y);
  }
  function redraw(hash) {
    document.querySelector("[data-ce-group-return]")?.remove();
    for (const root of document.querySelectorAll(".case-explorer")) {
      if (mounted.get(root)?.rows) draw(root, hash); else mount(root);
    }
  }
  function go(hash, root, source, selector, fromChart = false) {
    if (fromChart) history.replaceState({ ...history.state, gwprobeFocus: source }, "");
    const state = { ...history.state, gwprobeSource: source, gwprobeFocus: null };
    if (!fromChart && hash === location.hash) history.replaceState(state, "", hash); else history.pushState(state, "", hash);
    currentEntry = historyKey(); initialJump = !root; redraw(hash);
    reveal(destination(hash, root, selector), true);
  }
  document.addEventListener("keydown", event => {
    const tab = event.target.closest?.('[role="tab"][data-report-tab]');
    if (!tab || !["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    const tabs = [...tab.closest('[role="tablist"]').querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(tab);
    const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[tabs.length - 1] : tabs[(i + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    event.preventDefault();
    next.focus();
    next.click();
  });
  document.addEventListener("click", event => {
    if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const node = event.target, inside = node.closest?.(".case-explorer");
    const tab = node.closest?.("[data-report-tab]");
    if (tab) {
      const report = tab.closest(".customer-report") || document.querySelector(".customer-report");
      if (report) {
        switchReportView(report, tab.dataset.reportTab);
        if (tab.classList?.contains("exec-cta-btn") || tab.classList?.contains("cr-back-btn")) report.scrollIntoView({ block: "start" });
      }
      return;
    }
    const techAnchor = node.closest?.('a[href^="#section-"], a[href^="#case-rule"]');
    if (techAnchor) {
      const report = techAnchor.closest(".customer-report") || document.querySelector(".customer-report");
      const id = techAnchor.getAttribute("href").slice(1);
      if (report && id) {
        event.preventDefault();
        switchReportView(report, "technical");
        const target = document.getElementById(id);
        if (target) reveal(target, true);
      }
      return;
    }
    const head = node.closest?.(".ce-case>summary");
    if (head) { explain(head.parentElement); return; }
    const back = node.closest?.("[data-ce-return]");
    if (back && history.state?.gwprobeSource) {
      event.preventDefault(); const source = history.state.gwprobeSource;
      history.pushState({ ...history.state, gwprobeSource: null, gwprobeFocus: source }, "", source.hash || location.href.split("#")[0]);
      currentEntry = historyKey(); redraw(location.hash); restore(source); return;
    }
    const jump = node.closest?.("[data-ce-jump]");
    if (jump && inside) {
      event.preventDefault(); if (!jump.form.reportValidity()) return;
      go(caseHref(paramsOf(location.hash), { page: jump.form.elements.namedItem("page").value }), inside, history.state?.gwprobeSource, ".ce-count"); return;
    }
    const apply = node.closest?.("[data-ce-apply]");
    if (apply && inside) {
      event.preventDefault(); if (!apply.form.reportValidity()) return;
      const changes = { page: null };
      for (const field of apply.form.elements) if (field.name) changes[field.name] = field.type === "checkbox" && !field.checked ? null : field.value.trim();
      go(caseHref(paramsOf(location.hash), changes), inside, history.state?.gwprobeSource, ".ce-count"); return;
    }
    const a = node.closest?.('a[href^="#review"]');
    if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
    const hash = a.getAttribute("href"); if (!isReview(hash)) return;
    const root = inside || a.closest(".customer-report")?.querySelector(".case-explorer") || document.querySelector(".case-explorer");
    event.preventDefault();
    const source = inside ? history.state?.gwprobeSource : { href: hash, index: sourceLinks(hash).indexOf(a), hash: location.hash,
      label: (a.getAttribute("aria-label") || a.getAttribute("title") || a.textContent.trim() || "图表").slice(0, 100), y: window.scrollY };
    go(hash, root, source, a.hasAttribute("data-ce-page") ? ".ce-count" : undefined, !inside);
  });
  function historyChanged() {
    const key = historyKey(); if (currentEntry === key) return;
    currentEntry = key; const hash = location.hash; redraw(hash);
    if (history.state?.gwprobeFocus) restore(history.state.gwprobeFocus);
    else if (isReview(hash)) reveal(destination(hash, document.querySelector(".case-explorer")), true);
  }
  window.addEventListener("popstate", historyChanged);
  window.addEventListener("hashchange", historyChanged);
  window.gwprobeExplore = { mount, select, caseHref };
  if (document.readyState === "loading") window.addEventListener("DOMContentLoaded", () => mount(), { once: true }); else mount();
})();
