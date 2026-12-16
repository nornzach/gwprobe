import React, { useEffect, useMemo, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Rocket,
  Terminal,
  FlaskConical,
  Eye,
  EyeOff,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Check,
  ShieldAlert,
  Sliders,
  ArrowRight,
  ArrowLeft,
  Square,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  BookmarkPlus,
  Activity,
  BarChart3,
} from "lucide-react";
import type {
  BaselineItem,
  ConfigPayload,
  LiveRunEvent,
  PreviewScope,
  Pricing,
  Protocol,
} from "../types/api";
import {
  apiFetch,
  formatUsd,
  hasPricing,
  normalizeBaseUrlLocal,
  parsePricingDraft,
  PROTO_META,
  protoShortName,
  storeGet,
  storeSet,
} from "../lib/api";
import {
  getEvalScenarioTitle,
  getJobStatusLabel,
  getLevelLabel,
  getPresetTitle,
  getSuiteBadge,
  translateSkipReasonByLang,
  useI18n,
} from "../lib/i18n";
import { useDialogBehavior } from "../lib/useDialogBehavior";
import { DataMatrix3D, type ColumnColorMode, type Matrix3DRow } from "../components/DataMatrix3D";

export interface ActiveJobState {
  id: string;
  kind: "run" | "selfcheck" | "agent_eval";
  status: "running" | "done" | "cancelled" | "error";
  index: number;
  total: number;
  stage?: string;
  report?: string;
  error?: string;
  feed: LiveRunEvent[];
  stats: { pass: number; expected: number; diff: number; access: number; skip: number };
  protoStats?: Partial<Record<Protocol, { pass: number; diff: number; access: number; total: number }>>;
}

const LIVE_3D_MODES: ColumnColorMode[] = ["score", "risk", "risk"];

interface LaunchpadViewProps {
  config: ConfigPayload;
  baselines: BaselineItem[];
  activeJob: ActiveJobState | null;
  recentReportName?: string | null;
  onJobStarted: (id: string, kind: "run" | "selfcheck" | "agent_eval") => void;
  onJobReset: () => void;
  onConfigUpdated: (cfg: ConfigPayload) => void;
  onOpenReport: (name: string) => void;
  onGoTargets: () => void;
  notify: (msg: string, isError?: boolean) => void;
}

const ALL_PROTOCOLS: Protocol[] = [
  "openai_chat",
  "anthropic_messages",
  "openai_responses",
  "gemini_generate",
];

export const LaunchpadView: React.FC<LaunchpadViewProps> = ({
  config,
  baselines,
  activeJob,
  recentReportName,
  onJobStarted,
  onJobReset,
  onConfigUpdated,
  onOpenReport,
  onGoTargets,
  notify,
}) => {
  const { lang, tr } = useI18n();

  const modeLabel = (m: "run" | "agent_eval" | "selfcheck") =>
    m === "run"
      ? tr("网关兼容性", "Gateway Compatibility")
      : m === "agent_eval"
        ? tr("真实 CLI 测试", "Real CLI Eval")
        : tr("本地 Mock 自检", "Local Mock Selfcheck");

  const [mode, setMode] = useState<"run" | "agent_eval" | "selfcheck">("run");
  const [source, setSource] = useState<"inline" | "saved">(
    config.targets.length > 0 ? "saved" : "inline"
  );
  const [presetId, setPresetId] = useState<string>(() => {
    if (config.presets.some((p) => p.id === "compatibility")) return "compatibility";
    return config.presets[0]?.id ?? "quick";
  });

  const [quickUrl, setQuickUrl] = useState<string>(() => storeGet("quick_url", ""));
  const [quickKey, setQuickKey] = useState<string>("");
  const [showKey, setShowKey] = useState(false);
  const [quickModel, setQuickModel] = useState<string>(() => storeGet("quick_model", ""));
  const [modelsList, setModelsList] = useState<string[]>([]);
  const [fetchedPricingMap, setFetchedPricingMap] = useState<Record<string, Pricing>>({});
  const [fetchingModels, setFetchingModels] = useState(false);
  const [quickPricing, setQuickPricing] = useState<Record<string, string>>(() =>
    storeGet("quick_pricing", { prompt: "", completions: "", cache_read: "", cache_write: "" })
  );

  const [selectedTargets, setSelectedTargets] = useState<string[]>(() => {
    const saved = storeGet<string[]>("targets", []);
    const valid = saved.filter((n) => config.targets.some((t) => t.name === n));
    if (valid.length) return valid;
    return config.targets[0] ? [config.targets[0].name] : [];
  });

  const [selectedProtos, setSelectedProtos] = useState<Protocol[]>(() =>
    storeGet<Protocol[]>("protocols", ["openai_chat"])
  );
  const [selfcheckProtos, setSelfcheckProtos] = useState<Protocol[]>([...ALL_PROTOCOLS]);

  const [agentId, setAgentId] = useState<string>(() => {
    const keys = Object.keys(config.agent_eval_agents ?? {});
    return keys.includes("claude") ? "claude" : keys[0] ?? "claude";
  });
  const [scenarioId, setScenarioId] = useState<string>(() => {
    const keys = Object.keys(config.agent_eval ?? {});
    return keys.includes("config-port") ? "config-port" : keys[0] ?? "config-port";
  });
  const [agentLevel, setAgentLevel] = useState<string>("default");
  const [agentTarget, setAgentTarget] = useState<string>("");

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [baselineVal, setBaselineVal] = useState<string>(() => storeGet("baseline", ""));
  const [concurrency, setConcurrency] = useState<number>(() => storeGet("concurrency", 4));
  const [concurrencyText, setConcurrencyText] = useState<string>(() => String(storeGet("concurrency", 4)));
  const [groupTest, setGroupTest] = useState<boolean>(() => storeGet("groupTest", false));
  const [maxCost, setMaxCost] = useState<"zero" | "low" | "high">("low");
  const [customSearch, setCustomSearch] = useState("");
  const [customProbes, setCustomProbes] = useState<Set<string> | null>(null);

  const [preview, setPreview] = useState<{ scope: PreviewScope; body: Record<string, unknown> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [savingTarget, setSavingTarget] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  useDialogBehavior(confirmCancel, () => {
    if (!cancelling) setConfirmCancel(false);
  });

  useEffect(() => {
    if (!baselineVal) return;
    if (baselineVal.startsWith("t:")) {
      const targetName = baselineVal.slice(2);
      if (!config.targets.some((t) => t.name === targetName)) {
        setBaselineVal("");
        storeSet("baseline", "");
      }
    } else if (baselineVal.startsWith("d:")) {
      const snapName = baselineVal.slice(2);
      if (!baselines.some((b) => b.name === snapName)) {
        setBaselineVal("");
        storeSet("baseline", "");
      }
    }
  }, [baselineVal, config.targets, baselines]);

  useEffect(() => {
    setSelectedTargets((prev) => {
      const valid = prev.filter((n) => config.targets.some((t) => t.name === n));
      if (valid.length === prev.length) return prev;
      const next = valid.length ? valid : config.targets[0] ? [config.targets[0].name] : [];
      storeSet("targets", next);
      return next;
    });
  }, [config.targets]);

  const currentAgentMeta = config.agent_eval_agents?.[agentId];
  const eligibleAgentTargets = useMemo(
    () =>
      config.targets.filter(
        (t) =>
          currentAgentMeta &&
          t.protocols.includes(currentAgentMeta.protocol) &&
          t.models?.[currentAgentMeta.protocol]
      ),
    [config.targets, currentAgentMeta]
  );

  useEffect(() => {
    if (eligibleAgentTargets.length === 0) {
      if (agentTarget) setAgentTarget("");
      return;
    }
    if (!eligibleAgentTargets.some((t) => t.name === agentTarget)) {
      setAgentTarget(eligibleAgentTargets[0]!.name);
    }
  }, [eligibleAgentTargets, agentTarget]);

  const allowedProtocols = useMemo<Protocol[]>(() => {
    if (mode === "agent_eval") {
      const a = config.agent_eval_agents?.[agentId];
      return a ? [a.protocol] : ["anthropic_messages"];
    }
    const ps = config.presets.find((p) => p.id === presetId);
    return ps?.protocols?.length ? ps.protocols : ALL_PROTOCOLS;
  }, [mode, agentId, presetId, config]);

  const protocolChoices = useMemo(() => {
    const chosenSet = new Set(mode === "selfcheck" ? selfcheckProtos : selectedProtos);
    const savedTargets =
      mode === "run" && source === "saved"
        ? config.targets.filter((t) => selectedTargets.includes(t.name))
        : null;

    return allowedProtocols.map((p) => {
      if (!savedTargets) {
        return {
          protocol: p,
          enabled: true,
          checked: mode === "agent_eval" || chosenSet.has(p),
          note: undefined as string | undefined,
        };
      }
      const enabledTargets = savedTargets.filter((t) => t.protocols.includes(p));
      const readyCount = enabledTargets.filter((t) => !!t.models?.[p]).length;
      let note: string | undefined;
      if (savedTargets.length === 0) note = tr("未选目标", "No target");
      else if (readyCount === 0) note = enabledTargets.length ? tr("缺 Model ID", "No model") : tr("未启用", "Disabled");
      else if (readyCount < savedTargets.length) note = tr(`${readyCount}/${savedTargets.length} 目标`, `${readyCount}/${savedTargets.length} targets`);
      return {
        protocol: p,
        enabled: readyCount > 0,
        checked: readyCount > 0 && chosenSet.has(p),
        note,
      };
    });
  }, [allowedProtocols, mode, source, selfcheckProtos, selectedProtos, selectedTargets, config.targets, tr]);

  useEffect(() => {
    if (mode === "agent_eval") return;
    const anyChecked = protocolChoices.some((c) => c.checked);
    const firstEnabled = protocolChoices.find((c) => c.enabled);
    if (!anyChecked && firstEnabled) {
      if (mode === "selfcheck") {
        setSelfcheckProtos((prev) => (prev.includes(firstEnabled.protocol) ? prev : [...prev, firstEnabled.protocol]));
      } else {
        setSelectedProtos((prev) => {
          if (prev.includes(firstEnabled.protocol)) return prev;
          const next = [...prev, firstEnabled.protocol];
          storeSet("protocols", next);
          return next;
        });
      }
    }
  }, [mode, protocolChoices]);

  const effectiveProtocols = useMemo(
    () => protocolChoices.filter((c) => c.checked).map((c) => c.protocol),
    [protocolChoices]
  );

  const filteredCustomProbes = useMemo(() => {
    const order = ["zero", "low", "high"];
    const q = customSearch.trim().toLowerCase();
    return config.probes.filter((p) => {
      if (order.indexOf(p.cost) > order.indexOf(maxCost)) return false;
      return !q || `${p.id} ${p.title} ${p.group}`.toLowerCase().includes(q);
    });
  }, [config.probes, maxCost, customSearch]);

  const selectedProbeObjs = useMemo(() => {
    if (presetId === "custom") {
      const costOrder = ["zero", "low", "high"];
      return config.probes
        .filter((p) => costOrder.indexOf(p.cost) <= costOrder.indexOf(maxCost))
        .filter((p) => !customProbes || customProbes.has(p.id));
    }
    const ps = config.presets.find((p) => p.id === presetId);
    const idSet = new Set(ps?.probes ?? []);
    return config.probes.filter((p) => idSet.has(p.id));
  }, [presetId, config, maxCost, customProbes]);

  const selectedProbeIds = useMemo(() => selectedProbeObjs.map((p) => p.id), [selectedProbeObjs]);

  const probeBreakdown = useMemo(() => {
    let core = 0, platform = 0, auto = 0, high = 0;
    for (const p of selectedProbeObjs) {
      if (p.pack === "auto") auto++;
      else if (p.scope === "platform") platform++;
      else core++;
      if (p.cost === "high") high++;
    }
    return { core, platform, auto, high };
  }, [selectedProbeObjs]);

  const applyModelSelection = (modelId: string, pricingMap = fetchedPricingMap) => {
    setQuickModel(modelId);
    storeSet("quick_model", modelId);
    const mp = pricingMap[modelId];
    if (mp && !hasPricing(parsePricingDraft(quickPricing))) {
      const nextP = {
        prompt: mp.prompt != null ? String(mp.prompt) : "",
        completions: mp.completions != null ? String(mp.completions) : "",
        cache_read: mp.cache_read != null ? String(mp.cache_read) : "",
        cache_write: mp.cache_write != null ? String(mp.cache_write) : "",
      };
      setQuickPricing(nextP);
      storeSet("quick_pricing", nextP);
    }
  };

  const toggleProtocol = (p: Protocol) => {
    if (mode === "selfcheck") {
      setSelfcheckProtos((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
    } else {
      setSelectedProtos((prev) => {
        const next = prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p];
        storeSet("protocols", next);
        return next;
      });
    }
  };

  const toggleTarget = (name: string) => {
    setSelectedTargets((prev) => {
      const next = prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name];
      storeSet("targets", next);
      return next;
    });
  };

  const handleFetchModels = async () => {
    const raw = quickUrl.trim();
    if (!/^https?:\/\//i.test(raw)) return notify(tr("请填写 http(s):// Base URL", "Enter a valid http(s):// Base URL"), true);
    setFetchingModels(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        models?: string[];
        model_pricing?: Record<string, Pricing>;
        detected_protocol?: Protocol;
        error?: string;
        normalized_base_url?: string;
      }>("/api/probe-models", {
        method: "POST",
        body: JSON.stringify({
          base_url: raw,
          api_key: quickKey.trim(),
          protocol: effectiveProtocols[0] ?? "openai_chat",
        }),
      });
      if (res.normalized_base_url) {
        setQuickUrl(res.normalized_base_url);
        storeSet("quick_url", res.normalized_base_url);
      }
      if (res.detected_protocol && mode === "run") {
        setSelectedProtos((prev) => {
          if (prev.includes(res.detected_protocol!)) return prev;
          const next = [...prev, res.detected_protocol!];
          storeSet("protocols", next);
          return next;
        });
      }
      if (!res.ok) notify(`${tr("拉取失败：", "Fetch failed: ")}${res.error || tr("未知错误", "Unknown error")}`, true);
      else {
        const list = res.models ?? [];
        const pMap = res.model_pricing ?? {};
        setModelsList(list);
        setFetchedPricingMap(pMap);
        if (!quickModel.trim() && list[0]) {
          applyModelSelection(list[0], pMap);
        } else if (quickModel.trim() && pMap[quickModel.trim()]) {
          applyModelSelection(quickModel.trim(), pMap);
        }
        const pricedCount = Object.keys(pMap).length;
        notify(
          pricedCount > 0
            ? tr(`已拉取 ${list.length} 个模型（含 ${pricedCount} 个公开单价）`, `Fetched ${list.length} models (${pricedCount} with pricing)`)
            : tr(`已拉取 ${list.length} 个模型`, `Fetched ${list.length} models`)
        );
      }
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setFetchingModels(false);
    }
  };

  const handleSaveInlineTarget = async () => {
    if (savingTarget) return;
    const rawUrl = quickUrl.trim();
    const model = quickModel.trim();
    if (!/^https?:\/\//i.test(rawUrl)) return notify(tr("请填写有效 Base URL", "Enter a valid Base URL"), true);
    if (!model) return notify(tr("请填写 Model ID", "Enter a Model ID"), true);
    if (!effectiveProtocols.length) return notify(tr("请至少勾选一个协议", "Select at least one protocol"), true);
    const { base_url } = normalizeBaseUrlLocal(rawUrl);
    let host = "gateway";
    try {
      const rawHost = new URL(base_url)
        .hostname.replace(/^\[|\]$/g, "")
        .replace(/[^A-Za-z0-9._-]/g, "-")
        .replace(/^[^A-Za-z0-9]+/, "");
      host = rawHost || "gateway";
    } catch {
      return notify(tr("Base URL 格式不合法", "Invalid Base URL format"), true);
    }
    const existing = new Set(config.targets.map((t) => t.name));
    let name = host;
    for (let i = 2; existing.has(name); i++) name = `${host}-${i}`;
    const stemEnv = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const apiKeyEnv = /^[0-9]/.test(stemEnv) ? `GW_${stemEnv}_API_KEY` : `${stemEnv}_API_KEY`;
    const models = Object.fromEntries(effectiveProtocols.map((p) => [p, model]));
    const parsedP = parsePricingDraft(quickPricing);
    const pricing = hasPricing(parsedP)
      ? Object.fromEntries(effectiveProtocols.map((p) => [p, parsedP]))
      : undefined;

    setSavingTarget(true);
    try {
      const updated = await apiFetch<ConfigPayload>(`/api/targets/${encodeURIComponent(name)}`, {
        method: "PUT",
        body: JSON.stringify({
          base_url,
          protocols: effectiveProtocols,
          models,
          ...(pricing ? { pricing } : {}),
          api_key_env: apiKeyEnv,
          api_key: quickKey.trim(),
        }),
      });
      onConfigUpdated(updated);
      setSelectedTargets((prev) => {
        const next = [...new Set([...prev, name])];
        storeSet("targets", next);
        return next;
      });
      if (mode === "agent_eval") setAgentTarget(name);
      setSource("saved");
      notify(tr(`已保存目标「${name}」`, `Saved target "${name}"`));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setSavingTarget(false);
    }
  };

  const handlePreview = async () => {
    setBusy(true);
    try {
      if (!effectiveProtocols.length) throw new Error(tr("请至少勾选一个协议", "Select at least one protocol"));
      const body: Record<string, unknown> = {
        kind: mode,
        protocols: effectiveProtocols,
      };
      if (mode === "agent_eval") {
        body.agent = agentId;
        body.scenario = scenarioId;
        body.level = agentLevel || "default";
      } else {
        if (!selectedProbeIds.length) throw new Error(tr("请选择至少一个探针", "Select at least one probe"));
        body.probes = selectedProbeIds;
      }

      if (mode !== "selfcheck") {
        if (source === "inline") {
          const url = quickUrl.trim();
          const model = quickModel.trim();
          if (!/^https?:\/\//i.test(url)) throw new Error(tr("请填写有效 Base URL", "Enter a valid Base URL"));
          if (!model) throw new Error(tr("请填写 Model ID", "Enter a Model ID"));
          const parsedP = parsePricingDraft(quickPricing);
          body.inline_target = {
            base_url: normalizeBaseUrlLocal(url).base_url,
            model,
            api_key: quickKey.trim(),
            ...(hasPricing(parsedP) ? { pricing: parsedP } : {}),
          };
          storeSet("quick_url", url);
          storeSet("quick_model", model);
          storeSet("quick_pricing", quickPricing);
        } else {
          const tList = mode === "agent_eval" ? [agentTarget].filter(Boolean) : selectedTargets;
          if (!tList.length) throw new Error(tr("请选择至少一个目标", "Select at least one target"));
          body.targets = tList;
        }
      }
      if (!(body.protocols as Protocol[]).length) {
        throw new Error(tr("请勾选至少一个可用协议", "Select at least one available protocol"));
      }
      if (mode === "run") {
        body.concurrency = concurrency;
        body.group_test = groupTest;
        if (baselineVal.startsWith("t:")) body.baseline = baselineVal.slice(2);
        else if (baselineVal.startsWith("d:")) body.baseline_dir = baselineVal.slice(2);
      }

      const scope = await apiFetch<PreviewScope>("/api/jobs/preview", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setPreview({ scope, body });
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const handleLaunch = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ id: string }>("/api/jobs", {
        method: "POST",
        body: JSON.stringify({ ...preview.body, revision: preview.scope.revision }),
      });
      const kind = preview.scope.kind;
      setPreview(null);
      onJobStarted(res.id, kind);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const handleQuickDemoSelfcheck = async () => {
    setBusy(true);
    try {
      const quickProbes =
        config.presets.find((p) => p.id === "quick")?.probes ??
        config.probes.slice(0, 12).map((p) => p.id);
      const body = { kind: "selfcheck" as const, protocols: ALL_PROTOCOLS, probes: quickProbes };
      const scope = await apiFetch<PreviewScope>("/api/jobs/preview", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const res = await apiFetch<{ id: string }>("/api/jobs", {
        method: "POST",
        body: JSON.stringify({ ...body, revision: scope.revision }),
      });
      onJobStarted(res.id, "selfcheck");
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const handleCancelJob = async () => {
    if (!activeJob || cancelling) return;
    setCancelling(true);
    try {
      await apiFetch(`/api/jobs/${activeJob.id}/cancel`, { method: "POST" });
      setConfirmCancel(false);
      notify(tr("已发送取消请求", "Cancellation requested"));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setCancelling(false);
    }
  };

  const live3DColumns = useMemo(
    () => [tr("通过率", "Pass Rate"), tr("差异占比", "Diff Rate"), tr("失败占比", "Fail Rate")],
    [tr]
  );

  const live3DRows = useMemo<Matrix3DRow[]>(() => {
    if (!activeJob) return [];
    const entries = Object.entries(activeJob.protoStats ?? {}) as [
      Protocol,
      { pass: number; diff: number; access: number; total: number },
    ][];
    if (entries.length === 0) {
      return ALL_PROTOCOLS.map((p) => ({
        key: p,
        label: PROTO_META[p].short,
        values: [null, null, null],
      }));
    }
    return entries.map(([p, s]) => ({
      key: p,
      label: PROTO_META[p].short,
      values:
        s.total > 0
          ? [
              Math.round((s.pass / s.total) * 100),
              Math.round((s.diff / s.total) * 100),
              Math.round((s.access / s.total) * 100),
            ]
          : [null, null, null],
    }));
  }, [activeJob]);

  // ---------- LIVE RUN COCKPIT ----------
  if (activeJob) {
    const pct =
      activeJob.total > 0
        ? Math.min(100, Math.round((activeJob.index / activeJob.total) * 100))
        : activeJob.status === "done"
          ? 100
          : 5;
    const isRunning = activeJob.status === "running";
    const totalDoneCount = Math.max(activeJob.index, activeJob.feed.length);
    const shownChips = activeJob.feed.slice(-180);

    return (
      <div className="space-y-5">
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className="xl:col-span-7 studio-card rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Activity className={`h-4 w-4 text-blue-600 ${isRunning ? "animate-pulse" : ""}`} />
                {tr("各协议实时表现 3D 分布", "Live 3D Protocol Matrix")}
              </h2>
              <span className="text-xs font-mono text-slate-500">
                {activeJob.stage || `${activeJob.index} / ${activeJob.total || "…"}`}
              </span>
            </div>
            <DataMatrix3D
              columns={live3DColumns}
              columnColorModes={LIVE_3D_MODES}
              rows={live3DRows}
              height={320}
              unit="%"
            />
          </div>

          <div className="xl:col-span-5 studio-card rounded-2xl p-6 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-slate-900">{modeLabel(activeJob.kind)}</span>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    isRunning
                      ? "bg-blue-50 text-blue-700 border border-blue-200"
                      : activeJob.status === "done"
                        ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                        : "bg-rose-50 text-rose-700 border border-rose-200"
                  }`}
                >
                  {getJobStatusLabel(lang, activeJob.status)}
                </span>
              </div>

              <div>
                <div className="flex items-baseline justify-between mb-2">
                  <span className="text-4xl font-extrabold text-slate-900 tabular-nums">{pct}%</span>
                  <span className="text-sm font-mono text-slate-500 tabular-nums">
                    {activeJob.index} / {activeJob.total || "…"}
                  </span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-blue-600 transition-[width] duration-300 ease-out"
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-xl bg-emerald-50 border border-emerald-200/80 p-3">
                  <div className="text-xs text-emerald-700 font-medium">{tr("目标通过", "Passed")}</div>
                  <div className="mt-1 text-2xl font-bold tabular-nums text-emerald-700">
                    {activeJob.stats.pass + activeJob.stats.expected}
                  </div>
                </div>
                <div className="rounded-xl bg-amber-50 border border-amber-200/80 p-3">
                  <div className="text-xs text-amber-700 font-medium">{tr("差异", "Differences")}</div>
                  <div className="mt-1 text-2xl font-bold tabular-nums text-amber-700">{activeJob.stats.diff}</div>
                </div>
                <div className="rounded-xl bg-rose-50 border border-rose-200/80 p-3">
                  <div className="text-xs text-rose-700 font-medium">{tr("接入失败", "Access Failed")}</div>
                  <div className="mt-1 text-2xl font-bold tabular-nums text-rose-700">{activeJob.stats.access}</div>
                </div>
                <div className="rounded-xl bg-slate-50 border border-slate-200 p-3">
                  <div className="text-xs text-slate-600 font-medium">{tr("跳过 / 观察", "Skipped / Obs.")}</div>
                  <div className="mt-1 text-2xl font-bold tabular-nums text-slate-700">{activeJob.stats.skip}</div>
                </div>
              </div>
              {activeJob.error && (
                <div className="rounded-xl bg-rose-50 border border-rose-200 px-3.5 py-2.5 text-xs text-rose-700 leading-relaxed">
                  {activeJob.error}
                </div>
              )}
            </div>

            <div className="flex gap-2.5">
              {isRunning ? (
                <button
                  type="button"
                  onClick={() => setConfirmCancel(true)}
                  className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm font-semibold text-rose-700 hover:bg-rose-100 cursor-pointer"
                >
                  <Square className="h-4 w-4 fill-current" />
                  {tr("取消测试", "Cancel Run")}
                </button>
              ) : (
                <>
                  {activeJob.report && (
                    <button
                      type="button"
                      onClick={() => onOpenReport(activeJob.report!)}
                      className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 cursor-pointer"
                    >
                      <BarChart3 className="h-4 w-4" />
                      {tr("打开报告", "Open Report")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onJobReset}
                    className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    {tr("新建测试", "New Run")}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className="xl:col-span-7 studio-card rounded-2xl p-5">
            <div className="flex items-center justify-between gap-2 mb-3">
              <h3 className="text-sm font-bold text-slate-900">
                {tr(`已完成探针 (${totalDoneCount})`, `Completed Probes (${totalDoneCount})`)}
              </h3>
              {totalDoneCount > shownChips.length && (
                <span className="text-[11px] text-slate-500">
                  {tr(`仅显示最近 ${shownChips.length} 条`, `Showing latest ${shownChips.length}`)}
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-60 overflow-y-auto pr-1">
              {shownChips.map((ev, idx) => {
                const cls = ev.skipped
                  ? "bg-slate-100 text-slate-500 border-slate-200"
                  : ev.verdict === "pass" || ev.verdict === "expected"
                    ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                    : ev.verdict === "difference"
                      ? "bg-amber-50 text-amber-700 border-amber-200"
                      : ev.verdict === "access"
                        ? "bg-rose-50 text-rose-700 border-rose-200"
                        : "bg-blue-50 text-blue-700 border-blue-200";
                const protoTag = ev.protocol ? PROTO_META[ev.protocol]?.short : "";
                return (
                  <span
                    key={`${ev.phase ?? ""}-${ev.probe_id}-${ev.protocol}-${idx}`}
                    title={`${ev.target ?? ""} · ${protoTag} · ${ev.probe_id}`}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-mono font-medium ${cls}`}
                  >
                    <span>{ev.probe_id}</span>
                    {protoTag && <span className="opacity-65 text-[10px]">{protoTag}</span>}
                  </span>
                );
              })}
            </div>
          </div>

          <div className="xl:col-span-5 studio-card rounded-2xl p-5">
            <h3 className="text-sm font-bold text-slate-900 mb-3">{tr("实时流水", "Live Feed")}</h3>
            <div className="space-y-1.5 max-h-60 overflow-y-auto font-mono text-xs pr-1">
              {activeJob.feed
                .slice(-30)
                .reverse()
                .map((ev, i) => (
                  <div
                    key={i}
                    className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 border border-slate-200/70"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {ev.skipped ? (
                        <span className="h-2 w-2 rounded-full bg-slate-400 shrink-0" />
                      ) : ev.verdict === "pass" || ev.verdict === "expected" ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                      ) : ev.verdict === "access" ? (
                        <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
                      ) : ev.verdict === "difference" ? (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                      ) : (
                        <span className="h-2 w-2 rounded-full bg-blue-500 shrink-0" />
                      )}
                      <span className="truncate font-semibold text-slate-800">{ev.probe_id}</span>
                      <span className="text-slate-400 truncate">
                        {ev.protocol ? PROTO_META[ev.protocol]?.short : ""}
                      </span>
                    </div>
                    <span className="shrink-0 text-slate-500">
                      {ev.skipped
                        ? tr("跳过", "Skip")
                        : ev.summary?.statuses?.map((s) => s || "ERR").join("→") ?? "OK"}
                    </span>
                  </div>
                ))}
            </div>
          </div>
        </div>

        <AnimatePresence>
          {confirmCancel && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !cancelling && setConfirmCancel(false)}
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="studio-card max-w-md w-full rounded-2xl p-6 space-y-4"
              >
                <h3 className="text-base font-bold text-slate-900">{tr("取消当前测试？", "Cancel active run?")}</h3>
                <p className="text-sm text-slate-600">
                  {tr("已完成用例将保留并生成报告。", "Completed probes will be saved into a partial report.")}
                </p>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={cancelling}
                    onClick={() => setConfirmCancel(false)}
                    className="rounded-xl border border-slate-200 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                  >
                    {tr("继续运行", "Keep Running")}
                  </button>
                  <button
                    type="button"
                    disabled={cancelling}
                    onClick={handleCancelJob}
                    className="rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                  >
                    {cancelling ? tr("取消中…", "Cancelling…") : tr("确认取消", "Confirm Cancel")}
                  </button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  }

  // ---------- SCOPE CONFIRMATION ----------
  if (preview) {
    const { scope } = preview;
    const candidateCount = scope.entries?.length ?? 0;
    const executableProbes = scope.entries?.filter((e) => e.target > 0).length ?? 0;
    const targetRuns = scope.counts?.target ?? 0;
    const totalRouteRuns = (scope.routes ?? []).reduce((acc, r) => acc + r.runs, 0);
    const baselineRuns = Math.max(0, totalRouteRuns - targetRuns);
    const fixedHttp = scope.counts?.fixed_requests ?? 0;
    const estUsd = scope.cost_estimate?.selfcheck
      ? "$0.00 (Mock)"
      : ((scope.cost_estimate?.priced_routes ?? 0) > 0 || scope.cost_estimate?.priced) &&
          scope.cost_estimate?.usd?.expected
        ? formatUsd(scope.cost_estimate.usd.expected.total_usd)
        : tr("未填单价", "Unpriced");

    const agentTitle = scope.agent ? config.agent_eval_agents?.[scope.agent]?.title ?? scope.agent : "—";
    const scenarioTitle = scope.scenario
      ? getEvalScenarioTitle(lang, scope.scenario, config.agent_eval?.[scope.scenario]?.title)
      : "—";

    return (
      <div className="studio-card rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-xl font-bold text-slate-900">{tr("确认测试范围", "Confirm Run Scope")}</h2>
          <button
            type="button"
            onClick={() => setPreview(null)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            <ArrowLeft className="h-4 w-4" />
            {tr("返回", "Back")}
          </button>
        </div>

        {scope.kind === "agent_eval" ? (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
              <div className="text-xs text-slate-500">{tr("客户端", "Client")}</div>
              <div className="mt-1 text-base font-bold text-slate-900">{agentTitle}</div>
              <div className="mt-0.5 text-xs text-slate-500 truncate">{scenarioTitle}</div>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
              <div className="text-xs text-slate-500">{tr("协议", "Protocol")}</div>
              <div className="mt-1 text-lg font-bold text-slate-900">
                {scope.protocol ? PROTO_META[scope.protocol]?.short : "—"}
              </div>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
              <div className="text-xs text-slate-500">{tr("运行环境", "Runtime")}</div>
              <div className="mt-1 text-lg font-bold text-slate-900">
                {scope.runtime === "vm" ? tr("内置 Linux VM", "Built-in Linux VM") : "Docker"}
              </div>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
              <div className="text-xs text-slate-500">{tr("预估费用", "Est. Cost")}</div>
              <div className="mt-1 text-lg font-bold text-slate-900">{estUsd}</div>
            </div>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
                <div className="text-xs text-slate-500">{tr("可执行 / 候选探针", "Runnable / Candidate Probes")}</div>
                <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {executableProbes} <span className="text-sm font-normal text-slate-400">/ {candidateCount}</span>
                </div>
              </div>
              <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
                <div className="text-xs text-slate-500">{tr("总执行次数", "Total Executions")}</div>
                <div className="mt-1 text-2xl font-extrabold text-blue-600 tabular-nums">
                  {totalRouteRuns || targetRuns}
                </div>
                {baselineRuns > 0 && (
                  <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
                    {tr(`目标 ${targetRuns} + 基线 ${baselineRuns}`, `Target ${targetRuns} + Baseline ${baselineRuns}`)}
                  </div>
                )}
              </div>
              <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
                <div className="text-xs text-slate-500">{tr("固定 HTTP 请求数", "Fixed HTTP Requests")}</div>
                <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">
                  {fixedHttp}
                  {scope.counts?.adaptive_runs ? (
                    <span className="text-xs font-normal text-slate-500">
                      {" "}
                      +{scope.counts.adaptive_runs} {tr("多轮", "multi-turn")}
                    </span>
                  ) : null}
                </div>
              </div>
              <div className="rounded-xl bg-slate-50 border border-slate-200 p-4">
                <div className="text-xs text-slate-500">{tr("预估费用", "Est. Cost")}</div>
                <div className="mt-1 text-2xl font-extrabold text-slate-900 tabular-nums">{estUsd}</div>
              </div>
            </div>

            {targetRuns === 0 && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-700 flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                {tr("当前配置没有可执行的探针组合。", "No runnable probe combinations for current settings.")}
              </div>
            )}

            {scope.routes && scope.routes.length > 0 && (
              <div className="overflow-x-auto rounded-xl border border-slate-200">
                <table className="w-full text-sm text-left">
                  <thead className="bg-slate-50 text-xs text-slate-500 border-b border-slate-200">
                    <tr>
                      <th className="px-4 py-2.5 font-semibold">{tr("目标", "Target")}</th>
                      <th className="px-4 py-2.5 font-semibold">{tr("协议 / 模型", "Protocol / Model")}</th>
                      <th className="px-4 py-2.5 font-semibold text-right">{tr("执行", "Run")}</th>
                      <th className="px-4 py-2.5 font-semibold text-right">{tr("跳过", "Skip")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {scope.routes.map((rt, idx) => (
                      <tr key={idx}>
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900">{rt.name}</div>
                          {rt.url && <div className="text-xs font-mono text-slate-500">{rt.url}</div>}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1.5 font-medium text-slate-800">
                            <span
                              className="h-2 w-2 rounded-full shrink-0"
                              style={{ backgroundColor: PROTO_META[rt.protocol]?.hex }}
                            />
                            {PROTO_META[rt.protocol]?.name}
                          </div>
                          <div className="text-xs font-mono text-slate-500">
                            {rt.model || tr("未配置模型", "No model")}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-bold text-emerald-700 tabular-nums">
                          {rt.runs}
                        </td>
                        <td className="px-4 py-3 text-right text-xs text-slate-500">
                          {rt.skipped === 0
                            ? "0"
                            : Object.entries(rt.skips)
                                .map(([reason, n]) => `${translateSkipReasonByLang(lang, reason, protoShortName)} (${n})`)
                                .join(" · ")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        <div className="flex justify-end gap-3 pt-1">
          <button
            type="button"
            onClick={() => setPreview(null)}
            className="rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
          >
            {tr("修改配置", "Edit Config")}
          </button>
          <button
            type="button"
            disabled={busy || (scope.kind !== "agent_eval" && targetRuns === 0)}
            onClick={handleLaunch}
            className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
          >
            <Rocket className="h-4 w-4" />
            {busy ? tr("启动中…", "Starting…") : tr("开始运行", "Start Run")}
          </button>
        </div>
      </div>
    );
  }

  // ---------- MAIN 4K-ADAPTIVE WORKSPACE ----------
  const agentOptions = Object.entries(config.agent_eval_agents ?? {});
  const agentLevels = currentAgentMeta?.levels ?? ["default"];

  const featuredPresets = config.presets.filter((p) =>
    ["compatibility", "quick", "compatibility-full"].includes(p.id)
  );
  const otherPresets = config.presets.filter(
    (p) => !["compatibility", "quick", "compatibility-full"].includes(p.id)
  );

  const currentScenarioTitle = getEvalScenarioTitle(lang, scenarioId, config.agent_eval?.[scenarioId]?.title);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-8 xl:col-span-8 2xl:col-span-9 studio-card rounded-2xl p-6 space-y-6">
        {/* Mode Switcher */}
        <div className="grid grid-cols-3 gap-2 p-1 rounded-xl bg-slate-100 border border-slate-200/80">
          {[
            { id: "run" as const, icon: Rocket, title: modeLabel("run") },
            { id: "agent_eval" as const, icon: Terminal, title: modeLabel("agent_eval") },
            { id: "selfcheck" as const, icon: FlaskConical, title: modeLabel("selfcheck") },
          ].map((item) => {
            const Icon = item.icon;
            const disabled = item.id === "agent_eval" && !config.agent_eval;
            const active = mode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                onClick={() => setMode(item.id)}
                className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-sm font-semibold transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  active
                    ? "bg-white text-blue-700 shadow-xs border border-slate-200/90"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.title}</span>
              </button>
            );
          })}
        </div>

        {/* Target Section */}
        {mode !== "selfcheck" && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-bold text-slate-900">{tr("目标网关", "Target Gateway")}</span>
              <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setSource("inline")}
                  className={`px-3 py-1 rounded-md font-medium cursor-pointer ${
                    source === "inline" ? "bg-white text-blue-700 shadow-xs" : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {tr("临时填写", "Quick Entry")}
                </button>
                <button
                  type="button"
                  onClick={() => setSource("saved")}
                  className={`px-3 py-1 rounded-md font-medium cursor-pointer ${
                    source === "saved" ? "bg-white text-blue-700 shadow-xs" : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {tr(`已保存 (${config.targets.length})`, `Saved (${config.targets.length})`)}
                </button>
              </div>
            </div>

            {source === "inline" ? (
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-3 rounded-xl bg-slate-50 border border-slate-200/90 p-4">
                <div className="xl:col-span-5 space-y-1">
                  <label className="text-xs font-medium text-slate-600">
                    Base URL <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="url"
                    value={quickUrl}
                    onChange={(e) => setQuickUrl(e.target.value)}
                    placeholder="https://api.example.com"
                    className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/15"
                  />
                </div>
                <div className="xl:col-span-3 space-y-1">
                  <label className="text-xs font-medium text-slate-600">
                    {tr("API Key（选填）", "API Key (Optional)")}
                  </label>
                  <div className="relative">
                    <input
                      type={showKey ? "text" : "password"}
                      value={quickKey}
                      onChange={(e) => setQuickKey(e.target.value)}
                      placeholder="sk-..."
                      autoComplete="off"
                      className="w-full rounded-xl border border-slate-300 bg-white pl-3 pr-9 py-2 text-sm font-mono text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/15"
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      aria-label={showKey ? tr("隐藏 API Key", "Hide API Key") : tr("显示 API Key", "Show API Key")}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                <div className="xl:col-span-4 space-y-1">
                  <label className="text-xs font-medium text-slate-600">
                    Model ID <span className="text-rose-500">*</span>
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={quickModel}
                      onChange={(e) => setQuickModel(e.target.value)}
                      placeholder={tr("输入或拉取模型 ID", "Enter or fetch model ID")}
                      className="w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/15"
                    />
                    <button
                      type="button"
                      disabled={fetchingModels}
                      onClick={handleFetchModels}
                      className="shrink-0 inline-flex items-center gap-1 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${fetchingModels ? "animate-spin" : ""}`} />
                      {tr("拉取", "Fetch")}
                    </button>
                  </div>
                </div>

                {modelsList.length > 0 && (
                  <div className="xl:col-span-12 flex items-center gap-2 pt-0.5">
                    <span className="text-[11px] font-medium text-slate-500 shrink-0">
                      {tr(`已拉取 (${modelsList.length})：`, `Fetched (${modelsList.length}):`)}
                    </span>
                    <select
                      value={modelsList.includes(quickModel) ? quickModel : ""}
                      onChange={(e) => {
                        if (e.target.value) applyModelSelection(e.target.value);
                      }}
                      className="flex-1 min-w-0 max-w-md rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-mono text-slate-800"
                    >
                      <option value="">{tr("选择已拉取的模型…", "Select a fetched model…")}</option>
                      {modelsList.map((m) => (
                        <option key={m} value={m}>
                          {m}
                          {fetchedPricingMap[m]?.prompt != null ? ` ($${fetchedPricingMap[m]!.prompt}/1M)` : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="xl:col-span-12 flex justify-end">
                  <button
                    type="button"
                    disabled={savingTarget}
                    onClick={handleSaveInlineTarget}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700 disabled:opacity-50 cursor-pointer"
                  >
                    <BookmarkPlus className="h-3.5 w-3.5" />
                    {savingTarget ? tr("保存中…", "Saving…") : tr("存为常用目标", "Save as Target")}
                  </button>
                </div>
              </div>
            ) : mode === "agent_eval" ? (
              eligibleAgentTargets.length > 0 ? (
                <select
                  value={agentTarget}
                  onChange={(e) => setAgentTarget(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900"
                >
                  <option value="">
                    {tr(
                      `选择支持 ${protoShortName(currentAgentMeta?.protocol)} 的目标…`,
                      `Select a target supporting ${protoShortName(currentAgentMeta?.protocol)}…`
                    )}
                  </option>
                  {eligibleAgentTargets.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name} · {t.models[currentAgentMeta!.protocol]}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-800 flex items-center justify-between">
                  <span>
                    {tr(
                      `暂无配置 ${protoShortName(currentAgentMeta?.protocol)} 的目标`,
                      `No target configured for ${protoShortName(currentAgentMeta?.protocol)}`
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={onGoTargets}
                    className="font-semibold underline hover:text-amber-950 cursor-pointer"
                  >
                    {tr("去配置", "Configure")}
                  </button>
                </div>
              )
            ) : config.targets.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2.5 max-h-48 overflow-y-auto">
                {config.targets.map((t) => {
                  const checked = selectedTargets.includes(t.name);
                  return (
                    <button
                      key={t.name}
                      type="button"
                      onClick={() => toggleTarget(t.name)}
                      className={`rounded-xl p-3 text-left border transition cursor-pointer ${
                        checked
                          ? "border-blue-500 bg-blue-50/70"
                          : "border-slate-200 bg-white hover:border-slate-300"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-sm text-slate-900 truncate min-w-0">{t.name}</span>
                        <span
                          className={`h-4 w-4 shrink-0 rounded flex items-center justify-center border ${
                            checked ? "bg-blue-600 border-blue-600 text-white" : "border-slate-300"
                          }`}
                        >
                          {checked && <Check className="h-3 w-3" />}
                        </span>
                      </div>
                      <div className="mt-1 text-xs font-mono text-slate-500 truncate">{t.base_url}</div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-500 flex items-center justify-between">
                <span>{tr("暂无已保存目标", "No saved targets yet")}</span>
                <button
                  type="button"
                  onClick={onGoTargets}
                  className="text-blue-600 font-semibold hover:underline cursor-pointer"
                >
                  {tr("添加目标 →", "Add Target →")}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Protocols OR Agent Eval */}
        {mode === "agent_eval" ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-600">{tr("客户端", "CLI Client")}</label>
              <select
                value={agentId}
                onChange={(e) => {
                  const next = e.target.value;
                  setAgentId(next);
                  const lvs = config.agent_eval_agents?.[next]?.levels ?? ["default"];
                  if (!lvs.includes(agentLevel)) setAgentLevel("default");
                  setAgentTarget("");
                }}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                {agentOptions.map(([id, a]) => (
                  <option key={id} value={id}>
                    {a.title} ({PROTO_META[a.protocol]?.short})
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-600">{tr("任务场景", "Task Scenario")}</label>
              <select
                value={scenarioId}
                onChange={(e) => setScenarioId(e.target.value)}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                {Object.entries(config.agent_eval ?? {}).map(([id, sc]) => (
                  <option key={id} value={id}>
                    {getEvalScenarioTitle(lang, id, sc.title)}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-600">{tr("Thinking 等级", "Thinking Level")}</label>
              <select
                value={agentLevel}
                onChange={(e) => setAgentLevel(e.target.value)}
                className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
              >
                {agentLevels.map((lv) => (
                  <option key={lv} value={lv}>
                    {getLevelLabel(lang, lv)}
                  </option>
                ))}
              </select>
            </div>
          </div>
        ) : (
          <>
            <div className="space-y-2.5">
              <span className="text-sm font-bold text-slate-900">{tr("测试协议", "Protocols")}</span>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {protocolChoices.map(({ protocol, enabled, checked, note }) => {
                  const meta = PROTO_META[protocol];
                  return (
                    <button
                      key={protocol}
                      type="button"
                      disabled={!enabled}
                      onClick={() => toggleProtocol(protocol)}
                      className={`rounded-xl px-3.5 py-2.5 text-left border transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        checked
                          ? "border-blue-500 bg-blue-50/70"
                          : "border-slate-200 bg-white hover:border-slate-300"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="flex items-center gap-1.5 text-sm font-bold text-slate-900 min-w-0">
                          <span
                            className="h-2.5 w-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: meta.hex }}
                          />
                          <span className="truncate">{meta.short}</span>
                        </span>
                        {checked && <Check className="h-4 w-4 shrink-0 text-blue-600" />}
                      </div>
                      {note && <div className="mt-0.5 text-[11px] text-slate-500">{note}</div>}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-slate-900">{tr("探针范围", "Probe Suite")}</span>
                <span className="text-xs font-mono font-semibold text-blue-600">
                  {selectedProbeIds.length} {tr("项", "probes")}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {featuredPresets.map((ps) => {
                  const active = presetId === ps.id;
                  const badge = getSuiteBadge(lang, ps.id);
                  return (
                    <button
                      key={ps.id}
                      type="button"
                      onClick={() => setPresetId(ps.id)}
                      className={`rounded-xl p-3.5 text-left border transition cursor-pointer ${
                        active
                          ? "border-blue-500 bg-blue-50/70"
                          : "border-slate-200 bg-white hover:border-slate-300"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold text-slate-900 truncate">
                          {getPresetTitle(lang, ps.id, ps.title, !!badge)}
                        </span>
                        {badge && (
                          <span className="shrink-0 rounded-md bg-blue-100 px-1.5 py-0.5 text-[11px] font-semibold text-blue-700">
                            {badge}
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 text-xs font-mono text-slate-500">
                        {ps.probes.length} {tr("探针", "probes")}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {otherPresets.map((ps) => (
                  <button
                    key={ps.id}
                    type="button"
                    onClick={() => setPresetId(ps.id)}
                    className={`rounded-full px-3 py-1 text-xs font-medium border transition cursor-pointer ${
                      presetId === ps.id
                        ? "border-blue-500 bg-blue-50 text-blue-700 font-semibold"
                        : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                    }`}
                  >
                    {getPresetTitle(lang, ps.id, ps.title)} ({ps.probes.length})
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setPresetId("custom")}
                  className={`rounded-full px-3 py-1 text-xs font-medium border transition cursor-pointer ${
                    presetId === "custom"
                      ? "border-blue-500 bg-blue-50 text-blue-700 font-semibold"
                      : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                  }`}
                >
                  {tr("自定义", "Custom")}
                </button>
              </div>

              {presetId === "custom" && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={maxCost}
                      onChange={(e) => setMaxCost(e.target.value as "zero" | "low" | "high")}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    >
                      <option value="zero">{tr("零成本", "Zero Cost")}</option>
                      <option value="low">{tr("低成本", "Low Cost")}</option>
                      <option value="high">{tr("高成本（全部）", "All (Incl. High Cost)")}</option>
                    </select>
                    <input
                      type="search"
                      value={customSearch}
                      onChange={(e) => setCustomSearch(e.target.value)}
                      placeholder={tr("搜索探针 ID / 标题", "Search probe ID / title")}
                      className="flex-1 min-w-[160px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        if (!customSearch.trim()) {
                          setCustomProbes(null);
                        } else {
                          const next = new Set(customProbes ?? config.probes.map((x) => x.id));
                          for (const p of filteredCustomProbes) next.add(p.id);
                          setCustomProbes(next);
                        }
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      {customSearch.trim() ? tr("全选匹配", "Select Matched") : tr("全选", "Select All")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (!customSearch.trim()) {
                          setCustomProbes(new Set());
                        } else {
                          const next = new Set(customProbes ?? config.probes.map((x) => x.id));
                          for (const p of filteredCustomProbes) next.delete(p.id);
                          setCustomProbes(next);
                        }
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      {customSearch.trim() ? tr("清空匹配", "Clear Matched") : tr("清空", "Clear")}
                    </button>
                  </div>
                  <div className="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-1.5">
                    {filteredCustomProbes.slice(0, 120).map((p) => {
                      const on = !customProbes || customProbes.has(p.id);
                      return (
                        <label
                          key={p.id}
                          className="flex items-center gap-2 rounded-lg px-2 py-1 text-xs hover:bg-white cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={on}
                            onChange={(e) => {
                              const next = new Set(customProbes ?? config.probes.map((x) => x.id));
                              if (e.target.checked) next.add(p.id);
                              else next.delete(p.id);
                              setCustomProbes(next);
                            }}
                            className="accent-blue-600 shrink-0"
                          />
                          <span className="font-mono text-blue-700 shrink-0">{p.id}</span>
                          <span className="truncate text-slate-600">{p.title}</span>
                        </label>
                      );
                    })}
                  </div>
                  {filteredCustomProbes.length > 120 && (
                    <div className="text-[11px] text-slate-500">
                      {tr(
                        `仅展示前 120 / 共 ${filteredCustomProbes.length} 项，输入关键词可快速缩小范围。`,
                        `Showing first 120 of ${filteredCustomProbes.length}. Filter by keyword to narrow down.`
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {/* Advanced Settings */}
        {mode === "run" && (
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="w-full flex items-center justify-between px-4 py-2.5 text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5">
                <Sliders className="h-3.5 w-3.5" />
                {tr("高级设置（基线 · 并发 · 单价）", "Advanced (Baseline · Concurrency · Pricing)")}
              </span>
              {showAdvanced ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
            {showAdvanced && (
              <div className="p-4 border-t border-slate-200 space-y-4 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                  <div className="space-y-1">
                    <span className="text-slate-600">{tr("基线对照", "Baseline Comparison")}</span>
                    <select
                      value={baselineVal}
                      onChange={(e) => {
                        setBaselineVal(e.target.value);
                        storeSet("baseline", e.target.value);
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-slate-900"
                    >
                      <option value="">{tr("无基线", "None")}</option>
                      {config.targets.map((t) => (
                        <option key={`t:${t.name}`} value={`t:${t.name}`}>
                          {tr("实时 · ", "Live · ")}{t.name}
                        </option>
                      ))}
                      {baselines.map((b) => (
                        <option key={`d:${b.name}`} value={`d:${b.name}`}>
                          {tr("快照 · ", "Snapshot · ")}{b.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <span className="text-slate-600">{tr("并发数 (1–16)", "Concurrency (1–16)")}</span>
                    <input
                      type="number"
                      min={1}
                      max={16}
                      value={concurrencyText}
                      onChange={(e) => {
                        setConcurrencyText(e.target.value);
                        const parsed = Number(e.target.value);
                        if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 16) {
                          setConcurrency(Math.round(parsed));
                          storeSet("concurrency", Math.round(parsed));
                        }
                      }}
                      onBlur={() => {
                        const clamped = Math.max(1, Math.min(16, Math.round(Number(concurrencyText) || 4)));
                        setConcurrency(clamped);
                        setConcurrencyText(String(clamped));
                        storeSet("concurrency", clamped);
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-mono text-slate-900"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-slate-700 self-end pb-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={groupTest}
                      onChange={(e) => {
                        setGroupTest(e.target.checked);
                        storeSet("groupTest", e.target.checked);
                      }}
                      className="accent-blue-600"
                    />
                    {tr("合并 Schema 探针", "Group Schema Probes")}
                  </label>
                </div>

                {source === "inline" ? (
                  <div className="space-y-1.5 pt-1 border-t border-slate-200/80">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-600 font-medium">
                        {tr("费用单价（USD / 1M tokens，选填）", "Pricing (USD / 1M tokens, Optional)")}
                      </span>
                      {hasPricing(parsePricingDraft(quickPricing)) && (
                        <button
                          type="button"
                          onClick={() => {
                            const empty = { prompt: "", completions: "", cache_read: "", cache_write: "" };
                            setQuickPricing(empty);
                            storeSet("quick_pricing", empty);
                          }}
                          className="text-[11px] text-slate-400 hover:text-slate-700 cursor-pointer"
                        >
                          {tr("清空单价", "Clear")}
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {(
                        [
                          ["prompt", tr("输入 (Prompt)", "Input (Prompt)")],
                          ["completions", tr("输出 (Output)", "Output")],
                          ["cache_read", tr("缓存读", "Cache Read")],
                          ["cache_write", tr("缓存写", "Cache Write")],
                        ] as const
                      ).map(([k, label]) => (
                        <div key={k} className="space-y-1">
                          <label className="text-[11px] text-slate-500">{label}</label>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={quickPricing[k] ?? ""}
                            onChange={(e) => {
                              const next = { ...quickPricing, [k]: e.target.value };
                              setQuickPricing(next);
                              storeSet("quick_pricing", next);
                            }}
                            placeholder="0.00"
                            className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-slate-900"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="pt-1 border-t border-slate-200/80 text-[11px] text-slate-500 flex items-center justify-between">
                    <span>
                      {tr(
                        "已保存目标的费用单价请在「目标」页面按模型配置。",
                        "Configure per-model pricing for saved targets on the Targets page."
                      )}
                    </span>
                    <button
                      type="button"
                      onClick={onGoTargets}
                      className="text-blue-600 font-semibold hover:underline cursor-pointer"
                    >
                      {tr("去配置单价 →", "Configure Pricing →")}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right Sticky Execution Summary Sidebar */}
      <div className="lg:col-span-4 xl:col-span-4 2xl:col-span-3 space-y-4 lg:sticky lg:top-20">
        <div className="studio-card rounded-2xl p-5 space-y-4">
          <h3 className="text-sm font-bold text-slate-900">{tr("当前配置概览", "Run Summary")}</h3>

          <dl className="space-y-2.5 text-sm">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-slate-500 shrink-0">{tr("测试模式", "Mode")}</dt>
              <dd className="font-semibold text-slate-900 truncate">{modeLabel(mode)}</dd>
            </div>
            {mode === "agent_eval" ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 shrink-0">{tr("客户端", "Client")}</dt>
                  <dd className="font-semibold text-slate-900 truncate">
                    {currentAgentMeta?.title ?? agentId}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 shrink-0">{tr("协议", "Protocol")}</dt>
                  <dd className="font-semibold text-slate-900 truncate">
                    {protoShortName(currentAgentMeta?.protocol)}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 shrink-0">{tr("任务场景", "Scenario")}</dt>
                  <dd className="font-medium text-slate-800 truncate max-w-[160px]" title={currentScenarioTitle}>
                    {currentScenarioTitle}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 shrink-0">Thinking</dt>
                  <dd className="font-mono text-xs font-semibold text-slate-700">
                    {getLevelLabel(lang, agentLevel)}
                  </dd>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between">
                  <dt className="text-slate-500">{tr("已选协议", "Protocols")}</dt>
                  <dd className="font-mono font-semibold text-slate-900">
                    {effectiveProtocols.length} {tr("个", "")}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-slate-500">{tr("候选探针", "Candidate Probes")}</dt>
                  <dd className="font-mono font-bold text-blue-600">{selectedProbeIds.length}</dd>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {probeBreakdown.core > 0 && (
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">
                      {tr("核心", "Core")} {probeBreakdown.core}
                    </span>
                  )}
                  {probeBreakdown.platform > 0 && (
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">
                      {tr("平台", "Platform")} {probeBreakdown.platform}
                    </span>
                  )}
                  {probeBreakdown.auto > 0 && (
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">
                      {tr("字段", "Fields")} {probeBreakdown.auto}
                    </span>
                  )}
                  {probeBreakdown.high > 0 && (
                    <span className="rounded-md bg-amber-50 px-2 py-0.5 text-[11px] text-amber-700">
                      {tr("高成本", "High Cost")} {probeBreakdown.high}
                    </span>
                  )}
                </div>
              </>
            )}
          </dl>

          <button
            type="button"
            disabled={busy}
            onClick={handlePreview}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-5 py-3 text-sm font-bold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50 transition cursor-pointer"
          >
            {busy ? tr("计算中…", "Preparing…") : tr("确认范围并运行", "Review & Run")}
            <ArrowRight className="h-4 w-4" />
          </button>
        </div>

        {/* Quick Actions */}
        <div className="studio-card rounded-2xl p-4 space-y-2">
          <button
            type="button"
            disabled={busy}
            onClick={handleQuickDemoSelfcheck}
            className="w-full flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50/80 px-3.5 py-2.5 text-left hover:border-blue-300 hover:bg-blue-50/40 disabled:opacity-50 disabled:cursor-not-allowed transition cursor-pointer"
          >
            <span className="flex items-center gap-2 text-sm font-semibold text-slate-800">
              <FlaskConical className="h-4 w-4 text-emerald-600 shrink-0" />
              {tr("快速 Mock 自检", "Quick Mock Demo")}
            </span>
            <span className="text-xs text-slate-500">{tr("免 Key", "No Key")}</span>
          </button>

          {recentReportName && (
            <button
              type="button"
              onClick={() => onOpenReport(recentReportName)}
              className="w-full flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-left hover:border-blue-300 transition cursor-pointer"
            >
              <span className="flex items-center gap-2 text-sm font-semibold text-slate-800 min-w-0">
                <BarChart3 className="h-4 w-4 text-blue-600 shrink-0" />
                <span className="truncate">{tr("最近报告", "Latest Report")}</span>
              </span>
              <span className="text-xs font-mono text-slate-400 truncate max-w-[140px]">
                {recentReportName}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
