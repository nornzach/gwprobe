import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import type { EChartsOption } from "echarts";
import {
  Search,
  RefreshCw,
  Swords,
  BookmarkCheck,
  Terminal,
  Clock,
  Layers,
  X,
  ArrowUpRight,
  Check,
} from "lucide-react";
import type {
  BaselineItem,
  ConfigPayload,
  HistoryReportItem,
  ReportOverviewPayload,
} from "../types/api";
import { apiFetch, formatDuration } from "../lib/api";
import { formatLocaleDateTime, getEvalScenarioTitle, useI18n } from "../lib/i18n";
import { useDialogBehavior } from "../lib/useDialogBehavior";
import { buildExecutiveDigest, getRadarAxes, type ExecutiveDigest } from "../lib/scoring";
import { EChartBox } from "../components/EChartBox";

interface HistoryArenaViewProps {
  config: ConfigPayload;
  reports: HistoryReportItem[];
  baselines: BaselineItem[];
  loading: boolean;
  onRefresh: () => void;
  onOpenReport: (name: string) => void;
  onSaveBaseline: (reportName: string, targets: string[]) => void;
  onGoRun: () => void;
  notify: (msg: string, isError?: boolean) => void;
}

interface ArenaItem {
  name: string;
  targets: string[];
  digest: ExecutiveDigest;
}

const ARENA_COLORS = ["#2563eb", "#7c3aed", "#059669", "#d97706"];

export const HistoryArenaView: React.FC<HistoryArenaViewProps> = ({
  config,
  reports,
  baselines,
  loading,
  onRefresh,
  onOpenReport,
  onSaveBaseline,
  onGoRun,
  notify,
}) => {
  const { lang, tr } = useI18n();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"new" | "old" | "runs">("new");
  const [comparePicked, setComparePicked] = useState<string[]>([]);
  const [arenaOpen, setArenaOpen] = useState(false);
  const [arenaLoading, setArenaLoading] = useState(false);
  const [arenaItems, setArenaItems] = useState<ArenaItem[]>([]);

  useDialogBehavior(arenaOpen, () => setArenaOpen(false));

  useEffect(() => {
    const validNames = new Set(reports.map((r) => r.name));
    setComparePicked((prev) => {
      const next = prev.filter((n) => validNames.has(n));
      return next.length === prev.length ? prev : next;
    });
  }, [reports]);

  const probeReports = useMemo(() => {
    const q = query.trim().toLowerCase();
    return reports
      .filter((r) => !r.agent_eval)
      .filter((r) => !q || `${r.name} ${(r.targets ?? []).join(" ")} ${r.baseline ?? ""}`.toLowerCase().includes(q))
      .sort((a, b) =>
        sort === "runs"
          ? (b.runs ?? 0) - (a.runs ?? 0)
          : sort === "old"
            ? new Date(a.started).getTime() - new Date(b.started).getTime()
            : new Date(b.started).getTime() - new Date(a.started).getTime()
      );
  }, [reports, query, sort]);

  const cliReports = useMemo(() => {
    const q = query.trim().toLowerCase();
    return reports
      .filter((r) => !!r.agent_eval)
      .filter(
        (r) =>
          !q ||
          `${r.name} ${r.agent_eval?.agent ?? ""} ${r.agent_eval?.target ?? ""} ${r.agent_eval?.scenario ?? ""}`
            .toLowerCase()
            .includes(q)
      )
      .sort((a, b) =>
        sort === "old"
          ? new Date(a.started).getTime() - new Date(b.started).getTime()
          : new Date(b.started).getTime() - new Date(a.started).getTime()
      );
  }, [reports, query, sort]);

  const toggleCompare = (name: string) => {
    setComparePicked((prev) => {
      if (prev.includes(name)) return prev.filter((x) => x !== name);
      if (prev.length >= 4) {
        notify(tr("最多同时对比 4 份报告", "Select up to 4 reports to compare"), true);
        return prev;
      }
      return [...prev, name];
    });
  };

  const arenaSeqRef = useRef(0);
  const launchArena = async () => {
    if (comparePicked.length < 2) return notify(tr("请至少勾选 2 份报告", "Select at least 2 reports"), true);
    const seq = ++arenaSeqRef.current;
    setArenaLoading(true);
    setArenaOpen(true);
    try {
      const results = await Promise.all(
        comparePicked.map(async (name) => {
          const ov = await apiFetch<ReportOverviewPayload>(`/api/reports/${encodeURIComponent(name)}/overview`);
          if (!ov.insights?.customer_report) return null;
          return { name, targets: ov.targets ?? [name], digest: buildExecutiveDigest(ov.insights.customer_report, lang) };
        })
      );
      if (seq !== arenaSeqRef.current) return;
      const valid = results.filter((x): x is ArenaItem => x !== null);
      if (valid.length < 2) {
        setArenaOpen(false);
        notify(
          tr("所选报告中缺少可对比的汇总数据，请重新勾选", "Selected reports lack comparable summary data"),
          true
        );
        return;
      }
      setArenaItems(valid);
    } catch (e) {
      if (seq !== arenaSeqRef.current) return;
      notify(e instanceof Error ? e.message : String(e), true);
      setArenaOpen(false);
    } finally {
      if (seq === arenaSeqRef.current) setArenaLoading(false);
    }
  };

  const radarAxes = useMemo(() => getRadarAxes(lang), [lang]);

  const arenaRadarOption = useMemo<EChartsOption>(() => {
    return {
      backgroundColor: "transparent",
      tooltip: {
        trigger: "item",
        backgroundColor: "#ffffff",
        borderColor: "#cbd5e1",
        textStyle: { color: "#0f172a", fontSize: 12 },
      },
      legend: {
        type: "scroll",
        bottom: 0,
        textStyle: { color: "#475569", fontSize: 12 },
        itemWidth: 10,
        itemHeight: 10,
      },
      radar: {
        center: ["50%", "42%"],
        radius: "58%",
        indicator: radarAxes.map((name) => ({ name, max: 100 })),
        axisName: { color: "#334155", fontSize: 12, fontWeight: 600 },
        splitLine: { lineStyle: { color: "#e2e8f0" } },
        splitArea: { areaStyle: { color: ["#f8fafc", "#ffffff"] } },
        axisLine: { lineStyle: { color: "#e2e8f0" } },
      },
      series: [
        {
          type: "radar",
          data: arenaItems.map((item, idx) => {
            const avgAxes = radarAxes.map((_, ai) => {
              const tested = item.digest.routeScores
                .map((r) => r.radarAxes[ai])
                .filter((v): v is number => v != null);
              return tested.length ? Math.round(tested.reduce((s, v) => s + v, 0) / tested.length) : 0;
            });
            const c = ARENA_COLORS[idx % ARENA_COLORS.length]!;
            const tail = item.name.length > 16 ? item.name.slice(-16) : item.name;
            return {
              name: `#${idx + 1} ${item.targets.join("/")} · ${tail} (${item.digest.grade}·${item.digest.score})`,
              value: avgAxes,
              lineStyle: { color: c, width: 2.2 },
              itemStyle: { color: c },
              areaStyle: { color: c, opacity: 0.14 },
            };
          }),
        },
      ],
    };
  }, [arenaItems, radarAxes]);

  const hasSearch = !!query.trim();

  return (
    <div className="space-y-5">
      <div className="studio-card rounded-2xl p-4 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr("搜索目标 / 报告名 / 基线", "Search target / report / baseline")}
            className="w-full rounded-xl border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm text-slate-900"
          />
        </div>
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value as typeof sort)}
          className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
        >
          <option value="new">{tr("最新优先", "Newest First")}</option>
          <option value="old">{tr("最早优先", "Oldest First")}</option>
          <option value="runs">{tr("运行数最多", "Most Cases")}</option>
        </select>

        {comparePicked.length > 0 ? (
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              disabled={comparePicked.length < 2}
              onClick={launchArena}
              className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
            >
              <Swords className="h-4 w-4" />
              {tr(`对比 (${comparePicked.length}/4)`, `Compare (${comparePicked.length}/4)`)}
            </button>
            <button
              type="button"
              onClick={() => setComparePicked([])}
              className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
            >
              {tr("清空", "Clear")}
            </button>
          </div>
        ) : (
          probeReports.length >= 2 && (
            <span className="hidden xl:inline-flex items-center gap-1 text-xs text-slate-500">
              <Swords className="h-3.5 w-3.5 text-slate-400" />
              {tr("勾选 2–4 张卡片可对比", "Check 2–4 cards to compare")}
            </span>
          )
        )}

        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          {tr("刷新", "Refresh")}
        </button>
      </div>

      {probeReports.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
          {probeReports.map((r) => {
            const picked = comparePicked.includes(r.name);
            return (
              <div
                key={r.name}
                onClick={() => onOpenReport(r.name)}
                className={`studio-card studio-card-hover rounded-2xl p-5 flex flex-col justify-between gap-4 cursor-pointer ${
                  picked ? "ring-2 ring-blue-500" : ""
                }`}
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex flex-wrap gap-1.5 min-w-0">
                      {(r.targets ?? []).map((t) => (
                        <span key={t} className="rounded-lg bg-blue-50 border border-blue-200 px-2.5 py-0.5 text-xs font-bold text-blue-700">
                          {t}
                        </span>
                      ))}
                      {r.cancelled && (
                        <span className="rounded-lg bg-rose-50 px-2 py-0.5 text-[11px] font-semibold text-rose-700">
                          {tr("已取消", "Cancelled")}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      title={picked ? tr("取消对比勾选", "Remove from comparison") : tr("勾选加入多网关对比", "Select to compare")}
                      aria-label={picked ? tr("取消对比勾选", "Remove from comparison") : tr("勾选加入多网关对比", "Select to compare")}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleCompare(r.name);
                      }}
                      className={`h-6 w-6 rounded-lg border flex items-center justify-center shrink-0 transition cursor-pointer ${
                        picked
                          ? "bg-blue-600 border-blue-600 text-white"
                          : "border-slate-300 bg-white text-transparent hover:border-blue-400"
                      }`}
                    >
                      <Check className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="text-xs font-mono text-slate-500 truncate" title={r.name}>
                    {r.name}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                    <span className="inline-flex items-center gap-1 whitespace-nowrap">
                      <Clock className="h-3.5 w-3.5 shrink-0" />
                      {formatLocaleDateTime(lang, r.started)}
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono whitespace-nowrap">
                      <Layers className="h-3.5 w-3.5 shrink-0" />
                      {r.runs ?? 0}
                    </span>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-2.5 border-t border-slate-100">
                  {r.targets?.length ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSaveBaseline(r.name, r.targets!);
                      }}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-blue-600 cursor-pointer"
                    >
                      <BookmarkCheck className="h-3.5 w-3.5" /> {tr("存为基线", "Save Baseline")}
                    </button>
                  ) : (
                    <span />
                  )}
                  <span className="inline-flex items-center gap-1 text-xs font-bold text-blue-600">
                    {tr("打开", "Open")} <ArrowUpRight className="h-3.5 w-3.5" />
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="studio-card rounded-2xl p-12 text-center space-y-3">
          <p className="text-sm text-slate-500">
            {loading
              ? tr("读取中…", "Loading…")
              : hasSearch
                ? tr(`未找到包含「${query.trim()}」的报告`, `No reports matching "${query.trim()}"`)
                : tr("暂无历史报告", "No reports yet")}
          </p>
          {!loading &&
            (hasSearch ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="rounded-xl border border-slate-200 bg-white px-5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                {tr("清除搜索", "Clear Search")}
              </button>
            ) : (
              <button
                type="button"
                onClick={onGoRun}
                className="rounded-xl bg-blue-600 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-700 cursor-pointer"
              >
                {tr("去运行", "Run Check")}
              </button>
            ))}
        </div>
      )}

      {cliReports.length > 0 && (
        <div className="studio-card rounded-2xl p-5 space-y-3">
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <Terminal className="h-4 w-4 text-blue-600" /> {tr("真实 CLI 测试记录", "Real CLI Eval History")}
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {cliReports.map((r) => {
              const ae = r.agent_eval!;
              const ok = ae.status === "passed";
              const scenarioTitle = getEvalScenarioTitle(lang, ae.scenario, config.agent_eval?.[ae.scenario]?.title);
              return (
                <button
                  key={r.name}
                  type="button"
                  onClick={() => onOpenReport(r.name)}
                  className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 text-left hover:border-blue-300 transition cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm text-slate-900 truncate">
                      {config.agent_eval_agents?.[ae.agent]?.title ?? ae.agent}
                    </span>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold ${
                        ok ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"
                      }`}
                    >
                      {ok ? tr("通过", "Pass") : tr("未通过", "Fail")}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-slate-500 truncate" title={`${ae.target} · ${scenarioTitle}`}>
                    {ae.target} · {scenarioTitle}
                  </div>
                  <div className="mt-1 text-[11px] font-mono text-slate-400">
                    {formatLocaleDateTime(lang, ae.started)}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="studio-card rounded-2xl p-5 space-y-3">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <BookmarkCheck className="h-4 w-4 text-emerald-600" />{" "}
          {tr(`基线快照 (${baselines.length})`, `Baseline Snapshots (${baselines.length})`)}
        </h2>
        {baselines.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-2 pr-4">{tr("名称", "Name")}</th>
                  <th className="py-2 px-3">{tr("目标", "Target")}</th>
                  <th className="py-2 px-3">{tr("时间", "Created")}</th>
                  <th className="py-2 px-3 text-right">{tr("用例", "Cases")}</th>
                  <th className="py-2 pl-3">{tr("来源", "Source Report")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {baselines.map((b) => (
                  <tr key={b.name}>
                    <td className="py-2.5 pr-4 font-mono font-bold text-blue-700">{b.name}</td>
                    <td className="py-2.5 px-3 font-semibold text-slate-900">{b.target}</td>
                    <td className="py-2.5 px-3 text-slate-500">
                      {b.created ? formatLocaleDateTime(lang, b.created) : "—"}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono">{b.runs}</td>
                    <td className="py-2.5 pl-3 text-slate-500 font-mono">{b.from_report ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-slate-500">{tr("暂无基线快照。", "No baseline snapshots yet.")}</p>
        )}
      </div>

      {/* Multi-Gateway PK Modal */}
      <AnimatePresence>
        {arenaOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4"
            onClick={() => setArenaOpen(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              onClick={(e) => e.stopPropagation()}
              className="studio-card max-w-5xl w-full max-h-[90vh] overflow-y-auto rounded-2xl p-6 space-y-5"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
                  <Swords className="h-5 w-5 text-blue-600" /> {tr("多网关对比", "Gateway Comparison")}
                </h2>
                <button
                  type="button"
                  onClick={() => setArenaOpen(false)}
                  aria-label={tr("关闭", "Close")}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              {arenaLoading ? (
                <div className="py-16 text-center text-sm text-slate-500">
                  {tr("加载对比数据…", "Loading comparison data…")}
                </div>
              ) : (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-center">
                  <div className="lg:col-span-6 rounded-xl bg-slate-50 border border-slate-200 p-4">
                    <EChartBox option={arenaRadarOption} height={330} />
                  </div>
                  <div className="lg:col-span-6 space-y-3">
                    {arenaItems.map((item, idx) => (
                      <div
                        key={item.name}
                        className="rounded-xl border border-slate-200 bg-white p-4 flex items-center justify-between gap-4"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div
                            className={`h-12 w-12 rounded-xl flex items-center justify-center text-white font-black text-xl shrink-0 grade-crest-${item.digest.grade}`}
                          >
                            {item.digest.grade}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className="h-2.5 w-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: ARENA_COLORS[idx % ARENA_COLORS.length] }}
                              />
                              <span className="font-bold text-sm text-slate-900 truncate">
                                #{idx + 1} {item.targets.join(" / ")}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono text-slate-400 truncate mt-0.5" title={item.name}>
                              {item.name}
                            </div>
                            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs font-mono text-slate-500">
                              <span>{item.digest.score} {tr("分", "pts")}</span>
                              <span>{(item.digest.corePassRate * 100).toFixed(1)}%</span>
                              <span>P50 {formatDuration(item.digest.maxP50)}</span>
                              <span>{tr("差异", "Diffs")} {item.digest.totalDiffs}</span>
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setArenaOpen(false);
                            onOpenReport(item.name);
                          }}
                          className="shrink-0 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-100 cursor-pointer"
                        >
                          {tr("详情", "Open")}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};
