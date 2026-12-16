import React, { useEffect, useMemo, useState } from "react";
import type { EChartsOption } from "echarts";
import {
  Share2,
  Copy,
  Check,
  Download,
  ExternalLink,
  BookmarkCheck,
  CheckCircle2,
  AlertTriangle,
  Search,
  MessageSquare,
  Wrench,
  Zap,
  Braces,
  Brain,
  Bot,
  ChevronRight,
  Microscope,
  BarChart3,
  Award,
  Terminal,
  FileCode2,
  Fingerprint,
  Box,
  ArrowLeft,
  RotateCcw,
} from "lucide-react";
import type { CaseEntry, ConfigPayload, Protocol, ReportOverviewPayload } from "../types/api";
import {
  buildExecutiveDigest,
  buildViralCopyText,
  DIMENSIONS,
  getDimensionProbeIds,
  getDimensionTitle,
  getRadarAxes,
  type ScenarioStatus,
} from "../lib/scoring";
import {
  FINDING_LABELS,
  formatDuration,
  formatTokens,
  formatUsd,
  PROTO_META,
} from "../lib/api";
import {
  COMPARISON_CASES_I18N,
  formatLocaleDateTime,
  getConfidenceLabel,
  getEvalScenarioTitle,
  getFindingLabel,
  getVerdictLabel,
  useI18n,
} from "../lib/i18n";
import { DataMatrix3D, type Matrix3DRow } from "../components/DataMatrix3D";
import { EChartBox } from "../components/EChartBox";
import { SharePosterModal } from "../components/SharePosterModal";
import type { DrawerRequest } from "../components/EvidenceDrawer";

interface ReportDashboardViewProps {
  config?: ConfigPayload | null;
  reportName: string | null;
  report: ReportOverviewPayload | null;
  loading: boolean;
  onOpenDrawer: (req: DrawerRequest) => void;
  onSaveBaseline: (reportName: string, targets: string[]) => void;
  onGoRun: () => void;
  onGoHistory: () => void;
  notify: (msg: string, isError?: boolean) => void;
}

const SCENARIO_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  chat: MessageSquare,
  tools: Wrench,
  stream: Zap,
  json: Braces,
  reasoning: Brain,
  agent: Bot,
};

const VERDICT_STYLES: Record<string, { color: string; pillClass: string }> = {
  pass: { color: "#10b981", pillClass: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  expected: { color: "#0d9488", pillClass: "bg-teal-50 text-teal-700 border-teal-200" },
  difference: { color: "#d97706", pillClass: "bg-amber-50 text-amber-800 border-amber-200" },
  access: { color: "#e11d48", pillClass: "bg-rose-50 text-rose-700 border-rose-200" },
  optional: { color: "#64748b", pillClass: "bg-slate-100 text-slate-600 border-slate-200" },
  observation: { color: "#2563eb", pillClass: "bg-blue-50 text-blue-700 border-blue-200" },
  setup: { color: "#ea580c", pillClass: "bg-orange-50 text-orange-700 border-orange-200" },
  unverified: { color: "#7c3aed", pillClass: "bg-violet-50 text-violet-700 border-violet-200" },
  skipped: { color: "#94a3b8", pillClass: "bg-slate-50 text-slate-500 border-slate-200" },
};

const SCENARIO_STYLE: Record<ScenarioStatus, { badge: string; bar: string }> = {
  excellent: { badge: "bg-emerald-50 text-emerald-700 border-emerald-200", bar: "bg-emerald-500" },
  good: { badge: "bg-blue-50 text-blue-700 border-blue-200", bar: "bg-blue-600" },
  warn: { badge: "bg-amber-50 text-amber-800 border-amber-200", bar: "bg-amber-500" },
  bad: { badge: "bg-rose-50 text-rose-700 border-rose-200", bar: "bg-rose-600" },
  untested: { badge: "bg-slate-100 text-slate-500 border-slate-200", bar: "bg-slate-300" },
};

const SPEED_TONE_CLASS = {
  emerald: "text-emerald-700",
  blue: "text-blue-700",
  amber: "text-amber-700",
  rose: "text-rose-700",
  slate: "text-slate-500",
};

export const ReportDashboardView: React.FC<ReportDashboardViewProps> = ({
  config,
  reportName,
  report,
  loading,
  onOpenDrawer,
  onSaveBaseline,
  onGoRun,
  onGoHistory,
  notify,
}) => {
  const { lang, tr } = useI18n();
  const [posterOpen, setPosterOpen] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [activeLayer, setActiveLayer] = useState<"all" | "l1" | "l2" | "l3">("all");
  const [caseSearch, setCaseSearch] = useState("");
  const [verdictFilter, setVerdictFilter] = useState<string>("all");
  const [protoFilter, setProtoFilter] = useState<string>("all");
  const [targetFilter, setTargetFilter] = useState<string>("all");
  const [probeSetFilter, setProbeSetFilter] = useState<{ label?: string; ids: string[] } | null>(null);
  const [hideOk, setHideOk] = useState(false);
  const [page, setPage] = useState(0);
  const [showExpertAppendix, setShowExpertAppendix] = useState(false);

  useEffect(() => {
    setCaseSearch("");
    setVerdictFilter("all");
    setProtoFilter("all");
    setTargetFilter("all");
    setProbeSetFilter(null);
    setHideOk(false);
    setPage(0);
  }, [reportName]);

  const radarAxes = useMemo(() => getRadarAxes(lang), [lang]);
  const customerReport = report?.insights?.customer_report;
  const digest = useMemo(
    () => (customerReport ? buildExecutiveDigest(customerReport, lang) : null),
    [customerReport, lang]
  );

  const matrix3DRows = useMemo<Matrix3DRow[]>(() => {
    if (!digest) return [];
    const singleTarget = new Set(digest.routeScores.map((r) => r.target)).size <= 1;
    return digest.routeScores.map((r) => ({
      key: `${r.target}::${r.protocol}`,
      label: singleTarget ? PROTO_META[r.protocol]?.short ?? r.protocol : r.name,
      values: r.radarAxes,
    }));
  }, [digest]);

  const axisColor = "#475569";
  const splitLineColor = "#e2e8f0";
  const tooltipStyle = useMemo(
    () => ({
      backgroundColor: "#ffffff",
      borderColor: "#cbd5e1",
      borderWidth: 1,
      textStyle: { color: "#0f172a", fontSize: 12 },
    }),
    []
  );

  const radarOption = useMemo<EChartsOption>(() => {
    const routes = digest?.routeScores ?? [];
    const singleTarget = new Set(routes.map((r) => r.target)).size <= 1;
    const fallbackPalette = ["#2563eb", "#7c3aed", "#059669", "#d97706", "#e11d48", "#0284c7"];
    const shownRoutes = routes.slice(0, 6);
    const untestedText = tr("未测", "Untested");
    return {
      backgroundColor: "transparent",
      tooltip: {
        trigger: "item",
        ...tooltipStyle,
        formatter: (params: unknown) => {
          const p = params as { name?: string; dataIndex?: number };
          const rt = shownRoutes[p.dataIndex ?? 0];
          if (!rt) return "";
          const rows = radarAxes
            .map((ax, i) => {
              const v = rt.radarAxes[i];
              return `<div style="display:flex;justify-content:space-between;gap:14px"><span>${ax}</span><b>${v == null ? untestedText : `${v}%`}</b></div>`;
            })
            .join("");
          return `<div style="font-weight:700;margin-bottom:4px">${p.name ?? rt.name}</div>${rows}`;
        },
      },
      legend: {
        type: "scroll",
        bottom: 0,
        textStyle: { color: axisColor, fontSize: 12 },
        itemWidth: 10,
        itemHeight: 10,
      },
      radar: {
        center: ["50%", "43%"],
        radius: "60%",
        indicator: radarAxes.map((name) => ({ name, max: 100 })),
        axisName: { color: "#334155", fontSize: 12, fontWeight: 600 },
        splitNumber: 4,
        splitLine: { lineStyle: { color: splitLineColor } },
        splitArea: { areaStyle: { color: ["#f8fafc", "#ffffff"] } },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      series: [
        {
          type: "radar",
          symbol: "circle",
          symbolSize: 6,
          data: shownRoutes.map((r, idx) => {
            const c = singleTarget
              ? PROTO_META[r.protocol]?.hex ?? fallbackPalette[idx % fallbackPalette.length]!
              : fallbackPalette[idx % fallbackPalette.length]!;
            return {
              name: singleTarget ? PROTO_META[r.protocol]?.short ?? r.protocol : r.name,
              value: r.radarAxes.map((v) => v ?? 0),
              lineStyle: { color: c, width: 2.2 },
              itemStyle: { color: c },
              areaStyle: { color: c, opacity: 0.14 },
            };
          }),
        },
      ],
    };
  }, [digest, tooltipStyle, radarAxes, tr]);

  const latencyOption = useMemo<EChartsOption>(() => {
    const routes = (digest?.routeScores ?? []).filter((r) => r.p50 != null || r.ttfb != null || r.p95 != null);
    const singleTarget = new Set(routes.map((r) => r.target)).size <= 1;
    return {
      backgroundColor: "transparent",
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" }, ...tooltipStyle },
      legend: { top: 0, textStyle: { color: axisColor, fontSize: 12 } },
      grid: { left: 54, right: 18, top: 38, bottom: singleTarget ? 32 : 52 },
      xAxis: {
        type: "category",
        data: routes.map((r) => (singleTarget ? PROTO_META[r.protocol]?.short ?? r.protocol : r.name)),
        axisLabel: { color: axisColor, fontSize: 12, interval: 0, rotate: !singleTarget && routes.length > 3 ? 14 : 0 },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      yAxis: {
        type: "value",
        name: "ms",
        nameTextStyle: { color: axisColor, fontSize: 11 },
        axisLabel: { color: axisColor, fontSize: 11 },
        splitLine: { lineStyle: { color: splitLineColor } },
      },
      series: [
        {
          name: tr("首字节 TTFB", "TTFB"),
          type: "bar",
          barMaxWidth: 24,
          itemStyle: { color: "#0d9488", borderRadius: [5, 5, 0, 0] },
          data: routes.map((r) => (r.ttfb != null ? Math.round(r.ttfb) : null)),
        },
        {
          name: tr("总耗时 P50", "Total P50"),
          type: "bar",
          barMaxWidth: 24,
          itemStyle: { color: "#2563eb", borderRadius: [5, 5, 0, 0] },
          data: routes.map((r) => (r.p50 != null ? Math.round(r.p50) : null)),
        },
        {
          name: tr("总耗时 P95", "Total P95"),
          type: "bar",
          barMaxWidth: 24,
          itemStyle: { color: "#d97706", borderRadius: [5, 5, 0, 0] },
          data: routes.map((r) => (r.p95 != null ? Math.round(r.p95) : null)),
        },
      ],
    };
  }, [digest, tooltipStyle, tr]);

  const outcomeDonutOption = useMemo<EChartsOption>(() => {
    const cases = customerReport?.casebook ?? [];
    const counts = new Map<string, number>();
    for (const c of cases) counts.set(c.verdict, (counts.get(c.verdict) ?? 0) + 1);
    const items = [...counts.entries()]
      .filter(([, n]) => n > 0)
      .map(([verdict, value]) => ({
        name: getVerdictLabel(lang, verdict, true),
        verdict,
        value,
        itemStyle: { color: VERDICT_STYLES[verdict]?.color ?? "#64748b" },
      }));
    return {
      backgroundColor: "transparent",
      tooltip: { trigger: "item", formatter: "{b}: <b>{c}</b> ({d}%)", ...tooltipStyle },
      legend: {
        type: "scroll",
        bottom: 0,
        left: "center",
        textStyle: { color: axisColor, fontSize: 12 },
        itemWidth: 10,
        itemHeight: 10,
      },
      series: [
        {
          type: "pie",
          radius: ["48%", "74%"],
          center: ["50%", "44%"],
          itemStyle: { borderRadius: 6, borderColor: "#ffffff", borderWidth: 2 },
          label: { show: false },
          emphasis: { scale: true, label: { show: true, fontSize: 12, fontWeight: "bold", color: "#0f172a" } },
          data: items,
        },
      ],
    };
  }, [customerReport, tooltipStyle, lang]);

  const httpBarOption = useMemo<EChartsOption>(() => {
    const routes = (customerReport?.routes ?? []).filter((r) => (r.metrics?.executed ?? 0) > 0);
    const singleTarget = new Set(routes.map((r) => r.target)).size <= 1;
    const bins = routes.map((r) => {
      const b = [0, 0, 0, 0];
      for (const [codeStr, cnt] of Object.entries(r.metrics?.http ?? {})) {
        const code = Number(codeStr);
        if (code >= 200 && code < 300) b[0] += cnt;
        else if (code >= 400 && code < 500) b[1] += cnt;
        else if (code >= 500 && code < 600) b[2] += cnt;
        else b[3] += cnt;
      }
      return b;
    });
    const leftPad = singleTarget ? 94 : 134;
    return {
      backgroundColor: "transparent",
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" }, ...tooltipStyle },
      legend: { top: 0, textStyle: { color: axisColor, fontSize: 12 } },
      grid: { left: leftPad, right: 20, top: 36, bottom: 24 },
      xAxis: { type: "value", axisLabel: { color: axisColor, fontSize: 11 }, splitLine: { lineStyle: { color: splitLineColor } } },
      yAxis: {
        type: "category",
        data: routes.map((r) =>
          singleTarget ? PROTO_META[r.protocol]?.short ?? r.protocol : `${r.target} · ${PROTO_META[r.protocol]?.short}`
        ),
        axisLabel: { color: axisColor, fontSize: 12, width: leftPad - 12, overflow: "truncate" },
        axisLine: { lineStyle: { color: splitLineColor } },
      },
      series: [
        { name: "2xx", type: "bar", stack: "http", barMaxWidth: 22, itemStyle: { color: "#10b981" }, data: bins.map((b) => b[0]) },
        { name: "4xx", type: "bar", stack: "http", barMaxWidth: 22, itemStyle: { color: "#f59e0b" }, data: bins.map((b) => b[1]) },
        { name: "5xx", type: "bar", stack: "http", barMaxWidth: 22, itemStyle: { color: "#e11d48" }, data: bins.map((b) => b[2]) },
        { name: tr("无响应", "No Resp"), type: "bar", stack: "http", barMaxWidth: 22, itemStyle: { color: "#94a3b8" }, data: bins.map((b) => b[3]) },
      ],
    };
  }, [customerReport, tooltipStyle, tr]);

  const caseTargets = useMemo(() => {
    const s = new Set<string>();
    for (const c of customerReport?.casebook ?? []) s.add(c.target);
    return [...s];
  }, [customerReport]);

  const hasActiveCaseFilters =
    !!caseSearch.trim() ||
    verdictFilter !== "all" ||
    protoFilter !== "all" ||
    targetFilter !== "all" ||
    !!probeSetFilter ||
    hideOk;

  const resetCaseFilters = () => {
    setCaseSearch("");
    setVerdictFilter("all");
    setProtoFilter("all");
    setTargetFilter("all");
    setProbeSetFilter(null);
    setHideOk(false);
    setPage(0);
  };

  const filteredCases = useMemo<CaseEntry[]>(() => {
    const all = customerReport?.casebook ?? [];
    const q = caseSearch.trim().toLowerCase();
    return all.filter((c) => {
      if (verdictFilter !== "all" && c.verdict !== verdictFilter) return false;
      if (protoFilter !== "all" && c.protocol !== protoFilter) return false;
      if (targetFilter !== "all" && c.target !== targetFilter) return false;
      if (probeSetFilter && !probeSetFilter.ids.includes(c.id)) return false;
      if (hideOk && (c.verdict === "pass" || c.verdict === "expected")) return false;
      if (
        q &&
        !`${c.id} ${c.title} ${c.target} ${c.feature ?? ""} ${c.summary ?? ""} ${(c.notes ?? []).join(" ")}`
          .toLowerCase()
          .includes(q)
      )
        return false;
      return true;
    });
  }, [customerReport, caseSearch, verdictFilter, protoFilter, targetFilter, probeSetFilter, hideOk]);

  const PAGE_SIZE = 50;
  const totalPages = Math.max(1, Math.ceil(filteredCases.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageCases = filteredCases.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  useEffect(() => {
    if (page !== safePage) setPage(safePage);
  }, [page, safePage]);

  const jumpToCases = (opts: {
    verdict?: string;
    probes?: string[];
    probeLabel?: string;
    protocol?: string;
    target?: string;
  }) => {
    setVerdictFilter(opts.verdict ?? "all");
    setProbeSetFilter(opts.probes ? { label: opts.probeLabel, ids: opts.probes } : null);
    setProtoFilter(opts.protocol ?? "all");
    setTargetFilter(opts.target ?? "all");
    setHideOk(false);
    setPage(0);
    setActiveLayer("l3");
    setTimeout(() => {
      document.getElementById("section-l3-cases")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
  };

  if (loading && !report) {
    return (
      <div className="studio-card rounded-2xl p-16 text-center space-y-3">
        <div className="mx-auto h-9 w-9 rounded-full border-2 border-blue-600 border-t-transparent animate-spin" />
        <p className="text-sm text-slate-500">{tr("加载报告中…", "Loading report…")}</p>
      </div>
    );
  }

  if (!report || !reportName) {
    return (
      <div className="studio-card rounded-2xl p-14 text-center max-w-lg mx-auto space-y-4">
        <h2 className="text-lg font-bold text-slate-900">{tr("暂无打开的报告", "No Report Open")}</h2>
        <div className="flex items-center justify-center gap-3">
          <button
            type="button"
            onClick={onGoRun}
            className="rounded-xl bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 transition cursor-pointer"
          >
            {tr("去运行", "Run Check")}
          </button>
          <button
            type="button"
            onClick={onGoHistory}
            className="rounded-xl border border-slate-200 bg-white px-5 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 transition cursor-pointer"
          >
            {tr("历史记录", "History")}
          </button>
        </div>
      </div>
    );
  }

  if (report.kind === "agent_eval") {
    const passed = report.status === "passed";
    const reqs = report.requests ?? [];
    const agentTitle = report.agent ? config?.agent_eval_agents?.[report.agent]?.title ?? report.agent : "—";
    const scenarioTitle = report.scenario
      ? getEvalScenarioTitle(lang, report.scenario, config?.agent_eval?.[report.scenario]?.title)
      : "—";
    return (
      <div className="space-y-5">
        <div className="studio-card rounded-2xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={onGoHistory}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {tr("返回历史", "Back to History")}
          </button>
          <button
            type="button"
            onClick={onGoRun}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 cursor-pointer"
          >
            {tr("新建测试", "New Run")}
          </button>
        </div>

        <div className="studio-card rounded-2xl p-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div
              className={`h-16 w-16 shrink-0 rounded-2xl flex items-center justify-center text-white font-black text-xl ${
                passed ? "grade-crest-S" : "grade-crest-F"
              }`}
            >
              {passed ? "PASS" : "FAIL"}
            </div>
            <div>
              <div className="text-xs font-semibold text-blue-600 flex items-center gap-1.5">
                <Terminal className="h-3.5 w-3.5" /> {tr("真实 CLI 测试", "Real CLI Eval")}
              </div>
              <h1 className="text-2xl font-extrabold text-slate-900">
                {agentTitle} · {scenarioTitle}
              </h1>
              <p className="text-xs text-slate-500 mt-0.5 font-mono">
                {report.target} · {report.model} · {formatDuration(report.duration_ms)}
              </p>
            </div>
          </div>
          <span
            className={`rounded-full px-4 py-1.5 text-sm font-bold border ${
              passed
                ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                : "bg-rose-50 text-rose-700 border-rose-200"
            }`}
          >
            {passed ? tr("验收通过", "Passed") : tr("验收未通过", "Failed")}
          </span>
        </div>

        {report.telemetry && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="studio-card rounded-xl p-4">
              <div className="text-xs text-slate-500">{tr("工具调用", "Tool Calls")}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums">{report.telemetry.tool_calls_total}</div>
            </div>
            <div className="studio-card rounded-xl p-4">
              <div className="text-xs text-slate-500">{tr("最大并行工具", "Max Parallel Tools")}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums">{report.telemetry.max_parallel_tool_calls}</div>
            </div>
            <div className="studio-card rounded-xl p-4">
              <div className="text-xs text-slate-500">{tr("推理 Token", "Reasoning Tokens")}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums">{formatTokens(report.telemetry.reasoning_tokens)}</div>
            </div>
            <div className="studio-card rounded-xl p-4">
              <div className="text-xs text-slate-500">{tr("请求总数", "Total Requests")}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums">{reqs.length}</div>
            </div>
          </div>
        )}

        <div className="studio-card rounded-2xl p-5 space-y-3">
          <h3 className="text-sm font-bold text-slate-900">{tr("HTTP 抓包轨迹", "HTTP Trace")}</h3>
          <div className="flex flex-wrap gap-2">
            {reqs.map((r, i) => (
              <span
                key={i}
                className={`rounded-lg px-3 py-1.5 text-xs font-mono border ${
                  r.status >= 200 && r.status < 300
                    ? "bg-emerald-50 border-emerald-200 text-emerald-700"
                    : "bg-rose-50 border-rose-200 text-rose-700"
                }`}
              >
                #{i + 1} {r.method} {r.path || r.url} → {r.status || "ERR"}
              </span>
            ))}
          </div>
          {report.check?.detail && (
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs font-mono">
              {report.check.detail}
            </div>
          )}
          {report.diagnostic && (
            <details className="rounded-xl border border-slate-200 p-3">
              <summary className="text-xs font-semibold cursor-pointer text-slate-700">
                {tr("CLI 终端日志", "CLI Terminal Output")}
              </summary>
              <pre className="mt-2 max-h-96 overflow-auto text-xs font-mono text-slate-800 bg-slate-50 p-3 rounded-lg">
                {report.diagnostic}
              </pre>
            </details>
          )}
        </div>
      </div>
    );
  }

  if (!customerReport || !digest) {
    return (
      <div className="studio-card rounded-2xl p-10 text-center space-y-3">
        <div className="text-base font-bold text-slate-900">
          {tr("该报告缺少可读的汇总数据", "Summary data unavailable for this report")}
        </div>
        <div className="text-xs text-slate-500">
          {tr("请尝试重新运行检测，或切换到历史列表中的其他报告。", "Try running a new check or opening another report from History.")}
        </div>
        <div className="flex items-center justify-center gap-3 pt-1">
          <button
            type="button"
            onClick={onGoRun}
            className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 cursor-pointer"
          >
            {tr("去运行", "Run Check")}
          </button>
          <button
            type="button"
            onClick={onGoHistory}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-5 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            {tr("历史记录", "History")}
          </button>
        </div>
      </div>
    );
  }

  const baseApi = `/api/reports/${encodeURIComponent(reportName)}`;
  const targets = report.targets ?? [];
  const activeRoutes = customerReport.routes.filter((r) => (r.metrics?.executed ?? 0) > 0);
  const matrixCols = activeRoutes.length ? activeRoutes : customerReport.routes;
  const ledger = report.insights?.ledger;
  const totalIssues = digest.totalDiffs + digest.totalAccessFails;

  const handleCopyText = async () => {
    try {
      await navigator.clipboard.writeText(buildViralCopyText(reportName, targets, digest, lang));
      setCopiedText(true);
      notify(tr("已复制简报文字", "Summary copied"));
      setTimeout(() => setCopiedText(false), 2000);
    } catch {
      notify(tr("无法访问剪贴板", "Clipboard unavailable"), true);
    }
  };

  return (
    <div className={`space-y-6 transition-opacity ${loading ? "opacity-60 pointer-events-none" : ""}`}>
      {loading && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs font-semibold text-blue-700 flex items-center gap-2">
          <span className="h-3.5 w-3.5 rounded-full border-2 border-blue-600 border-t-transparent animate-spin" />
          {tr("正在加载新报告…", "Loading report…")}
        </div>
      )}

      {/* Top Action & Depth Bar */}
      <div className="studio-card rounded-2xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 sticky top-[60px] z-20">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-xl bg-slate-100 p-1">
          {[
            { id: "all" as const, icon: BarChart3, label: tr("总览", "Overview") },
            { id: "l1" as const, icon: Award, label: tr("L1 结论", "L1 Summary") },
            { id: "l2" as const, icon: Box, label: tr("L2 图表 & 3D", "L2 Charts & 3D") },
            { id: "l3" as const, icon: Microscope, label: tr(`L3 用例 (${digest.totalCases})`, `L3 Cases (${digest.totalCases})`) },
          ].map((tab) => {
            const Icon = tab.icon;
            const on = activeLayer === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveLayer(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                  on ? "bg-white text-blue-700 shadow-xs" : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPosterOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-blue-700 transition cursor-pointer"
          >
            <Share2 className="h-3.5 w-3.5" />
            {tr("分享海报", "Share Poster")}
          </button>
          <button
            type="button"
            onClick={handleCopyText}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            {copiedText ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
            {copiedText ? tr("已复制", "Copied") : tr("复制文字", "Copy Summary")}
          </button>
          <a
            href={`${baseApi}/customer.html`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {tr("离线 HTML", "HTML")}
          </a>
          <a
            href={`${baseApi}/summary.md`}
            download={`${reportName}-summary.md`}
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" />
            MD
          </a>
          {targets.length > 0 && (
            <button
              type="button"
              onClick={() => onSaveBaseline(reportName, targets)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              <BookmarkCheck className="h-3.5 w-3.5" />
              {tr("存为基线", "Save Baseline")}
            </button>
          )}
        </div>
      </div>

      {/* ===================== L1: CRISP EXECUTIVE SCORECARD ===================== */}
      {(activeLayer === "all" || activeLayer === "l1") && (
        <section className="space-y-5">
          <div className="studio-card rounded-2xl p-6 grid grid-cols-1 xl:grid-cols-12 gap-6 items-center">
            <div className="xl:col-span-5 flex items-center gap-5">
              <div
                className={`h-24 w-24 shrink-0 rounded-2xl flex flex-col items-center justify-center text-white grade-crest-${digest.grade}`}
              >
                <span className="text-5xl font-black leading-none">{digest.grade}</span>
                <span className="mt-1 text-xs font-mono font-bold opacity-95">{digest.score} / 100</span>
              </div>
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                  <span className="font-bold text-blue-600">{targets.join(" / ") || reportName}</span>
                  {report.started && <span className="font-mono">{formatLocaleDateTime(lang, report.started)}</span>}
                  {report.cancelled && (
                    <span className="rounded bg-rose-50 px-1.5 py-0.5 text-rose-700 font-semibold">
                      {tr("已取消", "Cancelled")}
                    </span>
                  )}
                </div>
                <h1 className="text-2xl font-extrabold text-slate-900 tracking-tight">{digest.headline}</h1>
              </div>
            </div>

            <div className="xl:col-span-7 grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5">
                <div className="text-xs text-slate-500">{tr("核心通过率", "Core Pass Rate")}</div>
                <div className="mt-1 text-2xl font-extrabold text-blue-600 tabular-nums">
                  {(digest.corePassRate * 100).toFixed(1)}%
                </div>
                <div className="text-[11px] text-slate-500">
                  {tr(
                    `实测 ${digest.totalExecuted}${digest.totalCases > digest.totalExecuted ? ` / ${digest.totalCases} 用例` : " 用例"}`,
                    `${digest.totalExecuted}${digest.totalCases > digest.totalExecuted ? ` / ${digest.totalCases}` : ""} cases`
                  )}
                </div>
              </div>

              <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5">
                <div className="text-xs text-slate-500">{tr("最慢接口 P50", "Slowest P50")}</div>
                <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {formatDuration(digest.maxP50)}
                </div>
                <div className={`text-[11px] font-medium ${SPEED_TONE_CLASS[digest.speedTone]}`}>
                  {digest.speedLabel}
                </div>
              </div>

              {totalIssues > 0 ? (
                <button
                  type="button"
                  onClick={() =>
                    jumpToCases({
                      verdict: digest.totalAccessFails > 0 && digest.totalDiffs === 0 ? "access" : "difference",
                    })
                  }
                  className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 text-left hover:border-amber-400 transition cursor-pointer"
                >
                  <div className="text-xs text-slate-500">
                    {digest.totalAccessFails > 0
                      ? tr("差异 / 接入失败", "Diffs / Access Fails")
                      : tr("已证实差异", "Confirmed Diffs")}
                  </div>
                  <div
                    className={`mt-1 text-2xl font-extrabold tabular-nums ${
                      digest.totalAccessFails > 0 ? "text-rose-600" : "text-amber-600"
                    }`}
                  >
                    {digest.totalAccessFails > 0
                      ? `${digest.totalDiffs} / ${digest.totalAccessFails}`
                      : digest.totalDiffs}
                  </div>
                  <div className="text-[11px] text-blue-600">{tr("查看明细 →", "Inspect →")}</div>
                </button>
              ) : (
                <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5">
                  <div className="text-xs text-slate-500">{tr("差异 / 接入失败", "Diffs / Fails")}</div>
                  <div className="mt-1 text-2xl font-extrabold tabular-nums text-emerald-600">0</div>
                  <div className="text-[11px] text-emerald-700 font-medium">{tr("零异常", "Clean")}</div>
                </div>
              )}

              <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5">
                <div className="text-xs text-slate-500">{tr("Token / 费用", "Tokens / Cost")}</div>
                <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {customerReport.cost?.priced_routes
                    ? formatUsd(customerReport.cost.usd.total_usd)
                    : formatTokens((ledger?.input_tokens ?? 0) + (ledger?.output_tokens ?? 0))}
                  {!customerReport.cost?.priced_routes && (
                    <span className="ml-1 text-xs font-medium text-slate-400">tokens</span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500 truncate">
                  {ledger
                    ? tr(`${ledger.http_requests} 次请求`, `${ledger.http_requests} reqs`)
                    : tr("累计", "Total")}
                  {!customerReport.cost?.priced_routes ? tr(" · 未填单价", " · Unpriced") : ""}
                </div>
              </div>
            </div>
          </div>

          {/* 6 Scenario Cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 2xl:grid-cols-6 gap-3.5">
            {digest.scenarios.map((sc) => {
              const Icon = SCENARIO_ICONS[sc.id] ?? BarChart3;
              const st = SCENARIO_STYLE[sc.status];
              const clickable = sc.allProbes.length > 0;
              return (
                <button
                  key={sc.id}
                  type="button"
                  disabled={!clickable}
                  onClick={() =>
                    clickable
                      ? jumpToCases({
                          probes: sc.failedProbes.length ? sc.failedProbes : sc.allProbes,
                          probeLabel: sc.title,
                        })
                      : undefined
                  }
                  className={`studio-card rounded-2xl p-4 text-left flex flex-col justify-between gap-3 ${
                    clickable ? "studio-card-hover cursor-pointer" : "cursor-default opacity-90"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="flex items-center gap-1.5 font-bold text-sm text-slate-900 min-w-0">
                      <Icon className="h-4 w-4 text-blue-600 shrink-0" />
                      <span className="truncate">{sc.title}</span>
                    </span>
                    <span
                      className={`shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-bold ${st.badge}`}
                    >
                      {sc.statusLabel}
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-mono text-slate-500">
                      <span>{sc.total ? `${sc.passed}/${sc.total}` : "—"}</span>
                      <span className="inline-flex items-center text-slate-800 font-bold">
                        {sc.score != null ? `${sc.score}%` : tr("未测", "N/A")}
                        {clickable && <ChevronRight className="h-3.5 w-3.5 text-slate-400" />}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                      <div className={`h-full rounded-full ${st.bar}`} style={{ width: `${sc.score ?? 0}%` }} />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Highlights & Risk Check */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="studio-card rounded-2xl px-5 py-4 flex flex-wrap items-center gap-2">
              <span className="text-xs font-bold text-emerald-700 inline-flex items-center gap-1 mr-1">
                <CheckCircle2 className="h-4 w-4" /> {tr("通过亮点", "Highlights")}
              </span>
              {digest.highlights.length > 0 ? (
                digest.highlights.map((h, i) => (
                  <span
                    key={i}
                    className="rounded-lg bg-emerald-50 border border-emerald-200/80 px-2.5 py-1 text-xs font-medium text-emerald-800"
                  >
                    {h}
                  </span>
                ))
              ) : (
                <span className="rounded-lg bg-slate-100 border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-500">
                  {tr("暂无高分亮点", "No highlights yet")}
                </span>
              )}
            </div>

            <div className="studio-card rounded-2xl px-5 py-4 flex flex-wrap items-center gap-2">
              {digest.pitfalls.length > 0 ? (
                <>
                  <span className="text-xs font-bold text-amber-700 inline-flex items-center gap-1 mr-1">
                    <AlertTriangle className="h-4 w-4" /> {tr("需关注项", "Attention Needed")}
                  </span>
                  {digest.pitfalls.map((p, i) => (
                    <span
                      key={i}
                      className="rounded-lg bg-amber-50 border border-amber-200/80 px-2.5 py-1 text-xs font-medium text-amber-900"
                    >
                      {p}
                    </span>
                  ))}
                </>
              ) : (
                <>
                  <span className="text-xs font-bold text-emerald-700 inline-flex items-center gap-1 mr-1">
                    <CheckCircle2 className="h-4 w-4" /> {tr("风险排查", "Risk Check")}
                  </span>
                  <span className="rounded-lg bg-emerald-50 border border-emerald-200/80 px-2.5 py-1 text-xs font-medium text-emerald-800">
                    {tr("未检出异常项", "No anomalies detected")}
                  </span>
                </>
              )}
            </div>
          </div>
        </section>
      )}

      {/* ===================== L2: DATA-DRIVEN 3D + ECHARTS SUITE ===================== */}
      {(activeLayer === "all" || activeLayer === "l2") && (
        <section className="space-y-5">
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
            <div className="xl:col-span-7 2xl:col-span-8 studio-card rounded-2xl p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Box className="h-4 w-4 text-blue-600 shrink-0" />
                  {tr("3D 协议能力得分柱阵（协议 × 六大能力维度）", "3D Protocol Capability Matrix (Protocol × 6 Dimensions)")}
                </h2>
                <span className="text-xs text-slate-500 shrink-0">
                  {tr("高度 = 实测得分 (0–100%)", "Height = Score (0–100%)")}
                </span>
              </div>
              <DataMatrix3D
                columns={radarAxes}
                rows={matrix3DRows}
                height={340}
                unit="%"
                onCellClick={(rowKey, colIndex) => {
                  const [tgt, proto] = rowKey.split("::") as [string, Protocol];
                  const dim = DIMENSIONS[colIndex];
                  if (!proto || !dim) return;
                  const probes = getDimensionProbeIds(customerReport.casebook, dim.id, tgt, proto);
                  jumpToCases({
                    target: tgt,
                    protocol: proto,
                    probes: probes.length ? probes : undefined,
                    probeLabel: probes.length
                      ? `${PROTO_META[proto]?.short ?? proto} · ${getDimensionTitle(lang, dim.id)}`
                      : undefined,
                  });
                }}
              />
            </div>

            <div className="xl:col-span-5 2xl:col-span-4 studio-card rounded-2xl p-5 flex flex-col justify-between">
              <div className="flex items-center justify-between mb-1">
                <h3 className="text-sm font-bold text-slate-900">{tr("六维雷达对比", "6-Axis Capability Radar")}</h3>
                <span className="text-xs text-slate-500">{tr("满分 100", "Max 100")}</span>
              </div>
              <EChartBox option={radarOption} height={340} />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-5">
            <div className="studio-card rounded-2xl p-5">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-bold text-slate-900">
                  {tr("响应耗时分布 (TTFB / P50 / P95)", "Latency Distribution (TTFB / P50 / P95)")}
                </h3>
                <span className="text-xs text-slate-500">ms</span>
              </div>
              <EChartBox option={latencyOption} height={270} />
            </div>

            <div className="studio-card rounded-2xl p-5">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-bold text-slate-900">
                  {tr(`用例判定占比 (${digest.totalCases})`, `Verdict Breakdown (${digest.totalCases})`)}
                </h3>
                <span className="text-xs text-blue-600">{tr("点击扇区筛选", "Click slice to filter")}</span>
              </div>
              <EChartBox
                option={outcomeDonutOption}
                height={270}
                onChartClick={(p) => {
                  const verdict = (p as { data?: { verdict?: string } })?.data?.verdict;
                  if (verdict) jumpToCases({ verdict });
                }}
              />
            </div>

            <div className="studio-card rounded-2xl p-5 lg:col-span-2 2xl:col-span-1">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-bold text-slate-900">{tr("HTTP 状态码分布", "HTTP Status Breakdown")}</h3>
                <span className="text-xs text-slate-500">{tr("按路由统计", "By route")}</span>
              </div>
              <EChartBox option={httpBarOption} height={270} />
            </div>
          </div>

          {/* Core Capability Matrix */}
          <div className="studio-card rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">{tr("核心能力实测矩阵", "Core Capability Matrix")}</h3>
              <span className="text-xs text-slate-500">{tr("点击单元格查看原始抓包", "Click any cell to inspect trace")}</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 text-xs text-slate-500">
                    <th className="py-2.5 pr-4 font-semibold">{tr("能力项", "Capability")}</th>
                    {matrixCols.map((r) => (
                      <th key={`${r.target}-${r.protocol}`} className="py-2.5 px-3 font-semibold whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5 text-slate-700">
                          <span
                            className="h-2 w-2 rounded-full shrink-0"
                            style={{ backgroundColor: PROTO_META[r.protocol]?.hex }}
                          />
                          {r.target} · {PROTO_META[r.protocol]?.short}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {COMPARISON_CASES_I18N.filter(([probeId]) =>
                    matrixCols.some((r) => {
                      const st = r.cases?.[probeId]?.state;
                      return st && st !== "outside" && st !== "untested";
                    })
                  ).map(([probeId, zhLabel, enLabel]) => (
                    <tr key={probeId} className="hover:bg-slate-50 transition">
                      <td className="py-2.5 pr-4">
                        <span className="font-semibold text-slate-900">{lang === "en" ? enLabel : zhLabel}</span>
                        <span className="ml-2 text-xs font-mono text-slate-400">{probeId}</span>
                      </td>
                      {matrixCols.map((r) => {
                        const c = customerReport.casebook.find(
                          (x) => x.id === probeId && x.target === r.target && x.protocol === r.protocol
                        );
                        if (!c)
                          return (
                            <td key={`${r.target}-${r.protocol}`} className="py-2.5 px-3 text-xs text-slate-400">
                              —
                            </td>
                          );
                        const vs = VERDICT_STYLES[c.verdict] ?? VERDICT_STYLES.optional;
                        const cellLabel = lang === "en" ? getVerdictLabel("en", c.verdict) : c.label || getVerdictLabel("zh", c.verdict);
                        return (
                          <td key={`${r.target}-${r.protocol}`} className="py-2.5 px-3 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() =>
                                onOpenDrawer({ reportName, probeId: c.id, target: c.target, protocol: c.protocol })
                              }
                              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-semibold hover:brightness-95 transition cursor-pointer ${vs.pillClass}`}
                            >
                              {c.verdict === "pass" || c.verdict === "expected"
                                ? "✓"
                                : c.verdict === "difference" || c.verdict === "access"
                                  ? "✕"
                                  : "·"}{" "}
                              {cellLabel}
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}

      {/* ===================== L3: EXPERT DRILLDOWN & RAW CASES ===================== */}
      {(activeLayer === "all" || activeLayer === "l3") && (
        <section id="section-l3-cases" className="space-y-5">
          {activeLayer === "l3" && (
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setActiveLayer("all")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {tr("返回总览", "Back to Overview")}
              </button>
            </div>
          )}

          {customerReport.clusters && customerReport.clusters.length > 0 && (
            <div className="studio-card rounded-2xl p-5 space-y-3">
              <h3 className="text-sm font-bold text-slate-900">
                {tr(`差异聚簇 (${customerReport.clusters.length})`, `Difference Clusters (${customerReport.clusters.length})`)}
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-3">
                {customerReport.clusters.map((cl, idx) => (
                  <div
                    key={idx}
                    className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 flex items-start justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold shrink-0 ${
                            cl.severity === "S1"
                              ? "bg-rose-100 text-rose-700"
                              : cl.severity === "S2"
                                ? "bg-amber-100 text-amber-800"
                                : "bg-blue-100 text-blue-700"
                          }`}
                        >
                          {cl.severity}
                        </span>
                        <span className="font-bold text-sm text-slate-900 truncate">{cl.feature}</span>
                      </div>
                      <div className="text-xs text-amber-700 font-medium">
                        {getFindingLabel(lang, cl.label, FINDING_LABELS)}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {cl.target} · {PROTO_META[cl.protocol]?.short} · {cl.count} {tr("次", "hits")}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        jumpToCases({
                          probes: cl.probes,
                          probeLabel: cl.feature,
                          protocol: cl.protocol,
                          target: cl.target,
                        })
                      }
                      className="shrink-0 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-100 cursor-pointer"
                    >
                      {cl.probes.length} {tr("探针", "probes")}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Case Explorer */}
          <div className="studio-card rounded-2xl p-5 space-y-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="search"
                  value={caseSearch}
                  onChange={(e) => {
                    setCaseSearch(e.target.value);
                    setPage(0);
                  }}
                  placeholder={tr("搜索探针 ID / 标题 / 目标", "Search probe ID / title / target")}
                  className="w-full rounded-xl border border-slate-300 bg-white pl-9 pr-3 py-2 text-xs text-slate-900"
                />
              </div>
              {caseTargets.length > 1 && (
                <select
                  value={targetFilter}
                  onChange={(e) => {
                    setTargetFilter(e.target.value);
                    setPage(0);
                  }}
                  className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                >
                  <option value="all">{tr("全部目标", "All Targets")}</option>
                  {caseTargets.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              )}
              <select
                value={verdictFilter}
                onChange={(e) => {
                  setVerdictFilter(e.target.value);
                  setPage(0);
                }}
                className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
              >
                <option value="all">{tr("全部状态", "All Verdicts")}</option>
                {Object.keys(VERDICT_STYLES).map((k) => (
                  <option key={k} value={k}>
                    {getVerdictLabel(lang, k, true)}
                  </option>
                ))}
              </select>
              <select
                value={protoFilter}
                onChange={(e) => {
                  setProtoFilter(e.target.value);
                  setPage(0);
                }}
                className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
              >
                <option value="all">{tr("全部协议", "All Protocols")}</option>
                {(Object.keys(PROTO_META) as Protocol[]).map((p) => (
                  <option key={p} value={p}>
                    {PROTO_META[p].short}
                  </option>
                ))}
              </select>
              <label className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={hideOk}
                  onChange={(e) => {
                    setHideOk(e.target.checked);
                    setPage(0);
                  }}
                  className="accent-blue-600"
                />
                {tr("仅异常", "Issues Only")}
              </label>
              {probeSetFilter && (
                <button
                  type="button"
                  onClick={() => setProbeSetFilter(null)}
                  className="rounded-xl bg-blue-50 border border-blue-200 px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-100 cursor-pointer"
                >
                  {probeSetFilter.label
                    ? `${probeSetFilter.label} (${probeSetFilter.ids.length})`
                    : tr(`限定 ${probeSetFilter.ids.length} 项`, `${probeSetFilter.ids.length} probes`)}{" "}
                  ✕
                </button>
              )}
              {hasActiveCaseFilters && (
                <button
                  type="button"
                  onClick={resetCaseFilters}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  {tr("重置筛选", "Reset")}
                </button>
              )}
              <span className="text-xs font-mono text-slate-500 ml-auto">
                {filteredCases.length} / {customerReport.casebook.length}
              </span>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="px-4 py-2.5 font-semibold">{tr("探针", "Probe")}</th>
                    <th className="px-4 py-2.5 font-semibold whitespace-nowrap">{tr("目标 · 协议", "Target · Protocol")}</th>
                    <th className="px-4 py-2.5 font-semibold whitespace-nowrap">{tr("判定", "Verdict")}</th>
                    <th className="px-4 py-2.5 font-semibold whitespace-nowrap">HTTP</th>
                    <th className="px-4 py-2.5 font-semibold text-right whitespace-nowrap">{tr("耗时", "Latency")}</th>
                    <th className="px-4 py-2.5 font-semibold text-right whitespace-nowrap">{tr("抓包", "Trace")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {pageCases.map((c, idx) => {
                    const vs = VERDICT_STYLES[c.verdict] ?? VERDICT_STYLES.optional;
                    const rowLabel = lang === "en" ? getVerdictLabel("en", c.verdict) : c.label || getVerdictLabel("zh", c.verdict);
                    return (
                      <tr
                        key={`${c.id}-${c.target}-${c.protocol}-${idx}`}
                        onClick={() =>
                          onOpenDrawer({ reportName, probeId: c.id, target: c.target, protocol: c.protocol })
                        }
                        className="hover:bg-blue-50/40 transition cursor-pointer"
                      >
                        <td className="px-4 py-2.5 max-w-[420px] xl:max-w-[560px]">
                          <div className="truncate" title={`${c.id} ${c.title}`}>
                            <span className="font-mono font-bold text-blue-700">{c.id}</span>
                            <span className="ml-2 text-slate-700">{c.title}</span>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap text-slate-700">
                          <span className="font-semibold">{c.target}</span> · {PROTO_META[c.protocol]?.short}
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <span className={`inline-flex rounded-full border px-2 py-0.5 font-semibold ${vs.pillClass}`}>
                            {rowLabel}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap font-mono text-slate-600">
                          {c.skipped ? tr("跳过", "Skip") : c.statuses?.join("→") || "—"}
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap text-right font-mono tabular-nums text-slate-600">
                          {formatDuration(
                            c.latency_ms ??
                              (c.times?.length ? Math.round(c.times.reduce((a, b) => a + b, 0)) : undefined)
                          )}
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap text-right font-semibold text-blue-600">
                          {tr("查看 →", "Inspect →")}
                        </td>
                      </tr>
                    );
                  })}
                  {pageCases.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-10 text-center text-slate-400 space-y-2">
                        <div>{tr("无匹配用例", "No matching cases")}</div>
                        {hasActiveCaseFilters && (
                          <button
                            type="button"
                            onClick={resetCaseFilters}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-blue-600 hover:bg-blue-50 cursor-pointer"
                          >
                            <RotateCcw className="h-3 w-3" />
                            {tr("重置全部筛选", "Reset all filters")}
                          </button>
                        )}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-between text-xs">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                >
                  {tr("上一页", "Prev")}
                </button>
                <span className="font-mono text-slate-500">
                  {safePage + 1} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage + 1 >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-slate-700 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                >
                  {tr("下一页", "Next")}
                </button>
              </div>
            )}
          </div>

          {/* Collapsible Technical Appendix */}
          <div className="studio-card rounded-2xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowExpertAppendix((v) => !v)}
              className="w-full px-5 py-3.5 flex items-center justify-between text-sm font-bold text-slate-900 hover:bg-slate-50 cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <FileCode2 className="h-4 w-4 text-blue-600" />
                {tr("技术附录（协议规则 · 来源归属 · 实测边界）", "Technical Appendix (Wire Rules · Attribution · Boundaries)")}
              </span>
              <span className="text-xs text-blue-600">
                {showExpertAppendix ? tr("收起", "Collapse") : tr("展开", "Expand")}
              </span>
            </button>
            {showExpertAppendix && (
              <div className="px-5 pb-5 space-y-5 border-t border-slate-200 pt-4 text-xs">
                {(report.insights?.attribution || report.insights?.gateway) && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {[
                      [tr("上游来源", "Upstream Attribution"), report.insights?.attribution],
                      [tr("中间层来源", "Gateway Attribution"), report.insights?.gateway],
                    ].map(([title, map]) =>
                      map && Object.keys(map).length > 0 ? (
                        <div key={title as string} className="rounded-xl bg-slate-50 border border-slate-200 p-3.5 space-y-2">
                          <div className="font-bold text-slate-700 flex items-center gap-1.5">
                            <Fingerprint className="h-3.5 w-3.5 text-blue-600" />
                            {title as string}
                          </div>
                          {Object.entries(map).map(([tName, info]) => (
                            <div key={tName} className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-slate-900">{tName}</span>
                              <span className="rounded-full bg-blue-50 border border-blue-200 px-2.5 py-0.5 text-blue-700 font-semibold">
                                {info.best
                                  ? `${info.best.title} (${getConfidenceLabel(lang, info.confidence)})`
                                  : info.closest
                                    ? `${tr("接近 ", "Closest: ")}${info.closest.id}`
                                    : tr("无匹配", "No match")}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : null
                    )}
                  </div>
                )}

                {report.insights?.limits && report.insights.limits.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                    {report.insights.limits.map((lim) => (
                      <div key={lim.probe_id} className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-1">
                        <div className="font-bold text-slate-900">{lim.title}</div>
                        {lim.cells.map((cell, ci) => (
                          <div key={ci} className="flex items-center justify-between text-slate-600 font-mono">
                            <span>
                              {cell.target} · {PROTO_META[cell.protocol]?.short}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenDrawer({
                                  reportName,
                                  probeId: lim.probe_id,
                                  target: cell.target,
                                  protocol: cell.protocol,
                                })
                              }
                              className="text-blue-600 hover:underline cursor-pointer"
                            >
                              {cell.display}
                            </button>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                  {activeRoutes.map((r) => {
                    const matched = r.structures.filter((s) => s.status === "matched").length;
                    const diff = r.structures.filter((s) => s.status === "different").length;
                    return (
                      <div key={`${r.target}-${r.protocol}`} className="rounded-xl bg-slate-50 border border-slate-200 p-3 space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-slate-900">{r.name}</span>
                          <span className="font-mono text-emerald-700">
                            {matched}/{r.structures.length}
                            {diff ? tr(` · 差 ${diff}`, ` · ${diff} diff`) : ""}
                          </span>
                        </div>
                        <div className="text-slate-500 font-mono truncate">{r.endpoint}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      <SharePosterModal
        open={posterOpen}
        reportName={reportName}
        targets={targets}
        started={report.started}
        digest={digest}
        onClose={() => setPosterOpen(false)}
        notify={notify}
      />
    </div>
  );
};
