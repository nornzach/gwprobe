import React, { createContext, useCallback, useContext, useEffect, useState } from "react";
import { storeGet, storeSet } from "./api";

export type Lang = "zh" | "en";

const PRESET_TITLES_EN: Record<string, string> = {
  compatibility: "Core Compatibility",
  "compatibility-full": "Deep Compatibility (Edge & Strict)",
  platform: "1P Platform Features (Optional)",
  "cross-protocol": "Cross-Protocol Translation",
  quick: "Quick Check",
  compact: "Low-Volume Quick Check",
  "agent:claude": "Claude Code Replay",
  "agent:codex": "Codex CLI Replay",
  "agent:opencode": "opencode Replay",
  "agent:pi": "pi Replay",
  "agent:cursor": "Cursor / Cline Replay",
  "agent:gemini": "Gemini CLI Replay",
  "agent:all": "All Agent Replays & Dialects",
  billing: "Billing Audit",
  identity: "Origin Attribution",
  boundaries: "Scale Boundaries",
  fields: "Field & Enum Acceptance",
  all: "All Probes (Incl. High Cost)",
};

const EVAL_SCENARIOS_EN: Record<string, string> = {
  "config-port": "Read config & write port",
  bugfix: "Fix failing unit tests",
  "count-lines": "Count lines in text files",
  math: "Compute & write answer",
  "multi-file-refactor": "Multi-file bugfix & regression",
  "multi-turn-session": "Multi-turn session resume",
  "multi-tool-parallel": "Multi-file read & script tools",
};

const SUITE_BADGE_MAP: Record<string, { zh: string; en: string }> = {
  compatibility: { zh: "推荐", en: "Recommended" },
  quick: { zh: "极速", en: "Fast" },
  "compatibility-full": { zh: "进阶", en: "Deep" },
  fields: { zh: "字段", en: "Fields" },
  all: { zh: "全量", en: "Full" },
};

const LEVEL_LABELS: Record<string, { zh: string; en: string }> = {
  default: { zh: "默认", en: "Default" },
  off: { zh: "关闭 (off)", en: "Off" },
  "disable-thinking": { zh: "关闭 (环境变量)", en: "Disabled (env)" },
  "thinking-tokens-0": { zh: "预算 0", en: "Budget 0" },
  "thinking-tokens-4000": { zh: "预算 4000", en: "Budget 4000" },
  minimal: { zh: "极低 (minimal)", en: "Minimal" },
  low: { zh: "低 (low)", en: "Low" },
  medium: { zh: "中 (medium)", en: "Medium" },
  high: { zh: "高 (high)", en: "High" },
  xhigh: { zh: "极高 (xhigh)", en: "XHigh" },
  max: { zh: "最大 (max)", en: "Max" },
};

const VERDICT_LABELS: Record<string, { zh: string; en: string; shortZh: string; shortEn: string }> = {
  pass: { zh: "验证通过", en: "Passed", shortZh: "通过", shortEn: "Pass" },
  expected: { zh: "拒绝符合预期", en: "Expected Reject", shortZh: "预期拒绝", shortEn: "Expected" },
  difference: { zh: "发现差异", en: "Difference", shortZh: "差异", shortEn: "Diff" },
  access: { zh: "接入失败", en: "Access Failed", shortZh: "接入失败", shortEn: "Access Fail" },
  optional: { zh: "可选特性", en: "Optional", shortZh: "可选", shortEn: "Optional" },
  observation: { zh: "仅作观察", en: "Observed", shortZh: "观察", shortEn: "Observed" },
  setup: { zh: "样例需修", en: "Setup Issue", shortZh: "样例需修", shortEn: "Setup" },
  unverified: { zh: "证据不足", en: "Unverified", shortZh: "证据不足", shortEn: "Unverified" },
  skipped: { zh: "已跳过", en: "Skipped", shortZh: "跳过", shortEn: "Skipped" },
};

const FINDING_LABELS_EN: Record<string, string> = {
  ACCEPT_FLIP: "Invalid request unexpectedly accepted",
  REJECT_FLIP: "Valid request unexpectedly rejected",
  MISSING: "Required field dropped by gateway",
  EXTRA: "Non-standard extra field injected",
  TYPE_CHANGED: "Field type altered",
  ENUM_REMAPPED: "Enum value remapped",
  ORDER_CHANGED: "Output ordering altered",
  ID_SHAPE: "ID format mismatch",
  SEMANTIC_DEGRADED: "Semantic behavior degraded",
  PARAM_IGNORED: "Parameter appears ignored",
  STREAM_GRAMMAR: "Invalid SSE stream framing",
  STREAM_BUFFERED: "Buffered fake streaming detected",
  USAGE_ARITH: "Token usage accounting mismatch",
  REQUEST_REWRITE: "Request body silently rewritten",
  RESPONSE_REWRITE: "Response body silently rewritten",
  UPSTREAM_INVALID: "Upstream validation failed",
  SIGNATURE_FORGED: "Reasoning signature altered/corrupted",
  LIMIT_DIFF: "Observed boundary differs from expected",
  INCONCLUSIVE: "Insufficient evidence",
};

const TARGET_PRESET_EN: Record<string, { label: string; badge: string }> = {
  OpenRouter: { label: "OpenRouter", badge: "Aggregator" },
  DeepSeek: { label: "DeepSeek", badge: "Official" },
  OpenAI: { label: "OpenAI", badge: "Official" },
  Anthropic: { label: "Anthropic", badge: "Official" },
  "Gemini 原生": { label: "Gemini Native", badge: "Official" },
  "new-api (本地)": { label: "new-api (Local)", badge: "Self-hosted" },
  "CLIProxyAPI (本地)": { label: "CLIProxyAPI (Local)", badge: "Self-hosted" },
  "LiteLLM (本地)": { label: "LiteLLM (Local)", badge: "Self-hosted" },
};

export const COMPARISON_CASES_I18N: [string, string, string][] = [
  ["A1-single-tool-roundtrip", "单工具调用与回填", "Single tool call roundtrip"],
  ["G3-parallel-reverse-results", "并行工具与逆序回填", "Parallel tools & reversed results"],
  ["B1-tool-choice-none", "禁用工具 (none)", "Disable tools (none)"],
  ["D1-stream-tool-call", "流式工具调用", "Streaming tool calls"],
  ["D2-stream-include-usage", "流末尾用量统计", "Stream final usage stats"],
  ["D3-stream-pacing", "流式节奏 (防缓冲)", "Stream pacing (anti-buffering)"],
  ["E4-json-schema-output", "JSON Schema 输出", "JSON Schema output"],
  ["E4b-json-schema-nested-nullable", "复杂嵌套 Schema", "Nested nullable Schema"],
  ["C1-reasoning-signature-roundtrip", "思考签名往返", "Reasoning signature roundtrip"],
  ["G6-prompt-cache-multiturn", "多轮提示词缓存", "Multi-turn prompt caching"],
  ["P12-cache-control-effective", "cache_control 断点", "cache_control breakpoints"],
  ["P2-max-tokens-effect", "max_tokens 限制", "max_tokens limit"],
  ["P4-developer-role", "developer 角色", "developer role"],
  ["V1-image-readback", "多模态图片读回", "Multimodal image readback"],
  ["V2-system-canary", "系统提示词", "System prompt canary"],
  ["F1-invalid-key", "鉴权错误格式", "Auth error envelope"],
];

export function getPresetTitle(lang: Lang, id: string, zhFallback: string, stripRecommended = false): string {
  if (lang === "en") return PRESET_TITLES_EN[id] ?? zhFallback;
  return stripRecommended ? zhFallback.replace(/[（(]推荐[）)]/g, "").trim() : zhFallback;
}

export function getSuiteBadge(lang: Lang, id: string): string | undefined {
  const b = SUITE_BADGE_MAP[id];
  return b ? b[lang] : undefined;
}

export function getEvalScenarioTitle(lang: Lang, id: string, zhFallback?: string): string {
  if (lang === "en") return EVAL_SCENARIOS_EN[id] ?? zhFallback ?? id;
  return zhFallback ?? id;
}

export function getLevelLabel(lang: Lang, lv: string): string {
  return LEVEL_LABELS[lv]?.[lang] ?? lv;
}

export function getVerdictLabel(lang: Lang, verdict: string, short = false): string {
  const v = VERDICT_LABELS[verdict];
  if (!v) return verdict;
  if (short) return lang === "en" ? v.shortEn : v.shortZh;
  return lang === "en" ? v.en : v.zh;
}

export function getFindingLabel(lang: Lang, code: string, zhMap: Record<string, string>): string {
  if (lang === "en") return FINDING_LABELS_EN[code] ?? code;
  return zhMap[code] ?? code;
}

export function getConfidenceLabel(lang: Lang, conf: string): string {
  const map: Record<string, { zh: string; en: string }> = {
    high: { zh: "高置信", en: "High" },
    medium: { zh: "中置信", en: "Medium" },
    low: { zh: "低置信", en: "Low" },
  };
  return map[conf]?.[lang] ?? conf;
}

export function getJobStatusLabel(lang: Lang, status: string): string {
  const map: Record<string, { zh: string; en: string }> = {
    running: { zh: "运行中", en: "Running" },
    done: { zh: "已完成", en: "Completed" },
    cancelled: { zh: "已取消", en: "Cancelled" },
    error: { zh: "运行异常", en: "Error" },
  };
  return map[status]?.[lang] ?? status;
}

export function getTargetPresetText(lang: Lang, key: string, zhBadge: string): { label: string; badge: string } {
  if (lang === "en" && TARGET_PRESET_EN[key]) return TARGET_PRESET_EN[key]!;
  return { label: key, badge: zhBadge };
}

export function translateSkipReasonByLang(lang: Lang, reason: string | undefined, protoShort: (p?: string) => string): string {
  if (!reason) return lang === "en" ? "Skipped" : "已跳过";
  if (reason === "protocol not enabled on target") {
    return lang === "en" ? "Protocol not enabled on target" : "目标未启用该协议";
  }
  if (reason.startsWith("no model configured for ")) {
    const proto = reason.slice("no model configured for ".length).trim();
    return lang === "en"
      ? `No model configured for ${protoShort(proto)}`
      : `未配置 ${protoShort(proto)} 模型`;
  }
  if (reason.includes("real-only probe")) {
    return lang === "en" ? "Real gateway only (unsupported by mock)" : "仅真机网关可测（Mock 上游不支持）";
  }
  if (reason.includes("mock-only probe")) {
    return lang === "en" ? "Local mock mode only" : "仅本地 Mock 模式可测";
  }
  return reason;
}

export function formatLocaleDateTime(lang: Lang, raw?: string): string {
  if (!raw) return "—";
  try {
    return new Date(raw).toLocaleString(lang === "en" ? "en-US" : "zh-CN");
  } catch {
    return raw;
  }
}

interface I18nContextValue {
  lang: Lang;
  setLang: (next: Lang) => void;
  toggleLang: () => void;
  tr: (zh: string, en: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  lang: "zh",
  setLang: () => {},
  toggleLang: () => {},
  tr: (zh) => zh,
});

function detectInitialLang(): Lang {
  const saved = storeGet<string | null>("lang", null);
  if (saved === "zh" || saved === "en") return saved;
  if (typeof navigator !== "undefined" && navigator.language) {
    return navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
  }
  return "zh";
}

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [lang, setLangState] = useState<Lang>(detectInitialLang);

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    storeSet("lang", next);
  }, []);

  const toggleLang = useCallback(() => {
    setLangState((prev) => {
      const next: Lang = prev === "zh" ? "en" : "zh";
      storeSet("lang", next);
      return next;
    });
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
    document.title = lang === "en" ? "gwprobe — LLM Gateway Compatibility Bench" : "gwprobe — LLM 网关兼容性检测台";
    const desk = (window as unknown as { gwprobeDesktop?: { setLocale?: (l: Lang) => void } }).gwprobeDesktop;
    desk?.setLocale?.(lang);
  }, [lang]);

  const tr = useCallback((zh: string, en: string) => (lang === "en" ? en : zh), [lang]);

  return <I18nContext.Provider value={{ lang, setLang, toggleLang, tr }}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
