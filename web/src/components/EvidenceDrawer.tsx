import React, { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, Copy, Check, ExternalLink, Terminal, Activity, AlertCircle, CheckCircle2 } from "lucide-react";
import type { EChartsOption } from "echarts";
import type { EvidencePayload, Protocol } from "../types/api";
import {
  apiFetch,
  buildRedactedCurl,
  FINDING_LABELS,
  formatDuration,
  highlightJsonHtml,
  PROTO_META,
  safeUrlDisplay,
} from "../lib/api";
import { getFindingLabel, useI18n } from "../lib/i18n";
import { useDialogBehavior } from "../lib/useDialogBehavior";
import { EChartBox } from "./EChartBox";

export interface DrawerRequest {
  reportName: string;
  probeId: string;
  target: string;
  protocol: Protocol;
  turn?: number;
}

interface EvidenceDrawerProps {
  request: DrawerRequest | null;
  onClose: () => void;
  notify: (msg: string, isError?: boolean) => void;
}

function verdictBadgeClass(label?: string): string {
  if (!label) return "bg-slate-100 text-slate-700 border-slate-200";
  if (/通过|预期|匹配|pass|expected/i.test(label)) return "bg-emerald-50 text-emerald-700 border-emerald-200";
  if (/接入失败|失败|fail/i.test(label)) return "bg-rose-50 text-rose-700 border-rose-200";
  if (/差异|偏差|diff/i.test(label)) return "bg-amber-50 text-amber-800 border-amber-200";
  if (/证据不足|unverified/i.test(label)) return "bg-violet-50 text-violet-700 border-violet-200";
  if (/观察|observ/i.test(label)) return "bg-blue-50 text-blue-700 border-blue-200";
  return "bg-slate-100 text-slate-700 border-slate-200";
}

function severityBadgeClass(sev: string): string {
  if (sev === "S1") return "bg-rose-100 text-rose-700";
  if (sev === "S2") return "bg-amber-100 text-amber-800";
  return "bg-blue-100 text-blue-700";
}

export const EvidenceDrawer: React.FC<EvidenceDrawerProps> = ({
  request,
  onClose,
  notify,
}) => {
  const { lang, tr } = useI18n();
  const [data, setData] = useState<EvidencePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>("");
  const [turnIndex, setTurnIndex] = useState(0);
  const [wireTab, setWireTab] = useState<"request" | "summary" | "response" | "stream">("request");
  const [showAllSse, setShowAllSse] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const [copiedJson, setCopiedJson] = useState(false);

  useDialogBehavior(!!request, onClose);

  useEffect(() => {
    if (!request) {
      setData(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    setWireTab("request");
    setShowAllSse(false);
    const qs = new URLSearchParams({
      probe: request.probeId,
      target: request.target,
      protocol: request.protocol,
    });
    apiFetch<EvidencePayload>(`/api/reports/${encodeURIComponent(request.reportName)}/evidence?${qs}`)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        const turns = res.walkthrough?.turns ?? [];
        const wanted = request.turn ? Math.max(0, turns.findIndex((t) => t.turn === request.turn)) : 0;
        setTurnIndex(wanted);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [request]);

  const entries = data?.walkthrough?.turns ?? [];
  const currentEntry = entries[turnIndex];
  const rawTurnObj = useMemo(() => {
    if (!data?.run) return undefined;
    if (currentEntry?.kind === "twin") return data.run.twin;
    if (currentEntry?.kind === "sample") return undefined;
    const idx = (currentEntry?.turn ?? 1) - 1;
    return data.run.turns?.[idx];
  }, [data, currentEntry]);

  useEffect(() => {
    if (wireTab === "stream" && !rawTurnObj?.ir?.stream) setWireTab("request");
    setShowAllSse(false);
  }, [wireTab, rawTurnObj]);

  const sseOption = useMemo<EChartsOption | null>(() => {
    const evs = rawTurnObj?.exchange?.events;
    if (!evs?.length) return null;
    const ttfb = rawTurnObj?.exchange?.ttfb_ms ?? 0;
    return {
      backgroundColor: "transparent",
      tooltip: {
        trigger: "axis",
        backgroundColor: "#ffffff",
        borderColor: "#cbd5e1",
        textStyle: { color: "#0f172a", fontSize: 12 },
      },
      grid: { left: 42, right: 18, top: 20, bottom: 28 },
      xAxis: { type: "value", name: "ms", axisLabel: { color: "#475569", fontSize: 11 }, splitLine: { lineStyle: { color: "#e2e8f0" } } },
      yAxis: { type: "value", name: tr("帧数", "Frames"), axisLabel: { color: "#475569", fontSize: 11 }, splitLine: { lineStyle: { color: "#e2e8f0" } } },
      series: [
        {
          type: "line",
          symbolSize: 5,
          lineStyle: { color: "#2563eb", width: 2 },
          itemStyle: { color: "#2563eb" },
          areaStyle: { color: "rgba(37,99,235,0.12)" },
          data: evs.map((e, i) => [e.t, i + 1]),
          markLine:
            ttfb > 0
              ? {
                  silent: true,
                  symbol: "none",
                  lineStyle: { color: "#059669", type: "dashed", width: 1.5 },
                  label: { formatter: `TTFB ${Math.round(ttfb)}ms`, color: "#059669", fontSize: 11 },
                  data: [{ xAxis: Math.round(ttfb) }],
                }
              : undefined,
        },
      ],
    };
  }, [rawTurnObj, tr]);

  const handleCopyCurl = async () => {
    if (!rawTurnObj?.exchange) return;
    const cmd = buildRedactedCurl(rawTurnObj.exchange, data?.probe?.http?.method ?? "POST");
    if (!cmd) return notify(tr("无可用 URL", "No URL available"), true);
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCurl(true);
      notify(tr("已复制脱敏 cURL", "Redacted cURL copied"));
      setTimeout(() => setCopiedCurl(false), 2000);
    } catch {
      notify(tr("无法写入剪贴板", "Clipboard unavailable"), true);
    }
  };

  const handleCopyJson = async () => {
    if (!rawTurnObj?.exchange) return;
    const payload =
      wireTab === "request"
        ? rawTurnObj.exchange.request_body
        : wireTab === "summary"
          ? rawTurnObj.ir
          : rawTurnObj.exchange.events ?? rawTurnObj.exchange.json ?? rawTurnObj.exchange.raw;
    const text = typeof payload === "string" ? payload : JSON.stringify(payload ?? null, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedJson(true);
      notify(tr("已复制 JSON", "JSON copied"));
      setTimeout(() => setCopiedJson(false), 2000);
    } catch {
      notify(tr("无法写入剪贴板", "Clipboard unavailable"), true);
    }
  };

  const totalEvents = rawTurnObj?.exchange?.events?.length ?? 0;

  return (
    <AnimatePresence>
      {request && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="absolute inset-0 bg-slate-900/40 backdrop-blur-xs"
          />
          <motion.aside
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 300, damping: 32 }}
            className="relative z-10 w-full max-w-2xl h-full bg-white border-l border-slate-200 shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="px-6 py-4 border-b border-slate-200 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-md bg-blue-50 border border-blue-200 px-2 py-0.5 font-mono text-xs font-bold text-blue-700">
                    {request.probeId}
                  </span>
                  <span className="text-xs font-medium text-slate-500">
                    {request.target} · {PROTO_META[request.protocol]?.short}
                  </span>
                  {data?.walkthrough?.verdict && (
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${verdictBadgeClass(
                        data.walkthrough.verdict
                      )}`}
                    >
                      {data.walkthrough.verdict}
                    </span>
                  )}
                </div>
                <h2 className="mt-1.5 text-lg font-bold text-slate-900 truncate">
                  {data?.probe?.title || tr("用例证据", "Probe Evidence")}
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={tr("关闭", "Close")}
                className="rounded-xl p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
              {loading && <div className="py-16 text-center text-sm text-slate-500">{tr("读取中…", "Loading…")}</div>}
              {error && <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">{error}</div>}

              {!loading && data && (
                <>
                  {data.walkthrough && (
                    <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-2.5 text-sm">
                      {data.walkthrough.purpose && (
                        <div>
                          <span className="text-xs font-semibold text-slate-500 block">{tr("目的", "Purpose")}</span>
                          <p className="mt-0.5 text-slate-800">{data.walkthrough.purpose}</p>
                        </div>
                      )}
                      {data.walkthrough.reason && (
                        <div>
                          <span className="text-xs font-semibold text-slate-500 block">{tr("观察", "Observation")}</span>
                          <p className="mt-0.5 font-medium text-slate-900">{data.walkthrough.reason}</p>
                        </div>
                      )}
                      {data.walkthrough.impact && (
                        <div>
                          <span className="text-xs font-semibold text-amber-700 block">{tr("影响", "Impact")}</span>
                          <p className="mt-0.5 text-slate-700">{data.walkthrough.impact}</p>
                        </div>
                      )}
                      {data.walkthrough.next && (
                        <div>
                          <span className="text-xs font-semibold text-emerald-700 block">{tr("建议", "Recommendation")}</span>
                          <p className="mt-0.5 text-slate-700">{data.walkthrough.next}</p>
                        </div>
                      )}
                      {data.review?.summary?.source && (
                        <a
                          href={data.review.summary.source}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:underline pt-1"
                        >
                          {tr("官方文档", "Official Docs")} <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  )}

                  {data.findings.length > 0 && (
                    <div className="space-y-2">
                      {data.findings.map((f, i) => (
                        <div key={i} className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs flex items-start gap-2">
                          <AlertCircle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                          <div>
                            <div className="font-bold text-slate-900 flex items-center gap-1.5">
                              <span className={`rounded px-1.5 py-0.5 text-[10px] ${severityBadgeClass(f.severity)}`}>
                                {f.severity}
                              </span>
                              {getFindingLabel(lang, f.label, FINDING_LABELS)}
                            </div>
                            <p className="mt-0.5 text-slate-700">{f.message}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {entries.length > 1 && (
                    <div className="flex flex-wrap gap-1.5">
                      {entries.map((t, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setTurnIndex(idx)}
                          className={`rounded-lg px-3 py-1.5 text-xs font-semibold border cursor-pointer ${
                            turnIndex === idx
                              ? "border-blue-600 bg-blue-50 text-blue-700"
                              : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                          }`}
                        >
                          {t.label ?? tr(`第 ${t.turn} 轮`, `Turn ${t.turn}`)}
                        </button>
                      ))}
                    </div>
                  )}

                  {currentEntry?.kind === "sample" && (
                    <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-2 text-xs">
                      <div className="font-bold text-slate-900">
                        {currentEntry.label ?? tr("样本摘要", "Sample Summary")}
                      </div>
                      <pre className="overflow-x-auto font-mono text-slate-700 whitespace-pre-wrap break-words">
                        {JSON.stringify(currentEntry, null, 2)}
                      </pre>
                    </div>
                  )}

                  {rawTurnObj?.exchange && (
                    <div className="space-y-3">
                      {rawTurnObj.exchange.url && (
                        <div
                          className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-1.5 font-mono text-[11px] text-slate-600 truncate"
                          title={safeUrlDisplay(rawTurnObj.exchange.url)}
                        >
                          <span className="font-bold text-blue-700 mr-2">
                            {rawTurnObj.exchange.method || data.probe?.http?.method || "POST"}
                          </span>
                          {safeUrlDisplay(rawTurnObj.exchange.url)}
                        </div>
                      )}

                      {rawTurnObj.exchange.error && (
                        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-mono text-rose-700 break-words">
                          {tr("网络 / 请求异常：", "Network / Request Error: ")}
                          {rawTurnObj.exchange.error}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="inline-flex rounded-xl bg-slate-100 p-1 text-xs">
                          {[
                            ["request", tr("请求", "Request")],
                            ["summary", tr("摘要", "Summary")],
                            [
                              "response",
                              totalEvents
                                ? tr(`响应 (${totalEvents} 帧)`, `Response (${totalEvents})`)
                                : tr("响应", "Response"),
                            ],
                            ...(rawTurnObj.ir?.stream ? [["stream", tr("SSE 时序", "SSE Timing")]] : []),
                          ].map(([k, label]) => (
                            <button
                              key={k}
                              type="button"
                              onClick={() => setWireTab(k as typeof wireTab)}
                              className={`rounded-lg px-3 py-1.5 font-semibold cursor-pointer ${
                                wireTab === k ? "bg-white text-blue-700 shadow-xs" : "text-slate-600 hover:text-slate-900"
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={handleCopyJson}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                          >
                            {copiedJson ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                            {copiedJson ? tr("已复制", "Copied") : tr("复制 JSON", "Copy JSON")}
                          </button>
                          <button
                            type="button"
                            onClick={handleCopyCurl}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                          >
                            {copiedCurl ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                            {copiedCurl ? tr("已复制", "Copied") : tr("复制 cURL", "Copy cURL")}
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-2 text-xs font-mono">
                        <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2">
                          <span className="text-slate-500 block">HTTP</span>
                          <span
                            className={`font-bold ${
                              rawTurnObj.exchange.status >= 200 && rawTurnObj.exchange.status < 300
                                ? "text-emerald-700"
                                : "text-rose-700"
                            }`}
                          >
                            {rawTurnObj.exchange.status || tr("无响应", "No Resp")}
                          </span>
                        </div>
                        <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2">
                          <span className="text-slate-500 block">TTFB</span>
                          <span className="font-bold text-slate-900">{formatDuration(rawTurnObj.exchange.ttfb_ms)}</span>
                        </div>
                        <div className="rounded-xl bg-slate-50 border border-slate-200 px-3 py-2">
                          <span className="text-slate-500 block">{tr("总耗时", "Total")}</span>
                          <span className="font-bold text-slate-900">{formatDuration(rawTurnObj.exchange.latency_ms)}</span>
                        </div>
                      </div>

                      {wireTab === "request" && (
                        <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 overflow-x-auto max-h-[420px]">
                          <pre
                            className="text-xs font-mono leading-relaxed text-slate-800 whitespace-pre-wrap break-all"
                            dangerouslySetInnerHTML={{
                              __html: highlightJsonHtml(
                                rawTurnObj.exchange.request_body ?? tr("（无请求体）", "(No request body)")
                              ),
                            }}
                          />
                        </div>
                      )}

                      {wireTab === "summary" && (
                        <div className="space-y-3 text-xs">
                          <div className="grid grid-cols-2 gap-2.5 rounded-xl bg-slate-50 border border-slate-200 p-3.5 font-mono">
                            <div>
                              <span className="text-slate-500 block">{tr("解析", "Parsed")}</span>
                              <span className="font-bold text-slate-900">
                                {rawTurnObj.ir?.ok ? tr("✓ 成功", "✓ OK") : tr("✗ 异常", "✗ Error")}
                              </span>
                            </div>
                            <div>
                              <span className="text-slate-500 block">finish</span>
                              <span className="font-bold text-slate-900">{rawTurnObj.ir?.finish_raw || "—"}</span>
                            </div>
                            <div>
                              <span className="text-slate-500 block">{tr("推理字段", "Reasoning Field")}</span>
                              <span className="font-bold text-slate-900">{rawTurnObj.ir?.reasoning_field || "—"}</span>
                            </div>
                            <div>
                              <span className="text-slate-500 block">{tr("工具调用", "Tool Calls")}</span>
                              <span className="font-bold text-slate-900">{rawTurnObj.ir?.tool_calls?.length ?? 0}</span>
                            </div>
                          </div>
                          {rawTurnObj.ir?.usage != null && (
                            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3.5 overflow-x-auto">
                              <pre
                                className="text-xs font-mono text-slate-800"
                                dangerouslySetInnerHTML={{ __html: highlightJsonHtml(rawTurnObj.ir.usage) }}
                              />
                            </div>
                          )}
                        </div>
                      )}

                      {wireTab === "response" && (
                        <div className="space-y-2">
                          <div className="rounded-xl bg-slate-50 border border-slate-200 p-4 max-h-96 overflow-auto">
                            <pre
                              className="text-xs font-mono leading-relaxed text-slate-800 whitespace-pre-wrap break-all"
                              dangerouslySetInnerHTML={{
                                __html: highlightJsonHtml(
                                  rawTurnObj.exchange.events
                                    ? showAllSse
                                      ? rawTurnObj.exchange.events
                                      : rawTurnObj.exchange.events.slice(0, 60)
                                    : rawTurnObj.exchange.json ??
                                        rawTurnObj.exchange.raw ??
                                        (rawTurnObj.exchange.error
                                          ? `${tr("错误：", "Error: ")}${rawTurnObj.exchange.error}`
                                          : tr("（无响应体）", "(No response body)"))
                                ),
                              }}
                            />
                          </div>
                          {totalEvents > 60 && (
                            <div className="flex items-center justify-between text-[11px] text-slate-500">
                              <span>
                                {showAllSse
                                  ? tr(`已展开全部 ${totalEvents} 帧`, `Showing all ${totalEvents} frames`)
                                  : tr(`仅展示前 60 / 共 ${totalEvents} 帧`, `Showing first 60 of ${totalEvents} frames`)}
                              </span>
                              <button
                                type="button"
                                onClick={() => setShowAllSse((v) => !v)}
                                className="font-semibold text-blue-600 hover:underline cursor-pointer"
                              >
                                {showAllSse ? tr("收起至前 60 帧", "Collapse to 60") : tr("展开全部帧", "Show All Frames")}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {wireTab === "stream" && rawTurnObj.ir?.stream && (
                        <div className="space-y-3">
                          {sseOption && (
                            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1">
                                <Activity className="h-3.5 w-3.5 text-blue-600" />
                                {tr("SSE 到达曲线", "SSE Arrival Timeline")}
                              </div>
                              <EChartBox option={sseOption} height={190} />
                            </div>
                          )}
                          {rawTurnObj.ir.stream.grammar && (
                            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 flex flex-wrap gap-1.5 font-mono">
                              {rawTurnObj.ir.stream.grammar.split(" ").map((tok, i) => (
                                <span key={i} className="rounded bg-blue-50 border border-blue-200 px-2 py-0.5 text-[11px] text-blue-700">
                                  {tok}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {data.run.limit?.trials && data.run.limit.trials.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs font-bold text-slate-700 flex items-center gap-1.5">
                        <Terminal className="h-3.5 w-3.5" />{" "}
                        {tr(`边界试验 (${data.run.limit.trials.length})`, `Boundary Trials (${data.run.limit.trials.length})`)}
                      </div>
                      <div className="rounded-xl border border-slate-200 overflow-hidden">
                        <table className="w-full text-xs text-left font-mono">
                          <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                            <tr>
                              <th className="px-3 py-2">#</th>
                              <th className="px-3 py-2">{tr("取值", "Value")}</th>
                              <th className="px-3 py-2">HTTP</th>
                              <th className="px-3 py-2">{tr("结果", "Result")}</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {data.run.limit.trials.map((trItem, i) => {
                              const val = trItem.n ?? trItem.value ?? "—";
                              const ok = trItem.verdict ? trItem.verdict === "ok" : !!trItem.pass;
                              const inc = trItem.verdict === "inconclusive";
                              return (
                                <tr key={i}>
                                  <td className="px-3 py-1.5 text-slate-500">{i + 1}</td>
                                  <td className="px-3 py-1.5 font-bold text-slate-900">{val}</td>
                                  <td className="px-3 py-1.5">{trItem.status ?? "—"}</td>
                                  <td className="px-3 py-1.5">
                                    {ok ? (
                                      <span className="inline-flex items-center gap-1 text-emerald-700">
                                        <CheckCircle2 className="h-3 w-3" />
                                        {tr("通过", "Pass")}
                                      </span>
                                    ) : inc ? (
                                      <span className="text-amber-700">
                                        {(trItem.status ?? 0) >= 500
                                          ? tr("5xx 崩溃", "5xx Error")
                                          : tr("不确定", "Inconclusive")}
                                      </span>
                                    ) : (
                                      <span className="text-rose-700">{tr("拒绝", "Rejected")}</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>
  );
};
