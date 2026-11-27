// mock 的"人格"：按文档声称的边界与线上特征，让同一个 mock 装成不同来源（Anthropic 官方 / Bedrock / Azure Foundry / OpenAI / Azure OpenAI）。
// 用路径前缀选择：<mock>/p/<persona>/v1/messages
//
// 这些是【测试夹具】，不是实测事实：数值来自各厂商文档（见 research_notes），文档可能过时或写错。
// 它们的用途是验证 gwprobe 自己——边界搜索能否收敛到夹具设定的数字、归属判定能否把"按文档描述的来源"排在第一、
// 能否区分最容易混淆的一对——而不是证明真实服务就是这个样子。真实服务要用真实 key 实测，再用 profile-from-run 固化。
import type { Obj, Protocol } from "../types.ts";
import { isObj, randHex } from "../util.ts";

export type LimitKey = "images" | "image_bytes" | "image_edge" | "pdf_pages" | "tools" | "tool_name_len" | "tool_desc_len" | "stop" | "messages" | "enum_size" | "properties" | "depth" | "anyof" | "max_tokens" | "temperature_x10";

export interface Persona {
  id: string;
  /** 允许的最大值（含）；超过就拒绝。未列出的键不限制 */
  limits: Partial<Record<LimitKey, number>>;
  /** 响应头；{uuid} {req} {hex} 会被替换 */
  headers: Record<string, string>;
  /** 响应 id 的头部替换：msg_ → X，toolu_ → Y */
  ids?: { message?: string; tool?: string };
  /** 拒绝时的错误措辞前缀（来源指纹的一部分） */
  error_style: "anthropic" | "openai" | "azure" | "bedrock";
}

export const PERSONAS: Record<string, Persona> = {
  "anthropic-1p": {
    id: "anthropic-1p",
    limits: { images: 600, image_bytes: 7_864_320, tools: 4096, tool_name_len: 128, temperature_x10: 10, max_tokens: 128_000 },
    headers: { "request-id": "req_{req}", "anthropic-organization-id": "{uuid}", "anthropic-ratelimit-requests-limit": "4000", "anthropic-ratelimit-requests-remaining": "3999" },
    ids: { message: "msg_01", tool: "toolu_01" },
    error_style: "anthropic",
  },
  "bedrock-claude": {
    id: "bedrock-claude",
    limits: { images: 20, image_bytes: 3_932_160, tools: 4096, tool_name_len: 64, temperature_x10: 10, max_tokens: 64_000 },
    headers: { "x-amzn-requestid": "{uuid}", "x-amzn-bedrock-invocation-latency": "412", "x-amzn-bedrock-input-token-count": "12" },
    ids: { message: "msg_bdrk_01", tool: "toolu_bdrk_01" },
    error_style: "bedrock",
  },
  "azure-foundry-claude": {
    id: "azure-foundry-claude",
    limits: { images: 600, image_bytes: 7_864_320, tools: 4096, tool_name_len: 128, temperature_x10: 10, max_tokens: 64_000 },
    headers: { "request-id": "{uuid}", "apim-request-id": "{uuid}", "x-ms-region": "East US 2" },
    ids: { message: "msg_01", tool: "toolu_01" },
    error_style: "azure",
  },
  openai: {
    id: "openai",
    limits: { images: 1500, tools: 128, tool_name_len: 64, stop: 4, enum_size: 1000, properties: 5000, depth: 10, temperature_x10: 20 },
    headers: { "openai-organization": "org-mock", "openai-processing-ms": "120", "x-request-id": "req_{hex}", "x-ratelimit-limit-requests": "5000", "x-ratelimit-remaining-requests": "4999" },
    error_style: "openai",
  },
  "azure-openai": {
    id: "azure-openai",
    limits: { images: 50, tools: 128, tool_name_len: 64, stop: 4, enum_size: 1000, properties: 100, depth: 5, messages: 2048, temperature_x10: 20 },
    headers: { "apim-request-id": "{uuid}", "x-ms-region": "East US", "azureml-model-session": "d{hex}", "x-request-id": "{uuid}" },
    error_style: "azure",
  },
};

export function expandHeaders(p: Persona): Record<string, string> {
  const uuid = () => `${randHex(4)}-${randHex(2)}-${randHex(2)}-${randHex(2)}-${randHex(6)}`;
  return Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k, v.replace(/\{uuid\}/g, uuid).replace(/\{req\}/g, () => randHex(12)).replace(/\{hex\}/g, () => randHex(10))]));
}

/** 对已生成的响应文本做 id 头部替换 */
export function rewriteIds(p: Persona, text: string): string {
  let out = text;
  if (p.ids?.message) out = out.replace(/"id":"msg_/g, `"id":"${p.ids.message}`);
  if (p.ids?.tool) out = out.replace(/"id":"toolu_/g, `"id":"${p.ids.tool}`);
  return out;
}

// ---------- 从请求里量出各个"规模" ----------

export type Measures = Partial<Record<LimitKey, number>>;

const maxOf = (a: number | undefined, b: number) => (a === undefined || b > a ? b : a);

function walk(v: unknown, f: (k: string, x: unknown, parent: Obj) => void, depth = 0): void {
  if (depth > 400) return;
  if (Array.isArray(v)) for (const x of v) walk(x, f, depth + 1);
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
    f(k, x, v);
    walk(x, f, depth + 1);
  }
}

function schemaDepth(v: unknown, depth = 0): number {
  if (!isObj(v)) return depth;
  let best = depth;
  if (isObj(v.properties)) for (const c of Object.values(v.properties)) best = Math.max(best, schemaDepth(c, depth + 1));
  if (v.items) best = Math.max(best, schemaDepth(v.items, depth));
  for (const k of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(v[k])) for (const c of v[k]) best = Math.max(best, schemaDepth(c, depth));
  return best;
}

export function measure(protocol: Protocol, body: Obj): Measures {
  const m: Measures = {};
  let images = 0;
  walk(body, (k, x, parent) => {
    if (k === "type" && (x === "image" || x === "input_image")) images++;
    if (k === "image_url" && parent.type === "image_url") images++;
    if (k === "inlineData" && isObj(x) && String(x.mimeType).startsWith("image/")) images++;
    if (k === "enum" && Array.isArray(x)) m.enum_size = maxOf(m.enum_size, x.length);
    if (k === "properties" && isObj(x)) m.properties = maxOf(m.properties, Object.keys(x).length);
    if (k === "anyOf" && Array.isArray(x)) m.anyof = maxOf(m.anyof, x.length);
    if (k === "data" && typeof x === "string" && parent.type === "base64" && parent.media_type !== "application/pdf") m.image_bytes = maxOf(m.image_bytes, x.length);
    if (k === "url" && typeof x === "string" && x.startsWith("data:image/")) m.image_bytes = maxOf(m.image_bytes, x.length);
    if (k === "data" && isObj(parent) && String((parent as Obj).mimeType ?? "").startsWith("image/") && typeof x === "string") m.image_bytes = maxOf(m.image_bytes, x.length);
  });
  if (images) m.images = images;
  // 图片边长：从 PNG 头读
  walk(body, (k, x) => {
    if ((k === "data" || k === "url") && typeof x === "string") {
      const b64 = x.startsWith("data:") ? x.slice(x.indexOf(",") + 1) : x;
      if (b64.startsWith("iVBORw0KGgo")) {
        const buf = Buffer.from(b64.slice(0, 64), "base64");
        if (buf.length >= 24) m.image_edge = maxOf(m.image_edge, Math.max(buf.readUInt32BE(16), buf.readUInt32BE(20)));
      }
    }
  });
  // PDF 页数：数 /Type /Page
  walk(body, (k, x) => {
    if (k === "data" && typeof x === "string" && x.startsWith("JVBERi")) {
      const txt = Buffer.from(x, "base64").toString("latin1");
      m.pdf_pages = maxOf(m.pdf_pages, (txt.match(/\/Type \/Page\b(?!s)/g) ?? []).length);
    }
  });
  const tools: Obj[] = Array.isArray(body.tools) ? body.tools : [];
  let toolCount = 0;
  for (const t of tools) {
    const decls = Array.isArray(t.functionDeclarations) ? t.functionDeclarations : [t];
    for (const d of decls) {
      toolCount++;
      const name = String(d.name ?? d.function?.name ?? "");
      m.tool_name_len = maxOf(m.tool_name_len, name.length);
      const desc = String(d.description ?? d.function?.description ?? "");
      m.tool_desc_len = maxOf(m.tool_desc_len, desc.length);
    }
  }
  if (toolCount) m.tools = toolCount;
  const stop = body.stop ?? body.stop_sequences ?? body.generationConfig?.stopSequences;
  if (Array.isArray(stop)) m.stop = stop.length;
  const msgs = body.messages ?? body.input ?? body.contents;
  if (Array.isArray(msgs)) m.messages = msgs.length;
  const mt = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens;
  if (typeof mt === "number") m.max_tokens = mt;
  const temp = body.temperature ?? body.generationConfig?.temperature;
  if (typeof temp === "number") m.temperature_x10 = Math.round(temp * 10);
  // 嵌套深度：在所有 schema 里取最大
  let depth = 0;
  walk(body, (k, x) => {
    if (k === "schema" || k === "parameters" || k === "input_schema" || k === "responseSchema" || k === "responseJsonSchema") depth = Math.max(depth, schemaDepth(x));
  });
  if (depth) m.depth = depth;
  void protocol;
  return m;
}

const WHAT: Record<LimitKey, string> = {
  images: "images",
  image_bytes: "image size",
  image_edge: "image dimension",
  pdf_pages: "pdf pages",
  tools: "tools",
  tool_name_len: "tool name length",
  tool_desc_len: "tool description length",
  stop: "stop sequences",
  messages: "messages",
  enum_size: "enum values",
  properties: "properties",
  depth: "nesting depth",
  anyof: "anyOf branches",
  max_tokens: "max_tokens",
  temperature_x10: "temperature",
};

/** 违反哪个限制 → 按来源风格的错误消息 */
export function personaViolation(p: Persona, protocol: Protocol, body: Obj): { status: number; message: string; code?: string } | undefined {
  const m = measure(protocol, body);
  for (const [key, lim] of Object.entries(p.limits) as [LimitKey, number][]) {
    const n = m[key];
    if (n === undefined || n <= lim) continue;
    const what = WHAT[key];
    const shown = key === "temperature_x10" ? [n / 10, lim / 10] : [n, lim];
    switch (p.error_style) {
      case "anthropic":
        if (key === "max_tokens") return { status: 400, message: `max_tokens: ${n} > ${lim}, which is the maximum allowed number of output tokens for ${String(body.model ?? "the model")}`, code: "invalid_request_error" };
        return { status: 400, message: `messages: too many ${what}: ${shown[0]} > ${shown[1]}`, code: "invalid_request_error" };
      case "bedrock":
        return { status: 400, message: `ValidationException: Input validation failed: ${what} (${shown[0]}) exceeds the limit of ${shown[1]} for this model`, code: "ValidationException" };
      case "azure":
        return { status: 400, message: `Azure OpenAI/Foundry: the request contains ${shown[0]} ${what}, the maximum is ${shown[1]}.`, code: "BadRequest" };
      case "openai":
        return { status: 400, message: `Invalid request: ${what}: got ${shown[0]}, expected at most ${shown[1]}.`, code: "invalid_request_error" };
    }
  }
  return undefined;
}
