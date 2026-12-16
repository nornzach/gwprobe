import type { Pricing, Protocol } from "../types/api";

export const PROTO_META: Record<
  Protocol,
  { name: string; short: string; color: string; hex: string; defaultPath: string; doc: string; tagline: string }
> = {
  openai_chat: {
    name: "OpenAI Chat Completions",
    short: "OpenAI Chat",
    color: "text-blue-600",
    hex: "#2563eb",
    defaultPath: "/v1/chat/completions",
    doc: "https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create",
    tagline: "最通用的对话与工具接口",
  },
  anthropic_messages: {
    name: "Anthropic Messages",
    short: "Anthropic",
    color: "text-violet-600",
    hex: "#7c3aed",
    defaultPath: "/v1/messages",
    doc: "https://platform.claude.com/docs/en/api/messages",
    tagline: "Claude Code 原生协议",
  },
  openai_responses: {
    name: "OpenAI Responses",
    short: "Responses",
    color: "text-emerald-600",
    hex: "#059669",
    defaultPath: "/v1/responses",
    doc: "https://developers.openai.com/api/reference/resources/responses/methods/create",
    tagline: "Codex CLI 与新推理接口",
  },
  gemini_generate: {
    name: "Gemini GenerateContent",
    short: "Gemini",
    color: "text-amber-600",
    hex: "#d97706",
    defaultPath: "/v1beta/models/{model}:generateContent",
    doc: "https://aistudio.google.com/api-reference/generate-content/generate-content",
    tagline: "Google 原生多模态协议",
  },
};

export const TARGET_PRESETS: Record<
  string,
  {
    name: string;
    base_url: string;
    protocols: Protocol[];
    models: Partial<Record<Protocol, string>>;
    paths: Partial<Record<Protocol, string>>;
    api_key_env: string;
    anthropic_version?: string;
    badge: string;
  }
> = {
  OpenRouter: {
    name: "openrouter",
    base_url: "https://openrouter.ai/api",
    protocols: ["openai_chat", "openai_responses"],
    models: {},
    paths: {},
    api_key_env: "OPENROUTER_API_KEY",
    badge: "聚合路由",
  },
  DeepSeek: {
    name: "deepseek",
    base_url: "https://api.deepseek.com",
    protocols: ["openai_chat", "anthropic_messages", "openai_responses"],
    models: { openai_chat: "deepseek-chat", anthropic_messages: "deepseek-chat", openai_responses: "deepseek-chat" },
    paths: { anthropic_messages: "/anthropic/v1/messages" },
    api_key_env: "DEEPSEEK_API_KEY",
    badge: "官方直连",
  },
  OpenAI: {
    name: "openai",
    base_url: "https://api.openai.com",
    protocols: ["openai_chat", "openai_responses"],
    models: {},
    paths: {},
    api_key_env: "OPENAI_API_KEY",
    badge: "官方直连",
  },
  Anthropic: {
    name: "anthropic",
    base_url: "https://api.anthropic.com",
    protocols: ["anthropic_messages"],
    models: { anthropic_messages: "claude-sonnet-4-5" },
    paths: {},
    api_key_env: "ANTHROPIC_API_KEY",
    anthropic_version: "2023-06-01",
    badge: "官方直连",
  },
  "Gemini 原生": {
    name: "gemini",
    base_url: "https://generativelanguage.googleapis.com",
    protocols: ["gemini_generate"],
    models: { gemini_generate: "gemini-2.5-flash" },
    paths: {},
    api_key_env: "GEMINI_API_KEY",
    badge: "官方直连",
  },
  "new-api (本地)": {
    name: "newapi",
    base_url: "http://127.0.0.1:3000",
    protocols: ["openai_chat", "anthropic_messages", "openai_responses"],
    models: {},
    paths: {},
    api_key_env: "NEWAPI_KEY",
    badge: "自建网关",
  },
  "CLIProxyAPI (本地)": {
    name: "cliproxy",
    base_url: "http://127.0.0.1:8317",
    protocols: ["openai_chat", "anthropic_messages", "openai_responses"],
    models: {},
    paths: {},
    api_key_env: "CLIPROXY_KEY",
    badge: "自建网关",
  },
  "LiteLLM (本地)": {
    name: "litellm",
    base_url: "http://127.0.0.1:4000",
    protocols: ["openai_chat", "anthropic_messages", "openai_responses"],
    models: {},
    paths: {},
    api_key_env: "LITELLM_KEY",
    badge: "自建网关",
  },
};

export const CONFIDENCE_LABELS: Record<string, string> = {
  high: "高置信",
  medium: "中置信",
  low: "低置信",
};

export const JOB_STATUS_LABELS: Record<string, string> = {
  running: "运行中",
  done: "已完成",
  cancelled: "已取消",
  error: "运行异常",
};

export function translateSkipReason(reason?: string): string {
  if (!reason) return "已跳过";
  if (reason === "protocol not enabled on target") return "目标未启用该协议";
  if (reason.startsWith("no model configured for ")) {
    const proto = reason.slice("no model configured for ".length).trim() as Protocol;
    return `未配置 ${PROTO_META[proto]?.short ?? proto} 模型`;
  }
  if (reason.includes("real-only probe")) return "仅真机网关可测（Mock 上游不支持）";
  if (reason.includes("mock-only probe")) return "仅本地 Mock 模式可测";
  return reason;
}

export function protoShortName(proto?: string): string {
  if (!proto) return "—";
  return PROTO_META[proto as Protocol]?.short ?? proto;
}

export const FINDING_LABELS: Record<string, string> = {
  ACCEPT_FLIP: "本该拒绝的非法请求竟放行",
  REJECT_FLIP: "正常请求意外报错被拒",
  MISSING: "关键字段被网关吞掉",
  EXTRA: "注入了非标准额外字段",
  TYPE_CHANGED: "字段类型被篡改",
  ENUM_REMAPPED: "状态枚举值被改写",
  ORDER_CHANGED: "输出顺序被打乱",
  ID_SHAPE: "ID 命名格式差异",
  SEMANTIC_DEGRADED: "实际语义表现退化",
  PARAM_IGNORED: "透传参数疑似未生效",
  STREAM_GRAMMAR: "流式 SSE 帧语法不规范",
  STREAM_BUFFERED: "假流式（片段被攒批吐出）",
  USAGE_ARITH: "Token 用量统计不准确",
  REQUEST_REWRITE: "请求体被网关静默改写",
  RESPONSE_REWRITE: "响应体被网关静默改写",
  UPSTREAM_INVALID: "上游校验未通过",
  SIGNATURE_FORGED: "思考签名被篡改/破坏",
  LIMIT_DIFF: "实测边界与预期有差异",
  INCONCLUSIVE: "样本证据暂不充分",
};

export async function apiFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.method && init.method.toUpperCase() !== "GET") {
    headers.set("x-gwprobe", "1");
    if (!headers.has("content-type") && init.body) {
      headers.set("content-type", "application/json");
    }
  }
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `请求失败 (HTTP ${res.status})`;
    throw new Error(msg);
  }
  return parsed as T;
}

export function normalizeBaseUrlLocal(raw: string): { base_url: string; detected_protocol?: Protocol } {
  let u = String(raw || "").trim().replace(/\/+$/, "");
  let detected_protocol: Protocol | undefined;
  const rules: [RegExp, Protocol | undefined][] = [
    [/\/v1\/chat\/completions$/i, "openai_chat"],
    [/\/v1\/responses$/i, "openai_responses"],
    [/\/v1\/messages$/i, "anthropic_messages"],
    [/\/v1$/i, undefined],
  ];
  for (const [re, proto] of rules) {
    if (re.test(u)) {
      u = u.replace(re, "").replace(/\/+$/, "");
      detected_protocol = proto;
      break;
    }
  }
  return { base_url: u, detected_protocol };
}

export function formatDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatUsd(v?: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  if (v === 0) return "$0.00";
  if (v < 0.0001) return "<$0.0001";
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}

export function formatTokens(n?: number | null): string {
  if (n == null || !Number.isFinite(n)) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function parsePricingDraft(draft: Record<string, string | number | undefined>): Pricing {
  const out: Pricing = {};
  for (const k of ["prompt", "completions", "cache_read", "cache_write"] as const) {
    const raw = draft?.[k];
    if (raw === "" || raw == null) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 100000) out[k] = n;
  }
  return out;
}

export function hasPricing(p?: Pricing): boolean {
  return !!p && Object.values(p).some((v) => typeof v === "number" && Number.isFinite(v));
}

export function safeUrlDisplay(raw?: string): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw.split("?")[0] ?? raw;
  }
}

export function buildRedactedCurl(
  exchange: { method?: string; url?: string; request_headers?: Record<string, unknown>; request_body?: unknown },
  defaultMethod = "POST"
): string {
  const url = safeUrlDisplay(exchange.url);
  if (!url) return "";
  const method = exchange.method || defaultMethod;
  const lines = [`curl -X ${method} '${url}'`];
  const headers = exchange.request_headers ?? {};
  for (const [k, v] of Object.entries(headers)) {
    const low = k.toLowerCase();
    if (low === "content-length" || low === "host") continue;
    const masked =
      /auth|key|token|secret|cookie/i.test(low) ? "<YOUR_API_KEY>" : String(v ?? "");
    lines.push(`  -H '${k}: ${masked.replace(/'/g, "'\\''")}'`);
  }
  if (exchange.request_body != null && method !== "GET") {
    const body = JSON.stringify(exchange.request_body, null, 2).replace(/'/g, "'\\''");
    lines.push(`  -d '${body}'`);
  }
  return lines.join(" \\\n");
}

export function storeGet<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`gwprobe:${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function storeSet(key: string, value: unknown): void {
  try {
    localStorage.setItem(`gwprobe:${key}`, JSON.stringify(value));
  } catch {
    // ignore storage quota
  }
}

export function highlightJsonHtml(value: unknown): string {
  const str = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "null";
  const escaped = str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped.replace(
    /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
    (match) => {
      let cls = "json-num";
      if (/^"/.test(match)) {
        cls = /:$/.test(match) ? "json-key" : "json-str";
      } else if (/true|false/.test(match)) {
        cls = "json-bool";
      } else if (/null/.test(match)) {
        cls = "json-null";
      }
      return `<span class="${cls}">${match}</span>`;
    }
  );
}
