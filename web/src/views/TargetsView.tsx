import React, { useState } from "react";
import { Plus, Trash2, Check, Shield, Server, Eye, EyeOff, RefreshCw, ChevronDown, ChevronUp } from "lucide-react";
import type { ConfigPayload, Pricing, Protocol, TargetConfig } from "../types/api";
import {
  apiFetch,
  hasPricing,
  normalizeBaseUrlLocal,
  parsePricingDraft,
  PROTO_META,
  TARGET_PRESETS,
} from "../lib/api";
import { getTargetPresetText, useI18n } from "../lib/i18n";
import { useDialogBehavior } from "../lib/useDialogBehavior";

interface TargetsViewProps {
  config: ConfigPayload;
  onConfigUpdated: (cfg: ConfigPayload) => void;
  notify: (msg: string, isError?: boolean) => void;
}

const ALL_PROTOS: Protocol[] = [
  "openai_chat",
  "anthropic_messages",
  "openai_responses",
  "gemini_generate",
];

interface TargetDraft {
  isNew: boolean;
  name: string;
  base_url: string;
  protocols: Protocol[];
  models: Partial<Record<Protocol, string>>;
  paths: Partial<Record<Protocol, string>>;
  pricing: Partial<Record<Protocol, Record<string, string>>>;
  api_key_env: string;
  api_key: string;
  key_set?: boolean;
  anthropic_version: string;
  upstream_mock_url: string;
}

function emptyDraft(): TargetDraft {
  return {
    isNew: true,
    name: "",
    base_url: "",
    protocols: ["openai_chat"],
    models: {},
    paths: {},
    pricing: {},
    api_key_env: "",
    api_key: "",
    anthropic_version: "",
    upstream_mock_url: "",
  };
}

function fromTarget(t: TargetConfig): TargetDraft {
  const pr: TargetDraft["pricing"] = {};
  for (const p of ALL_PROTOS) {
    const x = t.pricing?.[p];
    if (x) {
      pr[p] = {
        prompt: x.prompt != null ? String(x.prompt) : "",
        completions: x.completions != null ? String(x.completions) : "",
        cache_read: x.cache_read != null ? String(x.cache_read) : "",
        cache_write: x.cache_write != null ? String(x.cache_write) : "",
      };
    }
  }
  return {
    isNew: false,
    name: t.name,
    base_url: t.base_url,
    protocols: [...t.protocols],
    models: { ...t.models },
    paths: { ...t.paths },
    pricing: pr,
    api_key_env: t.api_key_env ?? "",
    api_key: "",
    key_set: t.key_set,
    anthropic_version: t.anthropic_version ?? "",
    upstream_mock_url: t.upstream_mock?.journal_url ?? "",
  };
}

export const TargetsView: React.FC<TargetsViewProps> = ({
  config,
  onConfigUpdated,
  notify,
}) => {
  const { lang, tr } = useI18n();
  const [draft, setDraft] = useState<TargetDraft | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [fetchingProto, setFetchingProto] = useState<Protocol | null>(null);
  const [fetchedModels, setFetchedModels] = useState<Partial<Record<Protocol, string[]>>>({});
  const [saving, setSaving] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useDialogBehavior(!!deleteConfirm, () => {
    if (!deleting) setDeleteConfirm(null);
  });

  const applyPreset = (key: string) => {
    const ps = TARGET_PRESETS[key];
    if (!ps) return;
    const existing = new Set(config.targets.map((t) => t.name));
    let uniqueName = ps.name;
    for (let i = 2; existing.has(uniqueName); i++) uniqueName = `${ps.name}-${i}`;
    setShowKey(false);
    setFetchedModels({});
    setDraft({
      ...emptyDraft(),
      name: uniqueName,
      base_url: ps.base_url,
      protocols: [...ps.protocols],
      models: { ...ps.models },
      paths: { ...ps.paths },
      api_key_env: ps.api_key_env,
      anthropic_version: ps.anthropic_version ?? "",
    });
  };

  const handleFetchModelsForProto = async (p: Protocol) => {
    if (!draft) return;
    const rawUrl = draft.base_url.trim();
    if (!/^https?:\/\//i.test(rawUrl)) return notify(tr("请先填写有效的 Base URL", "Enter a valid Base URL first"), true);
    setFetchingProto(p);
    try {
      const res = await apiFetch<{
        ok: boolean;
        models?: string[];
        model_pricing?: Record<string, Pricing>;
        normalized_base_url?: string;
        error?: string;
      }>("/api/probe-models", {
        method: "POST",
        body: JSON.stringify({
          base_url: rawUrl,
          api_key: draft.api_key.trim(),
          target: draft.isNew ? undefined : draft.name,
          protocol: p,
        }),
      });
      if (!res.ok) {
        notify(`${tr("拉取失败：", "Fetch failed: ")}${res.error || tr("未知错误", "Unknown error")}`, true);
        return;
      }
      const list = res.models ?? [];
      setFetchedModels((prev) => ({ ...prev, [p]: list }));
      setDraft((prev) => {
        if (!prev) return prev;
        const nextUrl = res.normalized_base_url || prev.base_url;
        const chosenModel = prev.models[p]?.trim() || list[0] || "";
        const mp = chosenModel ? res.model_pricing?.[chosenModel] : undefined;
        const nextPricing = { ...prev.pricing };
        if (mp && !hasPricing(parsePricingDraft(nextPricing[p] ?? {}))) {
          nextPricing[p] = {
            prompt: mp.prompt != null ? String(mp.prompt) : "",
            completions: mp.completions != null ? String(mp.completions) : "",
            cache_read: mp.cache_read != null ? String(mp.cache_read) : "",
            cache_write: mp.cache_write != null ? String(mp.cache_write) : "",
          };
        }
        return {
          ...prev,
          base_url: nextUrl,
          models: chosenModel ? { ...prev.models, [p]: chosenModel } : prev.models,
          pricing: nextPricing,
        };
      });
      notify(tr(`已拉取 ${list.length} 个模型`, `Fetched ${list.length} models`));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setFetchingProto(null);
    }
  };

  const handleSave = async () => {
    if (!draft || saving) return;
    const name = draft.name.trim();
    if (!name) return notify(tr("请填写名称", "Enter a target name"), true);
    if (draft.isNew && config.targets.some((t) => t.name === name)) {
      return notify(
        tr(`已存在同名目标「${name}」，请更换名称或在列表中直接编辑`, `Target "${name}" already exists. Choose another name or edit it directly.`),
        true
      );
    }
    const rawUrl = draft.base_url.trim();
    if (!/^https?:\/\//i.test(rawUrl)) return notify(tr("Base URL 需以 http(s):// 开头", "Base URL must start with http(s)://"), true);
    if (!draft.protocols.length) return notify(tr("请至少勾选一个协议", "Enable at least one protocol"), true);
    const missingModel = draft.protocols.find((p) => !draft.models[p]?.trim());
    if (missingModel) {
      return notify(
        tr(`请填写 ${PROTO_META[missingModel].short} 的 Model ID`, `Enter a Model ID for ${PROTO_META[missingModel].short}`),
        true
      );
    }

    const { base_url } = normalizeBaseUrlLocal(rawUrl);
    const models: Partial<Record<Protocol, string>> = {};
    const paths: Partial<Record<Protocol, string>> = {};
    const pricing: Partial<Record<Protocol, Pricing>> = {};

    for (const p of draft.protocols) {
      const m = draft.models[p]?.trim();
      if (m) models[p] = m;
      const pt = draft.paths[p]?.trim();
      if (pt) paths[p] = pt;
      const cleaned = parsePricingDraft(draft.pricing[p] ?? {});
      if (hasPricing(cleaned)) pricing[p] = cleaned;
    }

    setSaving(true);
    try {
      const updated = await apiFetch<ConfigPayload>(`/api/targets/${encodeURIComponent(name)}`, {
        method: "PUT",
        body: JSON.stringify({
          base_url,
          protocols: draft.protocols,
          models,
          paths,
          ...(Object.keys(pricing).length ? { pricing } : {}),
          api_key_env: draft.api_key_env.trim(),
          api_key: draft.api_key,
          anthropic_version: draft.anthropic_version.trim(),
          upstream_mock_url: draft.upstream_mock_url.trim(),
        }),
      });
      onConfigUpdated(updated);
      setDraft(null);
      notify(tr(`已保存目标「${name}」`, `Saved target "${name}"`));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (name: string) => {
    if (deleting) return;
    setDeleting(true);
    try {
      const updated = await apiFetch<ConfigPayload>(`/api/targets/${encodeURIComponent(name)}`, { method: "DELETE" });
      onConfigUpdated(updated);
      if (draft && !draft.isNew && draft.name === name) setDraft(null);
      setDeleteConfirm(null);
      notify(tr(`已删除目标「${name}」`, `Deleted target "${name}"`));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), true);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left List */}
      <div className="lg:col-span-5 xl:col-span-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-900">
            {tr(`已配置目标 (${config.targets.length})`, `Saved Targets (${config.targets.length})`)}
          </h2>
          <button
            type="button"
            onClick={() => {
              setShowKey(false);
              setFetchedModels({});
              setDraft(emptyDraft());
            }}
            className="inline-flex items-center gap-1 rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-blue-700 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> {tr("新增", "New")}
          </button>
        </div>

        {config.targets.length > 0 ? (
          config.targets.map((t) => {
            const active = draft && !draft.isNew && draft.name === t.name;
            return (
              <div
                key={t.name}
                onClick={() => {
                  setShowKey(false);
                  setFetchedModels({});
                  setDraft(fromTarget(t));
                }}
                className={`studio-card studio-card-hover rounded-2xl p-4 space-y-2 cursor-pointer ${
                  active ? "ring-2 ring-blue-500" : ""
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      title={t.key_set ? tr("已配置 API Key", "API Key configured") : tr("未配置 API Key", "API Key not set")}
                      className={`h-2.5 w-2.5 rounded-full shrink-0 ${t.key_set ? "bg-emerald-500" : "bg-amber-500"}`}
                    />
                    <span className="font-bold text-sm text-slate-900 truncate">{t.name}</span>
                  </div>
                  <button
                    type="button"
                    title={tr("删除目标", "Delete target")}
                    aria-label={tr(`删除目标 ${t.name}`, `Delete target ${t.name}`)}
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteConfirm(t.name);
                    }}
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
                <div className="text-xs font-mono text-slate-500 truncate">{t.base_url}</div>
                <div className="flex flex-wrap gap-1.5">
                  {t.protocols.map((p) => (
                    <span
                      key={p}
                      className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                    >
                      <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ backgroundColor: PROTO_META[p]?.hex }} />
                      {PROTO_META[p]?.short}
                      {t.models?.[p] ? <span className="text-slate-400 font-mono text-[10px]">· {t.models[p]}</span> : null}
                    </span>
                  ))}
                </div>
              </div>
            );
          })
        ) : (
          <div className="studio-card rounded-2xl p-10 text-center space-y-2">
            <Server className="h-7 w-7 mx-auto text-slate-400" />
            <div className="font-semibold text-sm text-slate-700">{tr("暂无目标", "No targets yet")}</div>
          </div>
        )}
      </div>

      {/* Right Editor */}
      <div className="lg:col-span-7 xl:col-span-8 studio-card rounded-2xl p-6 space-y-5">
        <div className="space-y-2">
          <div className="text-xs font-bold text-slate-500">{tr("预设模板", "Templates")}</div>
          <div className="flex flex-wrap gap-2">
            {Object.entries(TARGET_PRESETS).map(([label, ps]) => {
              const tx = getTargetPresetText(lang, label, ps.badge);
              return (
                <button
                  key={label}
                  type="button"
                  onClick={() => applyPreset(label)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-blue-400 hover:bg-blue-50/50 cursor-pointer"
                >
                  {tx.label} <span className="text-[10px] text-slate-400">{tx.badge}</span>
                </button>
              );
            })}
          </div>
        </div>

        {draft ? (
          <div className="space-y-5 border-t border-slate-200 pt-5">
            <h2 className="text-base font-bold text-slate-900">
              {draft.isNew ? tr("新建目标", "New Target") : `${tr("编辑 · ", "Edit · ")}${draft.name}`}
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">
                  {tr("名称", "Name")} <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  disabled={!draft.isNew}
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="openrouter / my-gw"
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900 disabled:bg-slate-50"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">
                  Base URL <span className="text-rose-500">*</span>
                </label>
                <input
                  type="url"
                  value={draft.base_url}
                  onChange={(e) => setDraft({ ...draft, base_url: e.target.value })}
                  placeholder="https://api.example.com"
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 items-start">
              {ALL_PROTOS.map((p) => {
                const enabled = draft.protocols.includes(p);
                const meta = PROTO_META[p];
                const list = fetchedModels[p] ?? [];
                const pr = draft.pricing[p] ?? { prompt: "", completions: "", cache_read: "", cache_write: "" };
                return (
                  <div
                    key={p}
                    className={`rounded-xl border p-3.5 space-y-2.5 ${
                      enabled ? "border-blue-400 bg-blue-50/40" : "border-slate-200 bg-slate-50/60 opacity-80"
                    }`}
                  >
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...draft.protocols, p]
                            : draft.protocols.filter((x) => x !== p);
                          setDraft({ ...draft, protocols: next });
                        }}
                        className="accent-blue-600 shrink-0"
                      />
                      <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: meta.hex }} />
                      <span className="font-bold text-sm text-slate-900">{meta.name}</span>
                    </label>
                    {enabled && (
                      <div className="grid grid-cols-1 gap-2 pl-6">
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            value={draft.models[p] ?? ""}
                            onChange={(e) => setDraft({ ...draft, models: { ...draft.models, [p]: e.target.value } })}
                            placeholder="Model ID *"
                            className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-mono text-slate-900"
                          />
                          <button
                            type="button"
                            disabled={fetchingProto === p}
                            onClick={() => handleFetchModelsForProto(p)}
                            className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50 cursor-pointer"
                          >
                            <RefreshCw className={`h-3 w-3 ${fetchingProto === p ? "animate-spin" : ""}`} />
                            {tr("拉取", "Fetch")}
                          </button>
                        </div>
                        {list.length > 0 && (
                          <select
                            value={list.includes(draft.models[p] ?? "") ? draft.models[p] : ""}
                            onChange={(e) => {
                              if (e.target.value) setDraft({ ...draft, models: { ...draft.models, [p]: e.target.value } });
                            }}
                            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-mono text-slate-800"
                          >
                            <option value="">
                              {tr(`选择已拉取模型 (${list.length})…`, `Select fetched model (${list.length})…`)}
                            </option>
                            {list.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        )}
                        <input
                          type="text"
                          value={draft.paths[p] ?? ""}
                          onChange={(e) => setDraft({ ...draft, paths: { ...draft.paths, [p]: e.target.value } })}
                          placeholder={tr(`路径（默认 ${meta.defaultPath}）`, `Path (default ${meta.defaultPath})`)}
                          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-mono text-slate-900"
                        />
                        <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={pr.prompt ?? ""}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                pricing: { ...draft.pricing, [p]: { ...pr, prompt: e.target.value } },
                              })
                            }
                            placeholder={tr("输入 $/1M（选填）", "Input $/1M (opt)")}
                            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-mono text-slate-800"
                          />
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={pr.completions ?? ""}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                pricing: { ...draft.pricing, [p]: { ...pr, completions: e.target.value } },
                              })
                            }
                            placeholder={tr("输出 $/1M（选填）", "Output $/1M (opt)")}
                            className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-mono text-slate-800"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">
                  {tr("API Key（仅写入本地 .env）", "API Key (saved to local .env only)")}
                </label>
                <div className="relative">
                  <input
                    type={showKey ? "text" : "password"}
                    value={draft.api_key}
                    onChange={(e) => setDraft({ ...draft, api_key: e.target.value })}
                    placeholder={draft.key_set ? tr("已配置；留空不变", "Configured; leave blank to keep") : "sk-..."}
                    autoComplete="off"
                    className="w-full rounded-xl border border-slate-300 bg-white pl-3 pr-9 py-2 text-sm font-mono text-slate-900"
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
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600">{tr("环境变量名", "Env Var Name")}</label>
                <input
                  type="text"
                  value={draft.api_key_env}
                  onChange={(e) => setDraft({ ...draft, api_key_env: e.target.value })}
                  placeholder="<NAME>_API_KEY"
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-mono text-slate-900"
                />
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="w-full flex items-center justify-between px-3.5 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                <span>{tr("高级选项（anthropic-version · 上游 Mock 日志地址）", "Advanced (anthropic-version · Upstream Mock Journal URL)")}</span>
                {showAdvanced ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </button>
              {showAdvanced && (
                <div className="p-3.5 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="space-y-1">
                    <label className="text-slate-600">{tr("anthropic-version（选填）", "anthropic-version (Optional)")}</label>
                    <input
                      type="text"
                      value={draft.anthropic_version}
                      onChange={(e) => setDraft({ ...draft, anthropic_version: e.target.value })}
                      placeholder={tr("默认 2023-06-01", "Default 2023-06-01")}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-slate-900"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="text-slate-600">{tr("上游 Mock 日志地址（选填）", "Upstream Mock Journal URL (Optional)")}</label>
                    <input
                      type="url"
                      value={draft.upstream_mock_url}
                      onChange={(e) => setDraft({ ...draft, upstream_mock_url: e.target.value })}
                      placeholder="http://127.0.0.1:8787/__gwprobe/journal"
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-mono text-slate-900"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2.5">
              <button
                type="button"
                disabled={saving}
                onClick={() => setDraft(null)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                {tr("取消", "Cancel")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleSave}
                className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-5 py-2 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
              >
                <Check className="h-4 w-4" />
                {saving ? tr("保存中…", "Saving…") : tr("保存", "Save")}
              </button>
            </div>
          </div>
        ) : (
          <div className="border-t border-slate-200 pt-5 flex items-center gap-2.5 text-sm text-slate-600">
            <Shield className="h-4 w-4 text-emerald-600 shrink-0" />
            <span>
              {lang === "en" ? (
                <>
                  API keys are stored only in local <code className="text-blue-700">.env</code> and never echoed back in the UI.
                </>
              ) : (
                <>
                  API Key 仅保存在本机 <code className="text-blue-700">.env</code>，界面不回显明文。
                </>
              )}
            </span>
          </div>
        )}
      </div>

      {deleteConfirm && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4"
          onClick={() => !deleting && setDeleteConfirm(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="studio-card max-w-md w-full rounded-2xl p-6 space-y-4"
          >
            <h3 className="text-base font-bold text-slate-900">
              {tr(`删除「${deleteConfirm}」？`, `Delete "${deleteConfirm}"?`)}
            </h3>
            <p className="text-sm text-slate-600">
              {tr(
                "仅从 targets.yaml 移除，保留 .env 密钥与历史报告。",
                "Removes only from targets.yaml. Keys in .env and past reports are preserved."
              )}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteConfirm(null)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                {tr("取消", "Cancel")}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => handleDelete(deleteConfirm)}
                className="rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
              >
                {deleting ? tr("删除中…", "Deleting…") : tr("删除", "Delete")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
