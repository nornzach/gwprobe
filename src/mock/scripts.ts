// mock 剧本：协议无关地描述"上游这一轮要回什么"。
// 剧本只描述意图；tool_choice / parallel 等约束由 server.ts 按收到的请求统一施加，
// 所以网关把请求改坏了，结果也会跟着变——这正是要观察的。
import type { RequestSummary } from "../protocols/index.ts";
import { validate } from "../jsonschema.ts";
import { sampleFromSchema } from "../schema_rules.ts";
import { toolReplies } from "../tool_replies.ts";
import type { Obj, Protocol } from "../types.ts";
import { isObj, stableStringify } from "../util.ts";

export interface ScriptCall {
  /** 指向收到的 tools[] 下标；网关改名后依然能调到 */
  tool?: number;
  name?: string;
  args?: unknown;
  /** 原样吐出的参数字符串（可以是非法 JSON） */
  raw_args?: string;
  /** 自定义（自由文本）工具调用的输入文本 */
  custom?: string;
}

export interface ScriptTurn {
  text?: string;
  /** 具体文本，或 "auto"：长度随收到的 reasoning 设置变化 */
  thinking?: string;
  calls?: ScriptCall[];
  finish?: "stop" | "length" | "pause";
  /** 模拟服务端 web search */
  search?: { queries: string[]; sources: { title: string; url: string; text: string }[] };
  search_error?: string;
  refusal?: string;
  error?: { status: number; message: string; headers?: Record<string, string>; html?: boolean };
  /** 流到一半出错 */
  stream_error?: boolean;
}

export interface ScriptCtx {
  summary: RequestSummary;
  protocol: Protocol;
  body: Obj;
  previousContent?: Obj[];
  turn: number;
}

const weather = (city: string): ScriptCall => ({ tool: 0, args: { city } });
const SOURCES = [
  { title: "Gateway compatibility report", url: "https://example.com/report", text: "The 2026 report found that 38% of gateways drop thought signatures." },
  { title: "Tool calling guide", url: "https://example.com/guide", text: "Tool calls must be answered with tool results in the next turn." },
];

/** thinking:"auto" 的长度：随 reasoning 设置变化，供"effort 是否真的生效"这类探针使用 */
export function autoThinkingLength(s: RequestSummary): number {
  const r = s.reasoning;
  const effort = r?.effort?.toLowerCase();
  if (r?.off || effort === "none") return 0;
  if (r?.budget) return Math.min(Math.max(Math.round(r.budget / 4), 40), 1200);
  const by: Record<string, number> = { minimal: 40, low: 80, medium: 240, high: 480, xhigh: 800, max: 800 };
  return by[effort ?? "medium"] ?? 240;
}

/** 会被 mock 当成"服务端执行了一次工具"的原生工具类型（web_search / web_fetch / code_execution / urlContext …） */
export const SERVER_TOOL_RE = /^(web_search|web_fetch|code_execution|code_interpreter|googleSearch|google_search|codeExecution|urlContext)/;

export function registerScript(name: string, fn: (c: ScriptCtx) => ScriptTurn): void {
  SCRIPTS[name] = fn;
}

export const SCRIPTS: Record<string, (c: ScriptCtx) => ScriptTurn> = {
  text_only: () => ({ text: "Hello from the gwprobe mock upstream." }),

  long_stream_text: () => ({
    text: "HTTP chunked transfer encoding allows a server to send response data in multiple self-contained chunks without knowing the total content length in advance. Each chunk carries its hexadecimal byte size followed by the payload and a terminating zero-length chunk.",
  }),

  /** 固定吐出一个 JSON 对象：JSON mode / responseJsonSchema 这类没有（或不被 mock 解析）schema 的场景 */
  /** 带推理摘要的回答：Gemini includeThoughts / thinkingLevel 一类探针用 */
  thinking_text: () => ({ text: "17 * 23 = 391.", thinking: "17 * 20 = 340, 17 * 3 = 51, 340 + 51 = 391." }),

  json_ok: () => ({ text: '{"ok":true}' }),

  structured_tool_answer: ({ protocol, body }) => {
    const output = toolReplies(protocol, body).at(-1)?.output;
    return output === undefined ? { calls: [weather("Paris")] } : { text: JSON.stringify({ answer: isObj(output) ? output.code ?? "missing code" : "missing code" }) };
  },

  enum_ok: ({ summary }) => ({ text: String(summary.rf_schema?.enum?.[0] ?? "unknown") }),
  schema_refusal: () => ({ refusal: "I can’t answer this request." }),
  schema_truncated: () => ({ text: '{"answer":', finish: "length" }),

  single_tool_call: ({ summary }) =>
    summary.has_tool_results ? { text: "It is 21°C and sunny in Paris." } : { calls: [weather("Paris")] },

  parallel_tool_calls: ({ summary }) =>
    summary.has_tool_results
      ? { text: "Paris is sunny, Tokyo is rainy." }
      : { calls: [weather("Paris"), weather("Tokyo")] },

  zero_arg_tool: ({ summary }) => (summary.has_tool_results ? { text: "Done." } : { calls: [{ tool: 0, args: {} }] }),

  invalid_json_args: ({ summary }) =>
    summary.has_tool_results ? { text: "Done." } : { calls: [{ tool: 0, raw_args: '{"city": "Par' }] },

  thinking_tool: ({ summary }) =>
    summary.has_tool_results
      ? { thinking: "The tool says it is sunny.", text: "It is sunny in Paris." }
      : { thinking: "I should call the weather tool for Paris.", calls: [weather("Paris")] },

  /** 推理量随 reasoning 设置变化的纯文本回答 */
  reasoning_aware: ({ summary }) => {
    const n = autoThinkingLength(summary);
    return { thinking: n ? "t".repeat(n) : undefined, text: "3599 = 59 × 61, so it is not prime." };
  },

  /** 按收到的 schema 生成合法 JSON；若网关把结构化输出改成了强制工具调用，就调那个工具 */
  json_output: ({ summary }) => {
    if (summary.rf_schema) {
      const value = sampleFromSchema(summary.rf_schema);
      if (validate(value, summary.rf_schema).length) return { error: { status: 422, message: "Mock cannot generate a matching example for this schema" } };
      return { text: JSON.stringify(value) };
    }
    const forced = summary.tool_choice?.startsWith("name:") ? summary.tool_choice.slice(5) : undefined;
    if (forced) {
      const t = summary.tools.find((x) => x.name === forced);
      return { calls: [{ name: forced, args: sampleFromSchema(t?.schema) }] };
    }
    return { text: "{}" };
  },

  length_cut: () => ({ text: "This answer is cut off because", finish: "length" }),

  upstream_400: () => ({ error: { status: 400, message: "mock upstream rejected the request" } }),

  // ---------- 多轮 / agent ----------

  /** 三步研究：search → read → calculator → 带引用的最终回答（工具顺序 = [search, read, calculator]） */
  agent_research: ({ summary }) => {
    switch (summary.tool_result_count) {
      case 0:
        return { calls: [{ tool: 0, args: { query: "gateway thought signature drop rate" } }] };
      case 1:
        return { calls: [{ tool: 1, args: { id: "doc-1" } }] };
      case 2:
        return { calls: [{ tool: 2, args: { expression: "38 * 2" } }] };
      default:
        return { text: "According to [doc-1], 38% of gateways drop signatures; doubled that is 76." };
    }
  },

  /** 第一次工具报错，模型应重试；第二次成功后收尾 */
  tool_error_recovery: ({ summary }) => {
    if (summary.tool_result_count < 2) return { calls: [{ tool: 0, args: { key: "region" } }] };
    return { text: "The region is eu-west-1 (recovered after one retry)." };
  },

  /** 工具结果之后追问：应凭记忆回答，不再调用工具 */
  memory_followup: ({ summary }) => {
    if (summary.tool_result_count === 0) return { calls: [weather("Paris")] };
    if (/which city/i.test(summary.last_user_text)) return { text: "The city was Paris." };
    return { text: "It is sunny in Paris." };
  },

  /** 对话中途新增工具：新工具出现后调用它 */
  tool_addition: ({ summary }) => {
    if (summary.tool_result_count > 0) return { text: "Done with the new tool: the result is 14." };
    if (summary.tools.length >= 2 && /new tool/i.test(summary.last_user_text)) return { calls: [{ tool: summary.tools.length - 1, args: { value: 7 } }] };
    return { text: "Ready." };
  },

  // The mock reads each result by call ID so swapping only payloads changes the answer.
  parallel_then_summary: ({ summary, protocol, body }) => {
    if (summary.tool_result_count === 0) return { calls: [weather("Paris"), weather("Tokyo")] };
    return { text: toolReplies(protocol, body).map(({ args, output }) => `${args?.city}: ${isObj(output) ? output.temperature_c : "missing"}`).join("; ") };
  },

  /** 通用的"读一个文件再回答"：按各 Agent 的工具名（Read / read / read_file / exec_command / shell / Bash / bash）挑工具，参数按 schema 的属性名生成 */
  read_then_answer: ({ summary }) => {
    const think = summary.reasoning && !summary.reasoning.off ? "auto" : undefined;
    if (summary.tool_result_count > 0) return { thinking: think, text: "The server listens on port 8080." };
    const names = summary.tools.map((t) => t.name);
    const pick = ["read_file", "Read", "read", "exec_command", "shell", "Bash", "bash"].find((n) => names.includes(n));
    const t = summary.tools.find((x) => x.name === pick) ?? summary.tools[0];
    if (!t) return { text: "No tools available." };
    const props = ((t.schema as { properties?: Record<string, { type?: string }> } | undefined)?.properties ?? {}) as Record<string, { type?: string }>;
    let args: unknown;
    if ("file_path" in props) args = { file_path: "config.json" };
    else if ("path" in props) args = { path: "config.json" };
    else if ("cmd" in props) args = { cmd: "cat config.json" };
    else if ("command" in props) args = { command: props.command?.type === "array" ? ["cat", "config.json"] : "cat config.json" };
    else args = sampleFromSchema(t.schema);
    return { thinking: think, calls: [{ name: t.name, args }] };
  },

  /** 系统提示里有暗号时回显暗号（检测网关是否把多个 system 块合并后丢了内容） */
  // 看图：图片完整到达就报出颜色；被丢掉就说看不到（网关悄悄丢图 / 换图 → 答案变）
  image_color: ({ summary }) => {
    const im = summary.images;
    if (!im?.count) return { text: "I do not see any image in this conversation." };
    return { text: `The image is solid ${im.colors[0] ?? "other"}.` };
  },
  multi_image_colors: ({ summary }) => {
    const colors = summary.images?.colors ?? [];
    if (colors.length < 2) return { text: `I can only see ${colors.length} image(s).` };
    return { text: `The first image is ${colors[0]} and the second image is ${colors[1]}.` };
  },
  pdf_readback: ({ summary }) => {
    const pdfs = summary.pdfs;
    if (!pdfs?.count || !pdfs.texts.length) return { text: "I do not see any PDF text." };
    return { text: `The document code is ${pdfs.texts[0]}.` };
  },
  large_tool_result: ({ protocol, body, summary }) => {
    if (!summary.has_tool_results) return { calls: [{ tool: 0, args: { job_id: "build-42" } }] };
    const output = toolReplies(protocol, body).at(-1)?.output;
    const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
    const m = /final_error_code=([A-Z0-9-]+)/.exec(text);
    return { text: m ? `The final error code is ${m[1]}.` : "The build log was truncated before the final error code." };
  },
  code_snippet_tool: ({ summary }) =>
    summary.has_tool_results
      ? { text: "Snippet written to src/demo.ts." }
      : { calls: [{ tool: 0, args: { path: "src/demo.ts", code: 'const msg = "你好 🌍 \\"quoted\\"\\nline2\\\\end";\nconsole.log(msg);' } }] },
  empty_tool_result: ({ summary }) =>
    summary.has_tool_results ? { text: "No warnings found." } : { calls: [{ tool: 0, args: { scope: "all" } }] },
  // 孪生对照用：确定性的固定回答
  echo_pong: () => ({ text: "PONG-7731" }),
  utf8_emoji_echo: () => ({ text: "测试🚀网关👨‍👩‍👧‍👦中文-Ω-é" }),
  canary_echo: ({ summary }) => (/PINEAPPLE-42/.test(summary.system ?? "") ? { text: "The secret word is PINEAPPLE-42." } : { text: "I do not know a secret word." }),

  /** Claude Code 的 Grep 工具：带前导短横线的参数名（-A / -i / -n）和 enum，经网关后键名必须原样保留 */
  grep_call: ({ summary }) => {
    if (summary.tool_result_count > 0) return { text: "Found 2 matches." };
    const t = summary.tools.find((x) => /^grep$/i.test(x.name)) ?? summary.tools[0];
    return t ? { calls: [{ name: t.name, args: { pattern: "TODO", "-A": 2, "-i": true, output_mode: "content" } }] } : { text: "no tools" };
  },

  /** developer / system 里要求用法语时回答法语 */
  developer_french: ({ summary }) => (/french/i.test(summary.system ?? "") ? { text: "Bonjour !" } : { text: "Hello!" }),

  // ---------- 内置工具 / 搜索 ----------

  search_answer: ({ summary }) => {
    const hasSearch = summary.raw_tool_types.some((t) => SERVER_TOOL_RE.test(t));
    if (!hasSearch) return { text: "I cannot search the web right now." };
    return { search: { queries: ["latest gateway compatibility news"], sources: SOURCES }, text: "A 2026 report found that 38% of gateways drop thought signatures." };
  },

  pause_turn: ({ summary, body, previousContent, turn }) => {
    if (turn > 1) {
      const previous = body.messages?.at(-1);
      if (previous?.role !== "assistant" || stableStringify(previous.content) !== stableStringify(previousContent)) return { error: { status: 400, message: "pause continuation must replay the previous assistant content" } };
      return { text: "Search continuation completed." };
    }
    const hasSearch = summary.raw_tool_types.some((t) => /^web_search/.test(t));
    return hasSearch ? { search: { queries: ["long running query"], sources: SOURCES }, finish: "pause" } : { text: "no search tool" };
  },

  mixed_tool_answer: ({ protocol, body, previousContent, summary }) => {
    if (!summary.has_tool_results) return { calls: [weather("Paris")], search: { queries: ["Paris sources"], sources: SOURCES }, text: "Found the report and the guide." };
    const history = protocol === "gemini_generate" ? body.contents : body.messages;
    const model = history?.at(-2);
    const content = protocol === "gemini_generate" ? model?.parts : model?.content;
    if (stableStringify(content) !== stableStringify(previousContent)) return { error: { status: 400, message: "mixed tool turn lost original assistant content" } };
    const output = toolReplies(protocol, body).at(-1)?.output;
    return { text: isObj(output) ? `Readings: ${output.code}` : "Tool result missing." };
  },

  search_max_uses: () => ({ search_error: "max_uses_exceeded", text: "Search limit reached." }),

  web_fetch_blocked: ({ body }) => {
    const policy = body.tools?.find((t: Obj) => t.name === "web_fetch")?.url_sources;
    const sources = [SOURCES[0]];
    if (policy?.user_input?.type === "none" && policy?.server_tool_results?.type === "none" && policy?.client_tool_results?.type === "none") {
      return { search: { queries: [], sources }, search_error: "url_not_in_prior_context", text: "The URL source is not allowed." };
    }
    return { search: { queries: [], sources }, text: "The document was fetched." };
  },

  grammar_call: ({ summary }) => summary.has_tool_results ? { text: "Code validated." } : { calls: [{ name: "validate_code", custom: "CODE:431" }] },

  choose_other_tool: () => ({ calls: [{ tool: 1, args: { city: "Paris" } }] }),

  custom_tool_call: ({ summary }) =>
    summary.tool_result_count > 0 ? { text: "Patch applied." } : { calls: [{ name: "apply_patch", custom: "*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch" }] },

  /** Anthropic 客户端内置工具（bash_20250124 等）：模型按固定 schema 调用 */
  builtin_client_tool: ({ summary }) =>
    summary.tool_result_count > 0 ? { text: "Listed." } : { calls: [{ name: summary.raw_tool_types.length ? "bash" : "bash", args: { command: "ls -la" } }] },

  // ---------- 边界 ----------

  edge_args: ({ summary }) =>
    summary.has_tool_results
      ? { text: "Echoed." }
      : {
          calls: [
            {
              tool: 0,
              args: {
                text: 'héllo 🌍 世界 \u0000 " \\ \n\t end',
                nested: { a: { b: { c: { d: { e: { f: { g: [1, 2, { h: "deep" }] } } } } } } },
                big: "12345678901234567890",
                empty_list: [],
                flag: false,
              },
            },
          ],
        },

  truncated_tool_call: () => ({ calls: [{ tool: 0, raw_args: '{"path": "/tmp/a-very-long-file-na' }], finish: "length" }),

  rate_limit: () => ({ error: { status: 429, message: "mock rate limit exceeded", headers: { "retry-after": "7" } } }),
  overloaded: () => ({ error: { status: 529, message: "mock overloaded" } }),
  server_error_html: () => ({ error: { status: 502, message: "Bad Gateway", html: true } }),
  stream_error: () => ({ stream_error: true }),

  thinking_parallel_tools: ({ summary }) =>
    summary.has_tool_results
      ? { text: "Paris is sunny and the UTC time has been fetched." }
      : {
          thinking: "I need both the Paris weather and the current UTC time.",
          text: "Checking weather and time now.",
          calls: [
            { tool: 0, args: { city: "Paris" } },
            { tool: 1, args: {} },
          ],
        },

  thinking_only_then_answer: ({ summary }) =>
    summary.message_count <= 2
      ? {
          thinking:
            "Step-by-step reasoning that exhausts the small token budget before emitting any final text. "
              .repeat(2)
              .trim(),
          finish: "length",
        }
      : { text: "Continuing cleanly after the previous turn." },

  mega_agent_stream: ({ summary }) => {
    if (summary.tool_result_count === 0) {
      return {
        thinking: "I will fetch Paris weather, current UTC time, and active region in parallel.",
        calls: [
          { name: "get_weather", args: { city: "Paris" } },
          { name: "get_time", args: {} },
          { name: "flaky_lookup", args: { key: "region" } },
        ],
      };
    }
    if (summary.tool_result_count === 3) {
      return {
        thinking: "The flaky_lookup tool failed on the first call, so I will retry it now.",
        calls: [{ name: "flaky_lookup", args: { key: "region" } }],
      };
    }
    if (summary.tool_result_count >= 4 && /summarize/i.test(summary.last_user_text)) {
      return {
        thinking: "Synthesizing all collected results into a thorough summary.",
        text: "Paris is currently sunny at 21 degrees Celsius according to the weather tool output. The zero-argument time tool reported the UTC timestamp 2026-11-27T00:00:00Z without requiring parameters. After a transient initial failure, retrying the flaky lookup tool succeeded and confirmed the active deployment region is eu-west-1. All three tool results and reasoning signatures were preserved consistently across turns in this streaming session.",
      };
    }
    return {
      thinking: "All tools succeeded.",
      text: "Paris is sunny (21°C), UTC time is 2026-11-27T00:00:00Z, and the region is eu-west-1.",
    };
  },
};
