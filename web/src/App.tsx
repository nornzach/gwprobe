import React, { useCallback, useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Radar,
  BarChart3,
  Swords,
  Server,
  FolderOpen,
  Activity,
  Languages,
  X,
} from "lucide-react";
import type {
  BaselineItem,
  ConfigPayload,
  HistoryReportItem,
  LiveRunEvent,
  ReportOverviewPayload,
} from "./types/api";
import { apiFetch, storeGet, storeSet } from "./lib/api";
import { getJobStatusLabel, useI18n, type Lang } from "./lib/i18n";
import { useDialogBehavior } from "./lib/useDialogBehavior";
import { LaunchpadView, type ActiveJobState } from "./views/LaunchpadView";
import { ReportDashboardView } from "./views/ReportDashboardView";
import { HistoryArenaView } from "./views/HistoryArenaView";
import { TargetsView } from "./views/TargetsView";
import { EvidenceDrawer, type DrawerRequest } from "./components/EvidenceDrawer";

type TabId = "run" | "results" | "history" | "targets";

declare global {
  interface Window {
    gwprobeDesktop?: {
      isDesktop?: boolean;
      openReportsFolder: () => void;
      setLocale?: (lang: Lang) => void;
    };
  }
}

export const App: React.FC = () => {
  const { lang, toggleLang, tr } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;

  const [tab, setTab] = useState<TabId>(() => storeGet<TabId>("tab", "run"));
  const [config, setConfig] = useState<ConfigPayload | null>(null);
  const [bootError, setBootError] = useState<string>("");

  const [reports, setReports] = useState<HistoryReportItem[]>([]);
  const [baselines, setBaselines] = useState<BaselineItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const [reportName, setReportName] = useState<string | null>(() => storeGet<string | null>("reportName", null));
  const [report, setReport] = useState<ReportOverviewPayload | null>(null);
  const [reportLoading, setReportLoading] = useState(false);

  const [activeJob, setActiveJob] = useState<ActiveJobState | null>(null);
  const sseRef = useRef<EventSource | null>(null);
  const reportSeqRef = useRef(0);

  const [drawerReq, setDrawerReq] = useState<DrawerRequest | null>(null);
  const [baselineModal, setBaselineModal] = useState<{ reportName: string; targets: string[] } | null>(null);
  const [baselineTarget, setBaselineTarget] = useState("");
  const [baselineName, setBaselineName] = useState("");
  const [savingBaseline, setSavingBaseline] = useState(false);

  const [toasts, setToasts] = useState<{ id: number; msg: string; err: boolean }[]>([]);
  const toastSeqRef = useRef(0);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const notify = useCallback((msg: string, isError = false) => {
    const id = ++toastSeqRef.current;
    setToasts((prev) => [...prev.slice(-3), { id, msg, err: isError }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, isError ? 5500 : 3200);
  }, []);

  useDialogBehavior(!!baselineModal, () => {
    if (!savingBaseline) setBaselineModal(null);
  });

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const [repRes, baseRes] = await Promise.allSettled([
        apiFetch<HistoryReportItem[]>("/api/reports"),
        apiFetch<BaselineItem[]>("/api/baselines"),
      ]);
      if (repRes.status === "fulfilled") setReports(repRes.value);
      else
        notify(
          `${trRef.current("加载历史报告失败：", "Failed to load reports: ")}${
            repRes.reason instanceof Error ? repRes.reason.message : String(repRes.reason)
          }`,
          true
        );
      if (baseRes.status === "fulfilled") setBaselines(baseRes.value);
      else
        notify(
          `${trRef.current("加载基线快照失败：", "Failed to load baselines: ")}${
            baseRes.reason instanceof Error ? baseRes.reason.message : String(baseRes.reason)
          }`,
          true
        );
    } finally {
      setHistoryLoading(false);
    }
  }, [notify]);

  const openReport = useCallback(
    async (name: string) => {
      const seq = ++reportSeqRef.current;
      setReportLoading(true);
      setTab("results");
      storeSet("tab", "results");
      setDrawerReq(null);
      try {
        const data = await apiFetch<ReportOverviewPayload>(
          `/api/reports/${encodeURIComponent(name)}/overview`
        );
        if (seq !== reportSeqRef.current) return;
        setReportName(name);
        storeSet("reportName", name);
        setReport(data);
      } catch (e) {
        if (seq !== reportSeqRef.current) return;
        notify(
          `${trRef.current("打开报告失败：", "Failed to open report: ")}${e instanceof Error ? e.message : String(e)}`,
          true
        );
      } finally {
        if (seq === reportSeqRef.current) setReportLoading(false);
      }
    },
    [notify]
  );

  const attachJob = useCallback(
    (id: string, kind: "run" | "selfcheck" | "agent_eval") => {
      sseRef.current?.close();
      setActiveJob({
        id,
        kind,
        status: "running",
        index: 0,
        total: 0,
        feed: [],
        stats: { pass: 0, expected: 0, diff: 0, access: 0, skip: 0 },
        protoStats: {},
      });
      setTab("run");
      storeSet("tab", "run");

      const es = new EventSource(`/api/jobs/${encodeURIComponent(id)}/events`);
      sseRef.current = es;
      let finished = false;
      let reconnectErrors = 0;

      es.onopen = () => {
        reconnectErrors = 0;
      };

      es.onmessage = (ev) => {
        reconnectErrors = 0;
        let msg: LiveRunEvent;
        try {
          msg = JSON.parse(ev.data) as LiveRunEvent;
        } catch {
          return;
        }
        if (msg.type === "stage") {
          setActiveJob((prev) => (prev ? { ...prev, stage: msg.message } : prev));
        } else if (msg.type === "run") {
          setActiveJob((prev) => {
            if (!prev) return prev;
            const isBaseline = msg.phase === "baseline";
            const stats = { ...prev.stats };
            const protoStats = { ...prev.protoStats };

            if (!isBaseline) {
              if (msg.skipped) stats.skip++;
              else if (msg.verdict === "pass") stats.pass++;
              else if (msg.verdict === "expected") stats.expected++;
              else if (msg.verdict === "difference") stats.diff++;
              else if (msg.verdict === "access") stats.access++;
              else stats.skip++;

              if (msg.protocol && !msg.skipped) {
                const cur = protoStats[msg.protocol] ?? { pass: 0, diff: 0, access: 0, total: 0 };
                const isPass = msg.verdict === "pass" || msg.verdict === "expected";
                const isDiff = msg.verdict === "difference";
                const isAccess = msg.verdict === "access";
                if (isPass || isDiff || isAccess) {
                  protoStats[msg.protocol] = {
                    pass: cur.pass + (isPass ? 1 : 0),
                    diff: cur.diff + (isDiff ? 1 : 0),
                    access: cur.access + (isAccess ? 1 : 0),
                    total: cur.total + 1,
                  };
                } else if (!protoStats[msg.protocol]) {
                  protoStats[msg.protocol] = cur;
                }
              }
            }

            const feed = [...prev.feed.slice(-240), msg];
            return {
              ...prev,
              index: msg.index ?? prev.index + 1,
              total: msg.total ?? prev.total,
              feed,
              stats,
              protoStats,
            };
          });
        } else if (msg.type === "done") {
          finished = true;
          es.close();
          setActiveJob((prev) =>
            prev
              ? {
                  ...prev,
                  status: msg.status ?? "done",
                  report: msg.report,
                  index: msg.final?.index ?? prev.index,
                  total: msg.final?.total ?? prev.total,
                }
              : prev
          );
          void loadHistory();
          if (msg.report) notify(trRef.current("测试完成", "Run completed"));
        } else if (msg.type === "error") {
          finished = true;
          es.close();
          setActiveJob((prev) => (prev ? { ...prev, status: "error", error: msg.message } : prev));
          notify(msg.message || trRef.current("运行出错", "Run failed"), true);
        }
      };

      es.onerror = () => {
        if (finished) {
          es.close();
          return;
        }
        reconnectErrors += 1;
        if (es.readyState === EventSource.CONNECTING && reconnectErrors < 3) {
          return;
        }
        es.close();
        setActiveJob((prev) =>
          prev && prev.status === "running"
            ? {
                ...prev,
                status: "error",
                error: trRef.current(
                  "与后端实时事件流断开连接，可点击「新建测试」重新发起或在历史记录中查看进度。",
                  "Disconnected from live event stream. Start a new run or check History for results."
                ),
              }
            : prev
        );
        notify(trRef.current("实时事件流连接中断", "Live stream disconnected"), true);
      };
    },
    [loadHistory, notify]
  );

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [cfgRes, repRes, baseRes, curRes] = await Promise.allSettled([
          apiFetch<ConfigPayload>("/api/config"),
          apiFetch<HistoryReportItem[]>("/api/reports"),
          apiFetch<BaselineItem[]>("/api/baselines"),
          apiFetch<{ id: string; kind: "run" | "selfcheck" | "agent_eval"; status: string } | null>("/api/jobs/current"),
        ]);
        if (!alive) return;
        if (cfgRes.status !== "fulfilled") throw cfgRes.reason;
        setConfig(cfgRes.value);
        const repList = repRes.status === "fulfilled" ? repRes.value : [];
        setReports(repList);
        if (baseRes.status === "fulfilled") setBaselines(baseRes.value);
        if (curRes.status === "fulfilled" && curRes.value?.status === "running") {
          attachJob(curRes.value.id, curRes.value.kind);
        }

        const storedRep = storeGet<string | null>("reportName", null);
        const candidates = [...new Set([storedRep, repList[0]?.name].filter((x): x is string => !!x))];
        if (candidates.length > 0) {
          const bootSeq = ++reportSeqRef.current;
          for (const candidate of candidates) {
            try {
              const ov = await apiFetch<ReportOverviewPayload>(
                `/api/reports/${encodeURIComponent(candidate)}/overview`
              );
              if (!alive || bootSeq !== reportSeqRef.current) return;
              setReportName(candidate);
              storeSet("reportName", candidate);
              setReport(ov);
              break;
            } catch {
              if (candidate === storedRep) {
                setReportName(null);
                storeSet("reportName", null);
              }
            }
          }
        }
      } catch (e) {
        if (alive) setBootError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      alive = false;
      sseRef.current?.close();
    };
  }, [attachJob]);

  const switchTab = (next: TabId) => {
    setTab(next);
    storeSet("tab", next);
    setDrawerReq(null);
    if (next === "history") void loadHistory();
  };

  const openSaveBaselineModal = (rName: string, targets: string[]) => {
    const today = new Date().toISOString().slice(0, 10);
    setBaselineTarget(targets[0] ?? "");
    setBaselineName(`${targets[0] ?? "baseline"}-${today}`);
    setBaselineModal({ reportName: rName, targets });
  };

  const submitBaseline = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!baselineModal || savingBaseline) return;
    const clean = baselineName.trim();
    if (!clean) return notify(tr("请输入快照名", "Please enter a snapshot name"), true);
    setSavingBaseline(true);
    try {
      const next = await apiFetch<BaselineItem[]>(
        `/api/reports/${encodeURIComponent(baselineModal.reportName)}/baseline`,
        { method: "POST", body: JSON.stringify({ target: baselineTarget, name: clean }) }
      );
      setBaselines(next);
      setBaselineModal(null);
      notify(tr(`已保存基线「${clean}」`, `Saved baseline "${clean}"`));
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingBaseline(false);
    }
  };

  const navItems: { id: TabId; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: "run", label: tr("运行", "Run"), icon: Radar },
    { id: "results", label: tr("报告", "Report"), icon: BarChart3 },
    { id: "history", label: tr("历史与对比", "History"), icon: Swords },
    { id: "targets", label: tr("目标", "Targets"), icon: Server },
  ];

  return (
    <div className="min-h-screen bg-studio-canvas text-slate-900 flex flex-col">
      {/* Crisp Light Top Navigation (60px / h-15) */}
      <header className="sticky top-0 z-30 border-b border-slate-200/90 bg-white/94 backdrop-blur-md">
        <div className="app-container h-15 flex items-center justify-between gap-2 sm:gap-4 min-w-0">
          <button
            type="button"
            onClick={() => switchTab("run")}
            className="flex items-center gap-2 shrink-0 cursor-pointer"
          >
            <div className="h-8 w-8 rounded-lg bg-blue-600 flex items-center justify-center shadow-xs shrink-0">
              <Radar className="h-4.5 w-4.5 text-white" />
            </div>
            <span className="hidden sm:inline font-extrabold text-base tracking-tight text-slate-900">gwprobe</span>
          </button>

          <nav className="flex items-center gap-0.5 sm:gap-1 rounded-xl bg-slate-100 p-1 min-w-0 overflow-x-auto">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => switchTab(item.id)}
                  className={`relative px-2.5 sm:px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition cursor-pointer ${
                    active ? "text-blue-700" : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="nav-active-pill"
                      transition={{ type: "spring", stiffness: 380, damping: 32 }}
                      className="absolute inset-0 rounded-lg bg-white shadow-xs border border-slate-200/80 -z-0"
                    />
                  )}
                  <Icon className="h-4 w-4 relative z-10 shrink-0" />
                  <span className="relative z-10">{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex items-center gap-2 shrink-0 justify-end">
            {activeJob && (
              <button
                type="button"
                onClick={() => switchTab("run")}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
                  activeJob.status === "running"
                    ? "border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100"
                    : activeJob.status === "done"
                      ? "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                      : "border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100"
                }`}
              >
                <Activity className={`h-3.5 w-3.5 ${activeJob.status === "running" ? "animate-pulse" : ""}`} />
                {activeJob.status === "running"
                  ? `${activeJob.index}/${activeJob.total || "…"}`
                  : getJobStatusLabel(lang, activeJob.status)}
              </button>
            )}

            <button
              type="button"
              onClick={toggleLang}
              title={tr("Switch to English", "切换为中文")}
              aria-label={tr("Switch to English", "切换为中文")}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 hover:border-slate-300 transition cursor-pointer"
            >
              <Languages className="h-3.5 w-3.5 text-blue-600" />
              <span>{lang === "zh" ? "EN" : "中文"}</span>
            </button>

            {window.gwprobeDesktop?.isDesktop && (
              <button
                type="button"
                onClick={() => window.gwprobeDesktop?.openReportsFolder()}
                className="hidden sm:inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {tr("报告目录", "Reports")}
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main 4K Fluid Stage */}
      <main className="flex-1 app-container py-6">
        {bootError ? (
          <div className="studio-card rounded-2xl p-12 text-center max-w-lg mx-auto space-y-3">
            <h2 className="text-base font-bold text-rose-700">
              {tr("无法连接后端服务", "Cannot connect to backend")}
            </h2>
            <p className="text-sm text-slate-500">{bootError}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 transition cursor-pointer"
            >
              {tr("重试", "Retry")}
            </button>
          </div>
        ) : !config ? (
          <div className="py-24 text-center">
            <div className="mx-auto h-9 w-9 rounded-full border-2 border-blue-600 border-t-transparent animate-spin" />
          </div>
        ) : (
          <>
            <div className={tab === "run" ? "" : "hidden"}>
              <LaunchpadView
                config={config}
                baselines={baselines}
                activeJob={activeJob}
                recentReportName={reportName || reports[0]?.name}
                onJobStarted={attachJob}
                onJobReset={() => setActiveJob(null)}
                onConfigUpdated={setConfig}
                onOpenReport={openReport}
                onGoTargets={() => switchTab("targets")}
                notify={notify}
              />
            </div>

            {tab !== "run" && (
              <AnimatePresence mode="wait">
                <motion.div
                  key={tab}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.14 }}
                >
                  {tab === "results" && (
                    <ReportDashboardView
                      config={config}
                      reportName={reportName}
                      report={report}
                      loading={reportLoading}
                      onOpenDrawer={setDrawerReq}
                      onSaveBaseline={openSaveBaselineModal}
                      onGoRun={() => switchTab("run")}
                      onGoHistory={() => switchTab("history")}
                      notify={notify}
                    />
                  )}
                  {tab === "history" && (
                    <HistoryArenaView
                      config={config}
                      reports={reports}
                      baselines={baselines}
                      loading={historyLoading}
                      onRefresh={loadHistory}
                      onOpenReport={openReport}
                      onSaveBaseline={openSaveBaselineModal}
                      onGoRun={() => switchTab("run")}
                      notify={notify}
                    />
                  )}
                  {tab === "targets" && (
                    <TargetsView config={config} onConfigUpdated={setConfig} notify={notify} />
                  )}
                </motion.div>
              </AnimatePresence>
            )}
          </>
        )}
      </main>

      <EvidenceDrawer request={drawerReq} onClose={() => setDrawerReq(null)} notify={notify} />

      {baselineModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4"
          onClick={() => !savingBaseline && setBaselineModal(null)}
        >
          <form
            onSubmit={submitBaseline}
            onClick={(e) => e.stopPropagation()}
            className="studio-card max-w-md w-full rounded-2xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">
                {tr("存为基线快照", "Save Baseline Snapshot")}
              </h3>
              <button
                type="button"
                disabled={savingBaseline}
                onClick={() => setBaselineModal(null)}
                aria-label={tr("关闭", "Close")}
                className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-40 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-sm">
              <div className="space-y-1">
                <label className="text-xs text-slate-600">{tr("目标", "Target")}</label>
                <select
                  value={baselineTarget}
                  onChange={(e) => setBaselineTarget(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-slate-900"
                >
                  {baselineModal.targets.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-600">{tr("快照名称", "Snapshot Name")}</label>
                <input
                  type="text"
                  autoFocus
                  value={baselineName}
                  onChange={(e) => setBaselineName(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/15"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={savingBaseline}
                onClick={() => setBaselineModal(null)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                {tr("取消", "Cancel")}
              </button>
              <button
                type="submit"
                disabled={savingBaseline}
                className="rounded-xl bg-blue-600 px-5 py-2 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
              >
                {savingBaseline ? tr("保存中…", "Saving…") : tr("保存", "Save")}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="fixed bottom-5 right-5 z-50 flex flex-col gap-2 max-w-sm">
        <AnimatePresence>
          {toasts.map((t) => (
            <motion.div
              key={t.id}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              className={`rounded-xl px-3.5 py-2.5 text-xs font-semibold shadow-lg border flex items-start justify-between gap-2.5 ${
                t.err
                  ? "bg-rose-50 border-rose-200 text-rose-800"
                  : "bg-white border-slate-200 text-slate-800"
              }`}
            >
              <span className="leading-relaxed">{t.msg}</span>
              <button
                type="button"
                onClick={() => dismissToast(t.id)}
                aria-label={tr("关闭提示", "Dismiss")}
                className="shrink-0 p-0.5 opacity-60 hover:opacity-100 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
};
