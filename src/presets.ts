// 共享预设套件：CLI (--preset) 与 Web 控制台共用，降低上手和花费门槛。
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
  "G1-research-loop",
  "P1-stop-sequence",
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

export const PRESET_LIST: PresetDef[] = [
  {
    id: "compatibility",
    title: "通用兼容性（推荐）",
    description: "检查工具调用、多轮交互、JSON Schema、流式、推理、搜索引用、用量与错误响应。逐字段接受度和高成本测试可另选。",
    match: (p) => p.pack !== "auto" && p.cost !== "high" && !p.limit,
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
    match: (p) => p.id.startsWith("K-CC") || /^(A1|A2|B2|B4|C1|D1|D3|D4|G6|M1|P1|P10|P11|R2|R9)/.test(p.id),
  },
  {
    id: "agent:codex",
    title: "Codex CLI 请求回放",
    description: "回放 OpenAI Responses 请求，检查 Codex 常用的自定义工具、续写和推理字段",
    protocols: ["openai_responses"],
    match: (p) => p.id.startsWith("K-CX") || /^(A1|A2|B2|B4|C1|D1|D3|D4|D5|E4|M1|T3|T5)/.test(p.id),
  },
  {
    id: "agent:opencode",
    title: "opencode 请求回放",
    description: "opencode Chat 接入形态 + 推理方言/max_tokens/严格工具探针",
    protocols: ["openai_chat"],
    match: (p) => p.id.startsWith("K-OC") || /^(A1|A2|B2|B4|D1|D2|D3|D4|E1|E2|M1|R1)/.test(p.id),
  },
  {
    id: "agent:pi",
    title: "pi 请求回放",
    description: "pi 接入形态 + 推理回放/多消息形态/beta 头透传探针",
    protocols: ["openai_chat", "anthropic_messages"],
    match: (p) => p.id.startsWith("K-PI") || /^(A1|A2|C1|D1|D3|D4|M1|P4|P5|R10)/.test(p.id),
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
