// Results view, agent-eval view, technical appendix, and baseline saving extracted from app.js.
import { h, api, toast, jsonView, modal, safeText, safeUrl, safePath, redactValue, runTable, runFacts, formatUsd, formatMTokens, icon, emptyState } from "./ui_utils.js";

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

export function cliScenario(id, config) {
  return config?.agent_eval?.[id] ?? (Object.hasOwn(CLI_SCENARIOS, id) ? CLI_SCENARIOS[id] : undefined);
}

export async function openReport(name, ctx) {
  const { S, store, go } = ctx;
  const prev = S.reportName;
  S.reportLoading = true;
  S.reportName = name;
  go("results");
  try {
    S.report = await api(`/api/reports/${encodeURIComponent(name)}/overview`);
    if (prev !== name && /^#review(?:\?|$)/.test(location.hash)) history.replaceState({ gwprobeTab: "results" }, "", location.pathname + location.search);
    S.reportName = name;
    store.set("reportName", name);
    S.drawer = null;
    S.technicalOpen = false;
    go("results");
  } catch (e) {
    toast(`打不开报告：${e.message}`, true);
  } finally {
    S.reportLoading = false;
    if (S.tab === "results") ctx.render();
  }
}

export function saveAsBaseline(reportName, targets, ctx) {
  const { S } = ctx;
  const sel = h("select", {}, ...targets.map((t) => h("option", { value: t }, t)));
  const now = new Date();
  const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const name = h("input", { type: "text", required: true, value: `${targets[0]}-${localDate}`, style: "width:100%" });
  const hint = h("div", { class: "full small muted" });
  const syncHint = () => {
    const v = name.value.trim();
    hint.textContent = !v ? "名称不能为空。"
      : S.baselines.some((b) => b.name === v) ? "已存在同名快照：保存会整体覆盖它。"
        : "同名快照会被整体覆盖。保存后可在「运行」页作为基线对照，不再发请求。";
    hint.className = S.baselines.some((b) => b.name === v) ? "full small notice bad" : "full small muted";
  };
  name.addEventListener("input", syncHint);
  syncHint();
  modal(
    "存为基线快照",
    h("div", { class: "form" }, h("label", { class: "l" }, "取哪个目标的结果"), sel, h("label", { class: "l" }, "快照名称"), name, hint),
    async () => {
      S.baselines = await api(`/api/reports/${encodeURIComponent(reportName)}/baseline`, { method: "POST", body: JSON.stringify({ target: sel.value, name: name.value.trim() }) });
      toast(`已保存基线 ${name.value.trim()}`);
      ctx.render();
    },
    "保存",
  );
}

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

function downloadCliReport(d, reportName) {
  const requests = (d.requests ?? []).map(({ method, path, url, status }) => ({ method, path: safePath(path), url: safeUrl(url) || undefined, status }));
  const json = JSON.stringify({ ...d, requests }, redactValue, 2);
  const href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  h("a", { href, download: `${reportName}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

function viewAgentEval(d, ctx) {
  const { S, DEFAULT_PATH, card, protocolLink } = ctx;
  const agent = S.config?.agent_eval_agents?.[d.agent];
  const protocol = d.protocol ?? agent?.protocol;
  const title = agent?.title ?? safeText(d.agent);
  const task = cliScenario(d.scenario, S.config);
  const packageName = d.package ?? (Object.hasOwn(CLI_PACKAGE, d.agent) ? CLI_PACKAGE[d.agent] : title);
  const requests = d.requests ?? [];
  const route = DEFAULT_PATH[protocol];
  // 路由模板含 {model} 占位（gemini），实发路径已替换模型名且流式走 streamGenerateContent：按模式匹配而非字面相等。
  const routeRe = route
    ? new RegExp("^" + route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\\{model\\}", "[^/]+").replace(":generateContent", ":(?:streamGenerateContent|generateContent)") + "$")
    : null;
  const isGeneration = (r) => !!routeRe && r.method === "POST" && routeRe.test(String(r.path ?? "").split(/[?#]/, 1)[0]);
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
    ? d.turns.map((t) => `第 ${t.turn} 轮 ${t.timed_out ? "超时" : `退出码 ${t.exit_code ?? "?"}`}（${(t.duration_ms / 1000).toFixed(1)} 秒）`).join(" · ")
    : null;
  const telemetryCard = tel || turnsDetail ? card("多轮、工具调用与思考观测", runFacts([
    ...(turnsDetail ? [["用户会话轮数", `${tel?.turns_executed ?? d.turns.length} 轮（${turnsDetail}）`]] : []),
    ...(tel ? [
      ["工具调用统计", `累计 ${tel.tool_calls_total} 次 · 单次最大并行 ${tel.max_parallel_tool_calls} 个${tel.distinct_tools?.length ? `（${tel.distinct_tools.map(safeText).join("、")}）` : ""}`],
      ["实发 Thinking 字段", tel.thinking_params?.length ? tel.thinking_params.map(safeText).join(" · ") : "请求未显式携带 thinking/effort 字段"],
      ["响应推理输出", `${tel.reasoning_tokens} 推理 token · ${tel.reasoning_chars} 推理字符`],
    ] : []),
  ])) : null;
  return h("div", {},
    card(`${title} · ${task?.title ?? "真实 CLI 任务"}`, h("div", { class: "cli-conclusion" },
      h("p", {}, task?.task ?? `运行场景 ${safeText(d.scenario)}。`),
      h("p", { role: "status" }, h("strong", {}, result), process, generation, artifact),
      task?.check ? h("p", {}, task.check) : null,
      next ? h("p", {}, next) : null,
      runFacts([["CLI 包 / 版本", `${safeText(packageName)} · ${safeText(d.version) || "未记录"}`], ["目标 / 模型", `${safeText(d.target)} · ${safeText(d.model)}`], ["协议", protocolLink(protocol)], ["Thinking 等级", safeText(d.level || "default")], ["运行环境", runtime]]))),
    telemetryCard,
    requests.length ? h("figure", { class: "card cli-trace" },
      h("figcaption", {}, h("b", {}, "本次 CLI 请求轨迹"), " · ", Number.isFinite(d.duration_ms) ? `${(d.duration_ms / 1000).toFixed(1)} 秒` : "用时未记录"),
      h("ol", { "aria-label": "按抓包记录顺序" }, requests.map((r) => h("li", { class: r.status >= 200 && r.status < 300 ? "trace-ok" : "trace-error" },
        isGeneration(r) ? "生成" : "辅助", " · ", r.status > 0 ? `HTTP ${r.status}` : "无响应"))),
      h("p", { class: "small muted" }, `生成请求 ${generations.length} 次，其中 ${httpOk} 次返回 2xx。另有 ${requests.length - generations.length} 次辅助请求。`)) : null,
    h("details", { class: "technical-appendix" }, h("summary", {}, "技术附录 · CLI 请求与产物"),
      h("div", { class: "card" }, h("div", { class: "body" },
        h("p", { class: "small muted" }, `${Number.isFinite(d.duration_ms) ? `运行耗时 ${(d.duration_ms / 1000).toFixed(1)} 秒。` : ""}`),
        requests.length ? runTable(["用途", "请求", "HTTP 状态"], requests.map((r) => [
          isGeneration(r) ? "生成" : "辅助", h("code", { class: "run-url" }, `${safeText(r.method)} ${safeUrl(r.url) || safePath(r.path) || "地址未记录"}`), r.status > 0 ? r.status : "未记录响应",
        ])) : h("p", {}, "没有请求抓包记录。"),
        d.check?.detail ? h("details", {}, h("summary", {}, "产物检查记录"), h("pre", { class: "code" }, safeText(d.check.detail))) : null,
        d.artifact !== undefined ? h("details", {}, h("summary", {}, `查看 ${task?.artifact ?? "任务产物"}`), jsonView(d.artifact)) : null,
        d.diagnostic ? h("details", {}, h("summary", {}, "CLI 日志"), h("pre", { class: "code" }, safeText(d.diagnostic))) : null,
        h("button", { class: "btn sm", onclick: () => downloadCliReport(d, S.reportName) }, "下载脱敏 JSON")))));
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

function technicalPanel(d, base, targets, ctx) {
  const { S, protocolName } = ctx;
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
    ["留存的往返", cases(`${ledger.http_requests} 次`, { http: "any" })],
    ["Prompt / Completions / Cache Read / Cache Write", ledger.cost
      ? `${formatMTokens(ledger.cost.tokens.prompt)} / ${formatMTokens(ledger.cost.tokens.completions)} / ${formatMTokens(ledger.cost.tokens.cache_read)} / ${formatMTokens(ledger.cost.tokens.cache_write)}`
      : [ledger.input_tokens, ledger.output_tokens, ledger.cached_tokens, ledger.cache_write_tokens ?? 0].map(formatMTokens).join(" / ")],
    ...(ledger.cost && ledger.cost.priced_routes > 0 ? [[
      "本次实测费用（USD）",
      `${formatUsd(ledger.cost.usd.total_usd)}（Prompt ${formatUsd(ledger.cost.usd.prompt_usd)} · Comp ${formatUsd(ledger.cost.usd.completions_usd)} · Read ${formatUsd(ledger.cost.usd.cache_read_usd)} · Write ${formatUsd(ledger.cost.usd.cache_write_usd)}）`,
    ]] : []),
    ["最大采样次数", ledger.samples_max], ...(ledger.probes_digest ? [["探针集摘要", h("code", {}, ledger.probes_digest)]] : []),
  ]), h("p", { class: "small muted" }, "共享的分组往返只计一次。")) : null;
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
    boundaries.append(h("p", {}, "≥ 表示搜索到上限仍通过；< 表示下限已被拒绝。"), body,
      h("div", { class: "row" }, prev, count, next));
    show(0);
  } }, h("summary", {}, `实测边界（${limits.length} 项）`)) : null;
  return h("div", {}, routes, scope, boundaries, audit,
    attributionPanel("上游来源线索", attribution, cases),
    attributionPanel("中间层来源线索", gateway, cases),
    h("div", { class: "row report-toolbar" },
      h("a", { class: "btn sm", href: `${base}/customer.md`, download: "customer.md", title: "与 customer.html 一起保存" }, "下载结论 MD"),
      h("a", { class: "btn sm", href: `${base}/report.html`, target: "_blank", rel: "noopener noreferrer" }, "完整技术报告"),
      h("a", { class: "btn sm", href: `${base}/report.md`, download: `${S.reportName}.md` }, "下载技术 MD"),
      targets.length ? h("button", { class: "btn sm", onclick: () => saveAsBaseline(S.reportName, targets, ctx) }, "存为基线…") : null));
}

export function renderResultsView(ctx) {
  const { S, cellKey, openDrawer } = ctx;
  const d = S.report;
  if (!d && S.reportLoading)
    return h("div", { class: "card" }, h("p", { class: "small muted", role: "status", style: "padding:24px" }, "正在打开报告…"));
  if (!d)
    return h("div", { class: "card" }, emptyState("还没有结果", "去「运行」页跑一次，或在「历史」里打开以前的结果。",
      h("div", { class: "row" }, h("button", { class: "btn sm primary", onclick: () => ctx.go("run") }, "去运行"),
        h("button", { class: "btn sm", onclick: () => ctx.go("history") }, "查看历史")), "doc"));
  if (d.kind === "agent_eval") return viewAgentEval(d, ctx);
  const base = `/api/reports/${encodeURIComponent(S.reportName)}`;
  const targets = d.targets ?? [];
  const head = h("div", { class: "card report-head" },
    h("div", { class: "grow" },
      h("h1", { class: "title" }, targets.map(safeText).join("、"), d.cancelled ? h("span", { class: "chip bad", style: "margin-left:8px" }, "已取消") : null),
      d.started ? h("div", { class: "meta" }, new Date(d.started).toLocaleString(), d.cancelled ? " · 仅含已记录结果" : null) : null),
    h("a", { class: "btn sm", href: `${base}/customer.html`, target: "_blank", rel: "noopener noreferrer" }, icon("external"), "打开离线报告"),
    h("a", { class: "btn sm", href: `${base}/customer.html`, download: "customer.html" }, icon("download"), "下载 HTML"),
    h("a", { class: "btn sm", href: `${base}/summary.md`, download: "summary.md", title: "纯文本 Markdown，适合复制到 GitHub / 飞书 / Notion" }, icon("doc"), "下载摘要 MD"));
  const customer = d.insights?.customer_html ? h("div", { html: d.insights.customer_html, onclick: (e) => {
    const link = e.target.closest?.("[data-probe][data-target][data-protocol][data-turn]");
    if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    const { probe, target, protocol, turn, twin, sample, trial } = link.dataset;
    openDrawer(probe, cellKey({ target, protocol }), Number(turn), twin === "1", Number(sample), Number(trial));
  } }) : h("p", { class: "notice" }, "这份记录未提供客户版结论。展开技术附录查看曾保存的证据。");
  const detail = h("details", { class: "technical-appendix", open: S.technicalOpen, hidden: !!d.insights?.customer_html, ontoggle: () => {
    if (detail.isConnected) S.technicalOpen = detail.open;
  } }, h("summary", {}, "技术附录 · 用例筛选、审计记录与边界"), technicalPanel(d, base, targets, ctx));
  return h("div", { class: "results-shell" }, head, customer, detail);
}
