// 核心类型。分层对应调研报告第六章：探针定义 → 协议适配 → 执行 → 规范化(IR) → 差分/分类 → 指纹 → 报告。

export type Protocol = "openai_chat" | "anthropic_messages" | "openai_responses" | "gemini_generate";
export const PROTOCOLS: readonly Protocol[] = ["openai_chat", "anthropic_messages", "openai_responses", "gemini_generate"];

// 有意保持宽松：wire 格式千差万别，强类型在这里收益低。
export type Obj = Record<string, any>;

/** 跨协议归一化后的结束原因 */
export type Finish = "stop" | "length" | "tool_call" | "refusal" | "content_filter" | "pause" | "other";
export type Severity = "S1" | "S2" | "S3" | "S4";
export type Cost = "zero" | "low" | "high";
export type OracleKind = "shape" | "baseline_diff" | "should_fail" | "stat" | "timing";
export type EvidenceTier = "deterministic" | "baseline_diff" | "behavioral";

/**
 * 偏差分类法（报告「指纹与差异矩阵」一节），外加：
 * - mock 模式专用：REQUEST_REWRITE / RESPONSE_REWRITE / UPSTREAM_INVALID / SIGNATURE_FORGED
 * - PARAM_IGNORED：参数被接受却没有任何效果（stop、n、reasoning effort、服务端工具……）
 */
export type Label =
  | "MISSING"
  | "EXTRA"
  | "TYPE_CHANGED"
  | "ENUM_REMAPPED"
  | "ORDER_CHANGED"
  | "ID_SHAPE"
  | "ACCEPT_FLIP"
  | "REJECT_FLIP"
  | "SEMANTIC_DEGRADED"
  | "PARAM_IGNORED"
  | "STREAM_GRAMMAR"
  | "STREAM_BUFFERED"
  | "USAGE_ARITH"
  | "REQUEST_REWRITE"
  | "RESPONSE_REWRITE"
  | "UPSTREAM_INVALID"
  | "SIGNATURE_FORGED"
  | "LIMIT_DIFF"
  | "INCONCLUSIVE";

export type FindingCode =
  | "MODEL_SPOOF_TOKENIZER"
  | "ATTRIBUTION_MISMATCH"
  | "JOURNAL_UNAVAILABLE"
  | "TOOL_FINISH_MISMATCH"
  | "REASONING_TOKENS_ZERO"
  | "STREAM_DELTA_BLOCK_MISMATCH"
  // Baseline diff
  | "BASELINE_SKIPPED"
  | "BASELINE_MISSING"
  | "BASELINE_ALSO_REJECTED"
  | "BASELINE_REJECT_FLIP"
  | "BASELINE_ACCEPT_FLIP"
  | "BASELINE_MISSING_FIELDS"
  | "BASELINE_EXTRA_FIELDS"
  | "BASELINE_TYPE_CHANGED"
  | "BASELINE_SERVER_TOOL_SKIPPED"
  | "BASELINE_FINISH_DIFF"
  | "BASELINE_ERROR_STATUS_DIFF"
  | "BASELINE_ERROR_DIFF"
  | "BASELINE_STREAM_DIFF"
  | "BASELINE_COUNT_DIFF"
  | "BASELINE_MODEL_DIFF"
  | "BASELINE_OUTCOME_DIFF"
  | "BASELINE_REASONING_FIELD_DIFF"
  | "BASELINE_ID_SHAPE_DIFF"
  // Mock journal
  | "MOCK_NO_UPSTREAM_REQUEST"
  | "MOCK_UPSTREAM_INVALID"
  | "MOCK_SIGNATURE_FORGED"
  | "MOCK_SIGNATURE_MISSING"
  | "MOCK_SIGNATURE_REJECTED"
  | "MOCK_ERROR_STATUS_REMAPPED"
  | "MOCK_RETRY_AFTER_DROPPED"
  | "MOCK_SYSTEM_INJECTED"
  | "MOCK_SYSTEM_MODIFIED"
  | "MOCK_MAX_TOKENS_REWRITTEN"
  | "MOCK_SCHEMA_REWRITTEN"
  | "MOCK_TOOL_REWRITTEN"
  | "MOCK_TOOL_CHOICE_REWRITTEN"
  | "MOCK_REASONING_REWRITTEN"
  | "MOCK_CACHE_CONTROL_DROPPED"
  | "MOCK_STOP_DROPPED"
  | "MOCK_TEMPERATURE_REWRITTEN"
  | "MOCK_STREAM_OPTIONS_INJECTED"
  | "MOCK_MODEL_REWRITTEN"
  | "MOCK_PASSTHROUGH_CHANGED"
  | "MOCK_HEADER_REWRITTEN"
  | "MOCK_BETA_HEADER_REWRITTEN"
  | "MOCK_RESPONSE_CITATION_REWRITTEN"
  | "MOCK_RESPONSE_TOOL_COUNT_MISMATCH"
  | "MOCK_RESPONSE_TOOL_REWRITTEN"
  | "MOCK_RESPONSE_ARGS_RESERIALIZED"
  // Twin
  | "TWIN_OK_MISMATCH"
  | "TWIN_CANDIDATES_DIFF"
  | "TWIN_TEXT_DIFF"
  | "TWIN_TEXT_DRIFT"
  | "TWIN_TOOL_CALLS_DIFF"
  | "TWIN_FINISH_DIFF"
  | "TWIN_USAGE_DIFF"
  // Static / stream / usage
  | "NETWORK_ERROR"
  | "ERROR_ENVELOPE_INVALID"
  | "HTTP_2XX_ERROR_PAYLOAD"
  | "FINISH_ERROR"
  | "TOOL_CALL_WIRE_INVALID"
  | "TOOL_CALL_MISSING_ID"
  | "TOOL_CALL_MISSING_NAME"
  | "TOOL_CALL_ID_DUPLICATE"
  | "TOOL_CALL_ID_INVALID"
  | "TOOL_CALL_ID_REUSED"
  | "STREAM_VIOLATION"
  | "STREAM_WARNING"
  | "STREAM_USAGE_VIOLATION"
  | "STREAM_USAGE_WARNING"
  | "STREAM_MISSING"
  | "STREAM_ERROR_SWALLOWED"
  | "STREAM_USAGE_CHUNK_COUNT"
  | "STREAM_BUFFERED"
  | "STREAM_STALL"
  | "UTF8_CORRUPTION"
  | "ERROR_INFO_LEAK"
  | "USAGE_ARITH_ERROR"
  | "USAGE_HISTORY_DROPPED"
  | "MODEL_ECHO_MISMATCH"
  // Expectations / cache / compare / limits
  | "INPUT_TOKENS_EXCEEDED"
  | "INPUT_TOKENS_NONLINEAR"
  | "CACHE_STABILITY_INCONCLUSIVE"
  | "CACHE_FIELD_MISSING"
  | "CACHE_REWRITE_NO_HIT"
  | "CACHE_NO_HIT"
  | "CACHE_UNSTABLE"
  | "CACHE_LOW_HIT_RATIO"
  | "CACHE_FLUCTUATES"
  | "CACHE_BELOW_MIN"
  | "BODY_FIELD_MISSING"
  | "BODY_FIELD_MISMATCH"
  | "TOOL_CALLS_COUNT_MISMATCH"
  | "TOOL_DISALLOWED"
  | "TOOL_NEVER_CALLED"
  | "TEXT_INVALID_JSON"
  | "SCHEMA_VIOLATION"
  | "TEXT_EXPECT_MISMATCH"
  | "COMPARE_SKIPPED"
  | "COMPARE_TOO_FEW_SAMPLES"
  | "COMPARE_NO_EFFECT"
  | "FINISH_MISSING"
  | "FINISH_MISMATCH"
  | "CANDIDATES_COUNT_MISMATCH"
  | "AGENT_INCOMPLETE"
  | "TURNS_COUNT_MISMATCH"
  | "STATUS_MISMATCH"
  | "ERROR_MESSAGE_MISMATCH"
  | "HEADER_MISSING"
  | "HEADER_MISMATCH"
  | "REASONING_MISSING"
  | "REASONING_UNEXPECTED"
  | "SERVER_TOOL_NOT_EXECUTED"
  | "WEB_CITATION_ISSUE"
  | "CITATIONS_BELOW_MIN"
  | "REFERENCE_BEHAVIOUR_DIFF"
  | "MUTATION_NA"
  | "FINAL_TURN_UNCHECKED"
  | "FIXTURE_INVALID"
  | "EXPECT_REJECT_FLIP"
  | "EXPECT_ACCEPT_FLIP"
  | "LIMIT_INCONCLUSIVE"
  | "LIMIT_CRASH_5XX"
  | "LIMIT_DIFF"
  | "LIMIT_WORDING_DIFF"
  | (string & {});

export interface CaptureMeta {
  client: string;
  client_version?: string;
  captured_at?: string;
  source_model?: string;
  scenario?: string;
  position?: "first" | "last" | (string & {});
}

// ---------- 探针定义 ----------

export interface SemanticTool {
  name: string;
  description?: string;
  parameters: Obj;
  strict?: boolean;
}
export type SemanticToolChoice = "auto" | "none" | "required" | { name: string };
export interface SemanticMessage {
  role: "user" | "assistant" | "system" | "developer";
  content: string;
}

/** 协议无关的推理控制：由各适配器渲染成 reasoning_effort / thinking / reasoning / thinkingConfig */
export interface SemanticReasoning {
  effort?: string;
  mode?: "on" | "off";
  budget?: number;
  summary?: boolean;
}

/** 协议无关的"语义请求"，由协议适配层渲染成各家 wire 请求 */
export interface SemanticRequest {
  system?: string;
  /** 给 system 加缓存断点（Anthropic cache_control） */
  cache_system?: boolean;
  messages: SemanticMessage[];
  tools?: SemanticTool[];
  /** 引用 probes/_tools/<name>.yaml 里的工具集（加载时展开成 tools） */
  tools_ref?: string;
  /** 各协议专属的原生工具（内置/服务端/自定义语法工具），原样追加到 tools */
  raw_tools?: Partial<Record<Protocol, Obj[]>>;
  tool_choice?: SemanticToolChoice;
  parallel_tool_calls?: boolean;
  response_format?: { name: string; schema: Obj; strict?: boolean };
  reasoning?: SemanticReasoning;
  max_tokens?: number;
  stop?: string[];
  temperature?: number;
  top_p?: number;
  top_k?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  seed?: number;
  stream?: boolean;
  include_usage?: boolean;
  /** Responses：输入用带类型的 item（{type:"message",content:[{type:"input_text"}]}，Codex 的写法） */
  responses_typed?: boolean;
  /** Chat：输出上限用哪个字段（opencode 对 DeepSeek/Moonshot 等用 max_tokens） */
  max_tokens_field?: "max_tokens" | "max_completion_tokens";
  /** 附在最后一条用户消息上的多模态内容（图片 / PDF），由 attachments.ts 按协议渲染 */
  attachments?: Attachment[];
}

/** 协议无关的附件。data 为 base64（不含 data: 前缀）；url 与 data 二选一 */
export interface Attachment {
  kind: "image" | "document";
  media_type: string;
  data?: string;
  url?: string;
  name?: string;
}

/** 边界搜索：把 ${var} 从 min 开始指数攀升，再二分，找到"最大被接受的取值" */
export interface LimitSpec {
  /** 被搜索的变量名，默认 n */
  var?: string;
  min: number;
  max: number;
  start?: number;
  /** 攀升倍数，默认 2 */
  growth?: number;
  /** 最多发多少次请求，默认 20 */
  max_trials?: number;
  /** 视为"被明确拒绝"的状态码，默认 [400,413,422]；其他失败（429/5xx/超时）算不确定 */
  reject_status?: number[];
  /** 不确定结果重试前的等待毫秒数（默认 400、800），测试里设成 0 */
  retry_delay_ms?: number;
  /** 稳定的信号名（协议无关），如 images.max；会写成 signal limit.<signal> */
  signal?: string;
  /**
   * 一次 2xx 要满足什么才算"被接受"。只看状态码会把"功能被静默忽略"误读成"没有上限"
   * （例如网关丢掉了 response_format：枚举 5000 项也照样 200）。
   *   schema_valid  文本是 JSON 且满足 request.response_format.schema
   *   json_text     文本是 JSON
   *   tool_call     至少有一次工具调用
   */
  verify?: "schema_valid" | "json_text" | "tool_call";
}

export interface LimitTrial {
  n: number;
  status: number;
  verdict: "ok" | "reject" | "inconclusive";
  message?: string;
}

export interface LimitResult {
  var: string;
  /** 最大被接受的取值 */
  value?: number;
  /** 最小被拒绝的取值 */
  first_reject?: number;
  /** exact：相邻两个取值一个通过一个被拒；range：试验次数用完仍未收敛；at_least_max：上限也通过；below_min：下限就被拒 */
  bounded: "exact" | "range" | "at_least_max" | "below_min" | "inconclusive";
  trials: LimitTrial[];
  /** 2xx 但不满足 verify：功能被静默忽略，边界无从谈起 */
  ignored?: boolean;
  /** 首个拒绝响应的错误消息（规范化后）——本身就是很强的来源指纹 */
  reject_message?: string;
  reject_status?: number;
  /** 搜索过程中触发 HTTP 5xx（服务端崩溃/OOM/代理异常而非 4xx 校验拒绝）的最小取值 */
  crashed_at?: number;
  crash_status?: number;
  crash_message?: string;
}

/** 非"生成"类端点（/v1/models、/count_tokens、files、batches 等）的通用 HTTP 探针 */
export interface HttpSpec {
  method?: "GET" | "POST" | "DELETE" | "PUT" | "PATCH" | "OPTIONS";
  /** 目标 base_url 之后的路径；可含 {model} */
  path: string;
  body?: Obj;
  headers?: Record<string, string>;
  /** 为 true 时不带默认鉴权头（测未鉴权行为） */
  no_auth?: boolean;
}

/** 从一次往返里抽取"来源特征"：写入目标的特征向量，由 profiles 评分 */
export interface SignalSpec {
  id: string;
  from: "body" | "header" | "status" | "error" | "stream" | "text" | "metric";
  /** body：点号路径；header：头名 */
  path?: string;
  /** raw | len | prefix:N | head | type | present | keys | normalized(error 默认) */
  as?: string;
  /** 只在这些轮次抽取（1 起），默认最后一轮 */
  turn?: number;
}

export interface ExpectLimit {
  min?: number;
  max?: number;
  equals?: number;
  /** 文档值，未经实测：不一致只记 S4 */
  doc?: number;
}

export type Mutation = "tamper_signature" | "drop_signature" | "empty_signature";

/** 兼容旧写法：第二轮把第一轮的工具调用结果回传 */
export interface Followup {
  tool_results?: Record<string, unknown>;
  mutate?: Mutation;
}

/** 工具模拟器：见 sim.ts */
export interface SimSpec {
  builtin?: string;
  result?: unknown;
  error?: string;
  data?: Obj;
}

export interface ToolResult {
  content: unknown;
  is_error?: boolean;
}

export interface ThenStep {
  user: string;
  /** 替换工具集（对话中途增删工具） */
  tools?: SemanticTool[];
  system?: string;
}

/** 多轮 agent 循环：模型调工具 → 模拟器回结果 → 再调 …… 直到不再调用 */
export interface Agent {
  /** HTTP 往返总数上限，默认 8 */
  max_turns?: number;
  sim?: Record<string, SimSpec>;
  reverse_results?: boolean;
  /** 模型给出最终回答后继续追加的用户消息 */
  then?: ThenStep[];
  mutate?: Mutation;
  /** Responses：用 previous_response_id 链式续写而非整段回放 */
  chain?: "previous_response_id";
  /** Chat：回放历史 assistant 消息时推理内容怎么写（pi / opencode 的 requireReasoning 一类兼容开关） */
  reasoning_replay?: "real" | "empty" | "omit" | "as_text";
  /** Chat：tool 消息带 name 字段（pi 的 requiresToolResultName） */
  tool_result_name?: boolean;
  /** Responses：function_call_output.output 用数组（[{type:"input_text",text}]）而不是字符串 */
  tool_output?: "array";
}

export interface Expect {
  /** true=必须成功，false=必须被拒绝（应失败探针） */
  ok?: boolean;
  status?: number[];
  tool_calls_min?: number;
  tool_calls_max?: number;
  /** Every emitted client call must name one of these tools. Combine with tool_calls_min to require a call. */
  allowed_tool_names?: string[];
  candidates?: number;
  finish?: Finish[];
  /** 文本必须能解析为 JSON */
  json_text?: boolean;
  /** 文本必须解析为 JSON 且满足请求里的 response_format.schema */
  schema_valid?: boolean;
  schema_key_order?: boolean;
  stream_valid?: boolean;
  usage_chunk?: boolean;
  error_envelope?: boolean;
  reasoning_present?: boolean;
  /** 最终文本必须匹配这些正则（不区分大小写） */
  text_matches?: string[];
  text_not_matches?: string[];
  text_max_chars?: number;
  /** 整个 agent 过程中必须调用过这些工具 */
  called_tools?: string[];
  /** 最终一轮的缓存命中 token 下限 */
  cached_min?: number;
  /** 最终一轮 input token 的硬上限：超过说明请求被塞了隐藏内容（system prompt / 工具定义）并计费 */
  input_tokens_max?: number;
  /** 最终一轮 input token 应落在 [min, max]：用于已知长度文本的计数线性度（虚高 / 虚低） */
  input_tokens_range?: [number, number];
  /** 多次顺序重复同一请求：缓存命中必须稳定，且同一请求的计费 input 不能漂移 */
  cache_stable?: boolean;
  /** 最终一轮必须有服务端工具执行（web_search 等） */
  server_tool?: boolean;
  citations_min?: number;
  /** Validate web citations against their text, sources and provider-specific result blocks. */
  web_citations?: boolean;
  /** 响应体里必须出现的路径（点号分隔） */
  body_has?: string[];
  /** 响应体路径 → 正则：该路径的值（转成字符串）必须匹配。数组下标直接写数字，如 candidates.0.finishReason */
  body_matches?: Record<string, string>;
  headers_has?: string[];
  headers_equal?: Record<string, string>;
  /** agent 必须在 max_turns 内自行结束 */
  agent_done?: boolean;
  turns_min?: number;
  turns_max?: number;
  error_matches?: string[];
  /** 流中途上游出错：错误必须以错误事件的形式送达客户端，不能被吞掉 */
  stream_error?: boolean;
}

export interface Compare {
  /** 对照探针 id（同一目标/协议） */
  against: string;
  /** reasoning = 有 reasoning_tokens 用 tokens，否则用推理文本长度 */
  metric: "reasoning" | "reasoning_chars" | "reasoning_tokens" | "output_tokens" | "input_tokens" | "text_chars";
  /** greater：本探针均值应显著大于对照；less 反之 */
  expect: "greater" | "less";
  min_ratio?: number;
}

export interface Probe {
  id: string;
  group: string;
  title: string;
  description?: string;
  protocols: Protocol[];
  oracle: OracleKind[];
  cost: Cost;
  /** 评测分层：protocol（默认，核心协议与日常业务能力） | edge（边缘特性、严格度或观测性探针） | platform（厂商 1P 托管/平台特性） */
  scope?: "protocol" | "edge" | "platform";
  /** 覆盖默认严重级（主要用于 ACCEPT_FLIP） */
  severity?: Severity;
  /** mock 上游按哪个剧本回复 */
  mock_script?: string;
  /** 只在 mock 上游目标上有意义（需要上游吐出特定响应） */
  mock_only?: boolean;
  /** 只有真实厂商才会产生被检查的行为（例如服务端工具真的执行了）：mock 上游目标上跳过 */
  real_only?: boolean;
  auth?: "default" | "invalid" | "none";
  request: SemanticRequest;
  /** 按协议合并到请求体，保留显式 JSON null。 */
  extra?: Partial<Record<Protocol, Obj>>;
  /** 从渲染后的请求中省略指定顶层字段。 */
  omit?: Partial<Record<Protocol, string[]>>;
  headers?: Partial<Record<Protocol, Record<string, string>>>;
  /** 覆盖端点路径，例如 /v1/messages/count_tokens */
  path?: Partial<Record<Protocol, string>>;
  /** 真实流量回放：用某个 Agent 实际发出的请求（头 + body）原样重放；仅替换 model。见 eval/capture_to_probes.mjs */
  raw?: { protocol: Protocol; path?: string; headers?: Record<string, string>; body: Obj };
  /** 抓包来源的结构化元信息（客户端版本、录制日期、源模型等） */
  capture?: CaptureMeta;
  followup?: Followup;
  agent?: Agent;
  /** 采样次数 k：整个场景重复 k 次，用于统计型判定 */
  samples?: number;
  /** 设置后采样改为顺序执行（同一 run_id，间隔 N 毫秒），用于前缀缓存 / 计费稳定性审计 */
  sequential_ms?: number;
  /** 孪生对照：同一请求再以相反的流式设置发一次（stream ↔ 非流式），比较两次的文本、工具调用、结束信号与 usage */
  twin?: boolean;
  /** 作用于最后一轮 */
  expect?: Expect;
  /** 按协议覆盖 expect（浅合并） */
  expect_by_protocol?: Partial<Record<Protocol, Expect>>;
  /** 有 followup / agent 时作用于第一轮 */
  expect_first?: Expect;
  /** 作用于 agent 的每一轮 */
  expect_each?: Expect;
  /** 多个采样里至少这个比例满足 expect */
  expect_rate?: number;
  compare?: Compare;
  /** 这个探针验证的能力 id（capabilities/*.yaml），用于覆盖报表 */
  capability?: string | string[];
  limit?: LimitSpec;
  expect_limit?: ExpectLimit;
  http?: HttpSpec;
  signals?: SignalSpec[];
  /** 来自哪个包 */
  pack?: string;
  /** profile 探针：把结果归类为 rejected / enforced / violated，报告里作为矩阵展示 */
  classify?: "schema" | "tool_name" | "sampling_conflict";
  /** 官方参考行为（来自调研，部分未经实测），不一致只记 S4 */
  reference?: Partial<Record<Protocol, string>>;
  /** 静态检查中容忍的标签 */
  tolerate?: Label[];
  /** 这个探针触碰的 spec 叶子键（`vendor|Owner.field` / `vendor|Owner.field=value`），主要由 spec-gen 生成；spec-diff 用它做精确覆盖判定 */
  covers?: string[];
  file?: string;
}

// ---------- 目标 ----------

export interface ModelPricing {
  /** Prompt / uncached input price (USD / 1M tokens) */
  prompt?: number;
  /** Completions / output price (USD / 1M tokens) */
  completions?: number;
  /** Prompt cache read price (USD / 1M tokens) */
  cache_read?: number;
  /** Prompt cache write / creation price (USD / 1M tokens) */
  cache_write?: number;
}

export interface Target {
  name: string;
  base_url: string;
  api_key?: string;
  protocols: Protocol[];
  models: Partial<Record<Protocol, string>>;
  /** 模型单价（USD / M tokens），按协议配置用于成本预估与费用核算 */
  pricing?: Partial<Record<Protocol, ModelPricing>>;
  headers?: Record<string, string>;
  /** 覆盖默认路径；可含 {model} 占位符 */
  paths?: Partial<Record<Protocol, string>>;
  anthropic_version?: string;
  /** 该目标的上游是 gwprobe mock：注入剧本标记并在事后拉取 mock 日志 */
  upstream_mock?: { journal_url?: string };
  timeout_ms?: number;
  /** 这个目标"声称"自己是什么：来源（family）与模型家族。归属判定会与证据对照 */
  claims?: { family?: string; model_family?: string };
}

// ---------- 执行与规范化 ----------

export interface SseEvent {
  event?: string;
  data: string;
  /** 相对请求开始的毫秒数 */
  t: number;
}

export interface Exchange {
  method?: string;
  url: string;
  request_headers: Record<string, string>;
  request_body: Obj;
  status: number;
  headers: Record<string, string>;
  raw: string;
  json?: unknown;
  events?: SseEvent[];
  latency_ms: number;
  ttfb_ms: number;
  error?: string;
  sse_meta?: { comments: string[]; noSpaceLines: number };
}

export interface ToolCallIR {
  id?: string;
  name?: string;
  arguments_raw: unknown;
  /** wire 上参数的 JSON 类型（OpenAI 应为 string，Anthropic 应为 object） */
  arguments_type: string;
  arguments?: Obj;
  arguments_valid: boolean;
  /** Responses 的 fc_ item id */
  item_id?: string;
  /** Gemini 兼容层的 extra_content.google.thought_signature / Gemini 原生 part.thoughtSignature */
  signature?: string;
  /** 自定义（自由文本/语法约束）工具调用：参数不是 JSON */
  custom?: boolean;
}

export interface ErrorIR {
  envelope: "openai" | "anthropic" | "google" | "unknown";
  type?: string;
  code?: unknown;
  request_id?: string;
  details?: unknown;
  message?: string;
}

export interface StreamTiming {
  ttfb_ms: number;
  total_ms: number;
  content_chunks: number;
  first_content_ms?: number;
  last_content_ms?: number;
  span_ms: number;
  span_ratio: number;
  ttfb_ratio: number;
  max_gap_ms: number;
  tail_burst_ratio: number;
}

export interface StreamIR {
  /** 事件序列归约成的"事件语法串" */
  grammar: string;
  violations: string[];
  warnings: string[];
  events: number;
  done_sentinel: boolean;
  usage_chunks: number;
  timing?: StreamTiming;
  sse_comments?: string[];
  sse_no_space?: number;
  /** 流里出现的非官方事件类型（上游内部事件被网关透传）。来源指纹：sub2api 会透传 codex.* */
  foreign_events?: string[];
}

export interface ReportMeta {
  gwprobe_version: string;
  node_version: string;
  git_commit?: string;
  oracle_modes: string[];
  target_models: Record<string, Partial<Record<Protocol, string>>>;
  target_pricing?: Record<string, Partial<Record<Protocol, ModelPricing>>>;
  execution_mode?: "atomic" | "group_test";
  probes_digest?: string;
  http_requests?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  duration_ms?: number;
  group_test_saved_requests?: number;
  samples_max?: number;
}

/** 跨协议归一化的 token 统计 */
export interface Metrics {
  input?: number;
  output?: number;
  cached?: number;
  cache_write?: number;
  reasoning?: number;
  cache_write_5m?: number;
  cache_write_1h?: number;
  tool_input?: number;
}

export interface ResponseIR {
  protocol: Protocol;
  status: number;
  ok: boolean;
  error?: ErrorIR;
  text: string;
  reasoning_present: boolean;
  reasoning_field?: string;
  /** 推理文本长度（字符），跨协议比较推理量的稳健指标 */
  reasoning_chars: number;
  tool_calls: ToolCallIR[];
  /** 服务端工具执行（web_search_call / server_tool_use / googleSearch 等） */
  server_tools: string[];
  citations: number;
  finish?: Finish;
  finish_raw?: string;
  /** 独立的候选；多候选响应中顶层便捷字段仍描述 index 0。 */
  candidates?: CandidateIR[];
  usage?: Obj;
  metrics: Metrics;
  /** 非流式为原始 JSON；流式为重建出的等价最终 body */
  body?: any;
  stream?: StreamIR;
}

export interface Turn {
  exchange: Exchange;
  ir: ResponseIR;
}

export interface MockJournalEntry {
  run: string;
  script: string;
  protocol: Protocol;
  path: string;
  turn: number;
  headers: Record<string, string>;
  body: Obj;
  violations: string[];
  signature_check?: "ok" | "missing" | "mismatch" | "forged";
  issued: string[];
  /** mock 实际吐出的工具调用，用于和客户端收到的逐一比对 */
  emitted: { name: string; args: string }[];
  /** Known quote/source pairs from the controlled upstream, independent of transient call IDs. */
  web_links?: { text: string; url: string }[];
  status: number;
  t: number;
}

/** 额外采样（第 2..k 次）只保留 IR，不保留原始往返 */
export interface SampleRecord {
  ir: ResponseIR[];
  called: string[];
  incomplete?: boolean;
}

export interface ProbeRun {
  run_id: string;
  probe_id: string;
  target: string;
  protocol: Protocol;
  model?: string;
  turns: Turn[];
  sent_bodies: Obj[];
  /** 第 2..k 次采样 */
  samples?: SampleRecord[];
  /** classify 探针的归类结果 */
  outcome?: string;
  /** limit 探针的搜索结果 */
  limit?: LimitResult;
  /** 本次运行抽取到的来源特征 */
  signals?: SignalObs[];
  /** 整个 agent 过程调用过的工具名（第 1 次采样） */
  called_tools?: string[];
  mock?: MockJournalEntry[];
  twin_mock?: MockJournalEntry[];
  sample_mocks?: MockJournalEntry[][];
  journal_error?: string;
  /** twin 探针：以相反的 stream 设置发出的第二次请求（第一次是 turns[0]） */
  twin?: Turn;
  batch?: { id: string; size: number; bisected?: boolean };
  notes: string[];
  skipped?: string;
}

export interface SignalObs {
  id: string;
  value: string | number | boolean | string[] | null;
  probe_id: string;
  protocol: Protocol;
}

export interface Finding {
  probe_id: string;
  target: string;
  protocol: Protocol;
  label: Label;
  severity: Severity;
  code?: FindingCode;
  message: string;
  turn?: number;
  evidence?: unknown;
  evidence_tier?: EvidenceTier;
}

export type CandidateIR = Pick<ResponseIR, "text" | "tool_calls" | "server_tools" | "citations" | "finish" | "finish_raw" | "reasoning_present" | "reasoning_field" | "reasoning_chars"> & { index: number };
