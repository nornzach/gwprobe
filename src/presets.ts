// 共享预设套件：CLI (--preset) 与 Web 控制台共用，降低上手和花费门槛。
import { isPlatformProbe, probeLayer } from "./probe_policy.ts";
import type { Probe, Protocol } from "./types.ts";

export interface PresetDef {
  id: string;
  title: string;
  description: string;
  /** 建议优先使用的协议（UI 一键勾选，CLI 仅作提示或匹配） */
  protocols?: Protocol[];
  /** 允许高成本探针（例如 boundaries） */
  allowHighCost?: boolean;
  match: (p: Probe) => boolean;
}

const QUICK_IDS = new Set([
  "A1-single-tool-roundtrip",
  "A2-parallel-tools",
  "B1-tool-choice-none",
  "B2-parallel-false",
  "B3-forced-named-tool",
  "C1-reasoning-signature-roundtrip",
  "D1-stream-tool-call",
  "D2-stream-include-usage",
  "D3-stream-pacing",
  "E1-strict-root-anyof",
  "E4-json-schema-output",
  "F1-invalid-key",
  "F2-malformed-request",
  "F3-missing-auth",
  "G1-research-loop",
  "P1-stop-sequence",
  "P7c-utf8-emoji-stream-split",
  "R2-thinking-off",
  "H1-hidden-prompt-overhead",
  "H2-token-count-linearity",
  "ID-tok-anchor-base",
  "ID-tok-anchor-digits",
  "ID-tok-anchor-code",
  "ID-tok-anchor-unicode",
]);

const COMPACT_IDS = new Set([
  "M1-compact-agent-stream",
  "H1-hidden-prompt-overhead",
  "H2-token-count-linearity",
  "B4-tool-choice-none-parallel-false",
  "C2-reasoning-signature-tamper",
  "D4-stream-thinking-parallel-tools",
  "D5-responses-stream-options-reject",
  "E1-strict-root-anyof",
  "E4-json-schema-output",
  "F1-invalid-key",
  "F2-malformed-request",
  "R2-thinking-off",
  "R9-thinking-temperature-conflict",
  "R10-thinking-only-turn-followup",
  "ID-tok-anchor-base",
  "ID-tok-anchor-digits",
  "ID-tok-anchor-code",
  "ID-tok-anchor-unicode",
]);

const CROSS_PROTOCOL_IDS = new Set([
  "A1-single-tool-roundtrip",
  "A2-parallel-tools",
  "A3-zero-arg-tool",
  "B1-tool-choice-none",
  "B2-parallel-false",
  "B3-forced-named-tool",
  "C1-reasoning-signature-roundtrip",
  "D1-stream-tool-call",
  "D2-stream-include-usage",
  "E4-json-schema-output",
  "E4b-json-schema-complex",
  "F1-invalid-key",
  "F3-missing-auth",
  "G2-tool-error-recovery",
  "G2b-empty-tool-result",
  "G3-parallel-reverse-results",
  "G10-large-tool-result",
  "P1-stop-sequence",
  "P2-max-tokens-effect",
  "P2b-max-tokens-zero",
  "P4-developer-role",
  "P5-consecutive-roles",
  "P7b-code-snippet-tool-args",
  "P7c-utf8-emoji-stream-split",
  "P12-cache-control-effective",
  "P13-temperature-bounds-zero",
  "P13-temperature-bounds-one",
  "P14-top-p-bounds-low",
  "P14-top-p-bounds-one",
  "V1-image-readback",
  "V1b-multi-image-readback",
  "V1c-pdf-document-readback",
  "V5-adjacent-assistant-history",
  "V5b-assistant-empty-content-tool-history",
]);

export const PRESET_LIST: PresetDef[] = [
  {
    id: "compatibility",
    title: "核心兼容（推荐）",
    description: "聚焦日常业务与 Agent 核心协议能力（工具调用、并行与逆序回填、流式与流末尾用量、正向 JSON Schema、鉴权/畸形请求拦截、多轮推理与缓存、多模态读回），排除边缘严格校验与高成本观测项，快测、省流、结论直接。",
    match: (p) => !p.mock_only && probeLayer(p) === "core" && !/^(?:K-|KR-)/.test(p.id),
  },
  {
    id: "compatibility-full",
    title: "深度兼容（含边缘与严格校验）",
    description: "在核心兼容之上纳入 Schema 关键字矩阵、超界参数宽进校验、扩展枚举试探与多字符工具名等边缘检查（仍不含特定客户端方言、1P 平台特性、来源鉴伪、高成本边界与自动字段探测）。",
    match: (p) => !p.mock_only && p.pack !== "auto" && p.pack !== "identity" && p.cost !== "high" && !p.limit && !isPlatformProbe(p) && !/^(?:K-|KR-)/.test(p.id),
  },
  {
    id: "platform",
    title: "厂商 1P 平台特性（可选）",
    description: "检查各厂商 1P 平台托管能力（Computer Use、托管代码执行、联网搜索、Skills、异步后台任务与独立资源端点）。云渠道（如 AWS Bedrock / Vertex）或网关通常不提供这些特性，不计入通用协议兼容性判定。",
    allowHighCost: true,
    match: (p) => isPlatformProbe(p),
  },
  {
    id: "cross-protocol",
    title: "跨协议转译专项",
    description: "针对多协议转换网关（Chat ↔ Anthropic ↔ Responses ↔ Gemini）的高频转译风险点：工具参数与空结果、逆序回填、大体积日志、思维签名、流式用量、多图/PDF 与边界参数。",
    match: (p) => CROSS_PROTOCOL_IDS.has(p.id),
  },
  {
    id: "quick",
    title: "快速体检",
    description: "先检查连接和关键能力，适合配置新目标时试跑。",
    match: (p) => QUICK_IDS.has(p.id),
  },
  {
    id: "compact",
    title: "低请求量快测",
    description: "通过少量复合请求检查流式、多轮工具调用和常见错误。",
    match: (p) => COMPACT_IDS.has(p.id),
  },
  {
    id: "agent:claude",
    title: "Claude Code 请求回放",
    description: "回放 Anthropic Messages 请求，检查 Claude Code 常用的工具、推理和缓存字段",
    protocols: ["anthropic_messages"],
    match: (p) => p.id.startsWith("K-CC") || p.id.startsWith("KR-claude-") || /^G7[a-z]?-/.test(p.id) || /^(A1|A2|B2|B4|C1|D1|D3|D4|G6|M1|P1|P10|P11|R2|R9)/.test(p.id),
  },
  {
    id: "agent:codex",
    title: "Codex CLI 请求回放",
    description: "回放 OpenAI Responses 请求，检查 Codex 常用的自定义工具、续写和推理字段",
    protocols: ["openai_responses"],
    match: (p) => p.id.startsWith("K-CX") || p.id.startsWith("KR-codex-") || /^G8[a-z]?-/.test(p.id) || /^(A1|A2|B2|B4|C1|D1|D3|D4|D5|E4|M1|T3)/.test(p.id),
  },
  {
    id: "agent:opencode",
    title: "opencode 请求回放",
    description: "opencode Chat 接入形态 + 推理方言/max_tokens/严格工具探针",
    protocols: ["openai_chat"],
    match: (p) => p.id.startsWith("K-OC") || p.id.startsWith("KR-opencode-") || /^(A1|A2|B2|B4|D1|D2|D3|D4|E1|E2|M1|R1)/.test(p.id),
  },
  {
    id: "agent:pi",
    title: "pi 请求回放",
    description: "pi 接入形态 + 推理回放/多消息形态/beta 头透传探针",
    protocols: ["openai_chat", "anthropic_messages"],
    match: (p) => p.id.startsWith("K-PI") || p.id.startsWith("KR-pi-") || /^(A1|A2|C1|D1|D3|D4|M1|P4|P5|R10)/.test(p.id),
  },
  {
    id: "agent:cursor",
    title: "Cursor / Cline 请求回放",
    description: "回放 IDE 客户端常用 OpenAI Chat 形态（多工具、并行逆序回填、Strict Schema 与流末尾用量）",
    protocols: ["openai_chat"],
    match: (p) => /^G9[a-z]?-/.test(p.id) || /^(A1|A2|B2|B4|D1|D2|D3|D4|E4|G3|M1)/.test(p.id),
  },
  {
    id: "agent:gemini",
    title: "Gemini CLI 请求回放",
    description: "回放 Gemini 原生 generateContent 形态（streamGenerateContent、thinkingConfig、并行函数调用与签名回放）",
    protocols: ["gemini_generate"],
    match: (p) => p.id.startsWith("K-GM") || /^(A1|A2|A3|B1|B3|C1|D1|D3|D4|E4|G3|T10|T11)/.test(p.id),
  },
  {
    id: "agent:all",
    title: "全部 Agent 客户端回放与方言",
    description: "汇总 Claude Code、Codex CLI、opencode、pi、Cursor/Cline 与 Gemini CLI 的专属请求回放、方言枚举与抓包用例",
    match: (p) => /^(?:K-|KR-|G[789][a-z]?-)/.test(p.id),
  },
  {
    id: "billing",
    title: "计费审计",
    description: "隐藏提示词注入 / token 计数虚高 / 缓存命中是否稳定（逆向中转站重点）",
    allowHighCost: true,
    match: (p) => p.id.startsWith("H"),
  },
  {
    id: "identity",
    title: "来源鉴伪",
    description: "全部 ID-* 身份探针与分词器差值锚点",
    match: (p) => p.id.startsWith("ID-"),
  },
  {
    id: "boundaries",
    title: "规模边界",
    description: "全部 LIM-* 规模上限二分搜索探针（高成本）",
    allowHighCost: true,
    match: (p) => !!p.limit || p.id.startsWith("LIM-"),
  },
  {
    id: "fields",
    title: "字段与枚举接受度",
    description: "发送自动生成的字段、枚举和工具请求，记录接口是否接受。配置直连基线可比较拒绝与响应差异。字段是否生效需要对应的行为探针。",
    match: (p) => p.pack === "auto",
  },
  {
    id: "all",
    title: "全部已收录探针（含高成本）",
    description: "纳入目录中所有探针，包括自动生成的字段探针和高成本的规模边界。实际范围取决于目标、协议与运行条件。",
    allowHighCost: true,
    match: () => true,
  },
];

export function findPreset(id: string): PresetDef | undefined {
  return PRESET_LIST.find((p) => p.id === id);
}

export function matchPreset(id: string, probes: Probe[]): Probe[] {
  const def = findPreset(id);
  if (!def) throw new Error(`unknown preset "${id}" (available: ${PRESET_LIST.map((p) => p.id).join(", ")})`);
  return probes.filter(def.match);
}
