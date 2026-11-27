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
    id: "quick",
    title: "快速体检",
    description: "约 20 个最高信噪比核心探针：工具、schema、流式节奏、推理、报错与分词器锚点",
    match: (p) => QUICK_IDS.has(p.id),
  },
  {
    id: "compact",
    title: "合体精简",
    description: "1 条 10 合 1 超级流式 Agent 探针 + 高危边缘兼容与鉴伪锚点，极低损耗覆盖核心兼容面",
    match: (p) => COMPACT_IDS.has(p.id),
  },
  {
    id: "agent:claude",
    title: "Claude Code",
    description: "Claude Code 接入形态 + 核心工具/推理/缓存兼容探针",
    protocols: ["anthropic_messages"],
    match: (p) => p.id.startsWith("K-CC") || /^(A1|A2|B2|B4|C1|D1|D3|D4|G6|M1|P1|P10|P11|R2|R9)/.test(p.id),
  },
  {
    id: "agent:codex",
    title: "Codex CLI",
    description: "Codex Responses 接入形态 + 自定义工具/链式续写/推理兼容探针",
    protocols: ["openai_responses"],
    match: (p) => p.id.startsWith("K-CX") || /^(A1|A2|B2|B4|C1|D1|D3|D4|D5|E4|M1|T3|T5)/.test(p.id),
  },
  {
    id: "agent:opencode",
    title: "opencode",
    description: "opencode Chat 接入形态 + 推理方言/max_tokens/严格工具探针",
    protocols: ["openai_chat"],
    match: (p) => p.id.startsWith("K-OC") || /^(A1|A2|B2|B4|D1|D2|D3|D4|E1|E2|M1|R1)/.test(p.id),
  },
  {
    id: "agent:pi",
    title: "pi",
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
];

export function findPreset(id: string): PresetDef | undefined {
  return PRESET_LIST.find((p) => p.id === id);
}

export function matchPreset(id: string, probes: Probe[]): Probe[] {
  const def = findPreset(id);
  if (!def) throw new Error(`unknown preset "${id}" (available: ${PRESET_LIST.map((p) => p.id).join(", ")})`);
  return probes.filter(def.match);
}
