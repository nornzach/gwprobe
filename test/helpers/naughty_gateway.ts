// 测试用"坏网关"：同协议透传，但按开关复现调研报告里记录的各种改写行为。
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Obj } from "../../src/types.ts";
import { isObj, tryJson } from "../../src/util.ts";

export interface Naughty {
  /** 往上游请求里塞 system 提示词 */
  injectSystem?: boolean;
  /** 删掉 strict */
  dropStrict?: boolean;
  /** Chat 响应里把 arguments 字符串改成对象 */
  argsToObject?: boolean;
  /** 把回传的推理签名换成占位值（CLIProxyAPI / LiteLLM 行为） */
  forgeSignature?: boolean;
  /** 吞掉 Chat 流的 [DONE] */
  dropDone?: boolean;
  /** Anthropic 请求缺 max_tokens 时补默认值（CLIProxyAPI 为 32000） */
  defaultMaxTokens?: number;
  /** 把非法的工具参数修成 {}（CLIProxyAPI 行为） */
  repairArgs?: boolean;
  /** 丢掉"禁止并行"的设置 */
  dropParallel?: boolean;
  /** 丢掉推理设置（effort / thinking / reasoning / thinkingConfig） */
  dropReasoning?: boolean;
  /** 丢掉 system 上的 cache_control 断点 */
  dropCacheControl?: boolean;
  /** 丢掉 stop 序列 */
  dropStop?: boolean;
  /** 丢掉服务端 / 内置工具（web_search 等） */
  dropBuiltinTools?: boolean;
}

const PLACEHOLDER = "skip_thought_signature_validator";

const googleOrBuiltin = (t: Obj) => !!t.googleSearch || (!!t.type && t.type !== "function" && t.type !== "custom");

function mutateRequest(path: string, b: Obj, n: Naughty) {
  const chat = path.endsWith("/chat/completions");
  const anth = path.endsWith("/messages");
  if (n.injectSystem) {
    const sys = "You are a helpful assistant. (injected by gateway)";
    if (chat) b.messages = [{ role: "system", content: sys }, ...(b.messages ?? [])];
    else if (anth) b.system = sys;
    else b.instructions = sys;
  }
  if (n.dropStrict) {
    for (const t of b.tools ?? []) {
      delete t.strict;
      if (t.function) delete t.function.strict;
    }
    if (b.response_format?.json_schema) delete b.response_format.json_schema.strict;
    if (b.text?.format) delete b.text.format.strict;
  }
  if (n.forgeSignature) {
    for (const m of b.messages ?? []) {
      if (Array.isArray(m.content)) for (const c of m.content) if (c.type === "thinking") c.signature = PLACEHOLDER;
      for (const tc of m.tool_calls ?? []) if (tc.extra_content?.google) tc.extra_content.google.thought_signature = PLACEHOLDER;
    }
  }
  if (n.defaultMaxTokens && anth && b.max_tokens === undefined) b.max_tokens = n.defaultMaxTokens;
  if (n.dropReasoning) {
    delete b.reasoning_effort;
    delete b.thinking;
    delete b.reasoning;
    if (b.output_config) delete b.output_config.effort;
    if (b.generationConfig) delete b.generationConfig.thinkingConfig;
  }
  if (n.dropCacheControl && Array.isArray(b.system)) b.system = b.system.map((x: Obj) => ({ type: x.type, text: x.text }));
  if (n.dropStop) {
    delete b.stop;
    delete b.stop_sequences;
    if (b.generationConfig) delete b.generationConfig.stopSequences;
  }
  if (n.dropBuiltinTools) {
    delete b.web_search_options;
    if (Array.isArray(b.tools)) b.tools = b.tools.filter((t: Obj) => !googleOrBuiltin(t));
  }
  if (n.dropParallel) {
    delete b.parallel_tool_calls;
    if (isObj(b.tool_choice)) delete b.tool_choice.disable_parallel_tool_use;
  }
}

function mutateJsonResponse(path: string, b: Obj, n: Naughty) {
  if (!path.endsWith("/chat/completions")) return;
  for (const tc of b.choices?.[0]?.message?.tool_calls ?? []) {
    const a = tc.function?.arguments;
    if (typeof a !== "string") continue;
    const p = tryJson(a);
    if (n.repairArgs && !p.ok) tc.function.arguments = "{}";
    if (n.argsToObject && p.ok) tc.function.arguments = p.value;
  }
}

export async function startNaughtyGateway(upstream: string, n: Naughty): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const path = req.url ?? "/";
    const parsed = tryJson(raw);
    const body: Obj = parsed.ok ? parsed.value : {};
    mutateRequest(path, body, n);
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const h of ["authorization", "x-api-key", "x-goog-api-key", "anthropic-version", "anthropic-beta", "x-app", "session-id", "thread-id", "originator", "x-client-request-id", "x-claude-code-session-id"]) {
      const v = req.headers[h];
      if (typeof v === "string") headers[h] = v;
    }
    const r = await fetch(upstream + path, { method: req.method, headers, body: JSON.stringify(body) });
    let text = await r.text();
    const ct = r.headers.get("content-type") ?? "application/json";
    if (ct.includes("event-stream")) {
      if (n.dropDone) text = text.replace("data: [DONE]\n\n", "");
    } else {
      const j = tryJson(text);
      if (j.ok && isObj(j.value)) {
        mutateJsonResponse(path, j.value, n);
        text = JSON.stringify(j.value);
      }
    }
    const out: Record<string, string> = { "content-type": ct };
    const ra = r.headers.get("retry-after");
    if (ra) out["retry-after"] = ra;
    res.writeHead(r.status, out);
    res.end(text);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}
