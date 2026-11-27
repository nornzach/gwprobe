// 故障目录：每一项复现一个上游 issue 里记录的真实网关缺陷（出处写在 src；"pattern" 表示多处共有的模式，没有单一出处）。
// 新读到一个 issue 就往这里加一项；召回测试（test/recall.slow.ts）保证每一项都会被检出，并且干净网关零发现。
type Obj = Record<string, any>;
interface SseEv { event?: string; data: any; raw?: string }

export interface Fault {
  id: string;
  src: string;
  desc: string;
  /** 期望检测器应当报出的东西（人工判断用） */
  note: string;
  req?(path: string, b: Obj): void;
  json?(path: string, b: Obj, status: number): { status?: number } | void;
  sse?(path: string, evs: SseEv[]): SseEv[] | void;
  sseText?(path: string, text: string): string;
  shortCircuit?(path: string, b: Obj): { status: number; body: Obj } | null;
}

const isChat = (p: string) => p.endsWith("/chat/completions");
const isAnth = (p: string) => p.endsWith("/messages");
const isResp = (p: string) => p.endsWith("/responses");
const eachBlock = (b: Obj, fn: (blk: Obj, msg: Obj) => void) => {
  for (const m of [...(b.messages ?? [])]) if (Array.isArray(m.content)) for (const c of m.content) fn(c, m);
  if (Array.isArray(b.system)) for (const c of b.system) fn(c, b);
};

export const FAULTS: Fault[] = [
  {
    id: "ghost-tool-call",
    src: "litellm #39796 并行流式偶发 index=1 的幽灵 tool call",
    desc: "Chat 流里在真实调用之后插入一个 id/name/arguments 全空的 index 1 增量",
    note: "STREAM_GRAMMAR 或 EXTRA 工具调用",
    sse(p, evs) {
      if (!isChat(p)) return;
      const out: SseEv[] = [];
      let done = false;
      for (const e of evs) {
        out.push(e);
        if (!done && e.data?.choices?.[0]?.delta?.tool_calls) {
          done = true;
          out.push({ data: { ...e.data, choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "", type: "function", function: { name: "", arguments: "" } }] }, finish_reason: null }] } });
        }
      }
      return out;
    },
  },
  {
    id: "drop-text-after-thinking",
    src: "litellm #30765 /v1/messages 流式丢掉 thinking→text 切换后的第一个 text_delta",
    desc: "Anthropic 流里删掉每个 text 块的第一个 text_delta",
    note: "文本被截（SEMANTIC_DEGRADED / baseline_diff）",
    sse(p, evs) {
      if (!isAnth(p)) return;
      const seen = new Set<number>();
      return evs.filter((e) => {
        if (e.data?.type === "content_block_delta" && e.data.delta?.type === "text_delta" && !seen.has(e.data.index)) { seen.add(e.data.index); return false; }
        return true;
      });
    },
  },
  {
    id: "truncated-args-looks-ok",
    src: "sub2api #8505 流异常终止仍补发 end_turn/[DONE]；OpenRouter ai-sdk-provider #558 提前 EOF 被合成成功的空调用",
    desc: "把 Chat 流里工具参数的最后一个增量去掉，但仍以 finish_reason=tool_calls + [DONE] 收尾",
    note: "工具参数不是合法 JSON（static）",
    sse(p, evs) {
      if (isChat(p)) {
        let lastIdx = -1;
        evs.forEach((e, i) => { if (e.data?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments) lastIdx = i; });
        return evs.filter((_, i) => i !== lastIdx);
      }
      if (isAnth(p)) {
        let lastIdx = -1;
        evs.forEach((e, i) => { if (e.data?.delta?.type === "input_json_delta") lastIdx = i; });
        return evs.filter((_, i) => i !== lastIdx);
      }
    },
  },
  {
    id: "empty-content-sanitized",
    src: "litellm #24498 空消息被替换成 '[System: Empty message content sanitised…]'",
    desc: "请求里 content 为空字符串/空文本块时，网关换成占位文本",
    note: "REQUEST_REWRITE（mock 日志）",
    req(p, b) {
      const PH = "[System: Empty message content sanitised to satisfy protocol]";
      for (const m of b.messages ?? []) {
        if (m.content === "") m.content = PH;
        if (Array.isArray(m.content)) for (const c of m.content) { if (c.type === "text" && c.text === "") c.text = PH; if (c.type === "tool_result" && (c.content === "" || c.content === undefined)) c.content = PH; }
        if (m.role === "tool" && m.content === "") m.content = PH;
      }
    },
  },
  {
    id: "dots-in-tool-only-turn",
    src: "new-api #8049 只含 tool_use 的 assistant 回合被注入 '...' 文本块",
    desc: "Anthropic 请求里，纯 tool_use 的 assistant 回合前插入 text:'...'",
    note: "REQUEST_REWRITE（mock 日志）",
    req(p, b) {
      if (!isAnth(p)) return;
      for (const m of b.messages ?? []) if (m.role === "assistant" && Array.isArray(m.content) && m.content.some((c: Obj) => c.type === "tool_use") && !m.content.some((c: Obj) => c.type === "text" && c.text)) m.content.unshift({ type: "text", text: "..." });
    },
  },
  {
    id: "reasoning-tokens-zero",
    src: "OpenRouter docs #296 模型输出了推理但 reasoning_tokens=0",
    desc: "usage 里的 reasoning_tokens 一律清零",
    note: "USAGE_ARITH 或计费审计",
    json(p, b) {
      const u = b.usage; if (!u) return;
      if (u.completion_tokens_details) u.completion_tokens_details.reasoning_tokens = 0;
      if (u.output_tokens_details) u.output_tokens_details.reasoning_tokens = 0;
    },
    sse(p, evs) {
      for (const e of evs) { const u = e.data?.usage ?? e.data?.response?.usage; if (!u) continue; if (u.completion_tokens_details) u.completion_tokens_details.reasoning_tokens = 0; if (u.output_tokens_details) u.output_tokens_details.reasoning_tokens = 0; }
    },
  },
  {
    id: "stream-usage-missing",
    src: "OpenRouter python-sdk #1129 多个免费模型流式 usage=None",
    desc: "Chat 流里带 usage 的末帧被整个丢掉",
    note: "D2-stream-include-usage",
    sse(p, evs) { if (isChat(p)) return evs.filter((e) => !(e.data && typeof e.data === "object" && e.data.usage)); },
  },
  {
    id: "cached-tokens-zero",
    src: "new-api #5335 缓存永不命中，cached_tokens 恒为 0",
    desc: "把所有缓存相关 usage 字段清零",
    note: "H3-cache-stability / G6",
    json(p, b) {
      const u = b.usage; if (!u) return;
      if (u.prompt_tokens_details) u.prompt_tokens_details.cached_tokens = 0;
      if (u.input_tokens_details) u.input_tokens_details.cached_tokens = 0;
      if ("cache_read_input_tokens" in u) u.cache_read_input_tokens = 0;
    },
    sse(p, evs) {
      for (const e of evs) { const u = e.data?.usage ?? e.data?.message?.usage ?? e.data?.response?.usage; if (!u) continue; if (u.prompt_tokens_details) u.prompt_tokens_details.cached_tokens = 0; if (u.input_tokens_details) u.input_tokens_details.cached_tokens = 0; if ("cache_read_input_tokens" in u) u.cache_read_input_tokens = 0; }
    },
  },
  {
    id: "model-substituted",
    src: "OpenRouter docs #601 别名悄悄换成别的模型并按更高价计费；pattern",
    desc: "响应里的 model 字段被换成另一个模型名（请求的是 mock-model）",
    note: "ID/model 回显检查",
    json(p, b) { if (typeof b.model === "string") b.model = "claude-haiku-3-5"; if (b.response?.model) b.response.model = "claude-haiku-3-5"; },
    sse(p, evs) { for (const e of evs) { if (typeof e.data?.model === "string") e.data.model = "claude-haiku-3-5"; if (e.data?.message?.model) e.data.message.model = "claude-haiku-3-5"; if (e.data?.response?.model) e.data.response.model = "claude-haiku-3-5"; } },
  },
  {
    id: "reasoning-replay-stripped",
    src: "litellm #26395 DeepSeek 多轮 reasoning_content 被剥掉；ai-sdk-provider #582/#540 签名块合并或丢失",
    desc: "请求里 assistant 消息的 reasoning_content / reasoning_details / thinking 块被删",
    note: "C1/C2 推理回传 + mock 签名校验",
    req(p, b) {
      for (const m of b.messages ?? []) {
        delete m.reasoning_content; delete m.reasoning_details; delete m.reasoning;
        if (Array.isArray(m.content)) m.content = m.content.filter((c: Obj) => c.type !== "thinking" && c.type !== "redacted_thinking");
      }
      if (Array.isArray(b.input)) b.input = b.input.filter((i: Obj) => i.type !== "reasoning");
    },
  },
  {
    id: "thinking-to-text-downgrade",
    src: "sub2api #8881 400 恢复循环把 thinking 转 text、tool_use/tool_result 降级成文本",
    desc: "Anthropic 请求里 thinking 块变 text，tool_use/tool_result 变成 '(tool_use) name=…' 文本",
    note: "REQUEST_REWRITE（mock 日志）",
    req(p, b) {
      if (!isAnth(p)) return;
      for (const m of b.messages ?? []) {
        if (!Array.isArray(m.content)) continue;
        m.content = m.content.map((c: Obj) => c.type === "thinking" ? { type: "text", text: c.thinking ?? "" } : c.type === "tool_use" ? { type: "text", text: `(tool_use) name=${c.name} input=${JSON.stringify(c.input)}` } : c.type === "tool_result" ? { type: "text", text: `(tool_result) ${JSON.stringify(c.content)}` } : c);
      }
    },
  },
  {
    id: "error-envelope-newapi",
    src: "new-api #8440 错误信封 type 取内部码 new_api_error，消息尾追加 (request id: …)",
    desc: "上游 4xx 错误体里 type 改成 new_api_error，message 追加 request id",
    note: "F1/F2 错误信封 + ID-*-err",
    json(p, b, st) { if (st >= 400 && b.error) { b.error.type = "new_api_error"; if (typeof b.error.message === "string") b.error.message += " (request id: 20261127085500123456789)"; } },
  },
  {
    id: "count-tokens-404",
    src: "new-api #8440 /v1/messages/count_tokens 被禁用返回 404",
    desc: "count_tokens 路径直接 404",
    note: "P11-count-tokens / ID-ant-count-tokens",
    shortCircuit(p) { return p.endsWith("/count_tokens") ? { status: 404, body: { error: { message: "Invalid URL (POST /v1/messages/count_tokens)", type: "invalid_request_error" } } } : null; },
  },
  {
    id: "stop-seq-as-string",
    src: "new-api #8440 单个 stop_sequences 被发成字符串 stop",
    desc: "Anthropic 请求里单元素 stop_sequences 变成字符串字段 stop",
    note: "P1-stop-sequence / REQUEST_REWRITE",
    req(p, b) { if (isAnth(p) && Array.isArray(b.stop_sequences) && b.stop_sequences.length === 1) { b.stop = b.stop_sequences[0]; delete b.stop_sequences; } },
  },
  {
    id: "responses-keepalive-event",
    src: "OpenRouter python-sdk #266 Responses 流里出现 response.keep_alive 心跳",
    desc: "Responses SSE 每隔几个事件插入 event: response.keep_alive",
    note: "STREAM_GRAMMAR（未知事件）",
    sse(p, evs) { if (!isResp(p)) return; const out: SseEv[] = []; evs.forEach((e, i) => { out.push(e); if (i % 3 === 1) out.push({ event: "response.keep_alive", data: { type: "response.keep_alive", sequence_number: 999 + i } }); }); return out; },
  },
  {
    id: "midstream-error-string-code",
    src: "OpenRouter go-sdk #1028 流中途错误帧 code 为字符串",
    desc: "Chat 流在末帧前插入 {error:{code:'rate_limit_exceeded',…}} 帧，随后仍以 stop 收尾",
    note: "STREAM_GRAMMAR / 错误帧",
    sse(p, evs) { if (!isChat(p)) return; const out = [...evs]; const idx = out.findIndex((e) => e.data?.choices?.[0]?.finish_reason); if (idx > 0) out.splice(idx, 0, { data: { error: { code: "rate_limit_exceeded", message: "Provider returned error" } } }); return out; },
  },
  {
    id: "finish-reason-tool-as-stop",
    src: "pattern：finish_reason/stop_reason 映射错误（LiteLLM/new-api 多个 issue）",
    desc: "有工具调用时 finish_reason 仍写 stop，stop_reason 写 end_turn",
    note: "SEMANTIC_DEGRADED",
    json(p, b) { for (const c of b.choices ?? []) if (c.finish_reason === "tool_calls") c.finish_reason = "stop"; if (b.stop_reason === "tool_use") b.stop_reason = "end_turn"; },
    sse(p, evs) { for (const e of evs) { const c = e.data?.choices?.[0]; if (c?.finish_reason === "tool_calls") c.finish_reason = "stop"; if (e.data?.delta?.stop_reason === "tool_use") e.data.delta.stop_reason = "end_turn"; } },
  },
  {
    id: "length-as-stop",
    src: "pattern：max_tokens 截断被报成正常结束（OpenRouter docs #538 同类）",
    desc: "finish_reason=length / stop_reason=max_tokens 一律改成 stop / end_turn",
    note: "P2-max-tokens-effect",
    json(p, b) { for (const c of b.choices ?? []) if (c.finish_reason === "length") c.finish_reason = "stop"; if (b.stop_reason === "max_tokens") b.stop_reason = "end_turn"; },
    sse(p, evs) { for (const e of evs) { const c = e.data?.choices?.[0]; if (c?.finish_reason === "length") c.finish_reason = "stop"; if (e.data?.delta?.stop_reason === "max_tokens") e.data.delta.stop_reason = "end_turn"; } },
  },
  {
    id: "cache-control-stripped-all",
    src: "new-api #5335 / OpenRouter ai-sdk-provider #508 #498 cache_control 在消息/工具上被静默丢弃",
    desc: "删掉 system、messages、tools 上所有 cache_control",
    note: "G6 / K-CC6 / H3",
    req(p, b) { eachBlock(b, (c) => delete c.cache_control); for (const t of b.tools ?? []) delete t.cache_control; delete b.cache_control; for (const m of b.messages ?? []) delete m.cache_control; },
  },
  {
    id: "tool-choice-downgraded",
    src: "pattern：LiteLLM drop_params / OpenRouter 对不支持强制工具的 provider 静默降级为 auto",
    desc: "tool_choice required/强制指定被改成 auto",
    note: "B3-forced-named-tool",
    req(p, b) { if (b.tool_choice === "required" || (b.tool_choice && typeof b.tool_choice === "object" && (b.tool_choice.type === "function" || b.tool_choice.type === "tool" || b.tool_choice.type === "any"))) b.tool_choice = p.endsWith("/messages") ? { type: "auto" } : "auto"; },
  },
  {
    id: "images-dropped",
    src: "pattern：不支持多模态的渠道静默丢掉 image 块",
    desc: "请求里 image/image_url/input_image 内容块被删除",
    note: "LIM-image-* / 附件探针",
    req(p, b) { for (const m of b.messages ?? []) if (Array.isArray(m.content)) m.content = m.content.filter((c: Obj) => !["image", "image_url", "input_image"].includes(c.type)); },
  },
  {
    id: "response-format-dropped",
    src: "OpenRouter：response_format 被静默忽略；ai-sdk-provider #543 strict 未转发",
    desc: "json_schema / output_config.format 整个被删",
    note: "E4-json-schema-output",
    req(p, b) { delete b.response_format; if (b.text) delete b.text.format; if (b.output_config) delete b.output_config.format; delete b.output_format; },
  },
  {
    id: "usage-inflated",
    src: "逆向中转站计费注水（项目自带 H1/H2）",
    desc: "usage 里所有 input/prompt token ×3",
    note: "H2-token-count-linearity / billing audit",
    json(p, b) { const u = b.usage; if (!u) return; if (typeof u.prompt_tokens === "number") { u.prompt_tokens *= 3; if (typeof u.total_tokens === "number") u.total_tokens = u.prompt_tokens + u.completion_tokens; } if (typeof u.input_tokens === "number") u.input_tokens *= 3; },
  },
  {
    id: "effort-saturated-high",
    src: "new-api #5922 #7508 Claude 预算档位被饱和到 high",
    desc: "reasoning_effort / output_config.effort / reasoning.effort 一律改成 high",
    note: "R4-effort-values / K-CC2",
    req(p, b) { if (b.reasoning_effort) b.reasoning_effort = "high"; if (b.output_config?.effort) b.output_config.effort = "high"; if (b.reasoning?.effort) b.reasoning.effort = "high"; },
  },
  {
    id: "merge-adjacent-same-role",
    src: "new-api #7920 相邻同角色消息合并时丢了 tool_calls",
    desc: "Chat 请求里连续 assistant 消息被合并，后一条的 tool_calls 丢失",
    note: "P5-consecutive-roles / A2",
    req(p, b) {
      if (!isChat(p) || !Array.isArray(b.messages)) return;
      const out: Obj[] = [];
      for (const m of b.messages) { const prev = out[out.length - 1]; if (prev && prev.role === m.role && m.role === "assistant") { prev.content = `${prev.content ?? ""}${m.content ?? ""}`; } else out.push(m); }
      b.messages = out;
    },
  },
  {
    id: "sse-id-changes",
    src: "pattern：多渠道轮询导致流内 id 变化",
    desc: "Chat 流后半段 chunk id 被换成另一个值",
    note: "STREAM_GRAMMAR（id change）",
    sse(p, evs) { if (!isChat(p)) return; evs.forEach((e, i) => { if (i > 2 && e.data?.id) e.data.id = `${e.data.id}-x`; }); },
  },
  {
    id: "tool-args-pretty-whitespace",
    src: "pattern：arguments 被重新序列化（空白/键序变化）",
    desc: "Chat 非流式 arguments 字符串被重排键序并 pretty-print",
    note: "无害的重新序列化：只应记为 S4，不应报 S1/S2（检验误报）",
    json(p, b) { for (const c of b.choices ?? []) for (const tc of c.message?.tool_calls ?? []) { try { const o = JSON.parse(tc.function.arguments); tc.function.arguments = JSON.stringify(Object.fromEntries(Object.entries(o).reverse()), null, 2); } catch {} } },
  },

  // ======== 第二批：来自 LiteLLM / new-api / sub2api 的 issue ========
  {
    id: "thinking-delta-in-text-block",
    src: "litellm #32357 /v1/messages 适配器把 thinking_delta 流进 text 块",
    desc: "Anthropic 流里 thinking 块的 content_block_start 类型被写成 text，delta 仍是 thinking_delta",
    note: "STREAM_GRAMMAR（delta 类型与块类型不符）",
    sse(p, evs) { if (!isAnth(p)) return; for (const e of evs) if (e.data?.type === "content_block_start" && e.data.content_block?.type === "thinking") e.data.content_block = { type: "text", text: "" }; },
  },
  {
    id: "duplicate-block-stop",
    src: "litellm #37273 /v1/messages 流为同一个 tool_use 块发两次 content_block_stop，工具被执行两次",
    desc: "每个 content_block_stop 重复一次",
    note: "STREAM_GRAMMAR",
    sse(p, evs) { if (!isAnth(p)) return; return evs.flatMap((e) => (e.data?.type === "content_block_stop" ? [e, { ...e, data: { ...e.data } }] : [e])); },
  },
  {
    id: "text-as-empty-input-json",
    src: "litellm #29286 /v1/messages 流把 text_delta 发成空的 input_json_delta",
    desc: "text_delta 被换成 input_json_delta{partial_json:''}",
    note: "STREAM_GRAMMAR / 文本丢失",
    sse(p, evs) { if (!isAnth(p)) return; for (const e of evs) if (e.data?.delta?.type === "text_delta") e.data.delta = { type: "input_json_delta", partial_json: "" }; },
  },
  {
    id: "usage-in-final-choice-chunk",
    src: "litellm #28735 #36168 include_usage 末帧 choices 非空（应为 []）",
    desc: "把 usage 合并进带 finish_reason 的最后一个 choice 块，不再单独发 choices:[] 的 usage 帧",
    note: "D2-stream-include-usage",
    sse(p, evs) { if (!isChat(p)) return; const u = evs.find((e) => e.data?.usage && Array.isArray(e.data.choices) && e.data.choices.length === 0); if (!u) return; const out = evs.filter((e) => e !== u); const f = out.find((e) => e.data?.choices?.[0]?.finish_reason); if (f) f.data.usage = u.data.usage; return out; },
  },
  {
    id: "stream-drops-all-tool-args",
    src: "litellm #25390 #45348 流式丢 tool_use.input（非流式正常）",
    desc: "流里所有工具参数增量被丢掉，调用名保留",
    note: "SEMANTIC_DEGRADED（参数为空）",
    sse(p, evs) { if (isChat(p)) { for (const e of evs) for (const tc of e.data?.choices?.[0]?.delta?.tool_calls ?? []) if (tc.function) tc.function.arguments = ""; return; } if (isAnth(p)) return evs.filter((e) => e.data?.delta?.type !== "input_json_delta"); },
  },
  {
    id: "duplicate-args-delta",
    src: "litellm #48773 Responses 桥在 chat 流式里重复 tool-call arguments",
    desc: "Chat 流里每个 arguments 增量发两遍",
    note: "STREAM_GRAMMAR（拼接后不是合法 JSON）",
    sse(p, evs) { if (!isChat(p)) return; return evs.flatMap((e) => (e.data?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ? [e, { ...e, data: JSON.parse(JSON.stringify(e.data)) }] : [e])); },
  },
  {
    id: "tool-result-is-error-dropped",
    src: "litellm #44979 #49359 tool_result.is_error 在翻译时丢失",
    desc: "Anthropic 请求里所有 tool_result.is_error 被删",
    note: "G2-tool-error-recovery / REQUEST_REWRITE",
    req(p, b) { if (!isAnth(p)) return; eachBlock(b, (c) => { if (c.type === "tool_result") delete c.is_error; }); },
  },
  {
    id: "blank-assistant-after-tool-calls",
    src: "litellm #31553 带 tool_calls 的 assistant 消息后多出一条空 assistant 消息",
    desc: "Chat 请求里每条带 tool_calls 的 assistant 后插入 {role:assistant, content:''}",
    note: "REQUEST_REWRITE",
    req(p, b) { if (!isChat(p) || !Array.isArray(b.messages)) return; b.messages = b.messages.flatMap((m: Obj) => (m.role === "assistant" && m.tool_calls?.length ? [m, { role: "assistant", content: "" }] : [m])); },
  },
  {
    id: "tool-id-rewritten",
    src: "litellm #32214 sanitize_tool_use_ids 改写 id 打断多轮；#19061 unexpected tool_use_id",
    desc: "请求里 tool_call_id / tool_use_id / call_id 被统一改写（前缀换掉），上游看到的 id 与客户端不同",
    note: "REQUEST_REWRITE（mock 日志）",
    req(p, b) {
      const rw = (id: any) => (typeof id === "string" ? id.replace(/^(call_|toolu_|fc_)/, "x_") : id);
      for (const m of b.messages ?? []) { if (m.tool_call_id) m.tool_call_id = rw(m.tool_call_id); for (const tc of m.tool_calls ?? []) tc.id = rw(tc.id); if (Array.isArray(m.content)) for (const c of m.content) { if (c.tool_use_id) c.tool_use_id = rw(c.tool_use_id); if (c.type === "tool_use") c.id = rw(c.id); } }
      if (Array.isArray(b.input)) for (const i of b.input) if (i.call_id) i.call_id = rw(i.call_id);
    },
  },
  {
    id: "reasoning-leaks-into-content",
    src: "litellm #42005 #27492 推理内容泄漏成助手文本 / 有 reasoning_content 时丢 content",
    desc: "Chat 响应里 reasoning_content 被拼进 content，原字段删除",
    note: "SEMANTIC_DEGRADED / MISSING 推理字段",
    json(p, b) { for (const c of b.choices ?? []) { const m = c.message; if (m?.reasoning_content) { m.content = `${m.reasoning_content}${m.content ?? ""}`; delete m.reasoning_content; } } },
  },
  {
    id: "null-body-200",
    src: "litellm #43165 fallback 成功后返回 200 但响应体为空",
    desc: "非流式响应体被换成 {}（HTTP 200）",
    note: "SEMANTIC_DEGRADED / MISSING",
    json(p, b) { for (const k of Object.keys(b)) delete b[k]; },
  },
  {
    id: "internal-param-leak",
    src: "litellm #28146 _litellm_* 内部参数泄漏到上游请求",
    desc: "往请求里塞 _gateway_tpm_limit 之类的未知字段",
    note: "UPSTREAM_INVALID（mock 严格校验）",
    req(p, b) { if (p.includes("/count_tokens")) return; b._gateway_tpm_limit = 100000; },
  },
  {
    id: "stream-usage-undercount",
    src: "litellm #36114 流式 usage 严重少计，非流式正常；new-api #6212 流式 prompt_tokens 比非流式多 400-1000",
    desc: "只有流式响应里的 usage 被改动（output 减半且 total 同步），非流式不变",
    note: "需要 流式/非流式 一致性对比——预期漏检",
    sse(p, evs) { for (const e of evs) { const u = e.data?.usage; if (u && typeof u.completion_tokens === "number") { u.completion_tokens = Math.max(1, Math.floor(u.completion_tokens / 2)); if (typeof u.total_tokens === "number") u.total_tokens = u.prompt_tokens + u.completion_tokens; } const mu = e.data?.usage; if (mu && typeof mu.output_tokens === "number") mu.output_tokens = Math.max(1, Math.floor(mu.output_tokens / 2)); } },
  },
  {
    id: "anthropic-stream-no-terminal",
    src: "new-api #4697 /v1/messages 流缺 content_block_stop / message_delta / message_stop",
    desc: "Anthropic 流的 content_block_stop、message_delta、message_stop 全被删",
    note: "STREAM_GRAMMAR",
    sse(p, evs) { if (!isAnth(p)) return; return evs.filter((e) => !["content_block_stop", "message_delta", "message_stop"].includes(e.data?.type)); },
  },
  {
    id: "stream-cut-midway",
    src: "new-api #6547 #7912 流式 scanner_error / 频繁 EOF",
    desc: "SSE 流在一半处被截断（无结束标志）",
    note: "STREAM_GRAMMAR",
    sse(p, evs) { return evs.slice(0, Math.max(2, Math.floor(evs.length / 2))); },
  },
  {
    id: "responses-usage-lost",
    src: "new-api #6822 Responses 流式快照被丢弃，usage 丢失",
    desc: "Responses 流的 response.completed 里 usage 被删",
    note: "MISSING usage",
    sse(p, evs) { if (!isResp(p)) return; for (const e of evs) if (e.data?.response?.usage) delete e.data.response.usage; },
  },
  {
    id: "responses-args-object",
    src: "new-api #4432 Responses 流转发 tool call 时 arguments 类型解析错误",
    desc: "Responses 流里 function_call 的 arguments 由字符串变成对象",
    note: "TYPE_CHANGED",
    sse(p, evs) { if (!isResp(p)) return; for (const e of evs) { const it = e.data?.item ?? undefined; if (it?.type === "function_call" && typeof it.arguments === "string") { try { it.arguments = JSON.parse(it.arguments); } catch {} } for (const o of e.data?.response?.output ?? []) if (o.type === "function_call" && typeof o.arguments === "string") { try { o.arguments = JSON.parse(o.arguments); } catch {} } } },
  },
  {
    id: "system-to-developer",
    src: "new-api #2542 强行把 role:system 转成 role:developer",
    desc: "Chat 请求里 role=system 全改成 developer",
    note: "REQUEST_REWRITE（mock 日志）",
    req(p, b) { if (!isChat(p)) return; for (const m of b.messages ?? []) if (m.role === "system") m.role = "developer"; },
  },
  {
    id: "model-name-rewritten",
    src: "new-api #2714 -thinking 后缀时有时无地被去掉；模型映射改写",
    desc: "上游请求里 model 被改成 model-mapped",
    note: "REQUEST_REWRITE",
    req(p, b) { if (typeof b.model === "string") b.model = `${b.model}-mapped`; },
  },
  {
    id: "tool-name-sanitized",
    src: "new-api #2370 经 OpenRouter 的工具名称不一致；P6 同类",
    desc: "请求里工具名中的非字母数字被替换成下划线（上游回显改过的名字，网关不映射回来）",
    note: "SEMANTIC_DEGRADED / RESPONSE name 改变",
    req(p, b) { for (const t of b.tools ?? []) { if (t.name) t.name = t.name.replace(/[^a-zA-Z0-9_]/g, "_"); if (t.function?.name) t.function.name = t.function.name.replace(/[^a-zA-Z0-9_]/g, "_"); } },
  },
  {
    id: "cache-control-overflow",
    src: "sub2api #190 'A maximum of 4 blocks with cache_control may be provided. Found 5'",
    desc: "网关给每个 system/user 内容块都注入 cache_control，超过 4 个",
    note: "UPSTREAM_INVALID / REJECT",
    req(p, b) { if (!isAnth(p)) return; const add = (c: Obj) => { c.cache_control = { type: "ephemeral" }; }; if (typeof b.system === "string") b.system = [{ type: "text", text: b.system }]; if (Array.isArray(b.system)) b.system.forEach(add); for (const m of b.messages ?? []) { if (typeof m.content === "string") m.content = [{ type: "text", text: m.content }]; if (Array.isArray(m.content)) m.content.forEach(add); } },
  },
  {
    id: "responses-nonfunction-tools-dropped",
    src: "sub2api #7285 DeepSeek /responses 接受但静默忽略 input[].additional_tools；#6071 custom_tool 被当 function",
    desc: "Responses 请求里非 function 的工具（custom/web_search 等）被删",
    note: "K-CX4-tool-types / PARAM_IGNORED",
    req(p, b) { if (isResp(p) && Array.isArray(b.tools)) b.tools = b.tools.filter((t: Obj) => t.type === "function"); },
  },

  // ======== 第三批：来自 CLIProxyAPI issue/PR 及 new-api/sub2api 修复 PR ========
  {
    id: "system-prompt-dropped",
    src: "CLIProxyAPI #905 更新后自定义 System Prompt 无效",
    desc: "system / instructions / systemInstruction 被整个删掉",
    note: "需要语义探针验证 system 生效",
    req(p, b) { delete b.system; delete b.instructions; delete b.systemInstruction; if (Array.isArray(b.messages)) b.messages = b.messages.filter((m: Obj) => m.role !== "system" && m.role !== "developer"); },
  },
  {
    id: "nonstream-empty-content",
    src: "CLIProxyAPI #2587 #2583 非流式返回空内容/content:null（流式正常）",
    desc: "非流式文本响应的 content 变成 null / 空数组 / 空 output",
    note: "SEMANTIC_DEGRADED（文本为空）",
    json(p, b) {
      for (const c of b.choices ?? []) if (c.message && !c.message.tool_calls) c.message.content = null;
      if (Array.isArray(b.content) && !b.content.some((x: Obj) => x.type === "tool_use")) b.content = [];
      if (Array.isArray(b.output) && !b.output.some((x: Obj) => x.type === "function_call")) b.output = b.output.filter((x: Obj) => x.type !== "message");
    },
  },
  {
    id: "responses-callid-inconsistent",
    src: "CLIProxyAPI #2585 Responses function_call 流内 id/name 不一致",
    desc: "response.output_item.done 里 function_call 的 call_id 与 added 事件不同",
    note: "STREAM_GRAMMAR / ID_SHAPE",
    sse(p, evs) { if (!isResp(p)) return; for (const e of evs) if (e.data?.type === "response.output_item.done" && e.data.item?.type === "function_call" && e.data.item.call_id) e.data.item.call_id += "_x"; },
  },
  {
    id: "cache-prefix-perturbed",
    src: "CLIProxyAPI #592 随机 sessionId 破坏缓存；#2772 Claude Code 经 GPT 缓存命中极低；sub2api #1776 缓存抖动",
    desc: "每个请求的 system/instructions 开头插入随机串，前缀每次都变",
    note: "G6-prompt-cache-multiturn / H3-cache-stability",
    req(p, b) { const tag = `[req:${Math.random().toString(36).slice(2)}] `; if (typeof b.system === "string") b.system = tag + b.system; else if (Array.isArray(b.system) && b.system[0]) b.system[0].text = tag + b.system[0].text; else if (typeof b.instructions === "string") b.instructions = tag + b.instructions; else if (Array.isArray(b.messages) && b.messages[0]?.role === "system" && typeof b.messages[0].content === "string") b.messages[0].content = tag + b.messages[0].content; },
  },
  {
    id: "cache-hit-deducted-twice",
    src: "new-api #5003 命中缓存后输入 token 变负数；#6302 纯缓存命中漏扣/多扣 cached_tokens",
    desc: "usage 里 prompt/input tokens 减去 2 倍缓存读取量，缓存命中时可能为负",
    note: "USAGE_ARITH（负数）",
    json(p, b) { const u = b.usage; if (!u) return; const c = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0; if (c > 0) { if (typeof u.prompt_tokens === "number") u.prompt_tokens -= 2 * c; if (typeof u.input_tokens === "number") u.input_tokens -= 2 * c; } },
    sse(p, evs) { for (const e of evs) { const u = e.data?.usage ?? e.data?.message?.usage ?? e.data?.response?.usage; if (!u) continue; const c = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0; if (c > 0) { if (typeof u.prompt_tokens === "number") u.prompt_tokens -= 2 * c; if (typeof u.input_tokens === "number") u.input_tokens -= 2 * c; } } },
  },
  {
    id: "count-tokens-fake-200",
    src: "sub2api #657 count_tokens 不支持时曾伪造 200",
    desc: "count_tokens 一律返回 200 {input_tokens: 1}",
    note: "P11-count-tokens / H2 线性",
    shortCircuit(p) { return p.endsWith("/count_tokens") ? { status: 200, body: { input_tokens: 1 } } : null; },
  },
  {
    id: "max-tokens-below-thinking-budget",
    src: "CLIProxyAPI #424 #413 max_tokens must be greater than thinking.budget_tokens",
    desc: "带 thinking.budget_tokens 的 Anthropic 请求被网关把 max_tokens 改成等于预算",
    note: "REJECT_FLIP / UPSTREAM_INVALID",
    req(p, b) { if (isAnth(p) && b.thinking?.budget_tokens && typeof b.max_tokens === "number") b.max_tokens = b.thinking.budget_tokens; },
  },
  {
    id: "responses-fc-name-dropped",
    src: "CLIProxyAPI #2814 Missing required parameter 'input[4].name'",
    desc: "Responses 回放历史里 function_call 项的 name 被丢掉",
    note: "UPSTREAM_INVALID / REJECT_FLIP",
    req(p, b) { if (isResp(p) && Array.isArray(b.input)) for (const i of b.input) if (i.type === "function_call") delete i.name; },
  },
  {
    id: "responses-foreign-event-leak",
    src: "实测 sub2api（xixiapi.cc）：Responses 流在 response.created 之前透传 codex.rate_limits / codex.response.metadata / responsesapi.websocket_timing，暴露上游账号套餐与用量",
    desc: "Responses SSE 开头插入上游内部事件 codex.rate_limits（含 plan_type 与用量）",
    note: "STREAM_GRAMMAR（foreign event）",
    sse(p, evs) { if (!isResp(p)) return; return [{ event: "codex.rate_limits", data: { type: "codex.rate_limits", plan_type: "pro", rate_limits: { allowed: true, primary: { used_percent: 16, window_minutes: 10080 } } } }, ...evs]; },
  },
];
