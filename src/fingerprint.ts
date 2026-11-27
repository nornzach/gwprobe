// 指纹层：从响应体、响应头和 mock 日志推断"网关家族"与"真实上游"。
// 都是概率性信号；规则来源见调研报告「网关指纹」一章。新增规则只需往 RULES 里加函数。
import type { ProbeRun, Turn } from "./types.ts";
import { isObj } from "./util.ts";

export interface Hint {
  family: string;
  signal: string;
  strength: "strong" | "weak";
}

type Rule = (turn: Turn, run: ProbeRun) => Hint | undefined;

const has = (o: unknown, key: string) => JSON.stringify(o ?? null).includes(`"${key}"`);

const RULES: Rule[] = [
  ({ ir }) =>
    ir.body?.choices?.some?.((c: any) => c && "native_finish_reason" in c)
      ? { family: "OpenRouter", signal: "choices[].native_finish_reason", strength: "strong" }
      : undefined,
  ({ ir }) =>
    isObj(ir.body?.usage) && "cost" in ir.body.usage
      ? { family: "OpenRouter", signal: "usage.cost", strength: "weak" }
      : undefined,
  ({ ir }) =>
    !ir.ok && ir.error?.envelope === "openai" && typeof ir.error.code === "number"
      ? { family: "OpenRouter", signal: "numeric error.code in an OpenAI envelope", strength: "weak" }
      : undefined,
  ({ ir }) =>
    has(ir.body, "provider_specific_fields")
      ? { family: "LiteLLM", signal: "provider_specific_fields", strength: "strong" }
      : undefined,
  ({ ir }) =>
    ir.tool_calls.some((t) => t.id?.includes("__thought__"))
      ? { family: "LiteLLM", signal: "thought signature embedded in tool call id (__thought__)", strength: "strong" }
      : undefined,
  ({ exchange }) =>
    Object.keys(exchange.headers).some((h) => h.startsWith("x-litellm"))
      ? { family: "LiteLLM", signal: "x-litellm-* response headers", strength: "strong" }
      : undefined,
  ({ ir }) =>
    ir.protocol === "openai_chat" && ir.reasoning_field === "reasoning_content"
      ? { family: "vLLM / DeepSeek-style / LiteLLM / new-api", signal: "reasoning_content field", strength: "weak" }
      : undefined,
  ({ ir }) =>
    ir.protocol !== "anthropic_messages" && ir.tool_calls.some((t) => t.id?.startsWith("toolu_"))
      ? { family: "upstream: Anthropic", signal: "toolu_ ids passed through to a non-Anthropic protocol", strength: "weak" }
      : undefined,
  ({ exchange }) =>
    Object.keys(exchange.headers).some((h) => h.startsWith("anthropic-ratelimit-"))
      ? { family: "upstream: Anthropic", signal: "anthropic-ratelimit-* headers leaked", strength: "strong" }
      : undefined,
  ({ exchange }) =>
    "openai-processing-ms" in exchange.headers || "openai-organization" in exchange.headers
      ? { family: "upstream: OpenAI", signal: "openai-* headers leaked", strength: "strong" }
      : undefined,
];

RULES.push(
  ({ ir }) => (has(ir.body?.choices?.[0]?.message, "reasoning_details") ? { family: "OpenRouter", signal: "message.reasoning_details", strength: "strong" } : undefined),
  ({ ir }) => (typeof ir.body?.provider === "string" ? { family: "OpenRouter", signal: "top-level provider field in the response", strength: "weak" } : undefined),
  ({ ir }) => (has(ir.body?.choices?.[0]?.message, "thinking_blocks") ? { family: "LiteLLM", signal: "message.thinking_blocks", strength: "strong" } : undefined),
  ({ ir }) => (isObj(ir.body) && "timings" in ir.body && isObj(ir.body.timings) ? { family: "llama.cpp (llama-server)", signal: "timings object in the response", strength: "strong" } : undefined),
  ({ ir }) => (typeof ir.body?.system_fingerprint === "string" && /^b\d+-/.test(ir.body.system_fingerprint) ? { family: "llama.cpp (llama-server)", signal: "system_fingerprint looks like a llama.cpp build (bNNNN-…)", strength: "strong" } : undefined),
  ({ exchange }) => (/uvicorn/i.test(exchange.headers.server ?? "") ? { family: "Python ASGI backend (vLLM / SGLang / LiteLLM)", signal: "server: uvicorn", strength: "weak" } : undefined),
  ({ ir }) => (isObj(ir.usage) && "prompt_cache_hit_tokens" in ir.usage ? { family: "upstream: DeepSeek API", signal: "usage.prompt_cache_hit_tokens", strength: "strong" } : undefined),
  ({ ir }) => (!ir.ok && /Failed to deserialize the JSON body into the target type/.test(ir.error?.message ?? "") ? { family: "upstream: DeepSeek API (Rust/serde)", signal: "serde-style validation error text (HTTP 422)", strength: "strong" } : undefined),
  ({ ir }) => (ir.protocol === "openai_chat" && ir.reasoning_field === "reasoning" ? { family: "vLLM (new) / OpenRouter / gpt-oss-style", signal: "reasoning field is named `reasoning`", strength: "weak" } : undefined),
);

const MOCK_RULES: ((run: ProbeRun) => Hint | undefined)[] = [
  (run) => {
    const e = run.mock?.find((m) => m.protocol === "anthropic_messages" && m.body.max_tokens === 8192);
    const sent = e && run.sent_bodies[e.turn - 1];
    return sent && !("max_tokens" in sent) && !("max_completion_tokens" in sent) && !("max_output_tokens" in sent) ? { family: "new-api / sub2api", signal: "default max_tokens 8192 on the Anthropic upstream", strength: "weak" } : undefined;
  },
  (run) =>
    run.mock?.some((m) => m.protocol === "anthropic_messages" && /You are Claude Code/.test(JSON.stringify(m.body.system ?? "")) && !/You are Claude Code/.test(JSON.stringify(run.sent_bodies[m.turn - 1] ?? {})))
      ? { family: "CLIProxyAPI / sub2api (Claude Code identity injection)", signal: "Claude Code identity system block injected upstream", strength: "strong" }
      : undefined,
  (run) =>
    run.mock?.some((m) => JSON.stringify(m.body.system ?? "").includes("x-anthropic-billing-header") && !JSON.stringify(run.sent_bodies[m.turn - 1] ?? {}).includes("x-anthropic-billing-header"))
      ? { family: "CLIProxyAPI (billing-header cloak)", signal: "x-anthropic-billing-header block injected upstream", strength: "strong" }
      : undefined,
  (run) =>
    run.mock?.some((e) => e.signature_check === "forged")
      ? { family: "CLIProxyAPI or LiteLLM", signal: "placeholder thought signature sent upstream", strength: "weak" }
      : undefined,
  (run) => {
    const e = run.mock?.find((m) => m.protocol === "anthropic_messages" && m.body.max_tokens === 32000);
    return e && run.sent_bodies[e.turn - 1] && !("max_tokens" in run.sent_bodies[e.turn - 1]) && !("max_completion_tokens" in run.sent_bodies[e.turn - 1])
      ? { family: "CLIProxyAPI", signal: "default max_tokens 32000 on the Anthropic upstream", strength: "weak" }
      : undefined;
  },
  (run) => {
    const e = run.mock?.find((m) => m.protocol === "anthropic_messages" && m.body.max_tokens === 4096);
    return e && run.sent_bodies[e.turn - 1] && !("max_tokens" in run.sent_bodies[e.turn - 1]) && !("max_completion_tokens" in run.sent_bodies[e.turn - 1])
      ? { family: "LiteLLM", signal: "default max_tokens 4096 on the Anthropic upstream", strength: "weak" }
      : undefined;
  },
];

export function fingerprint(runs: ProbeRun[]): Record<string, { hint: Hint; count: number }[]> {
  const out: Record<string, Map<string, { hint: Hint; count: number }>> = {};
  for (const run of runs) {
    const m = (out[run.target] ??= new Map());
    const push = (h: Hint | undefined) => {
      if (!h) return;
      const k = `${h.family}|${h.signal}`;
      const cur = m.get(k);
      if (cur) cur.count++;
      else m.set(k, { hint: h, count: 1 });
    };
    for (const t of run.turns) for (const r of RULES) push(r(t, run));
    for (const r of MOCK_RULES) push(r(run));
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v.values()].sort((a, b) => b.count - a.count)]));
}
